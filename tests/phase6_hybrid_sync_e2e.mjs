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

function runSeeder(mode = 'seed', ...args) {
  const out = execFileSync('php', [path.join(ROOT, 'tests', 'seed_mysql_qa.php'), mode, ...args.map(String)], {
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

function computeInvoiceRoundOffPaise(rawPaise) {
  const safe = Math.trunc(Number(rawPaise) || 0);
  if (safe <= 0) return { netPaise: 0, roundOffPaise: 0 };
  if (safe < 100) return { netPaise: safe, roundOffPaise: 0 };
  const rem = safe % 100;
  const rupees = Math.trunc(safe / 100) + (rem >= 50 ? 1 : 0);
  const netPaise = rupees * 100;
  return { netPaise, roundOffPaise: netPaise - safe };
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
  const rawLinePaise = Math.round(rate * qty * 100 + 1e-9);
  const total = Number((rawLinePaise / 100).toFixed(2));
  const roundInfo = computeInvoiceRoundOffPaise(rawLinePaise);
  const net = Number((roundInfo.netPaise / 100).toFixed(2));
  const roundOff = Number((roundInfo.roundOffPaise / 100).toFixed(2));
  const pendingPaise = Math.round(pendingAmount * 100);
  const paid = paidAmount === null
    ? Number(((roundInfo.netPaise - pendingPaise) / 100).toFixed(2))
    : paidAmount;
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
    roundOff,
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
  // 8b. Shop-scoped revision gaps (shop-2-only revisions) & sinceRevision == currentRevision
  // =========================================================================
  const revM = pullResAdmin.json.storeRevision;
  const sh2GapOps = [1, 2, 3].map((n) => ({
    operationId: `op-sh2-gap-${n}`,
    opType: 'pos_bill',
    localSeq: 10 + n,
    payload: makeBillPayload({
      id: `p6-bill-sh2-gap-${n}`,
      billNo: `SH2-P6-GAP-${n}`,
      shopId: 'shop-2',
      shopName: 'QA Store 2',
      cashier: 'QASHOP2',
      qty: 1,
      baseQtyDeducted: 1,
      rate: 30,
    }),
  }));
  const sh2GapPush = await api('/api/sync.php?action=push_operations', {
    method: 'POST',
    token: shop2Token,
    body: {
      contractVersion: '1.0',
      deviceId: 'pos-sh2-01',
      operations: sh2GapOps,
    },
  });
  assert.equal(sh2GapPush.status, 200);
  for (const r of sh2GapPush.json.results) {
    assert.equal(r.status, 'committed', `shop-2 gap op failed: ${JSON.stringify(r)}`);
  }

  // shop-1 committed 0 changes during revM+1..revM+3 -> must NOT receive resetRequired: true
  const sh1AfterSh2Gap = await api(`/api/sync.php?action=pull_changes&sinceRevision=${revM}&deviceId=pos-sh1-01`, {
    token: shop1Token,
  });
  assert.equal(sh1AfterSh2Gap.status, 200);
  assert.equal(sh1AfterSh2Gap.json.resetRequired, false, 'shop-2-only revisions must NOT trigger resetRequired for shop-1');
  assert.equal(sh1AfterSh2Gap.json.storeRevision, revM + 3);
  assert.deepEqual(sh1AfterSh2Gap.json.changedEntities, [], 'shop-1 changedEntities must be [] after shop-2-only bills');
  assert.deepEqual(sh1AfterSh2Gap.json.changes, {}, 'shop-1 changes must be {} after shop-2-only bills');

  // Valid sinceRevision == currentRevision must cleanly return resetRequired: false
  const curRevNow = sh1AfterSh2Gap.json.storeRevision;
  const pullAtCurrent = await api(`/api/sync.php?action=pull_changes&sinceRevision=${curRevNow}&deviceId=pos-sh1-01`, {
    token: shop1Token,
  });
  assert.equal(pullAtCurrent.status, 200);
  assert.equal(pullAtCurrent.json.resetRequired, false, 'sinceRevision == currentRevision must return resetRequired: false');
  assert.equal(pullAtCurrent.json.storeRevision, curRevNow);
  assert.deepEqual(pullAtCurrent.json.changedEntities, []);
  assert.deepEqual(pullAtCurrent.json.changes, {});

  // Future sinceRevision > currentRevision must trigger resetRequired: true
  const pullFuture = await api(`/api/sync.php?action=pull_changes&sinceRevision=${curRevNow + 50}`, {
    token: shop1Token,
  });
  assert.equal(pullFuture.status, 200);
  assert.equal(pullFuture.json.resetRequired, true, 'sinceRevision > currentRevision must trigger resetRequired: true');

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

  // 10b. CR-02 + Phase 6 Combined: duplicate normalized phone (409), F1 guard (422), and Paid IST metadata via push_operations
  const cr02HybridPush = await api('/api/sync.php?action=push_operations', {
    method: 'POST',
    token: shop1Token,
    body: {
      contractVersion: '1.0',
      deviceId: 'pos-sh1-01',
      operations: [
        {
          operationId: 'op-p6-cr02-cust-dup',
          opType: 'upsert_customer',
          localSeq: 53,
          payload: {
            customer: { code: 'P6DUP1', name: 'Dup Phone', phone1: '+91 98400-99001', balance: 0, customerType: 'Retail' },
          },
        },
        {
          operationId: 'op-p6-cr02-cust-f1',
          opType: 'upsert_customer',
          localSeq: 54,
          payload: {
            customer: { code: 'F1', name: 'Walk-in Override', phone1: '', balance: 0 },
          },
        },
        {
          operationId: 'op-p6-cr02-tr-paid',
          opType: 'shop_transfer',
          localSeq: 55,
          payload: {
            operation: 'dispatch',
            transfer: {
              id: 'p6-cr02-tr-paid',
              transferNo: 'IST-P6-CR02-1',
              date: '2026-12-30',
              fromShopId: 'shop-1',
              fromShopName: 'QA Store 1',
              toShopId: 'shop-2',
              toShopName: 'QA Store 2',
              productId: 'qa-count-60',
              productName: 'QA-COUNT-60',
              qty: 2,
              unitLabel: 'Nos',
              totalValue: 180,
              paidAmount: 180,
              creditStatus: 'Settled',
              settlementMode: 'UPI',
              items: [
                {
                  productId: 'qa-count-60',
                  code: '9101',
                  productName: 'QA-COUNT-60',
                  qty: 2,
                  unitLabel: 'Nos',
                  unitRate: 90,
                  lineValue: 180,
                  displayUnit: 'Nos',
                  displayQty: 2,
                  displayRate: 90,
                  factorToBase: 1,
                },
              ],
            },
          },
        },
      ],
    },
  });
  assert.equal(cr02HybridPush.status, 200);
  assert.equal(cr02HybridPush.json.results[0].status, 'conflict');
  assert.equal(cr02HybridPush.json.results[0].httpStatus, 409);
  assert.equal(cr02HybridPush.json.results[1].status, 'rejected');
  assert.equal(cr02HybridPush.json.results[1].httpStatus, 422);
  assert.equal(cr02HybridPush.json.results[2].status, 'committed');

  const cr02HybridRecv = await api('/api/sync.php?action=push_operations', {
    method: 'POST',
    token: shop2Token,
    body: {
      contractVersion: '1.0',
      deviceId: 'pos-sh2-cr02',
      operations: [
        {
          operationId: 'op-p6-cr02-tr-recv',
          opType: 'shop_transfer',
          localSeq: 1,
          payload: {
            operation: 'receive',
            transfer: {
              id: 'p6-cr02-tr-paid',
              transferNo: 'IST-P6-CR02-1',
              fromShopId: 'shop-1',
              toShopId: 'shop-2',
              productId: 'qa-count-60',
              qty: 2,
            },
          },
        },
      ],
    },
  });
  assert.equal(cr02HybridRecv.status, 200);
  assert.equal(cr02HybridRecv.json.results[0].status, 'committed');
  const postCr02HybridStore = (await api('/api/store.php', { token: adminToken })).json.store;
  const savedP6Cr02Tr = (postCr02HybridStore.shopTransfers || []).find(t => t.id === 'p6-cr02-tr-paid');
  assert.ok(savedP6Cr02Tr && savedP6Cr02Tr.status === 'Received');
  assert.equal(savedP6Cr02Tr.creditStatus, 'Settled');
  assert.equal(savedP6Cr02Tr.paidAmount, 180);

  // =========================================================================
  // 11. Legitimate resets after admin POST /api/store.php (full_reset) & simulated pruned sync_change_log
  // =========================================================================
  const beforeResetStore = await api('/api/store.php', { token: adminToken });
  assert.equal(beforeResetStore.status, 200);
  const preResetRev = beforeResetStore.json.storeRevision;

  const fullResetRes = await api('/api/store.php', {
    method: 'POST',
    token: adminToken,
    body: {
      expectedRevision: preResetRev,
      store: beforeResetStore.json.store,
    },
  });
  assert.equal(fullResetRes.status, 200, `Admin full_reset POST /api/store.php failed: ${JSON.stringify(fullResetRes.json)}`);
  const resetRev = fullResetRes.json.storeRevision;
  assert.ok(resetRev > preResetRev, 'full_reset must bump storeRevision');

  const pullStaleAfterFullReset = await api(`/api/sync.php?action=pull_changes&sinceRevision=${preResetRev}`, { token: shop1Token });
  assert.equal(pullStaleAfterFullReset.status, 200);
  assert.equal(pullStaleAfterFullReset.json.resetRequired, true, 'Stale sinceRevision < full_reset rev must trigger resetRequired: true');
  assert.equal(pullStaleAfterFullReset.json.minAvailableRevision, resetRev);

  const pullExactAtFullReset = await api(`/api/sync.php?action=pull_changes&sinceRevision=${resetRev}`, { token: shop1Token });
  assert.equal(pullExactAtFullReset.status, 200);
  assert.equal(pullExactAtFullReset.json.resetRequired, false, 'sinceRevision == resetRev must return resetRequired: false');
  assert.deepEqual(pullExactAtFullReset.json.changedEntities, []);

  // Push 3 post-reset bills on shop-1 (revisions resetRev+1, resetRev+2, resetRev+3)
  for (let i = 1; i <= 3; i++) {
    const postRes = await api('/api/sync.php?action=push_operations', {
      method: 'POST',
      token: shop1Token,
      body: {
        contractVersion: '1.0',
        deviceId: 'pos-sh1-01',
        operations: [
          {
            operationId: `op-postreset-${i}`,
            opType: 'pos_bill',
            localSeq: 60 + i,
            payload: makeBillPayload({
              id: `p6-bill-postreset-${i}`,
              billNo: `SH1-P6-PR-${i}`,
              qty: 1,
              baseQtyDeducted: 1,
              rate: 30,
            }),
          },
        ],
      },
    });
    assert.equal(postRes.status, 200);
    assert.equal(postRes.json.results[0].status, 'committed');
  }

  // Case A: Prune resetRev+1 WHILE keeping full_reset row -> both $lastFullResetRev and pruned gap exist
  const pruneKeepReset = runSeeder('prune_sync_log', resetRev + 1, 'keep_full_reset');
  assert.equal(pruneKeepReset.ok, true);
  const pullGapWithReset = await api(`/api/sync.php?action=pull_changes&sinceRevision=${resetRev}`, { token: shop1Token });
  assert.equal(pullGapWithReset.status, 200);
  assert.equal(pullGapWithReset.json.resetRequired, true, 'Pruned post-reset log gap must trigger resetRequired: true even when full_reset row remains');
  assert.equal(pullGapWithReset.json.minAvailableRevision, resetRev + 1);

  const pullAfterGapBoundary = await api(`/api/sync.php?action=pull_changes&sinceRevision=${resetRev + 1}`, { token: shop1Token });
  assert.equal(pullAfterGapBoundary.status, 200);
  assert.equal(pullAfterGapBoundary.json.resetRequired, false);
  assert.deepEqual(
    (pullAfterGapBoundary.json.changes?.bills || []).map(b => b.id).sort(),
    ['p6-bill-postreset-2', 'p6-bill-postreset-3']
  );

  // Case B: Prune through resetRev+2 including full_reset row -> only resetRev+3 remains
  const pruneAllOld = runSeeder('prune_sync_log', resetRev + 2);
  assert.equal(pruneAllOld.ok, true);
  const pullPrunedNoReset = await api(`/api/sync.php?action=pull_changes&sinceRevision=${resetRev + 1}`, { token: shop1Token });
  assert.equal(pullPrunedNoReset.status, 200);
  assert.equal(pullPrunedNoReset.json.resetRequired, true, 'sinceRevision < minAvailableRevision after pruning must trigger resetRequired: true');
  assert.equal(pullPrunedNoReset.json.minAvailableRevision, resetRev + 2);

  const pullPrunedValid = await api(`/api/sync.php?action=pull_changes&sinceRevision=${resetRev + 2}`, { token: shop1Token });
  assert.equal(pullPrunedValid.status, 200);
  assert.equal(pullPrunedValid.json.resetRequired, false);
  assert.deepEqual(
    (pullPrunedValid.json.changes?.bills || []).map(b => b.id),
    ['p6-bill-postreset-3']
  );

  const pullPrunedCurrent = await api(`/api/sync.php?action=pull_changes&sinceRevision=${resetRev + 3}`, { token: shop1Token });
  assert.equal(pullPrunedCurrent.status, 200);
  assert.equal(pullPrunedCurrent.json.resetRequired, false);
  assert.deepEqual(pullPrunedCurrent.json.changedEntities, []);

  // =========================================================================
  // 12. Priority 4 Verification: Fingerprint parity across all 13 opTypes,
  //     nested objects, {} vs [], Tamil Unicode, negatives & 6-decimal rate/cost retention
  // =========================================================================
  const parityVectors = [
    {
      opType: 'pos_bill',
      payload: {
        id: 'fp-bill-1',
        billNo: 'SH1-FP-1',
        customerName: 'பாசுமதி அரிசி வாடிக்கையாளர்',
        discountAmount: -0,
        editHistory: [],
        metadata: {},
        items: [{ productId: 'qa-manjal-kombu', name: 'பாசுமதி அரிசி', qty: 250, unit: 'g', rate: 12.345678, cost: 0.000789, total: 3086.42 }],
        operationId: 'volatile-op-id',
        localSeq: 99,
        deviceId: 'volatile-dev',
        contractVersion: '1.0',
      },
    },
    {
      opType: 'purchase_inward',
      payload: {
        purchase: {
          id: 'fp-pur-1',
          vendorId: 'ven-qa-1',
          productId: 'qa-count-20',
          packType: 'Loose',
          selectedUnit: 'Nos',
          packCount: 100,
          costPerSelectedUnit: 12.345678,
          notes: 'பாசுமதி அரிசி கொள்முதல்',
          extra: {},
          tags: [],
        },
      },
    },
    {
      opType: 'allocate_stock',
      payload: {
        productId: 'qa-count-60',
        allocations: [{ id: 'al-fp-1', toShopId: 'shop-1', qty: 10, note: 'பாசுமதி அரிசி' }],
        meta: {},
      },
    },
    {
      opType: 'return_to_hq',
      payload: { id: 'rhq-fp-1', productId: 'qa-count-60', shopId: 'shop-1', qty: 2, note: 'பாசுமதி அரிசி திரும்பல்' },
    },
    {
      opType: 'shop_transfer',
      payload: {
        operation: 'dispatch',
        transfer: { id: 'tr-fp-1', fromShopId: 'shop-1', toShopId: 'shop-2', productId: 'qa-count-60', productName: 'பாசுமதி அரிசி', qty: 3 },
      },
    },
    {
      opType: 'collect_udhar',
      payload: {
        customerCode: 'QACUST1',
        payment: { id: 'cp-fp-1', amount: 25.5, method: 'CASH', note: 'பாசுமதி அரிசி கடன் வசூல்' },
      },
    },
    {
      opType: 'cancel_return_bill',
      payload: {
        billId: 'fp-bill-1',
        salesReturn: { id: 'sr-fp-1', amount: 100, reason: 'பாசுமதி அரிசி ரத்து' },
      },
    },
    {
      opType: 'vendor_payment',
      payload: {
        payment: { id: 'vp-fp-1', vendorId: 'ven-qa-1', amount: 50.25, method: 'UPI', note: 'பாசுமதி அரிசி' },
      },
    },
    {
      opType: 'record_pos_event',
      payload: {
        type: 'expense',
        data: { id: 'exp-fp-1', title: 'பாசுமதி அரிசி செலவு', amount: 45, delta: -12.5, meta: {}, list: [] },
      },
    },
    {
      opType: 'upsert_customer',
      payload: {
        customer: { code: 'FPTAMIL1', name: 'பாசுமதி அரிசி கடை', tamilName: 'பாசுமதி அரிசி', phone1: '9840011223', balance: -12.5 },
      },
    },
    {
      opType: 'upsert_product',
      payload: {
        product: {
          id: 'fp-prod-1',
          code: '9999',
          name: 'Basmati Rice',
          tamilName: 'பாசுமதி அரிசி',
          rate: 12.345678,
          extraRates: [],
          variants: [],
          shopRates: {},
          shopStocks: {},
        },
      },
    },
    {
      opType: 'upsert_shop_rates',
      payload: {
        productId: 'qa-count-60',
        shopRates: { 'shop-1': { __base__: 31.5, 'qa-c60-pcs': 31.5 }, 'shop-2': {} },
      },
    },
    {
      opType: 'stock_adjust',
      payload: {
        productId: 'qa-count-60',
        delta: -12.5,
        shopStocks: { 'shop-1': 50, 'shop-2': 25 },
        metadata: { emptyMap: {}, emptyList: [], note: 'பாசுமதி அரிசி' },
      },
    },
  ];
  assert.equal(new Set(parityVectors.map(v => v.opType)).size, 13, 'Parity suite must cover all 13 opTypes');

  const phpParityScript = `
    require ${JSON.stringify(path.join(ROOT, 'api', 'db.php'))};
    $vectors = json_decode(stream_get_contents(STDIN), false);
    $out = [];
    foreach ($vectors as $v) {
      $out[] = compute_contract_fingerprint((string) $v->opType, $v->payload);
    }
    echo json_encode($out);
  `;
  const phpHashes = JSON.parse(
    execFileSync('php', ['-r', phpParityScript], {
      cwd: ROOT,
      input: JSON.stringify(parityVectors),
      encoding: 'utf8',
    })
  );
  assert.equal(phpHashes.length, parityVectors.length);
  for (let i = 0; i < parityVectors.length; i++) {
    const jsHash = computeContractFingerprint(parityVectors[i].opType, parityVectors[i].payload);
    assert.equal(phpHashes[i], jsHash, `PHP vs JS fingerprint parity mismatch for opType=${parityVectors[i].opType}`);
  }

  // Real HTTP commit & DB retention of Tamil Unicode, {} vs [], 6-decimal purchase cost & 6-decimal POS bill rate/cost
  const p4ProdPayload = {
    product: {
      id: 'qa-p4-tamil',
      code: '9199',
      name: 'Basmati QA',
      tamilName: 'பாசுமதி அரிசி',
      category: 'Groceries',
      unit: 'Kg',
      boxSize: 25,
      purchasePrice: 90,
      mrp: 130,
      rate: 110,
      wholesaleRate: 100,
      branchRate: 105,
      centralStock: 10,
      lowStockThreshold: 2,
      extraRates: [],
      variants: [],
      shopRates: {},
      shopStocks: {},
      taxSlabId: 'tax-0',
    },
  };
  const p4PurPayload = {
    purchase: {
      id: 'p6-pur-6dec',
      invoiceNo: 'PINV-P6-6DEC',
      date: '2026-12-29',
      vendorId: 'ven-qa-1',
      productId: 'qa-count-20',
      packType: 'Loose',
      selectedUnit: 'Nos',
      packCount: 100,
      costPerSelectedUnit: 12.345678,
      paidAmount: 50,
      targetLocation: 'Central',
      notes: 'பாசுமதி அரிசி',
    },
  };
  const p4BillPayload = makeBillPayload({
    id: 'p6-bill-p4-6dec',
    billNo: 'SH1-P6-6DEC',
    customerCode: 'P6CUST1',
    customerName: 'பாசுமதி அரிசி வாடிக்கையாளர்',
    productId: 'qa-manjal-kombu',
    variantId: '__base__',
    code: '9109',
    name: 'பாசுமதி அரிசி - QA-MANJAL-KOMBU',
    unit: 'g',
    qty: 250,
    factorToBase: 0.001,
    baseQtyDeducted: 0.25,
    rate: 12.345678, // 250 * 12.345678 = 3086.4195 -> 3086.42
    cost: 0.00078,   // 0.78 / Kg * 0.001 = 0.00078 / g
  });
  p4BillPayload.editHistory = [];
  p4BillPayload.nestedEmpty = {};

  const revBeforeP4 = (await api(`/api/sync.php?action=pull_changes&sinceRevision=${resetRev + 3}`, { token: adminToken })).json.storeRevision;

  const p4AdminPush = await api('/api/sync.php?action=push_operations', {
    method: 'POST',
    token: adminToken,
    body: {
      contractVersion: '1.0',
      deviceId: 'hq-terminal-1',
      operations: [
        {
          operationId: 'op-p4-prod-1',
          opType: 'upsert_product',
          localSeq: 20,
          fingerprint: computeContractFingerprint('upsert_product', p4ProdPayload),
          payload: p4ProdPayload,
        },
        {
          operationId: 'op-p4-pur-6dec',
          opType: 'purchase_inward',
          localSeq: 21,
          fingerprint: computeContractFingerprint('purchase_inward', p4PurPayload),
          payload: p4PurPayload,
        },
      ],
    },
  });
  assert.equal(p4AdminPush.status, 200);
  for (const r of p4AdminPush.json.results) {
    assert.equal(r.status, 'committed', `Priority 4 admin op ${r.opType} failed: ${JSON.stringify(r)}`);
  }

  // Verify settlement rounding boundary policy (< ₹1 preserves 2 decimals; >= ₹1 rounds nearest rupee HALF_UP)
  assert.deepEqual(computeInvoiceRoundOffPaise(49), { netPaise: 49, roundOffPaise: 0 });
  assert.deepEqual(computeInvoiceRoundOffPaise(99), { netPaise: 99, roundOffPaise: 0 });
  assert.deepEqual(computeInvoiceRoundOffPaise(100), { netPaise: 100, roundOffPaise: 0 });
  assert.deepEqual(computeInvoiceRoundOffPaise(149), { netPaise: 100, roundOffPaise: -49 });
  assert.deepEqual(computeInvoiceRoundOffPaise(150), { netPaise: 200, roundOffPaise: 50 });
  assert.deepEqual(computeInvoiceRoundOffPaise(308642), { netPaise: 308600, roundOffPaise: -42 });

  // Verify authoritative 6-decimal settlement & rounding reconciliation on p4BillPayload
  assert.equal(p4BillPayload.grossAmount, 3086.42);
  assert.equal(p4BillPayload.roundOff, -0.42);
  assert.equal(p4BillPayload.netAmount, 3086);
  assert.equal(p4BillPayload.paidAmount, 3086);
  assert.equal(p4BillPayload.pendingAmount, 0);

  const p4SubRupeeBill = makeBillPayload({
    id: 'p6-bill-sub1',
    billNo: 'SH1-P6-SUB1',
    customerCode: 'P6CUST1',
    customerName: 'Sub-Rupee Customer',
    productId: 'qa-manjal-kombu',
    variantId: '__base__',
    code: '9109',
    name: 'QA-MANJAL-KOMBU',
    unit: 'g',
    qty: 250,
    factorToBase: 0.001,
    baseQtyDeducted: 0.25,
    rate: 0.00196, // 250 * 0.00196 = 0.49 (< ₹1 preserves 2-decimal settlement)
    cost: 0.00078,
  });
  assert.equal(p4SubRupeeBill.grossAmount, 0.49);
  assert.equal(p4SubRupeeBill.roundOff, 0);
  assert.equal(p4SubRupeeBill.netAmount, 0.49);

  const p4HalfUpBill = makeBillPayload({
    id: 'p6-bill-halfup',
    billNo: 'SH1-P6-HLF',
    customerCode: 'P6CUST1',
    customerName: 'Half-Up Customer',
    productId: 'qa-manjal-kombu',
    variantId: '__base__',
    code: '9109',
    name: 'QA-MANJAL-KOMBU',
    unit: 'g',
    qty: 250,
    factorToBase: 0.001,
    baseQtyDeducted: 0.25,
    rate: 0.006, // 250 * 0.006 = 1.50 (>= ₹1 HALF_UP -> ₹2.00, roundOff +0.50)
    cost: 0.00078,
  });
  assert.equal(p4HalfUpBill.grossAmount, 1.5);
  assert.equal(p4HalfUpBill.roundOff, 0.5);
  assert.equal(p4HalfUpBill.netAmount, 2);

  const p4ShopPush = await api('/api/sync.php?action=push_operations', {
    method: 'POST',
    token: shop1Token,
    body: {
      contractVersion: '1.0',
      deviceId: 'pos-sh1-01',
      operations: [
        {
          operationId: 'op-p4-bill-6dec',
          opType: 'pos_bill',
          localSeq: 70,
          fingerprint: computeContractFingerprint('pos_bill', p4BillPayload),
          payload: p4BillPayload,
        },
        {
          operationId: 'op-p4-bill-sub1',
          opType: 'pos_bill',
          localSeq: 71,
          fingerprint: computeContractFingerprint('pos_bill', p4SubRupeeBill),
          payload: p4SubRupeeBill,
        },
        {
          operationId: 'op-p4-bill-halfup',
          opType: 'pos_bill',
          localSeq: 72,
          fingerprint: computeContractFingerprint('pos_bill', p4HalfUpBill),
          payload: p4HalfUpBill,
        },
      ],
    },
  });
  assert.equal(p4ShopPush.status, 200);
  for (const r of p4ShopPush.json.results) {
    assert.equal(r.status, 'committed', `Priority 4 rounding bill ${r.operationId} failed: ${JSON.stringify(r)}`);
  }

  const inspectP4 = runSeeder('inspect');
  const p4BillItem = inspectP4.bill_items.find(it => it.bill_id === 'p6-bill-p4-6dec');
  assert.ok(p4BillItem, 'Priority 4 6-decimal bill item must exist in bill_items');
  assert.equal(Number(p4BillItem.rate), 12.345678, 'bill_items.rate must retain full 6-decimal precision without paise truncation');
  assert.equal(Number(p4BillItem.cost), 0.00078, 'bill_items.cost must retain sub-paisa weighted gram/kg precision without paise truncation');
  assert.equal(p4BillItem.name, 'பாசுமதி அரிசி - QA-MANJAL-KOMBU', 'Tamil Unicode item name must survive MySQL round-trip');
  const p4BillHdr = inspectP4.bills.find(b => b.id === 'p6-bill-p4-6dec');
  assert.equal(Number(p4BillHdr.gross_amount), 3086.42);
  assert.equal(Number(p4BillHdr.net_amount), 3086);
  const subBillHdr = inspectP4.bills.find(b => b.id === 'p6-bill-sub1');
  assert.equal(Number(subBillHdr.net_amount), 0.49, 'Sub-rupee bill must keep 2-decimal settlement ₹0.49');
  const halfUpHdr = inspectP4.bills.find(b => b.id === 'p6-bill-halfup');
  assert.equal(Number(halfUpHdr.net_amount), 2, '₹1.50 bill must settle HALF_UP at ₹2.00');

  const p4Purchase = inspectP4.purchases.find(p => p.id === 'p6-pur-6dec');
  assert.ok(p4Purchase, 'Priority 4 6-decimal purchase must exist in purchases');
  assert.equal(Number(p4Purchase.cost_per_unit), 12.345678, 'purchases.cost_per_unit must retain full 6-decimal precision');

  const p4PullAdmin = await api(`/api/sync.php?action=pull_changes&sinceRevision=${revBeforeP4}&deviceId=hq-pull-1`, {
    token: adminToken,
  });
  assert.equal(p4PullAdmin.status, 200);
  const pulledP4Bill = (p4PullAdmin.json.changes?.bills || []).find(b => b.id === 'p6-bill-p4-6dec');
  assert.ok(pulledP4Bill, 'Admin pull_changes must return Priority 4 6-decimal bill');
  assert.equal(pulledP4Bill.customerName, 'பாசுமதி அரிசி வாடிக்கையாளர்');
  assert.equal(pulledP4Bill.grossAmount, 3086.42);
  assert.equal(pulledP4Bill.roundOff, -0.42);
  assert.equal(pulledP4Bill.netAmount, 3086);
  assert.equal(pulledP4Bill.items[0].rate, 12.345678, 'Pulled bill item rate must retain 6-decimal precision');
  assert.equal(pulledP4Bill.items[0].cost, 0.00078, 'Pulled bill item cost must retain sub-paisa weighted precision');
  const pulledP4Prod = (p4PullAdmin.json.changes?.products || []).find(p => p.id === 'qa-p4-tamil');
  assert.equal(pulledP4Prod?.tamilName, 'பாசுமதி அரிசி');

  console.log('ALL PHASE 6 HYBRID SYNC, RECONCILIATION & BUSINESS INTEGRITY TESTS PASSED!');
}

main().catch(err => {
  console.error('PHASE 6 E2E FAILED:', err);
  process.exit(1);
});

