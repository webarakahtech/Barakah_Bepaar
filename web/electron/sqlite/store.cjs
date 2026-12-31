'use strict';

const { getSqliteDatabasePath, openSqliteDatabase } = require('./driver.cjs');
const { runSqliteMigrations, getSqliteSchemaStatus } = require('./migrations.cjs');
const { CONTRACT_VERSION, SQLITE_SCHEMA_VERSION } = require('./schema.cjs');
const {
  VALID_OP_TYPES,
  createTypedError,
  toMilliUnits,
  fromMilliUnits,
  toPaise,
  fromPaise,
  computeOperationFingerprint,
  generateOperationId,
  validateOperationId,
  validateDeviceId,
  getOrCreateDeviceId,
  normalizeAuthScope
} = require('./transactions.cjs');

const VALID_OUTBOX_STATUSES = new Set([
  'pending',
  'syncing',
  'committed',
  'rejected',
  'outcome_unknown'
]);

const OUTBOX_TO_BILL_SYNC_STATUS = Object.freeze({
  pending: 'local_pending',
  syncing: 'syncing',
  committed: 'committed',
  rejected: 'rejected',
  outcome_unknown: 'outcome_unknown'
});

function initializeSqliteStore(dataDir, options = {}) {
  const dbPath = options.dbPath || getSqliteDatabasePath(dataDir);
  const db = openSqliteDatabase(dbPath, options);
  const migrationResult = runSqliteMigrations(db, {
    dataDir,
    syncMetaFn: options.syncMetaFn
  });
  return {
    db,
    dbPath,
    dataDir,
    driverName: db.driverName,
    schemaVersion: migrationResult.schemaVersion,
    appliedMigrations: migrationResult.appliedMigrations,
    close: () => db.close()
  };
}

