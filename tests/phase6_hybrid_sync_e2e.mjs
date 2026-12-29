/**
 * Phase 6 Hybrid Cloud Synchronization, Reconciliation & Offline Business Integrity Acceptance Suite
 * Exercises real PHP 8.3 + real MySQL/MariaDB InnoDB over HTTP via tests/qa_php_router.php.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const BASE = process.env.PHP_QA_BASE_URL || 'http://127.0.0.1:8085';
const ROOT = path.resolve(import.meta.dirname, '..');

function runSeeder(mode = 'seed') {
  const out = execFileSync('php', [path.join(ROOT, 'tests', 'seed_mysql_qa.php'), mode], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  return JSON.parse(out.trim().split('\n').pop());
}

async function api(urlPath, { method = 'GET', token = null, body = null, headers: extraHeaders = {} } = {}) {
  const headers = { 'Content-Type': 'application/json', ...extraHeaders };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${BASE}${urlPath}`, {
    method,
    headers,
    body: body !== null ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = {};
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json };
}

async function login(username, password) {
  const r = await api('/api/auth.php?action=login', {
    method: 'POST',
    body: { username, password },
  });
  assert.equal(r.status, 200, `Login failed for ${username}: ${JSON.stringify(r.json)}`);
  return r.json.token;
}

const VOLATILE_FP_KEYS = new Set([
  'operationId',
  'opId',
  'clientSubmittedAt',
  'expectedRevision',
  'syncGeneration',
  'payloadHash',
  'ownerUsername',
  'ownerLevel',
  'ownerShopId',
  'localSeq',
  'deviceId',
  'contractVersion',
  'baseRevision',
]);

function canonicalizeForFp(val) {
  if (Array.isArray(val)) {
    return val.map(canonicalizeForFp);
  }
  if (val && typeof val === 'object') {
    const out = {};
    for (const k of Object.keys(val).sort()) {
      if (VOLATILE_FP_KEYS.has(k)) continue;
      out[k] = canonicalizeForFp(val[k]);
    }
    return out;
  }
  return val;
}

function computeContractFingerprint(opType, payload) {
  const json = JSON.stringify({ opType, payload: canonicalizeForFp(payload) });
  return crypto.createHash('sha256').update(json, 'utf8').digest('hex');
}

function makeBillPayload({
  id,
  billNo,
  shopId = 'shop-1',
  shopName = 'QA Store 1',
  customerCode = 'F1',
  customerName = 'Cash',
  cashier = 'QASHOP1',
  productId = 'qa-count-60__qa-c60-pcs',
  variantId = 'qa-c60-pcs',
  code = '9101-S2',
  name = 'QA-COUNT-60 PCS',
  unit = 'Nos',
  qty = 1,
  baseQtyDeducted = 1,
  factorToBase = 1,
  rate = 30,
  cost = 22,
  paymentMode = 'CASH',
  paidAmount = null,
  pendingAmount = 0,
  isGstBill = false,
  taxSlabId = null,
} = {}) {
  const total = Math.round(rate * qty * 100) / 100;
  const net = total;
  const paid = paidAmount === null ? net - pendingAmount : paidAmount;
  const item = {
    productId,
    variantId,
    code,
    name,
    unit,
    factorToBase,
    baseQtyDeducted,
    qty,
    rate,
    cost,
    total,
  };
  if (taxSlabId) item.taxSlabId = taxSlabId;
  return {
    id,
    billNo,
    shopId,
    shopName,
    date: '2026-12-29',
    time: '10:30 AM',
    customerCode,
    customerName,
    cashier,
    isGstBill,
    itemsCount: 1,
    totalQty: qty,
    categorySummary: 'Groceries',
    grossAmount: total,
    discountAmount: 0,
    costTotal: Math.round(cost * qty * 100) / 100,
    netAmount: net,
    paidAmount: paid,
    pendingAmount,
    paymentMode,
    status: pendingAmount > 0 ? 'Credit Pending' : 'Completed',
    saleType: 'Retail',
    items: [item],
  };
}

async function main() {
  const seedMeta = runSeeder('seed');
  assert.equal(seedMeta.ok, true);
  const creds = JSON.parse(fs.readFileSync(seedMeta.credsPath, 'utf8'));

  const adminToken = await login('QAADMIN', creds.admin);
  let shop1Token = await login('QASHOP1', creds.shop1);
  const shop2Token = await login('QASHOP2', creds.shop2);
  const staffToken = await login('QASTAFF', creds.staff);

  // Seed stock into shop-1 and shop-2 using push_operations (verifies admin allocate_stock via push_operations too)
  const setupPush = await api('/api/sync.php?action=push_operations', {
    method: 'POST',
    token: adminToken,
    body: {
      contractVersion: '1.0',
      deviceId: 'hq-terminal-1',
      operations: [
        {
          operationId: 'p6-alloc-c60',
          opType: 'allocate_stock',
          localSeq: 1,
          deviceId: 'hq-terminal-1',
          fingerprint: computeContractFingerprint('allocate_stock', {
            productId: 'qa-count-60',
            allocations: [
              { id: 'p6-al-sh1', date: '2026-12-29', toShopId: 'shop-1', toShopName: 'QA Store 1', qty: 120, note: 'Phase6 seed' },
              { id: 'p6-al-sh2', date: '2026-12-29', toShopId: 'shop-2', toShopName: 'QA Store 2', qty: 60, note: 'Phase6 seed' },
            ],
          }),
          payload: {
            productId: 'qa-count-60',
            allocations: [
              { id: 'p6-al-sh1', date: '2026-12-29', toShopId: 'shop-1', toShopName: 'QA Store 1', qty: 120, note: 'Phase6 seed' },
              { id: 'p6-al-sh2', date: '2026-12-29', toShopId: 'shop-2', toShopName: 'QA Store 2', qty: 60, note: 'Phase6 seed' },
            ],
          },
        },
        {
          operationId: 'p6-alloc-w50',
          opType: 'allocate_stock',
          localSeq: 2,
          deviceId: 'hq-terminal-1',
          payload: {
            productId: 'qa-weight-50',
            allocations: [
              { id: 'p6-al-w50-sh1', date: '2026-12-29', toShopId: 'shop-1', toShopName: 'QA Store 1', qty: 20, note: 'Phase6 seed' },
            ],
          },
        },
      ],
    },
  });
  assert.equal(setupPush.status, 200, `Setup push failed: ${JSON.stringify(setupPush.json)}`);
  assert.equal(setupPush.json.results.length, 2);
  assert.equal(setupPush.json.results[0].status, 'committed');
  assert.equal(setupPush.json.results[1].status, 'committed');
  assert.equal(setupPush.json.checkpoint?.deviceId, 'hq-terminal-1');
  assert.equal(setupPush.json.checkpoint?.lastLocalSeq, 2);

  // =========================================================================
  // 1. Offline operation replay (push_operations + sync.php) commits ONCE
  // =========================================================================
  const op1CustPayload = {
    customer: { code: 'P6CUST1', name: 'Phase6 Customer', phone1: '9840099001', customerType: 'Retail' },
  };
  const op1BillPayload = makeBillPayload({
    id: 'p6-bill-1',
    billNo: 'SH1-P6-001',
    customerCode: 'P6CUST1',
    customerName: 'Phase6 Customer',
    qty: 2,
    baseQtyDeducted: 2,
    rate: 30,
  });
  const op1WeightBillPayload = makeBillPayload({
    id: 'p6-bill-wt-1',
    billNo: 'SH1-P6-002',
    productId: 'qa-weight-50__qa-w50-kg',
    variantId: 'qa-w50-kg',
    code: '9103-S2',
    name: 'QA-WEIGHT-50 Kg [g]',
    unit: 'g',
    qty: 250,
    factorToBase: 0.001,
    baseQtyDeducted: 0.25,
    rate: 0.18,
    cost: 0.14,
  });
  const op1ExpPayload = {
    type: 'expense',
    data: { id: 'p6-exp-1', date: '2026-12-29', title: 'Tea & Snacks', category: 'POS', shopId: 'shop-1', amount: 45 },
  };

  // Deliberately send out-of-order localSeq [12, 10, 11, 13] -> server sorts ascending
  const replayBatch = {
    contractVersion: '1.0',
    deviceId: 'pos-sh1-01',
    operations: [
      {
        operationId: 'op-p6-bill-wt-1',
        opType: 'pos_bill',
        localSeq: 12,
        deviceId: 'pos-sh1-01',
        fingerprint: computeContractFingerprint('pos_bill', op1WeightBillPayload),
        payload: op1WeightBillPayload,
      },
      {
        operationId: 'op-p6-cust-1',
        opType: 'upsert_customer',
        localSeq: 10,
        deviceId: 'pos-sh1-01',
        fingerprint: computeContractFingerprint('upsert_customer', op1CustPayload),
        payload: op1CustPayload,
      },
      {
        operationId: 'op-p6-bill-1',
        opType: 'pos_bill',
        localSeq: 11,
        deviceId: 'pos-sh1-01',
        fingerprint: computeContractFingerprint('pos_bill', op1BillPayload),
        payload: op1BillPayload,
      },
      {
        operationId: 'op-p6-exp-1',
        opType: 'record_pos_event',
        localSeq: 13,
        deviceId: 'pos-sh1-01',
        fingerprint: computeContractFingerprint('record_pos_event', op1ExpPayload),
        payload: op1ExpPayload,
      },
    ],
  };

  const push1 = await api('/api/sync.php?action=push_operations', {
    method: 'POST',
    token: shop1Token,
    body: replayBatch,
  });
  assert.equal(push1.status, 200, `Test 1 push failed: ${JSON.stringify(push1.json)}`);
  assert.deepEqual(push1.json.results.map(r => r.localSeq), [10, 11, 12, 13], 'Operations must be processed in ascending localSeq order');
  for (const r of push1.json.results) {
    assert.equal(r.status, 'committed', `Expected committed for ${r.operationId}, got ${JSON.stringify(r)}`);
    assert.equal(r.receipt?.operationId, r.operationId);
    assert.ok(r.receipt?.storeRevision >= 2, 'Receipt must carry committed storeRevision');
    assert.ok(r.receipt?.committedAt, 'Receipt must carry committedAt');
    // Cashier cost redaction verification
    assert.equal('costTotal' in (r.receipt?.result || {}), false, 'Cashier receipt must redact costTotal');
  }
  assert.equal(push1.json.checkpoint?.lastLocalSeq, 13);

  // Replay exact same bill via legacy POST /api/sync.php AND via push_operations -> must commit ZERO extra times
  const legacyReplay = await api('/api/sync.php', {
    method: 'POST',
    token: shop1Token,
    body: { bills: [{ ...op1BillPayload, operationId: 'op-p6-bill-1' }] },
  });
  assert.equal(legacyReplay.status, 200);
  const push1Dup = await api('/api/sync.php?action=push_operations', {
    method: 'POST',
    token: shop1Token,
    body: replayBatch,
  });
  assert.equal(push1Dup.status, 200);
  for (const r of push1Dup.json.results) {
    assert.equal(r.status, 'duplicate', `Replay must return duplicate for ${r.operationId}`);
    assert.equal(r.httpStatus, 200);
  }

  let snap = runSeeder('inspect');
  assert.equal(snap.shop_stock_balances['shop-1:qa-count-60'], 118, 'qa-count-60 shop-1 stock must be 120 - 2 = 118 (not 114)');
  assert.equal(snap.shop_stock_balances['shop-1:qa-weight-50'], 19.75, 'qa-weight-50 shop-1 stock must be 20 - 0.25 = 19.75 (weighted milli precision)');
  assert.equal(snap.customers['P6CUST1']?.total_orders, 1, 'P6CUST1 total_orders must be 1 (not 2 or 3)');

  // =========================================================================
  // 2. Lost acknowledgment recovery (ambiguous/dropped ack -> reconcile_operations)
  // =========================================================================
  const ambigBillPayload = makeBillPayload({
    id: 'p6-bill-ambig-1',
    billNo: 'SH1-P6-AMB1',
    qty: 1,
    baseQtyDeducted: 1,
    rate: 30,
  });
  const ambigRes = await api('/api/pos_bill.php', {
    method: 'POST',
    token: shop1Token,
    headers: { 'X-QA-Fault-Inject': 'pos_bill_ambiguous_after_commit' },
    body: { ...ambigBillPayload, operationId: 'op-p6-ambig-1' },
  });
  assert.equal(ambigRes.status, 201, 'pos_bill_ambiguous_after_commit must self-recover via receipt');
  assert.equal(ambigRes.json.idempotent, true);

  // Simulate true dropped HTTP acknowledgment AFTER commit (client gets 503 -> outcome_unknown)
  const dropAckPayload = makeBillPayload({
    id: 'p6-bill-drop-1',
    billNo: 'SH1-P6-DROP1',
    qty: 3,
    baseQtyDeducted: 3,
    rate: 30,
  });
  const dropAckRes = await api('/api/pos_bill.php', {
    method: 'POST',
    token: shop1Token,
    headers: { 'X-QA-Fault-Inject': 'pos_bill_drop_ack_after_commit' },
    body: { ...dropAckPayload, operationId: 'op-p6-drop-ack-1' },
  });
  assert.equal(dropAckRes.status, 503, 'Fault injection must simulate lost HTTP ack (503)');

  // Client reconciles unknown outcomes via reconcile_operations
  const recRes = await api('/api/sync.php?action=reconcile_operations', {
    method: 'POST',
    token: shop1Token,
    body: { operationIds: ['op-p6-drop-ack-1', 'op-p6-ambig-1', 'op-p6-missing-xyz'] },
  });
  assert.equal(recRes.status, 200, `reconcile_operations failed: ${JSON.stringify(recRes.json)}`);
  assert.equal(recRes.json.receipts['op-p6-drop-ack-1']?.found, true, 'Committed op with lost ack must be found');
  assert.equal(recRes.json.receipts['op-p6-drop-ack-1']?.entityId, 'p6-bill-drop-1');
  assert.ok(recRes.json.receipts['op-p6-drop-ack-1']?.storeRevision >= 2);
  assert.equal(recRes.json.receipts['op-p6-ambig-1']?.found, true);
  assert.equal(recRes.json.receipts['op-p6-missing-xyz']?.found, false, 'Uncommitted op must return found: false');

  // Replaying op-p6-drop-ack-1 must not deduct extra stock
  const replayDrop = await api('/api/sync.php?action=push_operations', {
    method: 'POST',
    token: shop1Token,
    body: {
      contractVersion: '1.0',
      deviceId: 'pos-sh1-01',
      operations: [
        { operationId: 'op-p6-drop-ack-1', opType: 'pos_bill', localSeq: 14, payload: dropAckPayload },
      ],
    },
  });
  assert.equal(replayDrop.status, 200);
  assert.equal(replayDrop.json.results[0].status, 'duplicate');
  snap = runSeeder('inspect');
  assert.equal(snap.shop_stock_balances['shop-1:qa-count-60'], 114, '118 - 1 (ambig) - 3 (dropAck) = 114');

  // =========================================================================
  // 3. Concurrent & duplicate replay safety (Promise.all on same operationId)
  // =========================================================================
  const concPayload = makeBillPayload({
    id: 'p6-bill-conc-1',
    billNo: 'SH1-P6-CONC1',
    customerCode: 'P6CUST1',
    customerName: 'Phase6 Customer',
    qty: 5,
    baseQtyDeducted: 5,
    rate: 40, // ₹200 -> 2 loyalty points
  });
  const concFp = computeContractFingerprint('pos_bill', concPayload);
  const concRequests = Array.from({ length: 5 }, (_, idx) =>
    api('/api/sync.php?action=push_operations', {
      method: 'POST',
      token: shop1Token,
      body: {
        contractVersion: '1.0',
        deviceId: `pos-sh1-conc-${idx}`,
        operations: [
          {
            operationId: 'op-p6-conc-1',
            opType: 'pos_bill',
            localSeq: 15,
            deviceId: `pos-sh1-conc-${idx}`,
            fingerprint: concFp,
            payload: concPayload,
          },
        ],
      },
    })
  );
  const concResults = await Promise.all(concRequests);
  let committedCount = 0;
  let duplicateCount = 0;
  for (const cr of concResults) {
    assert.equal(cr.status, 200, `Concurrent push failed: ${JSON.stringify(cr.json)}`);
    const st = cr.json.results[0].status;
    if (st === 'committed') committedCount += 1;
    else if (st === 'duplicate') duplicateCount += 1;
    else assert.fail(`Unexpected concurrent status ${st}: ${JSON.stringify(cr.json)}`);
  }
  assert.equal(committedCount, 1, 'Exactly 1 concurrent push must commit');
  assert.equal(duplicateCount, 4, 'Other 4 concurrent pushes must return duplicate');

  snap = runSeeder('inspect');
  assert.equal(snap.shop_stock_balances['shop-1:qa-count-60'], 109, '114 - 5 = 109 (single deduction under concurrency)');
  assert.equal(snap.customers['P6CUST1']?.total_orders, 2, 'P6CUST1 total_orders must increment once to 2');
  assert.equal(snap.customers['P6CUST1']?.points, 2, 'P6CUST1 points must increment once to 2');

  // =========================================================================
  // 4. Tampered payload with existing operationId rejected 409 (conflict)
  // =========================================================================
  const revBeforeTamper = snap.store_revision;
  const tamperedPayload = {
    ...concPayload,
    netAmount: 199,
    paidAmount: 199,
    grossAmount: 199,
    items: [{ ...concPayload.items[0], rate: 39.8, total: 199 }],
  };
  const tamperTests = [
    { label: 'tampered payload + old fingerprint', fingerprint: concFp },
    { label: 'tampered payload + recomputed fingerprint', fingerprint: computeContractFingerprint('pos_bill', tamperedPayload) },
    { label: 'tampered payload + omitted fingerprint', fingerprint: '' },
  ];
  for (const tt of tamperTests) {
    const tRes = await api('/api/sync.php?action=push_operations', {
      method: 'POST',
      token: shop1Token,
      body: {
        contractVersion: '1.0',
        deviceId: 'pos-sh1-01',
        operations: [
          {
            operationId: 'op-p6-conc-1',
            opType: 'pos_bill',
            localSeq: 16,
            ...(tt.fingerprint ? { fingerprint: tt.fingerprint } : {}),
            payload: tamperedPayload,
          },
        ],
      },
    });
    assert.equal(tRes.status, 200);
    assert.equal(tRes.json.results[0].status, 'conflict', `${tt.label} must return conflict`);
    assert.equal(tRes.json.results[0].httpStatus, 409, `${tt.label} must return httpStatus 409`);
    assert.equal(tRes.json.results[0].errorCode, 'PAYLOAD_FINGERPRINT_MISMATCH');
  }
  snap = runSeeder('inspect');
  assert.equal(snap.store_revision, revBeforeTamper, 'Tamper rejections must leave store_revision untouched');
  assert.equal(snap.shop_stock_balances['shop-1:qa-count-60'], 109, 'Tamper rejections must leave stock untouched');

  // =========================================================================
  // 5. Cross-shop & unauthorized user rejected 403
  // =========================================================================
  const crossShopBill = makeBillPayload({
    id: 'p6-bill-cross-shop',
    billNo: 'SH2-FORGED-1',
    shopId: 'shop-2',
    shopName: 'QA Store 2',
  });
  const unauthPush = await api('/api/sync.php?action=push_operations', {
    method: 'POST',
    token: shop1Token,
    body: {
      contractVersion: '1.0',
      deviceId: 'pos-sh1-01',
      operations: [
        { operationId: 'op-cross-shop-1', opType: 'pos_bill', localSeq: 20, payload: crossShopBill },
        {
          operationId: 'op-cashier-alloc-1',
          opType: 'allocate_stock',
          localSeq: 21,
          payload: { productId: 'qa-count-60', allocations: [{ id: 'al-bad', toShopId: 'shop-1', qty: 10 }] },
        },
        {
          operationId: 'op-cashier-udhar-1',
          opType: 'collect_udhar',
          localSeq: 22,
          payload: { customerCode: 'QACUST1', payment: { id: 'cp-bad-1', amount: 10 } },
        },
        {
          operationId: 'op-cashier-prod-1',
          opType: 'upsert_product',
          localSeq: 23,
          payload: { product: { id: 'qa-count-60', rate: 30 } },
        },
        {
          operationId: 'op-cashier-adj-1',
          opType: 'stock_adjust',
          localSeq: 24,
          payload: { productId: 'qa-count-60', shopStocks: { 'shop-1': 999 } },
        },
      ],
    },
  });
  assert.equal(unauthPush.status, 200);
  for (const r of unauthPush.json.results) {
    assert.equal(r.status, 'rejected', `Unauthorized op ${r.opType} must be rejected`);
    assert.equal(r.httpStatus, 403, `Unauthorized op ${r.opType} must return 403`);
  }

  // QASTAFF with zero permissions rejected 403 on pos_bill
  const staffPush = await api('/api/sync.php?action=push_operations', {
    method: 'POST',
    token: staffToken,
    body: {
      contractVersion: '1.0',
      deviceId: 'pos-sh1-staff',
      operations: [
        { operationId: 'op-staff-bill-1', opType: 'pos_bill', localSeq: 1, payload: makeBillPayload({ id: 'b-stf-1', billNo: 'STF-1' }) },
      ],
    },
  });
  assert.equal(staffPush.status, 200);
  assert.equal(staffPush.json.results[0].status, 'rejected');
  assert.equal(staffPush.json.results[0].httpStatus, 403);

  // Non-admin POST /api/store.php rejected 403
  const storeSnapRes = await api('/api/store.php', { token: adminToken });
  assert.equal(storeSnapRes.status, 200);
  const nonAdminStorePost = await api('/api/store.php', {
    method: 'POST',
    token: shop1Token,
    body: { expectedRevision: storeSnapRes.json.storeRevision, store: storeSnapRes.json.store },
  });
  assert.equal(nonAdminStorePost.status, 403, 'Cashier POST /api/store.php must be rejected 403');

  // Cross-shop receipt isolation
  const crossRecExplicit = await api('/api/sync.php?action=reconcile_operations', {
    method: 'POST',
    token: shop2Token,
    body: { shopId: 'shop-1', operationIds: ['op-p6-conc-1'] },
  });
  assert.equal(crossRecExplicit.status, 403, 'Cross-shop reconcile with explicit shopId must return 403');

  const crossRecImplicit = await api('/api/sync.php?action=reconcile_operations', {
    method: 'POST',
    token: shop2Token,
    body: { operationIds: ['op-p6-conc-1'] },
  });
  assert.equal(crossRecImplicit.status, 200);
  assert.equal(crossRecImplicit.json.receipts['op-p6-conc-1']?.found, false, 'QASHOP2 must never see QASHOP1 receipt');

  const crossSingleReceipt = await api('/api/delta.php?action=operation_receipt&operationId=op-p6-conc-1', {
    token: shop2Token,
  });
  assert.equal(crossSingleReceipt.status, 403, 'Cross-shop delta operation_receipt must return 403');

  // =========================================================================
  // 6. Stale snapshot (POST /api/store.php with expectedRevision < current) -> 409
  // =========================================================================
  const staleRev = storeSnapRes.json.storeRevision;
  assert.ok(staleRev > 1);
  // Advance server revision with one more bill so staleRev < currentRevision
  const advRes = await api('/api/pos_bill.php', {
    method: 'POST',
    token: shop1Token,
    body: {
      ...makeBillPayload({ id: 'p6-bill-adv-1', billNo: 'SH1-P6-ADV1', qty: 1, baseQtyDeducted: 1 }),
      operationId: 'op-p6-adv-1',
    },
  });
  assert.equal(advRes.status, 201);
  const newerRev = advRes.json.storeRevision;
  assert.ok(newerRev > staleRev);

  const staleStorePost = await api('/api/store.php', {
    method: 'POST',
    token: adminToken,
    body: { expectedRevision: staleRev, store: storeSnapRes.json.store },
  });
  assert.equal(staleStorePost.status, 409, 'Stale expectedRevision must be rejected 409');
  assert.equal(staleStorePost.json.code, 'REVISION_CONFLICT');

  const staleAliasPost = await api('/api/store.php', {
    method: 'POST',
    token: adminToken,
    body: { storeRevision: staleRev, forceReplace: true, store: storeSnapRes.json.store },
  });
  assert.equal(staleAliasPost.status, 409, 'Stale storeRevision even with forceReplace must be rejected 409');
  assert.equal(staleAliasPost.json.code, 'REVISION_CONFLICT');

  // Newer server bill preserved!
  const verifyAfterStale = await api('/api/store.php', { token: adminToken });
  assert.ok(verifyAfterStale.json.store.bills.some(b => b.id === 'p6-bill-adv-1'), 'Newer server bill must survive stale snapshot rejection');

  // =========================================================================
  // 7. Expired/revoked token rejected 401 BEFORE mutation; fresh login succeeds with original operationId
  // =========================================================================
  const logoutRes = await api('/api/auth.php?action=logout', { method: 'POST', token: shop1Token });
  assert.equal(logoutRes.status, 200);

  const authRetryBill = makeBillPayload({
    id: 'p6-bill-auth-retry',
    billNo: 'SH1-P6-AUTH1',
    qty: 2,
    baseQtyDeducted: 2,
  });
  const snapBeforeRevoked = runSeeder('inspect');

  const revokedPush = await api('/api/sync.php?action=push_operations', {
    method: 'POST',
    token: shop1Token,
    body: {
      contractVersion: '1.0',
      deviceId: 'pos-sh1-01',
      operations: [
        { operationId: 'op-p6-auth-retry-1', opType: 'pos_bill', localSeq: 30, payload: authRetryBill },
      ],
    },
  });
  assert.equal(revokedPush.status, 401, 'Revoked token must be rejected with 401 before any sync work');

  const invalidPush = await api('/api/sync.php?action=push_operations', {
    method: 'POST',
    token: 'deadbeef'.repeat(8),
    body: {
      contractVersion: '1.0',
      deviceId: 'pos-sh1-01',
      operations: [
        { operationId: 'op-p6-auth-retry-1', opType: 'pos_bill', localSeq: 30, payload: authRetryBill },
      ],
    },
  });
  assert.equal(invalidPush.status, 401, 'Invalid/expired token must be rejected with 401');
  assert.equal(runSeeder('inspect').store_revision, snapBeforeRevoked.store_revision, '401 must not mutate DB');

  // Re-authenticate & retry with original operationId
  shop1Token = await login('QASHOP1', creds.shop1);
  const retryAfterLogin = await api('/api/sync.php?action=push_operations', {
    method: 'POST',
    token: shop1Token,
    body: {
      contractVersion: '1.0',
      deviceId: 'pos-sh1-01',
      operations: [
        { operationId: 'op-p6-auth-retry-1', opType: 'pos_bill', localSeq: 30, payload: authRetryBill },
      ],
    },
  });
  assert.equal(retryAfterLogin.status, 200);
  assert.equal(retryAfterLogin.json.results[0].status, 'committed');

  // =========================================================================
  // 8. Incremental checkpoint pull (pull_changes&sinceRevision=N)
  // =========================================================================
  const revN = retryAfterLogin.json.storeRevision;
  const pullSh1Bill = makeBillPayload({
    id: 'p6-bill-pull-sh1',
    billNo: 'SH1-P6-PULL1',
    productId: 'qa-price-floor',
    variantId: '__base__',
    code: '9107',
    name: 'QA-PRICE-FLOOR',
    unit: 'Kg',
    qty: 1,
    baseQtyDeducted: 1,
    rate: 185,
    cost: 140,
    isGstBill: true,
    taxSlabId: 'TAX-5',
  });
  const pullSh2Bill = makeBillPayload({
    id: 'p6-bill-pull-sh2',
    billNo: 'SH2-P6-PULL2',
    shopId: 'shop-2',
    shopName: 'QA Store 2',
    cashier: 'QASHOP2',
    qty: 1,
    baseQtyDeducted: 1,
    rate: 30,
  });

  const pushSh1ForPull = await api('/api/sync.php?action=push_operations', {
    method: 'POST',
    token: shop1Token,
    body: {
      contractVersion: '1.0',
      deviceId: 'pos-sh1-02',
      operations: [{ operationId: 'op-pull-sh1', opType: 'pos_bill', localSeq: 1, payload: pullSh1Bill }],
    },
  });
  assert.equal(pushSh1ForPull.status, 200);
  assert.equal(pushSh1ForPull.json.results[0].status, 'committed');

  const pushSh2ForPull = await api('/api/sync.php?action=push_operations', {
    method: 'POST',
    token: shop2Token,
    body: {
      contractVersion: '1.0',
      deviceId: 'pos-sh2-01',
      operations: [{ operationId: 'op-pull-sh2', opType: 'pos_bill', localSeq: 1, payload: pullSh2Bill }],
    },
  });
  assert.equal(pushSh2ForPull.status, 200);
  assert.equal(pushSh2ForPull.json.results[0].status, 'committed');

  // QASHOP1 pulls since revN
  const pullResSh1 = await api(`/api/sync.php?action=pull_changes&sinceRevision=${revN}&deviceId=pos-sh1-01`, {
    token: shop1Token,
  });
  assert.equal(pullResSh1.status, 200, `pull_changes failed: ${JSON.stringify(pullResSh1.json)}`);
  assert.equal(pullResSh1.json.resetRequired, false);
  assert.equal(pullResSh1.json.fromRevision, revN);
  assert.ok(pullResSh1.json.storeRevision > revN);
  assert.equal(pullResSh1.json.canViewFinancialCosts, false);
  assert.equal(pullResSh1.json.checkpoint?.deviceId, 'pos-sh1-01');
  assert.equal(pullResSh1.json.checkpoint?.lastAckedRevision, pullResSh1.json.storeRevision);

  const sh1PulledBills = pullResSh1.json.changes?.bills || [];
  assert.equal(sh1PulledBills.length, 1, `QASHOP1 pull must contain ONLY post-N shop-1 bill, got ${JSON.stringify(sh1PulledBills.map(b => b.id))}`);
  assert.equal(sh1PulledBills[0].id, 'p6-bill-pull-sh1');
  assert.equal('costTotal' in sh1PulledBills[0], false, 'QASHOP1 pulled bill must redact costTotal');
  assert.equal('cost' in (sh1PulledBills[0].items?.[0] || {}), false, 'QASHOP1 pulled bill item must redact cost');

  const sh1PulledProds = pullResSh1.json.changes?.products || [];
  assert.equal(sh1PulledProds.length, 1, 'QASHOP1 pull must contain only changed shop-1 product (qa-price-floor)');
  assert.equal(sh1PulledProds[0].id, 'qa-price-floor');
  assert.equal('purchasePrice' in sh1PulledProds[0], false, 'QASHOP1 pulled product must redact purchasePrice/PRATE');
  assert.deepEqual(Object.keys(sh1PulledProds[0].shopStocks || {}), ['shop-1'], 'QASHOP1 pulled product shopStocks scoped to shop-1');

  const sh1PulledBals = pullResSh1.json.changes?.shopStockBalances || [];
  assert.equal(sh1PulledBals.every(b => b.shopId === 'shop-1'), true, 'QASHOP1 shopStockBalances must only contain shop-1');

  // Admin pulls since revN -> sees BOTH shop-1 & shop-2 bills WITH costs intact
  const pullResAdmin = await api(`/api/sync.php?action=pull_changes&sinceRevision=${revN}&deviceId=hq-pull-1`, {
    token: adminToken,
  });
  assert.equal(pullResAdmin.status, 200);
  assert.equal(pullResAdmin.json.canViewFinancialCosts, true);
  const adminPulledBillIds = (pullResAdmin.json.changes?.bills || []).map(b => b.id).sort();
  assert.deepEqual(adminPulledBillIds, ['p6-bill-pull-sh1', 'p6-bill-pull-sh2']);
  const adminSh1Bill = pullResAdmin.json.changes.bills.find(b => b.id === 'p6-bill-pull-sh1');
  assert.equal(adminSh1Bill.costTotal, 140, 'Admin pull must retain costTotal');

  // sinceRevision=0 and forceReset=1 trigger resetRequired: true
  const pullResetZero = await api('/api/sync.php?action=pull_changes&sinceRevision=0', { token: shop1Token });
  assert.equal(pullResetZero.status, 200);
  assert.equal(pullResetZero.json.resetRequired, true);

  const pullForceReset = await api(`/api/sync.php?action=pull_changes&sinceRevision=${revN}&forceReset=1`, { token: shop1Token });
  assert.equal(pullForceReset.status, 200);
  assert.equal(pullForceReset.json.resetRequired, true);

  // =========================================================================
  // 9. Mixed batch: valid #1 commits cleanly; invalid negative-stock, under-floor,
  //    and fractional-count ops (#2, #3, #4) roll back cleanly (422) with zero partial mutations!
  // =========================================================================
  const snapBeforeMixed = runSeeder('inspect');
  const prevSh1C60 = snapBeforeMixed.shop_stock_balances['shop-1:qa-count-60'];
  const prevSh1Floor = snapBeforeMixed.shop_stock_balances['shop-1:qa-price-floor'];
  const prevCustOrders = snapBeforeMixed.customers['QACUST1'].total_orders;
  const prevCustBal = snapBeforeMixed.customers['QACUST1'].balance;
  const prevCustPts = snapBeforeMixed.customers['QACUST1'].points;

  const mixedValidBill = makeBillPayload({
    id: 'p6-mixed-ok-1',
    billNo: 'SH1-P6-MIX1',
    customerCode: 'QACUST1',
    customerName: 'QA Credit Customer',
    qty: 2,
    baseQtyDeducted: 2,
    rate: 50, // ₹100 -> +1 pt
  });
  const mixedNegStockBill = makeBillPayload({
    id: 'p6-mixed-neg-2',
    billNo: 'SH1-P6-MIX2',
    customerCode: 'QACUST1',
    customerName: 'QA Credit Customer',
    productId: 'qa-zero-stock',
    variantId: '__base__',
    code: '9106',
    name: 'QA-ZERO-STOCK',
    qty: 1,
    baseQtyDeducted: 1,
    rate: 50,
    cost: 40,
  });
  const mixedUnderFloorBill = makeBillPayload({
    id: 'p6-mixed-floor-3',
    billNo: 'SH1-P6-MIX3',
    customerCode: 'QACUST1',
    customerName: 'QA Credit Customer',
    productId: 'qa-price-floor',
    variantId: '__base__',
    code: '9107',
    name: 'QA-PRICE-FLOOR',
    unit: 'Kg',
    qty: 1,
    baseQtyDeducted: 1,
    rate: 50, // Floor is 180!
    cost: 140,
    isGstBill: true,
    taxSlabId: 'TAX-5',
  });
  const mixedFracCountBill = makeBillPayload({
    id: 'p6-mixed-frac-4',
    billNo: 'SH1-P6-MIX4',
    customerCode: 'QACUST1',
    customerName: 'QA Credit Customer',
    qty: 1.5,
    baseQtyDeducted: 1.5,
    rate: 30,
  });

  const mixedRes = await api('/api/sync.php?action=push_operations', {
    method: 'POST',
    token: shop1Token,
    body: {
      contractVersion: '1.0',
      deviceId: 'pos-sh1-01',
      operations: [
        { operationId: 'op-mixed-ok-1', opType: 'pos_bill', localSeq: 40, payload: mixedValidBill },
        { operationId: 'op-mixed-neg-2', opType: 'pos_bill', localSeq: 41, payload: mixedNegStockBill },
        { operationId: 'op-mixed-floor-3', opType: 'pos_bill', localSeq: 42, payload: mixedUnderFloorBill },
        { operationId: 'op-mixed-frac-4', opType: 'pos_bill', localSeq: 43, payload: mixedFracCountBill },
      ],
    },
  });
  assert.equal(mixedRes.status, 200);
  const [mr1, mr2, mr3, mr4] = mixedRes.json.results;
  assert.equal(mr1.status, 'committed');
  assert.equal(mr1.httpStatus, 201);

  assert.equal(mr2.status, 'rejected');
  assert.equal(mr2.httpStatus, 422);
  assert.equal(mr2.errorCode, 'INSUFFICIENT_STOCK');

  assert.equal(mr3.status, 'rejected');
  assert.equal(mr3.httpStatus, 422);
  assert.equal(mr3.errorCode, 'PRICE_FLOOR_VIOLATION');

  assert.equal(mr4.status, 'rejected');
  assert.equal(mr4.httpStatus, 422);
  assert.equal(mr4.errorCode, 'INVALID_QUANTITY');

  const snapAfterMixed = runSeeder('inspect');
  assert.equal(snapAfterMixed.shop_stock_balances['shop-1:qa-count-60'], prevSh1C60 - 2, 'Only valid #1 must deduct qa-count-60');
  assert.equal(snapAfterMixed.shop_stock_balances['shop-1:qa-price-floor'], prevSh1Floor, 'Rejected #3 must not deduct qa-price-floor');
  assert.equal(snapAfterMixed.customers['QACUST1'].total_orders, prevCustOrders + 1, 'Only #1 increments customer orders');
  assert.equal(snapAfterMixed.customers['QACUST1'].balance, prevCustBal, 'Rejected bills must not alter customer balance');
  assert.equal(snapAfterMixed.customers['QACUST1'].points, prevCustPts + 1, 'Only #1 awards 1 loyalty point');
  const mixedBillIds = new Set(snapAfterMixed.bills.map(b => b.id));
  assert.equal(mixedBillIds.has('p6-mixed-ok-1'), true);
  assert.equal(mixedBillIds.has('p6-mixed-neg-2'), false);
  assert.equal(mixedBillIds.has('p6-mixed-floor-3'), false);
  assert.equal(mixedBillIds.has('p6-mixed-frac-4'), false);

  // =========================================================================
  // 10. Verify remaining offline opTypes via push_operations (purchase_inward,
  //     shop_transfer, return_to_hq, collect_udhar, cancel_return_bill,
  //     vendor_payment, upsert_product, upsert_shop_rates, stock_adjust)
  // =========================================================================
  const extraOpsAdmin = await api('/api/sync.php?action=push_operations', {
    method: 'POST',
    token: adminToken,
    body: {
      contractVersion: '1.0',
      deviceId: 'hq-terminal-1',
      operations: [
        {
          operationId: 'op-p6-pur-1',
          opType: 'purchase_inward',
          localSeq: 10,
          payload: {
            purchase: {
              id: 'p6-pur-1',
              invoiceNo: 'PINV-P6-1',
              date: '2026-12-29',
              vendorId: 'ven-qa-1',
              productId: 'qa-count-20',
              packType: 'Loose',
              selectedUnit: 'Nos',
              packCount: 10,
              costPerSelectedUnit: 35,
              paidAmount: 100,
              targetLocation: 'Central',
            },
          },
        },
        {
          operationId: 'op-p6-vpay-1',
          opType: 'vendor_payment',
          localSeq: 11,
          payload: {
            payment: {
              id: 'p6-vp-1',
              date: '2026-12-29',
              vendorId: 'ven-qa-1',
              vendorName: 'QA Spices Distributors',
              amount: 50,
              method: 'CASH',
              note: 'Phase6 VP',
            },
          },
        },
        {
          operationId: 'op-p6-shrates-1',
          opType: 'upsert_shop_rates',
          localSeq: 12,
          payload: {
            productId: 'qa-count-60',
            shopRates: { 'shop-1': { 'qa-c60-pcs': 32 } },
          },
        },
        {
          operationId: 'op-p6-udhar-1',
          opType: 'collect_udhar',
          localSeq: 13,
          payload: {
            customerCode: 'QACUST1',
            payment: { id: 'p6-cpay-1', date: '2026-12-29', amount: 25, method: 'CASH', note: 'Phase6 Udhar' },
          },
        },
      ],
    },
  });
  assert.equal(extraOpsAdmin.status, 200);
  for (const r of extraOpsAdmin.json.results) {
    assert.equal(r.status, 'committed', `Admin op ${r.opType} failed: ${JSON.stringify(r)}`);
  }

  const extraOpsSh1 = await api('/api/sync.php?action=push_operations', {
    method: 'POST',
    token: shop1Token,
    body: {
      contractVersion: '1.0',
      deviceId: 'pos-sh1-01',
      operations: [
        {
          operationId: 'op-p6-tr-1',
          opType: 'shop_transfer',
          localSeq: 50,
          payload: {
            operation: 'dispatch',
            transfer: {
              id: 'p6-tr-1',
              transferNo: 'TRF-P6-1',
              date: '2026-12-29',
              fromShopId: 'shop-1',
              fromShopName: 'QA Store 1',
              toShopId: 'shop-2',
              toShopName: 'QA Store 2',
              productId: 'qa-count-60',
              productName: 'QA-COUNT-60',
              qty: 5,
              unitLabel: 'Nos',
            },
          },
        },
        {
          operationId: 'op-p6-ret-hq-1',
          opType: 'return_to_hq',
          localSeq: 51,
          payload: {
            id: 'p6-rhq-1',
            productId: 'qa-count-60',
            shopId: 'shop-1',
            qty: 2,
            note: 'Phase6 return to HQ',
          },
        },
        {
          operationId: 'op-p6-cancel-1',
          opType: 'cancel_return_bill',
          localSeq: 52,
          payload: {
            billId: 'p6-mixed-ok-1',
            salesReturn: {
              id: 'p6-sr-1',
              returnNo: 'SR-P6-1',
              originalBillNo: 'SH1-P6-MIX1',
              date: '2026-12-29',
              customerName: 'QA Credit Customer',
              amount: 100,
              reason: 'Phase6 cancel return',
            },
          },
        },
      ],
    },
  });
  assert.equal(extraOpsSh1.status, 200);
  for (const r of extraOpsSh1.json.results) {
    assert.equal(r.status, 'committed', `Shop1 op ${r.opType} failed: ${JSON.stringify(r)}`);
  }

  console.log('ALL PHASE 6 HYBRID SYNC, RECONCILIATION & BUSINESS INTEGRITY TESTS PASSED!');
}

main().catch(err => {
  console.error('PHASE 6 E2E FAILED:', err);
  process.exit(1);
});

