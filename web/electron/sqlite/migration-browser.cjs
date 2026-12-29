'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { CONTRACT_VERSION, SQLITE_SCHEMA_VERSION } = require('./schema.cjs');
const { resolveWithinDir, validateJsonPayload, MAX_SNAPSHOT_BYTES } = require('../ipc-validation.cjs');
const {
  createTypedError,
  computeOperationFingerprint,
  generateOperationId,
  validateOperationId,
  getOrCreateDeviceId,
  toMilliUnits,
  toPaise
} = require('./transactions.cjs');
const {
  BROWSER_CUTOVER_SETTING_KEY,
  getBrowserMigrationCutoverStatus,
  upsertCatalogSnapshot
} = require('./store.cjs');

function writeFileAtomic(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpName = `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`;
  const tmpPath = path.join(dir, tmpName);
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function parseBrowserOutbox(browserSnapshot) {
  if (!browserSnapshot || typeof browserSnapshot !== 'object' || Array.isArray(browserSnapshot)) {
    throw createTypedError('ERR_INVALID_BROWSER_SNAPSHOT', 'Browser migration snapshot must be an object.');
  }

  let outbox = null;
  if (browserSnapshot.outbox && typeof browserSnapshot.outbox === 'object') {
    outbox = browserSnapshot.outbox;
  } else if (typeof browserSnapshot.outboxRaw === 'string' && browserSnapshot.outboxRaw.trim()) {
    try {
      outbox = JSON.parse(browserSnapshot.outboxRaw);
    } catch (err) {
      throw createTypedError(
        'ERR_CORRUPT_BROWSER_OUTBOX',
        `Unable to parse browser outbox JSON: ${err && err.message ? err.message : String(err)}`
      );
    }
  } else {
    outbox = { bills: [], rejectedBills: [], deltaOps: [] };
  }

  if (!outbox || typeof outbox !== 'object' || Array.isArray(outbox)) {
    throw createTypedError('ERR_CORRUPT_BROWSER_OUTBOX', 'Browser outbox payload must be an object.');
  }

  const bills = Array.isArray(outbox.bills) ? outbox.bills : [];
  const rejectedBills = Array.isArray(outbox.rejectedBills) ? outbox.rejectedBills : [];
  const deltaOps = Array.isArray(outbox.deltaOps) ? outbox.deltaOps : [];

  const catalog = browserSnapshot.catalog && typeof browserSnapshot.catalog === 'object'
    ? browserSnapshot.catalog
    : {
        ...(Array.isArray(browserSnapshot.products) ? { products: browserSnapshot.products } : {}),
        ...(Array.isArray(browserSnapshot.customers) ? { customers: browserSnapshot.customers } : {}),
        ...(Array.isArray(browserSnapshot.taxSlabs) ? { taxSlabs: browserSnapshot.taxSlabs } : {}),
        ...(Array.isArray(browserSnapshot.baseUnits) ? { baseUnits: browserSnapshot.baseUnits } : {}),
        ...(Array.isArray(browserSnapshot.shopStocks) ? { shopStocks: browserSnapshot.shopStocks } : {})
      };

  return { outbox, bills, rejectedBills, deltaOps, catalog };
}

function resolveOwnerMeta(entry, fallbackActor = {}) {
  const rawUser = entry.ownerUsername || fallbackActor.username || 'LEGACY_USER';
  const actorUsername = String(rawUser).trim().toUpperCase() || 'LEGACY_USER';
  const rawRole = entry.ownerLevel || fallbackActor.role || fallbackActor.level || 'User';
  const actorRole = rawRole === 'Administrator' ? 'Administrator' : 'User';
  const shopId = String(
    entry.ownerShopId || entry.shopId || fallbackActor.shopId || (actorRole === 'Administrator' ? 'Central' : 'shop-1')
  ).trim() || 'shop-1';
  return { actorUsername, actorRole, shopId };
}

function extractBillRecordCandidates(bills, rejectedBills, fallbackActor) {
  const candidates = [];
  let malformedCount = 0;

  for (const b of bills) {
    if (!b || typeof b !== 'object' || typeof b.id !== 'string' || !b.id.trim()) {
      malformedCount += 1;
      continue;
    }
    const opId = typeof b.operationId === 'string' && b.operationId.trim()
      ? validateOperationId(b.operationId.slice(0, 64))
      : validateOperationId(`legacy-bill-${b.id}`.slice(0, 64));
    const owner = resolveOwnerMeta(b, fallbackActor);
    candidates.push({
      kind: 'bill',
      operationId: opId,
      opType: 'pos_bill',
      status: 'pending',
      bill: b,
      payloadHash: typeof b.payloadHash === 'string' ? b.payloadHash : null,
      owner,
      retryCount: 0,
      lastHttpStatus: null,
      lastError: b.syncError || null,
      createdAt: b.createdAt || new Date().toISOString()
    });
  }

  for (const rec of rejectedBills) {
    if (!rec || typeof rec !== 'object' || !rec.bill || typeof rec.bill !== 'object' || !rec.bill.id) {
      malformedCount += 1;
      continue;
    }
    const opStatus = rec.opStatus || 'rejected';
    if (opStatus !== 'rejected') {
      continue; // Already resolved/superseded/dismissed
    }
    const b = rec.bill;
    const rawOpId = rec.operationId || b.operationId || `legacy-rej-${b.id}`;
    const opId = validateOperationId(String(rawOpId).slice(0, 64));
    const owner = resolveOwnerMeta(
      {
        ownerUsername: rec.ownerUsername || b.ownerUsername,
        ownerLevel: rec.ownerLevel || b.ownerLevel,
        ownerShopId: rec.ownerShopId || b.ownerShopId || b.shopId
      },
      fallbackActor
    );
    candidates.push({
      kind: 'rejected_bill',
      operationId: opId,
      opType: 'pos_bill',
      status: 'rejected',
      bill: b,
      payloadHash: typeof rec.payloadHash === 'string' ? rec.payloadHash : (b.payloadHash || null),
      owner,
      retryCount: 1,
      lastHttpStatus: Number.isFinite(Number(rec.status)) ? Math.floor(Number(rec.status)) : 422,
      lastError: rec.error || 'Rejected by server',
      createdAt: rec.rejectedAt || new Date().toISOString()
    });
  }

  return { candidates, malformedCount };
}

function extractDeltaCandidates(deltaOps, fallbackActor) {
  const candidates = [];
  let malformedCount = 0;

  for (const op of deltaOps) {
    if (!op || typeof op !== 'object' || typeof op.action !== 'string' || !op.action.trim() || !op.data || typeof op.data !== 'object') {
      malformedCount += 1;
      continue;
    }
    const rawStatus = op.status || 'pending';
    if (!['pending', 'rejected', 'outcome_unknown'].includes(rawStatus)) {
      continue; // Skip terminal resolved/superseded/dismissed history
    }
    const opId = typeof op.operationId === 'string' && op.operationId.trim()
      ? validateOperationId(op.operationId.slice(0, 64))
      : generateOperationId('legacy');
    const owner = resolveOwnerMeta(op, fallbackActor);
    candidates.push({
      kind: 'delta_op',
      operationId: opId,
      opType: op.action.trim(),
      status: rawStatus,
      payload: { action: op.action.trim(), data: op.data },
      payloadHash: typeof op.payloadHash === 'string' ? op.payloadHash : null,
      owner,
      retryCount: Number.isFinite(Number(op.attempts)) ? Math.max(0, Math.floor(Number(op.attempts))) : 0,
      lastHttpStatus: Number.isFinite(Number(op.lastHttpStatus)) ? Math.floor(Number(op.lastHttpStatus)) : null,
      lastError: typeof op.lastError === 'string' ? op.lastError : null,
      createdAt: op.createdAt || new Date().toISOString()
    });
  }

  return { candidates, malformedCount };
}

function planBrowserOutboxMigration(db, _dataDir, browserSnapshot, options = {}) {
  if (!db) throw createTypedError('ERR_DB_REQUIRED', 'SQLite database handle is required.');
  const { bills, rejectedBills, deltaOps, catalog } = parseBrowserOutbox(browserSnapshot);
  const fallbackActor = options.fallbackActor || {};

  const billPlan = extractBillRecordCandidates(bills, rejectedBills, fallbackActor);
  const deltaPlan = extractDeltaCandidates(deltaOps, fallbackActor);
  const allOps = [...billPlan.candidates, ...deltaPlan.candidates];

  let alreadyImportedCount = 0;
  let toMigrateCount = 0;

  const checkOutbox = db.prepare('SELECT operation_id FROM local_outbox WHERE operation_id = ? LIMIT 1');
  const checkReceipt = db.prepare('SELECT operation_id FROM local_sync_receipts WHERE operation_id = ? LIMIT 1');

  for (const op of allOps) {
    if (checkOutbox.get(op.operationId) || checkReceipt.get(op.operationId)) {
      alreadyImportedCount += 1;
    } else {
      toMigrateCount += 1;
    }
  }

  const cutoverStatus = getBrowserMigrationCutoverStatus(db);
  return {
    ok: true,
    totalCandidates: allOps.length,
    toMigrateCount,
    alreadyImportedCount,
    billsCount: billPlan.candidates.filter((c) => c.kind === 'bill').length,
    rejectedBillsCount: billPlan.candidates.filter((c) => c.kind === 'rejected_bill').length,
    deltaOpsCount: deltaPlan.candidates.length,
    malformedEntriesCount: billPlan.malformedCount + deltaPlan.malformedCount,
    catalogProductsCount: Array.isArray(catalog.products) ? catalog.products.length : 0,
    catalogCustomersCount: Array.isArray(catalog.customers) ? catalog.customers.length : 0,
    cutoverActive: cutoverStatus.cutoverActive,
    activeSyncEngine: cutoverStatus.activeSyncEngine,
    clearBrowserOutboxAllowed: false
  };
}

function migrateBrowserOutboxToSqlite(db, dataDir, browserSnapshot, options = {}) {
  if (!db) throw createTypedError('ERR_DB_REQUIRED', 'SQLite database handle is required.');
  if (typeof dataDir !== 'string' || !dataDir.trim()) {
    throw createTypedError('ERR_INVALID_DATA_DIR', 'dataDir is required for non-destructive backup.');
  }

  const serializedSnapshot = validateJsonPayload(browserSnapshot, MAX_SNAPSHOT_BYTES, 'BrowserMigration');
  const parsed = parseBrowserOutbox(browserSnapshot);
  const fallbackActor = options.fallbackActor || {};

  // Step 1: Write non-destructive timestamped JSON backup BEFORE any DB write
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupFile = `browser-migration-${stamp}-${process.pid}.json`;
  const backupPath = resolveWithinDir(dataDir, path.join('backups', backupFile));
  const backupEnvelope = JSON.stringify(
    {
      backedUpAt: new Date().toISOString(),
      sourceOrigin: browserSnapshot.sourceOrigin || null,
      snapshot: JSON.parse(serializedSnapshot)
    },
    null,
    2
  );
  writeFileAtomic(backupPath, backupEnvelope);

  const billPlan = extractBillRecordCandidates(parsed.bills, parsed.rejectedBills, fallbackActor);
  const deltaPlan = extractDeltaCandidates(parsed.deltaOps, fallbackActor);

  // Step 2: Import atomically and idempotently inside BEGIN IMMEDIATE
  const summary = db.runInTransaction(() => {
    let migratedCatalogProducts = 0;
    let migratedCatalogCustomers = 0;

    if (
      (Array.isArray(parsed.catalog.products) && parsed.catalog.products.length > 0) ||
      (Array.isArray(parsed.catalog.customers) && parsed.catalog.customers.length > 0) ||
      (Array.isArray(parsed.catalog.taxSlabs) && parsed.catalog.taxSlabs.length > 0) ||
      (Array.isArray(parsed.catalog.baseUnits) && parsed.catalog.baseUnits.length > 0)
    ) {
      const catRes = upsertCatalogSnapshot(db, parsed.catalog);
      migratedCatalogProducts = catRes.counts.products;
      migratedCatalogCustomers = catRes.counts.customers;
    }

    const deviceId = getOrCreateDeviceId(db);
    const nowIso = new Date().toISOString();

    const checkOutbox = db.prepare('SELECT operation_id FROM local_outbox WHERE operation_id = ? LIMIT 1');
    const checkReceipt = db.prepare('SELECT operation_id FROM local_sync_receipts WHERE operation_id = ? LIMIT 1');
    const checkBill = db.prepare('SELECT id FROM local_bills WHERE id = ? LIMIT 1');
    const checkProduct = db.prepare('SELECT id FROM local_products WHERE id = ? LIMIT 1');

    const insertOutbox = db.prepare(
      `INSERT INTO local_outbox (
        operation_id, op_type, actor_username, actor_role, shop_id, device_id,
        payload_json, fingerprint_sha256, contract_version, schema_version,
        status, base_revision, server_revision, retry_count,
        last_http_status, last_error, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?)`
    );

    const insertBill = db.prepare(
      `INSERT INTO local_bills (
        id, bill_no, shop_id, shop_name, bill_date, bill_time,
        customer_code, customer_name, customer_phone, cashier,
        items_count, total_qty_milli, category_summary,
        gross_amount_paise, discount_amount_paise, delivery_charge_paise, misc_amount_paise,
        card_surcharge_percent, card_surcharge_amount_paise,
        tax_amount_paise, cess_amount_paise, points_redeemed_paise,
        is_gst_bill, tax_classification, cost_total_paise, round_off_paise,
        net_amount_paise, paid_amount_paise, pending_amount_paise,
        payment_mode, status, sale_type, sync_status,
        operation_id, owner_username, owner_role, owner_shop_id,
        payload_json, created_at, updated_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?,
        ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?
      )`
    );

    const insertBillItem = db.prepare(
      `INSERT INTO local_bill_items (
        bill_id, line_index, product_id, base_product_id, variant_id,
        code, name, unit, qty_milli, factor_to_base, base_qty_deducted_milli,
        rate_paise, rate_precision, hq_base_rate_precision,
        cost_paise, cost_precision, line_total_paise,
        tax_slab_id, tax_percent, cgst_rate, sgst_rate, cess_rate, tax_classification,
        cgst_amount_paise, sgst_amount_paise, cess_amount_paise, hsn_code, promo_note
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );

    let migratedBills = 0;
    let migratedRejectedBills = 0;
    let migratedDeltaOps = 0;
    let skippedDuplicates = 0;

    for (const candidate of billPlan.candidates) {
      if (checkOutbox.get(candidate.operationId) || checkReceipt.get(candidate.operationId)) {
        skippedDuplicates += 1;
        continue;
      }

      const b = candidate.bill;
      const persistedPayload = {
        ...b,
        ...(candidate.payloadHash ? { legacyPayloadHash: candidate.payloadHash } : {})
      };
      const fingerprint = computeOperationFingerprint('pos_bill', persistedPayload);
      const payloadJson = JSON.stringify(persistedPayload);

      insertOutbox.run(
        candidate.operationId,
        'pos_bill',
        candidate.owner.actorUsername,
        candidate.owner.actorRole,
        candidate.owner.shopId,
        deviceId,
        payloadJson,
        fingerprint,
        CONTRACT_VERSION,
        SQLITE_SCHEMA_VERSION,
        candidate.status,
        candidate.retryCount,
        candidate.lastHttpStatus,
        candidate.lastError,
        candidate.createdAt,
        nowIso
      );

      if (!checkBill.get(String(b.id))) {
        const billSyncStatus = candidate.status === 'rejected' ? 'rejected' : 'local_pending';
        insertBill.run(
          String(b.id),
          String(b.billNo || b.id),
          candidate.owner.shopId,
          String(b.shopName || ''),
          String(b.date || nowIso.slice(0, 10)),
          String(b.time || ''),
          String(b.customerCode || 'F1').toUpperCase(),
          String(b.customerName || 'Cash'),
          String(b.customerPhone || ''),
          String(b.cashier || candidate.owner.actorUsername),
          Number(b.itemsCount || (Array.isArray(b.items) ? b.items.length : 0)),
          toMilliUnits(b.totalQty || 0),
          String(b.categorySummary || ''),
          toPaise(b.grossAmount || 0),
          toPaise(b.discountAmount || 0),
          toPaise(b.deliveryCharge || 0),
          toPaise(b.miscAmount || 0),
          Number(b.cardSurchargePercent || 0),
          toPaise(b.cardSurchargeAmount || 0),
          toPaise(b.taxAmount || 0),
          toPaise(b.cessAmount || 0),
          toPaise(b.pointsRedeemed || 0),
          b.isGstBill === false ? 0 : 1,
          String(b.taxClassification || (b.isGstBill === false ? 'NON_GST' : 'TAXABLE')),
          toPaise(b.costTotal || 0),
          toPaise(b.roundOff || 0),
          toPaise(b.netAmount || 0),
          toPaise(b.paidAmount || 0),
          toPaise(b.pendingAmount || 0),
          String(b.paymentMode || 'CASH'),
          String(b.status || 'Completed'),
          String(b.saleType || 'Retail'),
          billSyncStatus,
          candidate.operationId,
          candidate.owner.actorUsername,
          candidate.owner.actorRole,
          candidate.owner.shopId,
          payloadJson,
          candidate.createdAt,
          nowIso
        );

        if (Array.isArray(b.items)) {
          b.items.forEach((it, idx) => {
            if (!it || typeof it !== 'object') return;
            const masterId = String(it.baseProductId || it.productId || '').trim();
            if (!masterId || !checkProduct.get(masterId)) return;
            const qtyMilli = Math.max(1, toMilliUnits(it.qty || 1));
            const baseMilli = Math.max(1, toMilliUnits(it.baseQtyDeducted || it.qty || 1));
            const rate = Number(it.rate || 0);
            const cost = Number(it.cost || 0);
            insertBillItem.run(
              String(b.id),
              idx + 1,
              masterId,
              masterId,
              String(it.variantId || ''),
              String(it.code || ''),
              String(it.name || ''),
              String(it.unit || 'Nos'),
              qtyMilli,
              Number(it.factorToBase || 1),
              baseMilli,
              toPaise(rate),
              rate,
              Number(it.hqBaseRate || 0),
              toPaise(cost),
              cost,
              toPaise(it.total || 0),
              String(it.taxSlabId || ''),
              Number(it.taxPercent || 0),
              Number(it.cgstRate || 0),
              Number(it.sgstRate || 0),
              Number(it.cessRate || 0),
              String(it.taxClassification || ''),
              toPaise(it.cgstAmount || 0),
              toPaise(it.sgstAmount || 0),
              toPaise(it.cessAmount || 0),
              String(it.hsnCode || ''),
              String(it.promoNote || '')
            );
          });
        }
      }

      if (candidate.kind === 'rejected_bill') {
        migratedRejectedBills += 1;
      } else {
        migratedBills += 1;
      }
    }

    for (const candidate of deltaPlan.candidates) {
      if (checkOutbox.get(candidate.operationId) || checkReceipt.get(candidate.operationId)) {
        skippedDuplicates += 1;
        continue;
      }
      const persistedPayload = {
        ...candidate.payload,
        ...(candidate.payloadHash ? { legacyPayloadHash: candidate.payloadHash } : {})
      };
      const fingerprint = computeOperationFingerprint(candidate.opType, persistedPayload);
      insertOutbox.run(
        candidate.operationId,
        candidate.opType,
        candidate.owner.actorUsername,
        candidate.owner.actorRole,
        candidate.owner.shopId,
        deviceId,
        JSON.stringify(persistedPayload),
        fingerprint,
        CONTRACT_VERSION,
        SQLITE_SCHEMA_VERSION,
        candidate.status,
        candidate.retryCount,
        candidate.lastHttpStatus,
        candidate.lastError,
        candidate.createdAt,
        nowIso
      );
      migratedDeltaOps += 1;
    }

    const candidateOpIds = [
      ...billPlan.candidates.map((c) => c.operationId),
      ...deltaPlan.candidates.map((c) => c.operationId)
    ];
    const priorCutover = getBrowserMigrationCutoverStatus(db);
    const mergedIdSet = new Set(priorCutover.migratedOperationIds);
    for (const opId of candidateOpIds) {
      mergedIdSet.add(opId);
    }
    const mergedOperationIds = Array.from(mergedIdSet);
    const cutoverRecord = {
      activeSyncEngine: 'sqlite',
      migratedOperationIds: mergedOperationIds,
      migratedAt: nowIso,
      backupPath,
      backupFile,
      clearBrowserOutboxAllowed: false
    };
    db.prepare(
      `INSERT INTO local_app_settings (setting_key, setting_value_json, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(setting_key) DO UPDATE SET
         setting_value_json = excluded.setting_value_json,
         updated_at = excluded.updated_at`
    ).run(BROWSER_CUTOVER_SETTING_KEY, JSON.stringify(cutoverRecord), nowIso);

    return {
      migratedBills,
      migratedRejectedBills,
      migratedDeltaOps,
      migratedCatalogProducts,
      migratedCatalogCustomers,
      skippedDuplicates,
      candidateOpIds,
      totalMigratedOperationIds: mergedOperationIds.length
    };
  }, 'IMMEDIATE');

  const migratedCount = summary.migratedBills + summary.migratedRejectedBills + summary.migratedDeltaOps;
  return {
    ok: true,
    backupFile,
    backupPath,
    activeSyncEngine: 'sqlite',
    migratedCount,
    migratedBills: summary.migratedBills,
    migratedRejectedBills: summary.migratedRejectedBills,
    migratedDeltaOps: summary.migratedDeltaOps,
    migratedCatalogProducts: summary.migratedCatalogProducts,
    migratedCatalogCustomers: summary.migratedCatalogCustomers,
    skippedDuplicates: summary.skippedDuplicates,
    migratedOperationIds: summary.candidateOpIds,
    totalMigratedOperationIds: summary.totalMigratedOperationIds,
    malformedEntriesCount: billPlan.malformedCount + deltaPlan.malformedCount,
    clearBrowserOutboxAllowed: false,
    requiresVerificationNote: 'Source browser outbox preserved until server receipt/migration verification is confirmed.'
  };
}

module.exports = {
  planBrowserOutboxMigration,
  migrateBrowserOutboxToSqlite
};