function mapOutboxRow(row) {
  let payload = {};
  try {
    payload = JSON.parse(row.payload_json || '{}');
  } catch {
    payload = {};
  }
  return {
    localSeq: Number(row.local_seq),
    operationId: row.operation_id,
    opType: row.op_type,
    ownerUsername: row.actor_username,
    ownerLevel: row.actor_role,
    ownerShopId: row.shop_id,
    deviceId: row.device_id,
    payload,
    fingerprint: row.fingerprint_sha256,
    contractVersion: row.contract_version,
    schemaVersion: Number(row.schema_version),
    status: row.status,
    baseRevision: row.base_revision === null || row.base_revision === undefined ? null : Number(row.base_revision),
    serverRevision: row.server_revision === null || row.server_revision === undefined ? null : Number(row.server_revision),
    retryCount: Number(row.retry_count || 0),
    lastHttpStatus: row.last_http_status === null || row.last_http_status === undefined ? null : Number(row.last_http_status),
    lastError: row.last_error || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function upsertCatalogSnapshot(db, snapshot = {}) {
  if (!db) throw createTypedError('ERR_DB_REQUIRED', 'SQLite database handle is required.');
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
    throw createTypedError('ERR_INVALID_SNAPSHOT', 'Catalog snapshot must be an object.');
  }

  return db.runInTransaction(() => {
    const nowIso = new Date().toISOString();
    const storeRev = Number.isFinite(Number(snapshot.storeRevision))
      ? Math.max(0, Math.floor(Number(snapshot.storeRevision)))
      : 0;

    let counts = {
      products: 0,
      variants: 0,
      customers: 0,
      stockBalances: 0,
      taxSlabs: 0,
      baseUnits: 0
    };

    if (Array.isArray(snapshot.taxSlabs)) {
      const stmt = db.prepare(
        `INSERT INTO local_tax_slabs (id, name, cgst, sgst, cess, tax_classification, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           cgst = excluded.cgst,
           sgst = excluded.sgst,
           cess = excluded.cess,
           tax_classification = excluded.tax_classification,
           updated_at = excluded.updated_at`
      );
      for (const s of snapshot.taxSlabs) {
        if (!s || !s.id) continue;
        stmt.run(
          String(s.id).trim(),
          String(s.name || s.id).trim(),
          Number(s.cgst || 0),
          Number(s.sgst || 0),
          Number(s.cess || 0),
          String(s.taxClassification || '').trim(),
          nowIso
        );
        counts.taxSlabs += 1;
      }
    }

    if (Array.isArray(snapshot.baseUnits)) {
      const stmt = db.prepare(
        `INSERT INTO local_base_units (id, code, name, semantic_type, canonical_code, is_default_count, default_content_qty, default_content_unit, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           code = excluded.code,
           name = excluded.name,
           semantic_type = excluded.semantic_type,
           canonical_code = excluded.canonical_code,
           is_default_count = excluded.is_default_count,
           default_content_qty = excluded.default_content_qty,
           default_content_unit = excluded.default_content_unit,
           updated_at = excluded.updated_at`
      );
      for (const u of snapshot.baseUnits) {
        if (!u || !u.id || !u.name) continue;
        stmt.run(
          String(u.id).trim(),
          String(u.code || '').trim(),
          String(u.name).trim(),
          String(u.semanticType || 'count').trim(),
          String(u.canonicalCode || '').trim(),
          u.isDefaultCount ? 1 : 0,
          u.defaultContentQty !== undefined && u.defaultContentQty !== null ? Number(u.defaultContentQty) : null,
          String(u.defaultContentUnit || '').trim(),
          nowIso
        );
        counts.baseUnits += 1;
      }
    }

    if (Array.isArray(snapshot.products)) {
      const prodStmt = db.prepare(
        `INSERT INTO local_products (
          id, code, name, tamil_name, category, unit, base_unit_id, box_size,
          pack_content_qty, pack_content_unit, pack_content_unit_id, uom_config_status, uom_config_note,
          purchase_price_paise, purchase_price_precision,
          mrp_paise, rate_paise, rate_precision,
          wholesale_rate_paise, wholesale_rate_precision,
          branch_rate_paise, branch_rate_precision,
          tax_slab_id, hsn_code, barcode,
          low_stock_threshold_milli, central_stock_milli,
          is_decimal, is_rate_alter, is_weighing_machine,
          shop_rates_json, extra_rates_json, extra_barcodes_json,
          server_revision, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          code = excluded.code,
          name = excluded.name,
          tamil_name = excluded.tamil_name,
          category = excluded.category,
          unit = excluded.unit,
          base_unit_id = excluded.base_unit_id,
          box_size = excluded.box_size,
          pack_content_qty = excluded.pack_content_qty,
          pack_content_unit = excluded.pack_content_unit,
          pack_content_unit_id = excluded.pack_content_unit_id,
          uom_config_status = excluded.uom_config_status,
          uom_config_note = excluded.uom_config_note,
          purchase_price_paise = excluded.purchase_price_paise,
          purchase_price_precision = excluded.purchase_price_precision,
          mrp_paise = excluded.mrp_paise,
          rate_paise = excluded.rate_paise,
          rate_precision = excluded.rate_precision,
          wholesale_rate_paise = excluded.wholesale_rate_paise,
          wholesale_rate_precision = excluded.wholesale_rate_precision,
          branch_rate_paise = excluded.branch_rate_paise,
          branch_rate_precision = excluded.branch_rate_precision,
          tax_slab_id = excluded.tax_slab_id,
          hsn_code = excluded.hsn_code,
          barcode = excluded.barcode,
          low_stock_threshold_milli = excluded.low_stock_threshold_milli,
          central_stock_milli = excluded.central_stock_milli,
          is_decimal = excluded.is_decimal,
          is_rate_alter = excluded.is_rate_alter,
          is_weighing_machine = excluded.is_weighing_machine,
          shop_rates_json = excluded.shop_rates_json,
          extra_rates_json = excluded.extra_rates_json,
          extra_barcodes_json = excluded.extra_barcodes_json,
          server_revision = excluded.server_revision,
          updated_at = excluded.updated_at`
      );

      const varStmt = db.prepare(
        `INSERT INTO local_product_variants (
          id, product_id, code, label, tamil_label, barcode, unit, factor_to_base,
          stock_mode, archived, mrp_paise, rate_paise, rate_precision,
          wholesale_rate_paise, wholesale_rate_precision,
          branch_rate_paise, branch_rate_precision, tax_slab_id, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          product_id = excluded.product_id,
          code = excluded.code,
          label = excluded.label,
          tamil_label = excluded.tamil_label,
          barcode = excluded.barcode,
          unit = excluded.unit,
          factor_to_base = excluded.factor_to_base,
          stock_mode = excluded.stock_mode,
          archived = excluded.archived,
          mrp_paise = excluded.mrp_paise,
          rate_paise = excluded.rate_paise,
          rate_precision = excluded.rate_precision,
          wholesale_rate_paise = excluded.wholesale_rate_paise,
          wholesale_rate_precision = excluded.wholesale_rate_precision,
          branch_rate_paise = excluded.branch_rate_paise,
          branch_rate_precision = excluded.branch_rate_precision,
          tax_slab_id = excluded.tax_slab_id,
          updated_at = excluded.updated_at`
      );

      const balStmt = db.prepare(
        `INSERT INTO local_shop_stock_balances (
          shop_id, product_id, qty, qty_milli, central_stock_milli, server_revision, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(shop_id, product_id) DO UPDATE SET
          qty = excluded.qty,
          qty_milli = excluded.qty_milli,
          central_stock_milli = excluded.central_stock_milli,
          server_revision = excluded.server_revision,
          updated_at = excluded.updated_at`
      );

      for (const p of snapshot.products) {
        if (!p || !p.id) continue;
        const pid = String(p.id).trim();
        const centralMilli = Math.max(0, toMilliUnits(p.centralStock || 0));
        const purchasePrice = Number(p.purchasePrice || 0);
        const rate = Number(p.rate || 0);
        const wholesaleRate = Number(p.wholesaleRate || 0);
        const branchRate = Number(p.branchRate || 0);

        prodStmt.run(
          pid,
          String(p.code || pid).trim(),
          String(p.name || '').trim(),
          String(p.tamilName || '').trim(),
          String(p.category || '').trim(),
          String(p.unit || 'Nos').trim(),
          String(p.baseUnitId || '').trim(),
          Math.max(1, Number(p.boxSize || 1)),
          p.packContentQty !== undefined && p.packContentQty !== null ? Number(p.packContentQty) : null,
          String(p.packContentUnit || '').trim(),
          String(p.packContentUnitId || '').trim(),
          String(p.uomConfigStatus || 'resolved').trim(),
          String(p.uomConfigNote || '').trim(),
          toPaise(purchasePrice),
          purchasePrice,
          toPaise(p.mrp || 0),
          toPaise(rate),
          rate,
          toPaise(wholesaleRate),
          wholesaleRate,
          toPaise(branchRate),
          branchRate,
          String(p.taxSlabId || '').trim(),
          String(p.hsnCode || '').trim(),
          String(p.barcode || '').trim(),
          Math.max(0, toMilliUnits(p.lowStockThreshold || 0)),
          centralMilli,
          p.isDecimal ? 1 : 0,
          p.isRateAlter ? 1 : 0,
          p.isWeighingMachine ? 1 : 0,
          JSON.stringify(p.shopRates && typeof p.shopRates === 'object' ? p.shopRates : {}),
          JSON.stringify(Array.isArray(p.extraRates) ? p.extraRates : []),
          JSON.stringify(Array.isArray(p.extraBarcodes) ? p.extraBarcodes : []),
          storeRev,
          nowIso
        );
        counts.products += 1;

        if (Array.isArray(p.variants)) {
          for (const v of p.variants) {
            if (!v || !v.id) continue;
            const vRate = Number(v.rate || 0);
            const vWhole = Number(v.wholesaleRate || 0);
            const vBranch = Number(v.branchRate || 0);
            varStmt.run(
              String(v.id).trim(),
              pid,
              String(v.code || '').trim(),
              String(v.label || '').trim(),
              String(v.tamilLabel || '').trim(),
              String(v.barcode || '').trim(),
              String(v.unit || p.unit || 'Nos').trim(),
              Math.max(0.000001, Number(v.factorToBase || 1)),
              v.stockMode === 'independent' ? 'independent' : 'master',
              v.archived ? 1 : 0,
              toPaise(v.mrp || 0),
              toPaise(vRate),
              vRate,
              toPaise(vWhole),
              vWhole,
              toPaise(vBranch),
              vBranch,
              String(v.taxSlabId || '').trim(),
              nowIso
            );
            counts.variants += 1;
          }
        }

        if (p.shopStocks && typeof p.shopStocks === 'object') {
          for (const [shopId, qtyVal] of Object.entries(p.shopStocks)) {
            const cleanShopId = String(shopId || '').trim();
            if (!cleanShopId) continue;
            const qtyMilli = Math.max(0, toMilliUnits(qtyVal || 0));
            balStmt.run(
              cleanShopId,
              pid,
              fromMilliUnits(qtyMilli),
              qtyMilli,
              centralMilli,
              storeRev,
              nowIso
            );
            counts.stockBalances += 1;
          }
        }
      }
    }

    if (Array.isArray(snapshot.shopStocks)) {
      const balStmt = db.prepare(
        `INSERT INTO local_shop_stock_balances (
          shop_id, product_id, qty, qty_milli, central_stock_milli, server_revision, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(shop_id, product_id) DO UPDATE SET
          qty = excluded.qty,
          qty_milli = excluded.qty_milli,
          central_stock_milli = excluded.central_stock_milli,
          server_revision = excluded.server_revision,
          updated_at = excluded.updated_at`
      );
      for (const row of snapshot.shopStocks) {
        if (!row || !row.shopId || !row.productId) continue;
        const qtyMilli = row.qtyMilli !== undefined
          ? Math.max(0, Math.round(Number(row.qtyMilli)))
          : Math.max(0, toMilliUnits(row.qty || 0));
        const centralMilli = row.centralStockMilli !== undefined
          ? Math.max(0, Math.round(Number(row.centralStockMilli)))
          : Math.max(0, toMilliUnits(row.centralStock || 0));
        balStmt.run(
          String(row.shopId).trim(),
          String(row.productId).trim(),
          fromMilliUnits(qtyMilli),
          qtyMilli,
          centralMilli,
          Number.isFinite(Number(row.serverRevision)) ? Math.floor(Number(row.serverRevision)) : storeRev,
          nowIso
        );
        counts.stockBalances += 1;
      }
    }

    if (Array.isArray(snapshot.customers)) {
      const custStmt = db.prepare(
        `INSERT INTO local_customers (
          code, name, tamil_name, phone1, phone2,
          balance_paise, points_centi, credit_limit_paise,
          customer_type, total_orders, total_spent_paise,
          server_revision, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(code) DO UPDATE SET
          name = excluded.name,
          tamil_name = excluded.tamil_name,
          phone1 = excluded.phone1,
          phone2 = excluded.phone2,
          balance_paise = excluded.balance_paise,
          points_centi = excluded.points_centi,
          credit_limit_paise = excluded.credit_limit_paise,
          customer_type = excluded.customer_type,
          total_orders = excluded.total_orders,
          total_spent_paise = excluded.total_spent_paise,
          server_revision = excluded.server_revision,
          updated_at = excluded.updated_at`
      );
      for (const c of snapshot.customers) {
        if (!c || !c.code) continue;
        custStmt.run(
          String(c.code).trim().toUpperCase(),
          String(c.name || '').trim(),
          String(c.tamilName || '').trim(),
          String(c.phone1 || '').trim(),
          String(c.phone2 || '').trim(),
          toPaise(c.balance || 0),
          Math.round(Number(c.points || 0) * 100),
          toPaise(c.creditLimit || 0),
          String(c.customerType || 'Retail').trim(),
          Math.max(0, Math.floor(Number(c.totalOrders || 0))),
          toPaise(c.totalSpent || 0),
          storeRev,
          nowIso
        );
        counts.customers += 1;
      }
    }

    if (Array.isArray(snapshot.shifts)) {
      const shStmt = db.prepare(
        `INSERT INTO local_shifts (id, name, shop_id, start_time, end_time, grace_minutes, half_day_minutes, overtime_multiplier, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           shop_id = excluded.shop_id,
           start_time = excluded.start_time,
           end_time = excluded.end_time,
           grace_minutes = excluded.grace_minutes,
           half_day_minutes = excluded.half_day_minutes,
           overtime_multiplier = excluded.overtime_multiplier,
           updated_at = excluded.updated_at`
      );
      for (const sh of snapshot.shifts) {
        if (!sh || !sh.id || !sh.name) continue;
        shStmt.run(
          String(sh.id).trim(),
          String(sh.name).trim(),
          String(sh.shopId || '').trim(),
          String(sh.startTime || '09:00').trim(),
          String(sh.endTime || '21:00').trim(),
          Math.max(0, Math.floor(Number(sh.graceMinutes ?? 15))),
          Math.max(0, Math.floor(Number(sh.halfDayMinutes ?? 240))),
          Number(sh.overtimeMultiplier ?? 1.5),
          nowIso
        );
      }
    }

    if (Array.isArray(snapshot.expenses)) {
      const exStmt = db.prepare(
        `INSERT INTO local_expenses (
           id, date, title, shop_id, category, amount_paise, status,
           source_module, source_ref_id, operation_id, payment_mode, notes,
           created_by, updated_by, reversal_reason, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           date = excluded.date,
           title = excluded.title,
           shop_id = excluded.shop_id,
           category = excluded.category,
           amount_paise = excluded.amount_paise,
           status = excluded.status,
           source_module = excluded.source_module,
           source_ref_id = excluded.source_ref_id,
           operation_id = excluded.operation_id,
           payment_mode = excluded.payment_mode,
           notes = excluded.notes,
           updated_by = excluded.updated_by,
           reversal_reason = excluded.reversal_reason,
           updated_at = excluded.updated_at`
      );
      for (const ex of snapshot.expenses) {
        if (!ex || !ex.id) continue;
        exStmt.run(
          String(ex.id).trim(),
          String(ex.date || '').trim(),
          String(ex.title || '').trim(),
          String(ex.shopId || '').trim(),
          String(ex.category || 'Misc').trim(),
          toPaise(ex.amount || 0),
          String(ex.status || 'Recognized').trim(),
          String(ex.sourceModule || 'MANUAL').trim(),
          String(ex.sourceRefId || '').trim(),
          String(ex.operationId || '').trim(),
          String(ex.paymentMode || 'CASH').trim(),
          String(ex.notes || '').trim(),
          String(ex.createdBy || '').trim(),
          String(ex.updatedBy || '').trim(),
          String(ex.reversalReason || '').trim(),
          String(ex.updatedAt || nowIso).trim()
        );
      }
    }

    if (Array.isArray(snapshot.staffAdvances)) {
      const advStmt = db.prepare(
        `INSERT INTO local_staff_advances (
           id, staff_id, staff_name, shop_id, date, amount_paise, method, note, expense_id, expense_posted, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           staff_id = excluded.staff_id,
           staff_name = excluded.staff_name,
           shop_id = excluded.shop_id,
           date = excluded.date,
           amount_paise = excluded.amount_paise,
           method = excluded.method,
           note = excluded.note,
           expense_id = excluded.expense_id,
           expense_posted = excluded.expense_posted,
           updated_at = excluded.updated_at`
      );
      for (const a of snapshot.staffAdvances) {
        if (!a || !a.id) continue;
        advStmt.run(
          String(a.id).trim(),
          String(a.staffId || '').trim(),
          String(a.staffName || '').trim(),
          String(a.shopId || '').trim(),
          String(a.date || '').trim(),
          toPaise(a.amount || 0),
          String(a.method || 'CASH').trim(),
          String(a.note || '').trim(),
          String(a.expenseId || '').trim(),
          a.expensePosted ? 1 : 0,
          nowIso
        );
      }
    }

    if (Array.isArray(snapshot.shopRentConfigs)) {
      const rcStmt = db.prepare(
        `INSERT INTO local_shop_rent_configs (
           id, shop_id, landlord_name, landlord_phone, monthly_rent_paise, due_day,
           security_deposit_paise, agreement_start_date, notes, status, updated_by, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(shop_id) DO UPDATE SET
           id = excluded.id,
           landlord_name = excluded.landlord_name,
           landlord_phone = excluded.landlord_phone,
           monthly_rent_paise = excluded.monthly_rent_paise,
           due_day = excluded.due_day,
           security_deposit_paise = excluded.security_deposit_paise,
           agreement_start_date = excluded.agreement_start_date,
           notes = excluded.notes,
           status = excluded.status,
           updated_by = excluded.updated_by,
           updated_at = excluded.updated_at`
      );
      for (const rc of snapshot.shopRentConfigs) {
        if (!rc || !rc.shopId) continue;
        rcStmt.run(
          String(rc.id || `rent-cfg-${rc.shopId}`).trim(),
          String(rc.shopId).trim(),
          String(rc.landlordName || '').trim(),
          String(rc.landlordPhone || '').trim(),
          toPaise(rc.monthlyRent || 0),
          Math.max(1, Math.min(28, Math.floor(Number(rc.dueDay || 5)))),
          toPaise(rc.securityDeposit || 0),
          String(rc.agreementStartDate || '').trim(),
          String(rc.notes || '').trim(),
          String(rc.status || 'Active').trim(),
          String(rc.updatedBy || '').trim(),
          String(rc.updatedAt || nowIso).trim()
        );
      }
    }

    if (Array.isArray(snapshot.shopRentPayments)) {
      const rpStmt = db.prepare(
        `INSERT INTO local_shop_rent_payments (
           id, shop_id, rent_config_id, billing_month, due_date, due_amount_paise,
           paid_amount_paise, paid_date, payment_method, reference_no, status,
           approved_by, expense_id, operation_id, notes, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           due_amount_paise = excluded.due_amount_paise,
           paid_amount_paise = excluded.paid_amount_paise,
           paid_date = excluded.paid_date,
           payment_method = excluded.payment_method,
           reference_no = excluded.reference_no,
           status = excluded.status,
           approved_by = excluded.approved_by,
           expense_id = excluded.expense_id,
           notes = excluded.notes`
      );
      for (const rp of snapshot.shopRentPayments) {
        if (!rp || !rp.id || !rp.shopId || !rp.billingMonth) continue;
        rpStmt.run(
          String(rp.id).trim(),
          String(rp.shopId).trim(),
          String(rp.rentConfigId || '').trim(),
          String(rp.billingMonth).trim(),
          String(rp.dueDate || '').trim(),
          toPaise(rp.dueAmount || 0),
          toPaise(rp.paidAmount || 0),
          String(rp.paidDate || '').trim(),
          String(rp.paymentMethod || 'BANK').trim(),
          String(rp.referenceNo || '').trim(),
          String(rp.status || 'Paid').trim(),
          String(rp.approvedBy || '').trim(),
          String(rp.expenseId || '').trim(),
          String(rp.operationId || '').trim(),
          String(rp.notes || '').trim(),
          String(rp.createdAt || nowIso).trim()
        );
      }
    }

    if (Array.isArray(snapshot.ebConfigs)) {
      const ebStmt = db.prepare(
        `INSERT INTO local_shop_eb_configs (
           id, shop_id, tariff_name, meter_number, tariff_type, flat_rate_per_unit,
           slabs_json, fixed_monthly_charge_paise, duty_percent, additional_surcharge_paise, updated_by, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(shop_id) DO UPDATE SET
           id = excluded.id,
           tariff_name = excluded.tariff_name,
           meter_number = excluded.meter_number,
           tariff_type = excluded.tariff_type,
           flat_rate_per_unit = excluded.flat_rate_per_unit,
           slabs_json = excluded.slabs_json,
           fixed_monthly_charge_paise = excluded.fixed_monthly_charge_paise,
           duty_percent = excluded.duty_percent,
           additional_surcharge_paise = excluded.additional_surcharge_paise,
           updated_by = excluded.updated_by,
           updated_at = excluded.updated_at`
      );
      for (const ec of snapshot.ebConfigs) {
        if (!ec || !ec.id || !ec.shopId) continue;
        ebStmt.run(
          String(ec.id).trim(),
          String(ec.shopId).trim(),
          String(ec.tariffName || '').trim(),
          String(ec.meterNumber || '').trim(),
          String(ec.tariffType || 'Slab').trim(),
          Number(ec.flatRatePerUnit || 0),
          JSON.stringify(Array.isArray(ec.slabs) ? ec.slabs : []),
          toPaise(ec.fixedMonthlyCharge || 0),
          Number(ec.dutyPercent || 0),
          toPaise(ec.additionalSurcharge || 0),
          String(ec.updatedBy || '').trim(),
          String(ec.updatedAt || nowIso).trim()
        );
      }
    }

    if (Array.isArray(snapshot.ebBills)) {
      const ebbStmt = db.prepare(
        `INSERT INTO local_shop_eb_bills (
           id, shop_id, config_id, billing_month, bill_number, reading_date, due_date,
           previous_reading, current_reading, units_consumed, energy_charges_paise,
           fixed_charges_paise, duty_amount_paise, additional_surcharge_paise, total_bill_amount_paise,
           slab_breakdown_json, payment_status, paid_date, payment_method, paid_amount_paise,
           expense_id, approved_by, operation_id, notes, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           units_consumed = excluded.units_consumed,
           energy_charges_paise = excluded.energy_charges_paise,
           fixed_charges_paise = excluded.fixed_charges_paise,
           duty_amount_paise = excluded.duty_amount_paise,
           additional_surcharge_paise = excluded.additional_surcharge_paise,
           total_bill_amount_paise = excluded.total_bill_amount_paise,
           slab_breakdown_json = excluded.slab_breakdown_json,
           payment_status = excluded.payment_status,
           paid_date = excluded.paid_date,
           payment_method = excluded.payment_method,
           paid_amount_paise = excluded.paid_amount_paise,
           expense_id = excluded.expense_id,
           approved_by = excluded.approved_by,
           notes = excluded.notes`
      );
      for (const eb of snapshot.ebBills) {
        if (!eb || !eb.id || !eb.shopId) continue;
        ebbStmt.run(
          String(eb.id).trim(),
          String(eb.shopId).trim(),
          String(eb.configId || '').trim(),
          String(eb.billingMonth || '').trim(),
          String(eb.billNumber || '').trim(),
          String(eb.readingDate || eb.billDate || '').trim(),
          String(eb.dueDate || '').trim(),
          Number(eb.previousReading || 0),
          Number(eb.currentReading || 0),
          Number(eb.unitsConsumed || 0),
          toPaise(eb.energyCharges || 0),
          toPaise(eb.fixedCharges || 0),
          toPaise(eb.dutyAmount || 0),
          toPaise(eb.additionalSurcharge || 0),
          toPaise(eb.totalBillAmount ?? eb.totalAmount ?? 0),
          JSON.stringify(Array.isArray(eb.slabBreakdown) ? eb.slabBreakdown : []),
          String(eb.paymentStatus || eb.status || 'Pending').trim(),
          String(eb.paidDate || '').trim(),
          String(eb.paymentMethod || 'CASH').trim(),
          toPaise(eb.paidAmount || 0),
          String(eb.expenseId || '').trim(),
          String(eb.approvedBy || '').trim(),
          String(eb.operationId || '').trim(),
          String(eb.notes || '').trim(),
          String(eb.createdAt || nowIso).trim()
        );
      }
    }

    if (Array.isArray(snapshot.staffAllocations)) {
      const alStmt = db.prepare(
        `INSERT INTO local_staff_allocations (
           id, staff_id, staff_name, shop_id, shift_id, shift_name, allocation_type,
           effective_from, effective_to, weekdays_json, role_at_shop, status,
           notes, created_by, updated_at, operation_id
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           shop_id = excluded.shop_id,
           shift_id = excluded.shift_id,
           shift_name = excluded.shift_name,
           allocation_type = excluded.allocation_type,
           effective_from = excluded.effective_from,
           effective_to = excluded.effective_to,
           weekdays_json = excluded.weekdays_json,
           role_at_shop = excluded.role_at_shop,
           status = excluded.status,
           notes = excluded.notes,
           updated_at = excluded.updated_at`
      );
      for (const sa of snapshot.staffAllocations) {
        if (!sa || !sa.id || !sa.staffId) continue;
        alStmt.run(
          String(sa.id).trim(),
          String(sa.staffId).trim(),
          String(sa.staffName || '').trim(),
          String(sa.shopId || '').trim(),
          String(sa.shiftId || '').trim(),
          String(sa.shiftName || '').trim(),
          String(sa.allocationType || 'Permanent').trim(),
          String(sa.effectiveFrom || '').trim(),
          String(sa.effectiveTo || '').trim(),
          JSON.stringify(Array.isArray(sa.weekdays) ? sa.weekdays : []),
          String(sa.roleAtShop || '').trim(),
          String(sa.status || 'Active').trim(),
          String(sa.notes || '').trim(),
          String(sa.createdBy || '').trim(),
          String(sa.updatedAt || nowIso).trim(),
          String(sa.operationId || '').trim()
        );
      }
    }

    if (Array.isArray(snapshot.staffSalarySettlements)) {
      const ssStmt = db.prepare(
        `INSERT INTO local_staff_salary_settlements (
           id, staff_id, staff_name, shop_id, billing_month, days_present, overtime_minutes,
           gross_earned_paise, advances_deducted_paise, advances_already_expensed_paise,
           net_payable_paid_paise, expense_posted_amount_paise, payment_method, paid_date,
           approved_by, expense_id, operation_id, notes, status, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           gross_earned_paise = excluded.gross_earned_paise,
           advances_deducted_paise = excluded.advances_deducted_paise,
           advances_already_expensed_paise = excluded.advances_already_expensed_paise,
           net_payable_paid_paise = excluded.net_payable_paid_paise,
           expense_posted_amount_paise = excluded.expense_posted_amount_paise,
           paid_date = excluded.paid_date,
           payment_method = excluded.payment_method,
           expense_id = excluded.expense_id,
           approved_by = excluded.approved_by,
           status = excluded.status,
           notes = excluded.notes`
      );
      for (const ss of snapshot.staffSalarySettlements) {
        if (!ss || !ss.id || !ss.staffId) continue;
        ssStmt.run(
          String(ss.id).trim(),
          String(ss.staffId).trim(),
          String(ss.staffName || '').trim(),
          String(ss.shopId || '').trim(),
          String(ss.billingMonth || '').trim(),
          Number(ss.daysPresent || 0),
          Math.max(0, Math.floor(Number(ss.overtimeMinutes || 0))),
          toPaise(ss.grossEarned || 0),
          toPaise(ss.advancesDeducted || 0),
          toPaise(ss.advancesAlreadyExpensed || 0),
          toPaise(ss.netPayablePaid || 0),
          toPaise(ss.expensePostedAmount || 0),
          String(ss.paymentMethod || 'BANK').trim(),
          String(ss.paidDate || '').trim(),
          String(ss.approvedBy || '').trim(),
          String(ss.expenseId || '').trim(),
          String(ss.operationId || '').trim(),
          String(ss.notes || '').trim(),
          String(ss.status || 'Settled').trim(),
          String(ss.createdAt || nowIso).trim()
        );
      }
    }

    const settingStmt = db.prepare(
      `INSERT INTO local_app_settings (setting_key, setting_value_json, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(setting_key) DO UPDATE SET
         setting_value_json = excluded.setting_value_json,
         updated_at = excluded.updated_at`
    );

    if (snapshot.storeRevision !== undefined && snapshot.storeRevision !== null) {
      settingStmt.run('store_revision', JSON.stringify(storeRev), nowIso);
    }
    if (snapshot.posFinancialConfig && typeof snapshot.posFinancialConfig === 'object') {
      settingStmt.run('pos_financial_config', JSON.stringify(snapshot.posFinancialConfig), nowIso);
    }
    if (snapshot.company && typeof snapshot.company === 'object') {
      settingStmt.run('company', JSON.stringify(snapshot.company), nowIso);
    }

    return { ok: true, storeRevision: storeRev, counts };
  }, 'IMMEDIATE');
}

function listOutboxForActor(db, authScope, options = {}) {
  if (!db) throw createTypedError('ERR_DB_REQUIRED', 'SQLite database handle is required.');
  const scope = normalizeAuthScope(authScope);

  const clauses = [];
  const params = [];

  if (scope.role === 'User') {
    if (options.shopId && String(options.shopId).trim() !== scope.shopId) {
      throw createTypedError(
        'ERR_OUTBOX_SCOPE_FORBIDDEN',
        `User '${scope.username}' in '${scope.shopId}' cannot access outbox for '${options.shopId}'.`
      );
    }
    clauses.push('actor_username = ?');
    params.push(scope.username);
    clauses.push('shop_id = ?');
    params.push(scope.shopId);
  } else {
    if (options.shopId) {
      clauses.push('shop_id = ?');
      params.push(String(options.shopId).trim());
    }
    if (options.actorUsername) {
      clauses.push('actor_username = ?');
      params.push(String(options.actorUsername).trim().toUpperCase());
    }
  }

  if (options.status) {
    const st = String(options.status).trim();
    if (!VALID_OUTBOX_STATUSES.has(st)) {
      throw createTypedError('ERR_INVALID_OUTBOX_STATUS', `Invalid outbox status filter: ${st}`);
    }
    clauses.push('status = ?');
    params.push(st);
  } else if (!options.includeCommitted) {
    clauses.push("status != 'committed'");
  }

  if (options.opType) {
    clauses.push('op_type = ?');
    params.push(String(options.opType).trim());
  }

  const limit = Number.isFinite(Number(options.limit))
    ? Math.max(1, Math.min(1000, Math.floor(Number(options.limit))))
    : 500;

  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const sql = `SELECT * FROM local_outbox ${whereSql} ORDER BY local_seq ASC LIMIT ?`;
  params.push(limit);

  return db.prepare(sql).all(...params).map(mapOutboxRow);
}

function transitionOutboxStatus(db, authScope, rawOperationId, nextStatus, meta = {}) {
  if (!db) throw createTypedError('ERR_DB_REQUIRED', 'SQLite database handle is required.');
  const scope = normalizeAuthScope(authScope);
  const operationId = validateOperationId(rawOperationId);

  if (!VALID_OUTBOX_STATUSES.has(nextStatus)) {
    throw createTypedError('ERR_INVALID_OUTBOX_STATUS', `Unsupported outbox status: ${nextStatus}`);
  }

  const result = db.runInTransaction(() => {
    const existing = db
      .prepare('SELECT * FROM local_outbox WHERE operation_id = ? LIMIT 1')
      .get(operationId);

    if (!existing) {
      throw createTypedError('ERR_OPERATION_NOT_FOUND', `Outbox operation '${operationId}' not found.`);
    }

    if (
      scope.role === 'User' &&
      (existing.actor_username !== scope.username || existing.shop_id !== scope.shopId)
    ) {
      throw createTypedError(
        'ERR_OUTBOX_SCOPE_FORBIDDEN',
        `User '${scope.username}' (${scope.shopId}) cannot modify operation '${operationId}' owned by '${existing.actor_username}' (${existing.shop_id}).`
      );
    }

    const current = existing.status;
    let allowed = false;
    if (current === 'pending') {
      allowed = nextStatus === 'syncing' || nextStatus === 'rejected';
    } else if (current === 'syncing') {
      allowed = ['committed', 'rejected', 'pending', 'outcome_unknown'].includes(nextStatus);
    } else if (current === 'outcome_unknown') {
      if (nextStatus === 'committed') {
        allowed = true;
      } else if (nextStatus === 'pending') {
        allowed = Boolean(meta.verifiedNotCommitted === true);
      }
    } else if (current === 'rejected') {
      allowed = nextStatus === 'pending' && Boolean(meta.explicitAuthorizedResolution === true);
    } else if (current === 'committed') {
      allowed = false;
    }

    if (!allowed) {
      throw createTypedError(
        'ERR_INVALID_OUTBOX_TRANSITION',
        `Outbox transition '${current}' -> '${nextStatus}' is not permitted by contract.`
      );
    }

    const nowIso = new Date().toISOString();
    const retryCount = meta.incrementRetry
      ? Number(existing.retry_count || 0) + 1
      : (Number.isFinite(Number(meta.retryCount)) ? Math.max(0, Math.floor(Number(meta.retryCount))) : Number(existing.retry_count || 0));

    const lastHttpStatus = meta.lastHttpStatus !== undefined
      ? (meta.lastHttpStatus === null ? null : Math.floor(Number(meta.lastHttpStatus)))
      : existing.last_http_status;

    const lastError = meta.lastError !== undefined
      ? (meta.lastError === null ? null : String(meta.lastError).slice(0, 1000))
      : (nextStatus === 'committed' ? null : existing.last_error);

    const serverRevision = meta.serverRevision !== undefined && meta.serverRevision !== null
      ? Math.floor(Number(meta.serverRevision))
      : existing.server_revision;

    db.prepare(
      `UPDATE local_outbox
       SET status = ?, retry_count = ?, last_http_status = ?, last_error = ?, server_revision = ?, updated_at = ?
       WHERE operation_id = ?`
    ).run(nextStatus, retryCount, lastHttpStatus, lastError, serverRevision, nowIso, operationId);

    if (existing.op_type === 'pos_bill') {
      const billSyncStatus = OUTBOX_TO_BILL_SYNC_STATUS[nextStatus] || 'local_pending';
      db.prepare(
        `UPDATE local_bills SET sync_status = ?, updated_at = ? WHERE operation_id = ?`
      ).run(billSyncStatus, nowIso, operationId);
    }

    const updated = db.prepare('SELECT * FROM local_outbox WHERE operation_id = ? LIMIT 1').get(operationId);
    return mapOutboxRow(updated);
  }, 'IMMEDIATE');
  if (typeof db._onCommitWatermark === 'function') {
    db._onCommitWatermark();
  }
  return result;
}

function recordServerReceipt(db, authScope, receipt) {
  if (!db) throw createTypedError('ERR_DB_REQUIRED', 'SQLite database handle is required.');
  const scope = normalizeAuthScope(authScope);
  if (!receipt || typeof receipt !== 'object') {
    throw createTypedError('ERR_INVALID_RECEIPT', 'Server receipt must be an object.');
  }
  const operationId = validateOperationId(receipt.operationId);

  const result = db.runInTransaction(() => {
    const outboxRow = db
      .prepare('SELECT * FROM local_outbox WHERE operation_id = ? LIMIT 1')
      .get(operationId);

    if (outboxRow) {
      if (
        scope.role === 'User' &&
        (outboxRow.actor_username !== scope.username || outboxRow.shop_id !== scope.shopId)
      ) {
        throw createTypedError(
          'ERR_OUTBOX_SCOPE_FORBIDDEN',
          `User '${scope.username}' (${scope.shopId}) cannot record receipt for '${operationId}'.`
        );
      }
      if (receipt.fingerprint && receipt.fingerprint !== outboxRow.fingerprint_sha256) {
        throw createTypedError(
          'ERR_FINGERPRINT_MISMATCH',
          `Receipt fingerprint mismatch for operation '${operationId}'.`
        );
      }
    }

    const nowIso = new Date().toISOString();
    const serverRevision = Math.max(0, Math.floor(Number(receipt.storeRevision ?? receipt.serverRevision ?? 0)));
    const opType = String(receipt.operationType || receipt.opType || outboxRow?.op_type || 'pos_bill');
    const entityId = String(receipt.entityId || receipt.billId || '');
    const committedAt = String(receipt.committedAt || nowIso);
    const actorUsername = outboxRow ? outboxRow.actor_username : scope.username;
    const shopId = outboxRow ? outboxRow.shop_id : scope.shopId;
    const fingerprint = String(receipt.fingerprint || outboxRow?.fingerprint_sha256 || '');

    db.prepare(
      `INSERT INTO local_sync_receipts (
        operation_id, op_type, actor_username, shop_id, fingerprint_sha256,
        entity_id, server_revision, result_json, committed_at, recorded_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(operation_id) DO UPDATE SET
        server_revision = MAX(local_sync_receipts.server_revision, excluded.server_revision),
        result_json = excluded.result_json,
        committed_at = excluded.committed_at,
        recorded_at = excluded.recorded_at`
    ).run(
      operationId,
      opType,
      actorUsername,
      shopId,
      fingerprint,
      entityId,
      serverRevision,
      JSON.stringify(receipt.result && typeof receipt.result === 'object' ? receipt.result : {}),
      committedAt,
      nowIso
    );

    if (outboxRow && outboxRow.status !== 'committed') {
      db.prepare(
        `UPDATE local_outbox
         SET status = 'committed', server_revision = ?, last_error = NULL, updated_at = ?
         WHERE operation_id = ?`
      ).run(serverRevision, nowIso, operationId);

      if (outboxRow.op_type === 'pos_bill') {
        db.prepare(
          `UPDATE local_bills SET sync_status = 'committed', updated_at = ? WHERE operation_id = ?`
        ).run(nowIso, operationId);
      }

      db.prepare(
        `INSERT INTO local_sync_checkpoints (
          device_id, shop_id, actor_username, last_local_seq, last_acked_revision,
          last_pulled_revision, last_synced_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 0, ?, ?)
        ON CONFLICT(device_id, shop_id, actor_username) DO UPDATE SET
          last_local_seq = MAX(local_sync_checkpoints.last_local_seq, excluded.last_local_seq),
          last_acked_revision = MAX(local_sync_checkpoints.last_acked_revision, excluded.last_acked_revision),
          last_synced_at = excluded.last_synced_at,
          updated_at = excluded.updated_at`
      ).run(
        outboxRow.device_id,
        outboxRow.shop_id,
        outboxRow.actor_username,
        Number(outboxRow.local_seq),
        serverRevision,
        committedAt,
        nowIso
      );
    }

    return {
      ok: true,
      operationId,
      serverRevision,
      committedAt
    };
  }, 'IMMEDIATE');
  if (typeof db._onCommitWatermark === 'function') {
    db._onCommitWatermark();
  }
  return result;
}

function updateSyncCheckpoint(db, authScope, checkpoint) {
  if (!db) throw createTypedError('ERR_DB_REQUIRED', 'SQLite database handle is required.');
  const scope = normalizeAuthScope(authScope);
  if (!checkpoint || typeof checkpoint !== 'object') {
    throw createTypedError('ERR_INVALID_CHECKPOINT', 'Checkpoint payload must be an object.');
  }

  const targetShopId = checkpoint.shopId ? String(checkpoint.shopId).trim() : scope.shopId;
  const targetActor = checkpoint.actorUsername
    ? String(checkpoint.actorUsername).trim().toUpperCase()
    : scope.username;

  if (scope.role === 'User' && (targetShopId !== scope.shopId || targetActor !== scope.username)) {
    throw createTypedError(
      'ERR_OUTBOX_SCOPE_FORBIDDEN',
      `User '${scope.username}' (${scope.shopId}) cannot update checkpoint for '${targetActor}' (${targetShopId}).`
    );
  }

  const deviceId = validateDeviceId(checkpoint.deviceId || scope.deviceId || 'default-device');
  const lastLocalSeq = Math.max(0, Math.floor(Number(checkpoint.lastLocalSeq || 0)));
  const lastAckedRev = Math.max(0, Math.floor(Number(checkpoint.lastAckedRevision || 0)));
  const lastPulledRev = Math.max(0, Math.floor(Number(checkpoint.lastPulledRevision || 0)));
  const nowIso = new Date().toISOString();
  const lastSyncedAt = checkpoint.lastSyncedAt ? String(checkpoint.lastSyncedAt) : nowIso;

  return db.runInTransaction(() => {
    db.prepare(
      `INSERT INTO local_sync_checkpoints (
        device_id, shop_id, actor_username, last_local_seq,
        last_acked_revision, last_pulled_revision, last_synced_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(device_id, shop_id, actor_username) DO UPDATE SET
        last_local_seq = MAX(local_sync_checkpoints.last_local_seq, excluded.last_local_seq),
        last_acked_revision = MAX(local_sync_checkpoints.last_acked_revision, excluded.last_acked_revision),
        last_pulled_revision = MAX(local_sync_checkpoints.last_pulled_revision, excluded.last_pulled_revision),
        last_synced_at = excluded.last_synced_at,
        updated_at = excluded.updated_at`
    ).run(
      deviceId,
      targetShopId,
      targetActor,
      lastLocalSeq,
      lastAckedRev,
      lastPulledRev,
      lastSyncedAt,
      nowIso
    );

    const row = db
      .prepare(
        `SELECT * FROM local_sync_checkpoints
         WHERE device_id = ? AND shop_id = ? AND actor_username = ? LIMIT 1`
      )
      .get(deviceId, targetShopId, targetActor);
    return {
      deviceId: row.device_id,
      shopId: row.shop_id,
      actorUsername: row.actor_username,
      lastLocalSeq: Number(row.last_local_seq),
      lastAckedRevision: Number(row.last_acked_revision),
      lastPulledRevision: Number(row.last_pulled_revision),
      lastSyncedAt: row.last_synced_at,
      updatedAt: row.updated_at
    };
  }, 'IMMEDIATE');
}

function getSyncCheckpointsForActor(db, authScope, options = {}) {
  if (!db) throw createTypedError('ERR_DB_REQUIRED', 'SQLite database handle is required.');
  const scope = normalizeAuthScope(authScope);

  const clauses = [];
  const params = [];

  if (scope.role === 'User') {
    if (options.shopId && String(options.shopId).trim() !== scope.shopId) {
      throw createTypedError(
        'ERR_OUTBOX_SCOPE_FORBIDDEN',
        `User '${scope.username}' (${scope.shopId}) cannot read checkpoints for '${options.shopId}'.`
      );
    }
    clauses.push('actor_username = ?');
    params.push(scope.username);
    clauses.push('shop_id = ?');
    params.push(scope.shopId);
  } else if (options.shopId) {
    clauses.push('shop_id = ?');
    params.push(String(options.shopId).trim());
  }

  if (options.deviceId) {
    clauses.push('device_id = ?');
    params.push(validateDeviceId(options.deviceId));
  }

  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  return db
    .prepare(`SELECT * FROM local_sync_checkpoints ${whereSql} ORDER BY updated_at DESC`)
    .all(...params)
    .map((row) => ({
      deviceId: row.device_id,
      shopId: row.shop_id,
      actorUsername: row.actor_username,
      lastLocalSeq: Number(row.last_local_seq),
      lastAckedRevision: Number(row.last_acked_revision),
      lastPulledRevision: Number(row.last_pulled_revision),
      lastSyncedAt: row.last_synced_at,
      updatedAt: row.updated_at
    }));
}

function getOutboxCounts(db, authScope = null) {
  if (!db) throw createTypedError('ERR_DB_REQUIRED', 'SQLite database handle is required.');
  let whereSql = '';
  const params = [];
  if (authScope) {
    const scope = normalizeAuthScope(authScope);
    if (scope.role === 'User') {
      whereSql = 'WHERE actor_username = ? AND shop_id = ?';
      params.push(scope.username, scope.shopId);
    }
  }
  const rows = db
    .prepare(`SELECT status, COUNT(*) AS cnt FROM local_outbox ${whereSql} GROUP BY status`)
    .all(...params);
  const counts = {
    pendingCount: 0,
    syncingCount: 0,
    rejectedCount: 0,
    outcomeUnknownCount: 0,
    committedCount: 0
  };
  for (const r of rows) {
    const c = Number(r.cnt || 0);
    if (r.status === 'pending') counts.pendingCount = c;
    else if (r.status === 'syncing') counts.syncingCount = c;
    else if (r.status === 'rejected') counts.rejectedCount = c;
    else if (r.status === 'outcome_unknown') counts.outcomeUnknownCount = c;
    else if (r.status === 'committed') counts.committedCount = c;
  }
  return counts;
}

function getShopStockBalance(db, shopId, productId) {
  const row = db
    .prepare('SELECT * FROM local_shop_stock_balances WHERE shop_id = ? AND product_id = ? LIMIT 1')
    .get(String(shopId), String(productId));
  if (!row) return null;
  return {
    shopId: row.shop_id,
    productId: row.product_id,
    qty: Number(row.qty),
    qtyMilli: Number(row.qty_milli),
    centralStockMilli: Number(row.central_stock_milli),
    serverRevision: Number(row.server_revision),
    updatedAt: row.updated_at
  };
}

function getLocalBillById(db, authScope, billId) {
  const scope = normalizeAuthScope(authScope);
  const bill = db.prepare('SELECT * FROM local_bills WHERE id = ? LIMIT 1').get(String(billId));
  if (!bill) return null;
  if (scope.role === 'User' && (bill.owner_username !== scope.username || bill.shop_id !== scope.shopId)) {
    throw createTypedError('ERR_BILL_SCOPE_FORBIDDEN', 'Cannot read bill outside your authenticated scope.');
  }
  const items = db
    .prepare('SELECT * FROM local_bill_items WHERE bill_id = ? ORDER BY line_index ASC')
    .all(bill.id);
  const payments = db
    .prepare('SELECT * FROM local_payments WHERE bill_id = ? ORDER BY id ASC')
    .all(bill.id);
  return { bill, items, payments };
}

const BROWSER_CUTOVER_SETTING_KEY = 'browser_outbox_cutover';

function getBrowserMigrationCutoverStatus(db) {
  if (!db) throw createTypedError('ERR_DB_REQUIRED', 'SQLite database handle is required.');
  const row = db
    .prepare('SELECT setting_value_json, updated_at FROM local_app_settings WHERE setting_key = ? LIMIT 1')
    .get(BROWSER_CUTOVER_SETTING_KEY);

  if (!row || typeof row.setting_value_json !== 'string') {
    return {
      cutoverActive: false,
      activeSyncEngine: 'legacy',
      migratedOperationIds: [],
      migratedCount: 0,
      migratedAt: null,
      backupPath: null,
      clearBrowserOutboxAllowed: false,
      legacyReplayBlocked: false
    };
  }

  let parsed = {};
  try {
    parsed = JSON.parse(row.setting_value_json) || {};
  } catch {
    parsed = {};
  }

  const activeSyncEngine = parsed.activeSyncEngine === 'sqlite' ? 'sqlite' : 'legacy';
  const rawIds = Array.isArray(parsed.migratedOperationIds) ? parsed.migratedOperationIds : [];
  const seen = new Set();
  const migratedOperationIds = [];
  for (const id of rawIds) {
    if (typeof id === 'string' && id.trim() && !seen.has(id.trim())) {
      seen.add(id.trim());
      migratedOperationIds.push(id.trim());
    }
  }

  const cutoverActive = activeSyncEngine === 'sqlite';
  return {
    cutoverActive,
    activeSyncEngine,
    migratedOperationIds,
    migratedCount: migratedOperationIds.length,
    migratedAt: typeof parsed.migratedAt === 'string' ? parsed.migratedAt : (row.updated_at || null),
    backupPath: typeof parsed.backupPath === 'string' ? parsed.backupPath : null,
    clearBrowserOutboxAllowed: false,
    legacyReplayBlocked: cutoverActive
  };
}

function isLegacyOperationMigrated(db, rawOperationId) {
  if (!db) throw createTypedError('ERR_DB_REQUIRED', 'SQLite database handle is required.');
  const operationId = validateOperationId(rawOperationId);
  const status = getBrowserMigrationCutoverStatus(db);
  const inCutoverLedger = status.migratedOperationIds.includes(operationId);

  const outboxRow = db
    .prepare('SELECT status FROM local_outbox WHERE operation_id = ? LIMIT 1')
    .get(operationId);
  const receiptRow = db
    .prepare('SELECT operation_id FROM local_sync_receipts WHERE operation_id = ? LIMIT 1')
    .get(operationId);

  const inSqlite = Boolean(outboxRow || receiptRow);
  const migrated = Boolean(inCutoverLedger || (status.cutoverActive && inSqlite));
  const legacyReplayAllowed = !(migrated || status.cutoverActive || inSqlite);

  return {
    operationId,
    migrated,
    inCutoverLedger,
    inSqlite,
    cutoverActive: status.cutoverActive,
    activeSyncEngine: status.activeSyncEngine,
    legacyReplayAllowed,
    clearBrowserOutboxAllowed: false,
    sqliteStatus: outboxRow ? outboxRow.status : (receiptRow ? 'committed' : null),
    migratedAt: status.migratedAt,
    backupPath: status.backupPath
  };
}

const OUTBOX_TO_UI_BILL_SYNC_STATUS = Object.freeze({
  local_pending: 'pending',
  syncing: 'pending',
  committed: 'synced',
  rejected: 'rejected',
  outcome_unknown: 'outcome_unknown'
});

function parseJsonSafe(raw, fallback) {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try {
    const parsed = JSON.parse(raw);
    return parsed === null || parsed === undefined ? fallback : parsed;
  } catch {
    return fallback;
  }
}

function getLocalCatalogSnapshot(db, authScope) {
  if (!db) throw createTypedError('ERR_DB_REQUIRED', 'SQLite database handle is required.');
  const scope = normalizeAuthScope(authScope);
  const isAdmin = scope.role === 'Administrator';

  const taxSlabs = db
    .prepare('SELECT id, name, cgst, sgst, cess, tax_classification FROM local_tax_slabs ORDER BY id ASC')
    .all()
    .map((r) => ({
      id: r.id,
      name: r.name,
      cgst: Number(r.cgst || 0),
      sgst: Number(r.sgst || 0),
      cess: Number(r.cess || 0),
      taxClassification: r.tax_classification || undefined
    }));

  const baseUnits = db
    .prepare('SELECT id, code, name, semantic_type, canonical_code, is_default_count, default_content_qty, default_content_unit FROM local_base_units ORDER BY id ASC')
    .all()
    .map((r) => ({
      id: r.id,
      code: r.code,
      name: r.name,
      semanticType: r.semantic_type || 'count',
      canonicalCode: r.canonical_code || '',
      isDefaultCount: Boolean(r.is_default_count),
      ...(r.default_content_qty !== null && r.default_content_qty !== undefined
        ? { defaultContentQty: Number(r.default_content_qty) }
        : {}),
      ...(r.default_content_unit ? { defaultContentUnit: r.default_content_unit } : {})
    }));

  const balRows = isAdmin
    ? db.prepare('SELECT shop_id, product_id, qty, central_stock_milli FROM local_shop_stock_balances').all()
    : db
        .prepare('SELECT shop_id, product_id, qty, central_stock_milli FROM local_shop_stock_balances WHERE shop_id = ?')
        .all(scope.shopId);

  const stockByProduct = new Map();
  for (const row of balRows) {
    const pid = String(row.product_id);
    if (!stockByProduct.has(pid)) stockByProduct.set(pid, {});
    stockByProduct.get(pid)[String(row.shop_id)] = Number(row.qty || 0);
  }

  const varRows = db.prepare('SELECT * FROM local_product_variants ORDER BY product_id ASC, id ASC').all();
  const variantsByProduct = new Map();
  for (const v of varRows) {
    const pid = String(v.product_id);
    if (!variantsByProduct.has(pid)) variantsByProduct.set(pid, []);
    variantsByProduct.get(pid).push({
      id: v.id,
      code: v.code,
      label: v.label,
      ...(v.tamil_label ? { tamilLabel: v.tamil_label } : {}),
      barcode: v.barcode,
      unit: v.unit,
      factorToBase: Number(v.factor_to_base || 1),
      stockMode: v.stock_mode === 'independent' ? 'independent' : 'master',
      ...(v.archived ? { archived: true } : {}),
      mrp: fromPaise(v.mrp_paise),
      rate: Number(v.rate_precision || fromPaise(v.rate_paise)),
      wholesaleRate: Number(v.wholesale_rate_precision || fromPaise(v.wholesale_rate_paise)),
      branchRate: Number(v.branch_rate_precision || fromPaise(v.branch_rate_paise)),
      ...(v.tax_slab_id ? { taxSlabId: v.tax_slab_id } : {})
    });
  }

  const products = db
    .prepare('SELECT * FROM local_products ORDER BY code ASC, name ASC')
    .all()
    .map((p) => {
      const shopStocks = stockByProduct.get(p.id) || {};
      const currentStock = Number(
        Object.values(shopStocks)
          .reduce((acc, q) => acc + Number(q || 0), 0)
          .toFixed(3)
      );
      const centralStock = isAdmin ? fromMilliUnits(p.central_stock_milli || 0) : 0;
      const purchasePrice = isAdmin
        ? Number(p.purchase_price_precision || fromPaise(p.purchase_price_paise))
        : 0;
      const variants = variantsByProduct.get(p.id) || [];
      return {
        id: p.id,
        code: p.code,
        name: p.name,
        tamilName: p.tamil_name || '',
        category: p.category || '',
        unit: p.unit || 'Nos',
        ...(p.base_unit_id ? { baseUnitId: p.base_unit_id } : {}),
        boxSize: Number(p.box_size || 1),
        ...(p.pack_content_qty !== null && p.pack_content_qty !== undefined
          ? { packContentQty: Number(p.pack_content_qty) }
          : {}),
        ...(p.pack_content_unit ? { packContentUnit: p.pack_content_unit } : {}),
        ...(p.pack_content_unit_id ? { packContentUnitId: p.pack_content_unit_id } : {}),
        ...(p.uom_config_status ? { uomConfigStatus: p.uom_config_status } : {}),
        ...(p.uom_config_note ? { uomConfigNote: p.uom_config_note } : {}),
        purchasePrice,
        mrp: fromPaise(p.mrp_paise),
        rate: Number(p.rate_precision || fromPaise(p.rate_paise)),
        wholesaleRate: Number(p.wholesale_rate_precision || fromPaise(p.wholesale_rate_paise)),
        branchRate: Number(p.branch_rate_precision || fromPaise(p.branch_rate_paise)),
        ...(p.tax_slab_id ? { taxSlabId: p.tax_slab_id } : {}),
        ...(p.hsn_code ? { hsnCode: p.hsn_code } : {}),
        barcode: p.barcode || '',
        lowStockThreshold: fromMilliUnits(p.low_stock_threshold_milli || 0),
        currentStock,
        centralStock,
        ...(p.is_decimal ? { isDecimal: true } : {}),
        ...(p.is_rate_alter ? { isRateAlter: true } : {}),
        ...(p.is_weighing_machine ? { isWeighingMachine: true } : {}),
        shopStocks,
        shopRates: parseJsonSafe(p.shop_rates_json, {}),
        extraRates: parseJsonSafe(p.extra_rates_json, []),
        extraBarcodes: parseJsonSafe(p.extra_barcodes_json, []),
        ...(variants.length > 0 ? { variants } : {})
      };
    });

  const customers = db
    .prepare('SELECT * FROM local_customers ORDER BY name ASC')
    .all()
    .map((c) => ({
      code: c.code,
      name: c.name,
      tamilName: c.tamil_name || '',
      phone1: c.phone1 || '',
      ...(c.phone2 ? { phone2: c.phone2 } : {}),
      balance: fromPaise(c.balance_paise),
      points: Number((Number(c.points_centi || 0) / 100).toFixed(2)),
      creditLimit: fromPaise(c.credit_limit_paise),
      customerType: c.customer_type || 'Retail',
      totalOrders: Number(c.total_orders || 0),
      totalSpent: fromPaise(c.total_spent_paise)
    }));

  const billRows = isAdmin
    ? db.prepare('SELECT * FROM local_bills ORDER BY created_at DESC LIMIT 200').all()
    : db
        .prepare('SELECT * FROM local_bills WHERE shop_id = ? ORDER BY created_at DESC LIMIT 200')
        .all(scope.shopId);

  const bills = billRows.map((b) => {
    const items = db
      .prepare('SELECT * FROM local_bill_items WHERE bill_id = ? ORDER BY line_index ASC')
      .all(b.id)
      .map((it) => ({
        productId: it.product_id,
        ...(it.base_product_id ? { baseProductId: it.base_product_id } : {}),
        ...(it.variant_id ? { variantId: it.variant_id } : {}),
        shopId: b.shop_id,
        code: it.code,
        name: it.name,
        unit: it.unit,
        qty: fromMilliUnits(it.qty_milli),
        factorToBase: Number(it.factor_to_base || 1),
        baseQtyDeducted: fromMilliUnits(it.base_qty_deducted_milli),
        hqBaseRate: Number(it.hq_base_rate_precision || 0),
        rate: Number(it.rate_precision || fromPaise(it.rate_paise)),
        cost: (isAdmin || (scope.viewShopProfit && b.shop_id === scope.shopId))
          ? Number(it.cost_precision || fromPaise(it.cost_paise))
          : 0,
        total: fromPaise(it.line_total_paise),
        ...(it.tax_slab_id ? { taxSlabId: it.tax_slab_id } : {}),
        taxPercent: Number(it.tax_percent || 0),
        cgstRate: Number(it.cgst_rate || 0),
        sgstRate: Number(it.sgst_rate || 0),
        cessRate: Number(it.cess_rate || 0),
        ...(it.tax_classification ? { taxClassification: it.tax_classification } : {}),
        cgstAmount: fromPaise(it.cgst_amount_paise),
        sgstAmount: fromPaise(it.sgst_amount_paise),
        cessAmount: fromPaise(it.cess_amount_paise),
        ...(it.hsn_code ? { hsnCode: it.hsn_code } : {}),
        ...(it.promo_note ? { promoNote: it.promo_note } : {})
      }));

    const firstPayment = db
      .prepare('SELECT * FROM local_payments WHERE bill_id = ? ORDER BY id ASC LIMIT 1')
      .get(b.id);
    const paymentBreakdown = firstPayment ? parseJsonSafe(firstPayment.breakdown_json, undefined) : undefined;
    const outboxRow = b.operation_id
      ? db.prepare('SELECT last_error FROM local_outbox WHERE operation_id = ? LIMIT 1').get(b.operation_id)
      : null;

    return {
      id: b.id,
      billNo: b.bill_no,
      shopId: b.shop_id,
      shopName: b.shop_name || 'Barakah Store',
      date: b.bill_date,
      time: b.bill_time || '',
      customerCode: b.customer_code,
      customerName: b.customer_name,
      customerPhone: b.customer_phone || '',
      cashier: b.cashier,
      itemsCount: Number(b.items_count || items.length),
      totalQty: fromMilliUnits(b.total_qty_milli),
      categorySummary: b.category_summary || '',
      grossAmount: fromPaise(b.gross_amount_paise),
      discountAmount: fromPaise(b.discount_amount_paise),
      deliveryCharge: fromPaise(b.delivery_charge_paise),
      miscAmount: fromPaise(b.misc_amount_paise),
      ...(Number(b.card_surcharge_percent || 0) > 0
        ? {
            cardSurchargePercent: Number(b.card_surcharge_percent),
            cardSurchargeAmount: fromPaise(b.card_surcharge_amount_paise)
          }
        : {}),
      taxAmount: fromPaise(b.tax_amount_paise),
      cessAmount: fromPaise(b.cess_amount_paise),
      pointsRedeemed: fromPaise(b.points_redeemed_paise),
      isGstBill: Boolean(b.is_gst_bill),
      ...(b.tax_classification ? { taxClassification: b.tax_classification } : {}),
      costTotal: (isAdmin || (scope.viewShopProfit && b.shop_id === scope.shopId))
        ? fromPaise(b.cost_total_paise)
        : 0,
      roundOff: fromPaise(b.round_off_paise),
      netAmount: fromPaise(b.net_amount_paise),
      paidAmount: fromPaise(b.paid_amount_paise),
      pendingAmount: fromPaise(b.pending_amount_paise),
      paymentMode: b.payment_mode,
      ...(firstPayment?.upi_slot ? { upiSlot: firstPayment.upi_slot } : {}),
      ...(firstPayment?.upi_label ? { upiLabel: firstPayment.upi_label } : {}),
      ...(paymentBreakdown && Object.keys(paymentBreakdown).length > 0 ? { paymentBreakdown } : {}),
      status: b.status || 'Completed',
      saleType: b.sale_type || 'Retail',
      syncStatus: OUTBOX_TO_UI_BILL_SYNC_STATUS[b.sync_status] || 'pending',
      ...(outboxRow?.last_error ? { syncError: outboxRow.last_error } : {}),
      operationId: b.operation_id || undefined,
      ownerUsername: b.owner_username || undefined,
      ownerLevel: b.owner_role || undefined,
      ownerShopId: b.owner_shop_id || undefined,
      items
    };
  });

  const revRow = db.prepare("SELECT setting_value_json FROM local_app_settings WHERE setting_key = 'store_revision' LIMIT 1").get();
  const cfgRow = db.prepare("SELECT setting_value_json FROM local_app_settings WHERE setting_key = 'pos_financial_config' LIMIT 1").get();
  const compRow = db.prepare("SELECT setting_value_json FROM local_app_settings WHERE setting_key = 'company' LIMIT 1").get();

  const shifts = (isAdmin
    ? db.prepare('SELECT * FROM local_shifts ORDER BY id ASC').all()
    : db.prepare("SELECT * FROM local_shifts WHERE shop_id = '' OR shop_id = ? ORDER BY id ASC").all(scope.shopId)
  ).map((s) => ({
    id: s.id,
    name: s.name,
    ...(s.shop_id ? { shopId: s.shop_id } : {}),
    startTime: s.start_time,
    endTime: s.end_time,
    graceMinutes: Number(s.grace_minutes ?? 15),
    halfDayMinutes: Number(s.half_day_minutes ?? 240),
    overtimeMultiplier: Number(s.overtime_multiplier ?? 1.5)
  }));

  const expenses = (isAdmin
    ? db.prepare('SELECT * FROM local_expenses ORDER BY date DESC, id DESC').all()
    : db.prepare('SELECT * FROM local_expenses WHERE shop_id = ? ORDER BY date DESC, id DESC').all(scope.shopId)
  ).map((e) => ({
    id: e.id,
    date: e.date,
    title: e.title || '',
    shopId: e.shop_id,
    category: e.category,
    amount: fromPaise(e.amount_paise),
    status: e.status || 'Recognized',
    sourceModule: e.source_module || 'MANUAL',
    ...(e.source_ref_id ? { sourceRefId: e.source_ref_id } : {}),
    ...(e.operation_id ? { operationId: e.operation_id } : {}),
    ...(e.created_by ? { createdBy: e.created_by } : {}),
    ...(e.updated_by ? { updatedBy: e.updated_by } : {}),
    ...(e.updated_at ? { updatedAt: e.updated_at } : {}),
    ...(e.reversal_reason ? { reversalReason: e.reversal_reason } : {}),
    ...(e.payment_mode ? { paymentMode: e.payment_mode } : {}),
    ...(e.notes ? { notes: e.notes } : {})
  }));

  const staffAdvances = (isAdmin
    ? db.prepare('SELECT * FROM local_staff_advances ORDER BY date DESC, id DESC').all()
    : db.prepare('SELECT * FROM local_staff_advances WHERE shop_id = ? ORDER BY date DESC, id DESC').all(scope.shopId)
  ).map((a) => ({
    id: a.id,
    date: a.date,
    staffId: a.staff_id,
    staffName: a.staff_name || '',
    ...(a.shop_id ? { shopId: a.shop_id } : {}),
    amount: fromPaise(a.amount_paise),
    method: a.method || 'CASH',
    note: a.note || '',
    ...(a.expense_id ? { expenseId: a.expense_id } : {}),
    ...(a.expense_posted ? { expensePosted: true } : {})
  }));

  const shopRentConfigs = (isAdmin
    ? db.prepare('SELECT * FROM local_shop_rent_configs ORDER BY shop_id ASC').all()
    : db.prepare('SELECT * FROM local_shop_rent_configs WHERE shop_id = ?').all(scope.shopId)
  ).map((rc) => ({
    id: rc.id,
    shopId: rc.shop_id,
    landlordName: rc.landlord_name || '',
    ...(rc.landlord_phone ? { landlordPhone: rc.landlord_phone } : {}),
    monthlyRent: fromPaise(rc.monthly_rent_paise),
    dueDay: Number(rc.due_day || 5),
    ...(rc.security_deposit_paise ? { securityDeposit: fromPaise(rc.security_deposit_paise) } : {}),
    ...(rc.agreement_start_date ? { agreementStartDate: rc.agreement_start_date } : {}),
    ...(rc.notes ? { notes: rc.notes } : {}),
    status: rc.status || 'Active',
    ...(rc.updated_by ? { updatedBy: rc.updated_by } : {}),
    ...(rc.updated_at ? { updatedAt: rc.updated_at } : {})
  }));

  const shopRentPayments = (isAdmin
    ? db.prepare('SELECT * FROM local_shop_rent_payments ORDER BY billing_month DESC, id DESC').all()
    : db.prepare('SELECT * FROM local_shop_rent_payments WHERE shop_id = ? ORDER BY billing_month DESC, id DESC').all(scope.shopId)
  ).map((rp) => ({
    id: rp.id,
    shopId: rp.shop_id,
    ...(rp.rent_config_id ? { rentConfigId: rp.rent_config_id } : {}),
    billingMonth: rp.billing_month,
    dueDate: rp.due_date || '',
    dueAmount: fromPaise(rp.due_amount_paise),
    paidAmount: fromPaise(rp.paid_amount_paise),
    ...(rp.paid_date ? { paidDate: rp.paid_date } : {}),
    ...(rp.payment_method ? { paymentMethod: rp.payment_method } : {}),
    ...(rp.reference_no ? { referenceNo: rp.reference_no } : {}),
    status: rp.status || 'Paid',
    ...(rp.approved_by ? { approvedBy: rp.approved_by } : {}),
    ...(rp.expense_id ? { expenseId: rp.expense_id } : {}),
    ...(rp.operation_id ? { operationId: rp.operation_id } : {}),
    ...(rp.notes ? { notes: rp.notes } : {}),
    createdAt: rp.created_at
  }));

  const ebConfigs = (isAdmin
    ? db.prepare('SELECT * FROM local_shop_eb_configs ORDER BY shop_id ASC').all()
    : db.prepare('SELECT * FROM local_shop_eb_configs WHERE shop_id = ?').all(scope.shopId)
  ).map((ec) => ({
    id: ec.id,
    shopId: ec.shop_id,
    tariffName: ec.tariff_name || '',
    ...(ec.meter_number ? { meterNumber: ec.meter_number } : {}),
    tariffType: ec.tariff_type || 'Slab',
    flatRatePerUnit: Number(ec.flat_rate_per_unit || 0),
    slabs: parseJsonSafe(ec.slabs_json, []),
    fixedMonthlyCharge: fromPaise(ec.fixed_monthly_charge_paise),
    dutyPercent: Number(ec.duty_percent || 0),
    additionalSurcharge: fromPaise(ec.additional_surcharge_paise),
    ...(ec.updated_by ? { updatedBy: ec.updated_by } : {}),
    ...(ec.updated_at ? { updatedAt: ec.updated_at } : {})
  }));

  const ebBills = (isAdmin
    ? db.prepare('SELECT * FROM local_shop_eb_bills ORDER BY reading_date DESC, id DESC').all()
    : db.prepare('SELECT * FROM local_shop_eb_bills WHERE shop_id = ? ORDER BY reading_date DESC, id DESC').all(scope.shopId)
  ).map((eb) => ({
    id: eb.id,
    shopId: eb.shop_id,
    ...(eb.config_id ? { configId: eb.config_id } : {}),
    billingMonth: eb.billing_month,
    ...(eb.bill_number ? { billNumber: eb.bill_number } : {}),
    readingDate: eb.reading_date,
    ...(eb.due_date ? { dueDate: eb.due_date } : {}),
    previousReading: Number(eb.previous_reading || 0),
    currentReading: Number(eb.current_reading || 0),
    unitsConsumed: Number(eb.units_consumed || 0),
    energyCharges: fromPaise(eb.energy_charges_paise),
    fixedCharges: fromPaise(eb.fixed_charges_paise),
    dutyAmount: fromPaise(eb.duty_amount_paise),
    additionalSurcharge: fromPaise(eb.additional_surcharge_paise),
    totalBillAmount: fromPaise(eb.total_bill_amount_paise),
    slabBreakdown: parseJsonSafe(eb.slab_breakdown_json, []),
    paymentStatus: eb.payment_status || 'Pending',
    ...(eb.paid_date ? { paidDate: eb.paid_date } : {}),
    ...(eb.payment_method ? { paymentMethod: eb.payment_method } : {}),
    ...(eb.paid_amount_paise ? { paidAmount: fromPaise(eb.paid_amount_paise) } : {}),
    ...(eb.expense_id ? { expenseId: eb.expense_id } : {}),
    ...(eb.approved_by ? { approvedBy: eb.approved_by } : {}),
    ...(eb.operation_id ? { operationId: eb.operation_id } : {}),
    ...(eb.notes ? { notes: eb.notes } : {}),
    createdAt: eb.created_at
  }));

  const staffAllocations = (isAdmin
    ? db.prepare('SELECT * FROM local_staff_allocations ORDER BY updated_at DESC').all()
    : db.prepare('SELECT * FROM local_staff_allocations WHERE shop_id = ? ORDER BY updated_at DESC').all(scope.shopId)
  ).map((sa) => ({
    id: sa.id,
    staffId: sa.staff_id,
    ...(sa.staff_name ? { staffName: sa.staff_name } : {}),
    shopId: sa.shop_id,
    shiftId: sa.shift_id,
    ...(sa.shift_name ? { shiftName: sa.shift_name } : {}),
    allocationType: sa.allocation_type || 'Permanent',
    effectiveFrom: sa.effective_from || '',
    ...(sa.effective_to ? { effectiveTo: sa.effective_to } : {}),
    ...(sa.weekdays_json ? { weekdays: parseJsonSafe(sa.weekdays_json, []) } : {}),
    ...(sa.role_at_shop ? { roleAtShop: sa.role_at_shop } : {}),
    status: sa.status || 'Active',
    ...(sa.notes ? { notes: sa.notes } : {}),
    ...(sa.created_by ? { createdBy: sa.created_by } : {}),
    ...(sa.updated_at ? { updatedAt: sa.updated_at } : {}),
    ...(sa.operation_id ? { operationId: sa.operation_id } : {})
  }));

  const staffSalarySettlements = (isAdmin
    ? db.prepare('SELECT * FROM local_staff_salary_settlements ORDER BY billing_month DESC, id DESC').all()
    : db.prepare('SELECT * FROM local_staff_salary_settlements WHERE shop_id = ? ORDER BY billing_month DESC, id DESC').all(scope.shopId)
  ).map((ss) => ({
    id: ss.id,
    staffId: ss.staff_id,
    staffName: ss.staff_name || '',
    shopId: ss.shop_id,
    billingMonth: ss.billing_month,
    daysPresent: Number(ss.days_present || 0),
    overtimeMinutes: Number(ss.overtime_minutes || 0),
    grossEarned: fromPaise(ss.gross_earned_paise),
    advancesDeducted: fromPaise(ss.advances_deducted_paise),
    advancesAlreadyExpensed: fromPaise(ss.advances_already_expensed_paise),
    netPayablePaid: fromPaise(ss.net_payable_paid_paise),
    expensePostedAmount: fromPaise(ss.expense_posted_amount_paise),
    paymentMethod: ss.payment_method || 'BANK',
    paidDate: ss.paid_date,
    approvedBy: ss.approved_by || '',
    ...(ss.expense_id ? { expenseId: ss.expense_id } : {}),
    ...(ss.operation_id ? { operationId: ss.operation_id } : {}),
    ...(ss.notes ? { notes: ss.notes } : {}),
    status: ss.status || 'Settled',
    createdAt: ss.created_at
  }));

  return {
    storeRevision: revRow ? Math.max(0, Math.floor(Number(parseJsonSafe(revRow.setting_value_json, 0)) || 0)) : 0,
    products,
    customers,
    taxSlabs,
    baseUnits,
    bills,
    shifts,
    expenses,
    staffAdvances,
    shopRentConfigs,
    shopRentPayments,
    ebConfigs,
    ebBills,
    staffAllocations,
    staffSalarySettlements,
    posFinancialConfig: cfgRow ? parseJsonSafe(cfgRow.setting_value_json, undefined) : undefined,
    company: compRow ? parseJsonSafe(compRow.setting_value_json, undefined) : undefined,
    checkpoints: getSyncCheckpointsForActor(db, scope)
  };
}

function enqueueDeltaOperation(db, authScope, opSpec) {
  if (!db) throw createTypedError('ERR_DB_REQUIRED', 'SQLite database handle is required.');
  const scope = normalizeAuthScope(authScope);
  if (!opSpec || typeof opSpec !== 'object' || Array.isArray(opSpec)) {
    throw createTypedError('ERR_INVALID_DELTA_OP', 'Delta operation spec must be an object.');
  }

  const opType = String(opSpec.opType || '').trim();
  if (!VALID_OP_TYPES.has(opType) || opType === 'pos_bill') {
    throw createTypedError('ERR_INVALID_OP_TYPE', `Unsupported delta opType '${opType}'.`);
  }
  const operationId = opSpec.operationId ? validateOperationId(opSpec.operationId) : generateOperationId('op');
  const payload = opSpec.payload && typeof opSpec.payload === 'object' && !Array.isArray(opSpec.payload)
    ? opSpec.payload
    : null;
  if (!payload) {
    throw createTypedError('ERR_INVALID_DELTA_OP', 'Delta operation payload must be a plain object.');
  }
  const targetShopId = opSpec.shopId && String(opSpec.shopId).trim()
    ? String(opSpec.shopId).trim()
    : scope.shopId;
  if (scope.role === 'User' && targetShopId !== scope.shopId) {
    throw createTypedError(
      'ERR_OUTBOX_SCOPE_FORBIDDEN',
      `User '${scope.username}' (${scope.shopId}) cannot enqueue operation for '${targetShopId}'.`
    );
  }

  const fingerprint = computeOperationFingerprint(opType, payload);
  const payloadJson = JSON.stringify(payload);
  const deviceId = opSpec.deviceId ? validateDeviceId(opSpec.deviceId) : (scope.deviceId || getOrCreateDeviceId(db));
  const baseRevision = opSpec.baseRevision !== undefined && opSpec.baseRevision !== null
    ? Math.max(0, Math.floor(Number(opSpec.baseRevision) || 0))
    : null;

  const result = db.runInTransaction(() => {
    const existing = db
      .prepare('SELECT * FROM local_outbox WHERE operation_id = ? LIMIT 1')
      .get(operationId);
    if (existing) {
      if (existing.fingerprint_sha256 === fingerprint) {
        return { ok: true, idempotent: true, entry: mapOutboxRow(existing) };
      }
      throw createTypedError(
        'ERR_OPERATION_CONFLICT',
        `Operation '${operationId}' already exists with a different payload fingerprint.`
      );
    }

    const receiptRow = db
      .prepare('SELECT operation_id, fingerprint_sha256 FROM local_sync_receipts WHERE operation_id = ? LIMIT 1')
      .get(operationId);
    if (receiptRow) {
      throw createTypedError(
        'ERR_DUPLICATE_OPERATION_ID',
        `Operation '${operationId}' was already committed on server.`
      );
    }

    const nowIso = new Date().toISOString();
    db.prepare(
      `INSERT INTO local_outbox (
        operation_id, op_type, actor_username, actor_role, shop_id, device_id,
        payload_json, fingerprint_sha256, contract_version, schema_version,
        status, base_revision, server_revision, retry_count,
        last_http_status, last_error, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, NULL, 0, NULL, NULL, ?, ?)`
    ).run(
      operationId,
      opType,
      scope.username,
      scope.role,
      targetShopId,
      deviceId,
      payloadJson,
      fingerprint,
      CONTRACT_VERSION,
      SQLITE_SCHEMA_VERSION,
      baseRevision,
      nowIso,
      nowIso
    );

    const inserted = db
      .prepare('SELECT * FROM local_outbox WHERE operation_id = ? LIMIT 1')
      .get(operationId);
    return { ok: true, idempotent: false, entry: mapOutboxRow(inserted) };
  }, 'IMMEDIATE');
  if (typeof db._onCommitWatermark === 'function') {
    db._onCommitWatermark();
  }
  return result;
}

function applyCatalogPullChanges(db, authScope, pullData = {}) {
  if (!db) throw createTypedError('ERR_DB_REQUIRED', 'SQLite database handle is required.');
  const scope = normalizeAuthScope(authScope);
  if (!pullData || typeof pullData !== 'object' || Array.isArray(pullData)) {
    throw createTypedError('ERR_INVALID_PULL_CHANGES', 'Pull changes payload must be an object.');
  }

  return db.runInTransaction(() => {
    const changes = pullData.changes && typeof pullData.changes === 'object' ? pullData.changes : {};
    const deleted = pullData.deleted && typeof pullData.deleted === 'object' ? pullData.deleted : {};
    const nextRev = Number.isFinite(Number(pullData.storeRevision))
      ? Math.max(0, Math.floor(Number(pullData.storeRevision)))
      : 0;

    // Identify (shopId:productId) pairs that still have unresolved local outbox bills so incremental
    // server pulls do not clobber un-synced local stock deductions.
    const pendingMovements = db
      .prepare(
        `SELECT DISTINCT sm.shop_id, sm.product_id
         FROM local_stock_movements sm
         INNER JOIN local_outbox ob ON ob.operation_id = sm.operation_id
         WHERE ob.status IN ('pending', 'syncing', 'outcome_unknown')`
      )
      .all();
    const lockedStockKeys = new Set(pendingMovements.map((r) => `${r.shop_id}:${r.product_id}`));

    let safeShopStocks;
    if (Array.isArray(changes.shopStockBalances)) {
      safeShopStocks = [];
      for (const bal of changes.shopStockBalances) {
        if (!bal || !bal.shopId || !bal.productId) continue;
        if (scope.role === 'User' && String(bal.shopId).trim() !== scope.shopId) continue;
        const pairKey = `${String(bal.shopId).trim()}:${String(bal.productId).trim()}`;
        if (lockedStockKeys.has(pairKey)) continue;
        safeShopStocks.push(bal);
      }
    }

    const safeProducts = Array.isArray(changes.products)
      ? changes.products.map((p) => {
          if (!p || typeof p !== 'object') return p;
          if (!p.shopStocks || typeof p.shopStocks !== 'object') return p;
          const nextStocks = {};
          for (const [sid, qty] of Object.entries(p.shopStocks)) {
            if (scope.role === 'User' && sid !== scope.shopId) continue;
            if (lockedStockKeys.has(`${sid}:${p.id}`)) {
              const existing = db
                .prepare('SELECT qty FROM local_shop_stock_balances WHERE shop_id = ? AND product_id = ? LIMIT 1')
                .get(sid, p.id);
              if (existing) {
                nextStocks[sid] = Number(existing.qty);
                continue;
              }
            }
            nextStocks[sid] = qty;
          }
          return { ...p, shopStocks: nextStocks };
        })
      : undefined;

    const snapshotRes = upsertCatalogSnapshot(db, {
      ...(safeProducts ? { products: safeProducts } : {}),
      ...(Array.isArray(changes.customers) ? { customers: changes.customers } : {}),
      ...(Array.isArray(changes.taxSlabs) ? { taxSlabs: changes.taxSlabs } : {}),
      ...(Array.isArray(changes.baseUnits) ? { baseUnits: changes.baseUnits } : {}),
      ...(safeShopStocks ? { shopStocks: safeShopStocks } : {}),
      ...(changes.posFinancialConfig && typeof changes.posFinancialConfig === 'object'
        ? { posFinancialConfig: changes.posFinancialConfig }
        : {}),
      ...(changes.company && typeof changes.company === 'object' ? { company: changes.company } : {}),
      ...(nextRev > 0 ? { storeRevision: nextRev } : {})
    });

    if (Array.isArray(deleted.customers) && deleted.customers.length > 0) {
      const delCust = db.prepare('DELETE FROM local_customers WHERE UPPER(code) = ?');
      for (const code of deleted.customers) {
        if (typeof code === 'string' && code.trim()) {
          delCust.run(code.trim().toUpperCase());
        }
      }
    }

    if (pullData.deviceId || scope.deviceId) {
      updateSyncCheckpoint(db, scope, {
        deviceId: pullData.deviceId || scope.deviceId,
        lastPulledRevision: nextRev,
        lastSyncedAt: pullData.serverTime || new Date().toISOString()
      });
    }

    return {
      ok: true,
      storeRevision: nextRev || snapshotRes.storeRevision,
      skippedPendingStockPairs: Array.from(lockedStockKeys),
      counts: snapshotRes.counts
    };
  }, 'IMMEDIATE');
}

module.exports = {
  VALID_OUTBOX_STATUSES,
  BROWSER_CUTOVER_SETTING_KEY,
  initializeSqliteStore,
  getSqliteSchemaStatus,
  upsertCatalogSnapshot,
  getLocalCatalogSnapshot,
  enqueueDeltaOperation,
  applyCatalogPullChanges,
  listOutboxForActor,
  transitionOutboxStatus,
  recordServerReceipt,
  updateSyncCheckpoint,
  getSyncCheckpointsForActor,
  getOutboxCounts,
  getShopStockBalance,
  getLocalBillById,
  getBrowserMigrationCutoverStatus,
  isLegacyOperationMigrated
};
