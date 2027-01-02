/**
 * Production-Equivalent Real PHP 8 + Real MySQL 8.0 HTTP Integration Suite
 * Exercises actual api/*.php scripts served over PHP built-in server against real MySQL InnoDB!
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

function verifySignedOfflineGrantBundle(payload, expectedRole, expectedShopId, label) {
  assert.equal(payload.offlineGrantAvailable, true, `${label}: offlineGrantAvailable must be true`);
  assert.equal(payload.offlineGrant?.v, 2, `${label}: offlineGrant.v must be 2`);
  assert.equal(payload.offlineGrant?.role, expectedRole, `${label}: offlineGrant.role mismatch`);
  if (expectedShopId) {
    assert.equal(payload.offlineGrant?.shopId, expectedShopId, `${label}: offlineGrant.shopId mismatch`);
  }
  assert.equal(typeof payload.offlineGrantCanonical, 'string', `${label}: offlineGrantCanonical required`);
  assert.ok(payload.offlineGrantCanonical.length > 0, `${label}: offlineGrantCanonical non-empty`);
  assert.equal(typeof payload.offlineGrantSig, 'string', `${label}: offlineGrantSig required`);
  assert.ok(payload.offlineGrantSig.length > 0, `${label}: offlineGrantSig non-empty`);
  assert.equal(payload.offlineGrantPubKeyJwk?.kty, 'EC', `${label}: P-256 EC JWK kty`);
  assert.equal(payload.offlineGrantPubKeyJwk?.crv, 'P-256', `${label}: P-256 EC JWK crv`);

  const pubKey = crypto.createPublicKey({ key: payload.offlineGrantPubKeyJwk, format: 'jwk' });
  const sigBytes = Buffer.from(payload.offlineGrantSig, 'base64url');
  assert.equal(sigBytes.length, 64, `${label}: P1363 ECDSA P-256 signature must be 64 bytes`);
  const validSig = crypto.verify(
    'sha256',
    Buffer.from(payload.offlineGrantCanonical, 'utf8'),
    { key: pubKey, dsaEncoding: 'ieee-p1363' },
    sigBytes
  );
  assert.equal(validSig, true, `${label}: ECDSA P-256 signature must verify over offlineGrantCanonical`);

  const tamperedValid = crypto.verify(
    'sha256',
    Buffer.from(`${payload.offlineGrantCanonical} `, 'utf8'),
    { key: pubKey, dsaEncoding: 'ieee-p1363' },
    sigBytes
  );
  assert.equal(tamperedValid, false, `${label}: tampered offlineGrantCanonical must fail ECDSA verification`);
  return payload.offlineGrantPubKeyJwk;
}

const BASE = process.env.PHP_QA_BASE_URL || 'http://127.0.0.1:8085';
const ROOT = path.resolve(import.meta.dirname, '..');

function runSeeder(mode = 'seed') {
  const out = execFileSync('php', [path.join(ROOT, 'tests', 'seed_mysql_qa.php'), mode], {
    cwd: ROOT,
    encoding: 'utf8'
  });
  return JSON.parse(out.trim().split('\n').pop());
}

async function api(urlPath, { method = 'GET', token = null, body = null, headers: extraHeaders = {} } = {}) {
  const headers = { 'Content-Type': 'application/json', ...extraHeaders };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${BASE}${urlPath}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined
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
    body: { username, password }
  });
  assert.equal(r.status, 200, `Real PHP auth failed for ${username}: ${JSON.stringify(r.json)}`);
  return r.json.token;
}

async function main() {
  const seedMeta = runSeeder('seed');
  assert.equal(seedMeta.ok, true);
  const creds = JSON.parse(fs.readFileSync(seedMeta.credsPath, 'utf8'));

  const adminToken = await login('QAADMIN', creds.admin);
  const shop1Token = await login('QASHOP1', creds.shop1);
  const shop2Token = await login('QASHOP2', creds.shop2);
  const staffToken = await login('QASTAFF', creds.staff);

  const ledger = [];

  // 1. Initial MySQL state check
  let dbSnap = runSeeder('inspect');
  assert.equal(dbSnap.products['qa-count-60'].central_stock, 600);
  assert.equal(dbSnap.shop_stock_balances['shop-1:qa-count-60'] || 0, 0);
  ledger.push({ step: 'Initial MySQL Seed', hq: 600, sh1: 0, mv: 'SEED' });

  // 2. Op 1: Allocate 2 Boxes (120 Nos) -> SH1
  const allocOp1Id = 'alloc-php-op1';
  assert.equal((await api('/api/delta.php?action=allocate_stock', {
    method: 'POST',
    token: adminToken,
    body: {
      productId: 'qa-count-60',
      allocations: [{ id: allocOp1Id, date: '2026-12-19', toShopId: 'shop-1', toShopName: 'QA Store 1', qty: 120, note: 'Real PHP Op 1' }]
    }
  })).status, 200);
  dbSnap = runSeeder('inspect');
  assert.equal(dbSnap.products['qa-count-60'].central_stock, 480);
  assert.equal(dbSnap.products['qa-count-60'].shop_stocks['shop-1'], 120);
  assert.equal(dbSnap.shop_stock_balances['shop-1:qa-count-60'], 120);
  ledger.push({ step: 'Op 1: Allocate 2 Box -> SH1', hq: 480, sh1: 120, mv: 'ALLOCATE' });

  // 3. Op 2: Bill 1 Box + 1 PCS (61 Nos) at SH1 -> SH1 59, HQ 480
  const billOp2Id = 'bill-php-op2';
  assert.equal((await api('/api/pos_bill.php', {
    method: 'POST',
    token: shop1Token,
    body: {
      id: billOp2Id, billNo: 'SH1-PHP-1', shopId: 'shop-1', date: '2026-12-19', time: '22:45 PM',
      customerCode: 'F1', customerName: 'Cash', cashier: 'QASHOP1',
      itemsCount: 2, totalQty: 2, grossAmount: 1680, discountAmount: 0, netAmount: 1680, paidAmount: 1680, pendingAmount: 0, paymentMode: 'CASH',
      items: [
        { productId: 'qa-count-60__qa-c60-box', variantId: 'qa-c60-box', code: '9101-S1', name: 'QA-COUNT-60 Box', qty: 1, baseQtyDeducted: 60, rate: 1650, total: 1650 },
        { productId: 'qa-count-60__qa-c60-pcs', variantId: 'qa-c60-pcs', code: '9101-S2', name: 'QA-COUNT-60 PCS', qty: 1, baseQtyDeducted: 1, rate: 30, total: 30 }
      ]
    }
  })).status, 201);
  dbSnap = runSeeder('inspect');
  assert.equal(dbSnap.products['qa-count-60'].central_stock, 480);
  assert.equal(dbSnap.shop_stock_balances['shop-1:qa-count-60'], 59);
  ledger.push({ step: 'Op 2: Bill 1 Box + 1 PCS', hq: 480, sh1: 59, mv: 'SALE' });

  // 4. Op 3: Return 59 Nos -> HQ (with explicit idempotency key)
  const retHqId = 'ret-php-op3';
  assert.equal((await api('/api/delta.php?action=return_to_hq', {
    method: 'POST',
    token: adminToken,
    body: { id: retHqId, productId: 'qa-count-60', shopId: 'shop-1', qty: 59, note: 'Real PHP Op 3 Return' }
  })).status, 200);
  // Idempotent retry on return_to_hq must NOT error or double-move stock
  const retRetry = await api('/api/delta.php?action=return_to_hq', {
    method: 'POST',
    token: adminToken,
    body: { id: retHqId, productId: 'qa-count-60', shopId: 'shop-1', qty: 59, note: 'Real PHP Op 3 Retry' }
  });
  assert.equal(retRetry.status, 200);
  assert.equal(retRetry.json.idempotent, true);

  dbSnap = runSeeder('inspect');
  assert.equal(dbSnap.products['qa-count-60'].central_stock, 539);
  assert.equal(dbSnap.shop_stock_balances['shop-1:qa-count-60'], 0);
  ledger.push({ step: 'Op 3: Return 59 Nos -> HQ', hq: 539, sh1: 0, mv: 'SHOP_TO_HQ_RETURN' });

  // 5. Op 4: Full Sales Return on billOp2Id (send spoofed productUpdates -> PHP MUST ignore spoof and restore exact 61 Nos from bill_items + bill_metadata!)
  assert.equal((await api('/api/delta.php?action=cancel_return_bill', {
    method: 'POST',
    token: shop1Token,
    body: {
      billId: billOp2Id,
      salesReturn: { id: 'sr-php-op4', returnNo: 'SR-PHP-1', originalBillNo: 'SH1-PHP-1', date: '2026-12-19', shopId: 'shop-1', shopName: 'QA Store 1', customerName: 'Cash', amount: 1680 },
      productUpdates: [{ id: 'qa-count-60', currentStock: 99999, shopStocks: { 'shop-1': 99999, 'shop-2': 8888 } }]
    }
  })).status, 200);
  dbSnap = runSeeder('inspect');
  assert.equal(dbSnap.products['qa-count-60'].central_stock, 539);
  assert.equal(dbSnap.shop_stock_balances['shop-1:qa-count-60'], 61);
  assert.equal(dbSnap.shop_stock_balances['shop-2:qa-count-60'] || 0, 0);
  const srMove = dbSnap.stock_movements.find(m => m.movement_type === 'SALES_RETURN' && m.reference_id === 'sr-php-op4');
  assert.equal(srMove.product_id, 'qa-count-60');
  assert.equal(Number(srMove.qty), 61);
  ledger.push({ step: 'Op 4: Full Sales Return', hq: 539, sh1: 61, mv: 'SALES_RETURN' });

  // 6. Security & Exploit Verification against Real PHP + MySQL
  // 6a. Negative qty stock-mint exploit rejected 422
  assert.equal((await api('/api/pos_bill.php', {
    method: 'POST', token: shop1Token,
    body: {
      id: 'bill-neg-exploit', billNo: 'SH1-NEG-1', shopId: 'shop-1', itemsCount: 1, totalQty: 1, netAmount: 30, paidAmount: 30, pendingAmount: 0,
      items: [{ productId: 'qa-count-60', code: '9101', name: 'QA-COUNT-60', qty: -5, baseQtyDeducted: -5, rate: 30, total: 30 }]
    }
  })).status, 422);

  // 6b. Scaled floor spoof ({qty: 100000, baseQtyDeducted: 1, rate: 0.01, total: 10}) rejected 422
  assert.equal((await api('/api/pos_bill.php', {
    method: 'POST', token: shop1Token,
    body: {
      id: 'bill-floor-spoof', billNo: 'SH1-SPF-1', shopId: 'shop-1', itemsCount: 1, totalQty: 100000, netAmount: 10, paidAmount: 10, pendingAmount: 0,
      items: [{ productId: 'qa-price-floor', code: '9107', name: 'QA-PRICE-FLOOR', qty: 100000, baseQtyDeducted: 1, rate: 0.01, total: 10 }]
    }
  })).status, 422);

  // 6b-bis. STK-01: 4-decimal 12.5g (0.0125 Kg) is rejected 422, while exact 3-decimal 100g (0.100 Kg) succeeds 201
  assert.equal((await api('/api/delta.php?action=allocate_stock', {
    method: 'POST', token: adminToken,
    body: { productId: 'qa-weight-50', allocations: [{ id: 'alloc-w50-compat', toShopId: 'shop-1', qty: 1 }] }
  })).status, 200);
  assert.equal((await api('/api/pos_bill.php', {
    method: 'POST', token: shop1Token,
    body: {
      id: 'bill-w50-4dec-rej', billNo: 'SH1-W50-R1', shopId: 'shop-1', itemsCount: 1, totalQty: 12.5, grossAmount: 2.25, discountAmount: 0, costTotal: 1.755, netAmount: 2.25, paidAmount: 2.25, pendingAmount: 0,
      items: [{ productId: 'qa-weight-50__qa-w50-kg', variantId: 'qa-w50-kg', code: '9103-S2', name: 'QA-WEIGHT-50 Kg [g]', unit: 'g', qty: 12.5, factorToBase: 0.001, baseQtyDeducted: 0.0125, rate: 0.18, cost: 0.14, total: 2.25 }]
    }
  })).status, 422);
  assert.equal((await api('/api/pos_bill.php', {
    method: 'POST', token: shop1Token,
    body: {
      id: 'bill-w50-compat', billNo: 'SH1-W50-C1', shopId: 'shop-1', itemsCount: 1, totalQty: 100, grossAmount: 18, discountAmount: 0, costTotal: 14, netAmount: 18, paidAmount: 18, pendingAmount: 0,
      items: [{ productId: 'qa-weight-50__qa-w50-kg', variantId: 'qa-w50-kg', code: '9103-S2', name: 'QA-WEIGHT-50 Kg [g]', unit: 'g', qty: 100, factorToBase: 0.001, baseQtyDeducted: 0.1, rate: 0.18, cost: 0.14, total: 18 }]
    }
  })).status, 201);

  // 6c. Mid-cart failure rolls back Line 1 in MySQL atomically!
  const beforeSh1Stock = runSeeder('inspect').shop_stock_balances['shop-1:qa-count-60'];
  assert.equal((await api('/api/pos_bill.php', {
    method: 'POST', token: shop1Token,
    body: {
      id: 'bill-atomic-rb', billNo: 'SH1-RB-1', shopId: 'shop-1', itemsCount: 2, totalQty: 2, netAmount: 80, paidAmount: 80, pendingAmount: 0,
      items: [
        { productId: 'qa-count-60__qa-c60-pcs', variantId: 'qa-c60-pcs', code: '9101-S2', name: 'QA-COUNT-60 PCS', qty: 1, baseQtyDeducted: 1, rate: 30, total: 30 },
        { productId: 'qa-zero-stock', code: '9106', name: 'QA-ZERO-STOCK', qty: 1, baseQtyDeducted: 1, rate: 50, total: 50 }
      ]
    }
  })).status, 422);
  assert.equal(runSeeder('inspect').shop_stock_balances['shop-1:qa-count-60'], beforeSh1Stock, 'Atomic rollback must restore Line 1 stock');

  // 6d. INV-01 numeric bounds & type juggling rejected 422 (no HTTP 500 SQLSTATE 22003!)
  assert.equal((await api('/api/delta.php?action=allocate_stock', {
    method: 'POST', token: adminToken,
    body: { productId: 'qa-count-20', allocations: [{ id: 'alloc-giant', toShopId: 'shop-1', qty: '99999999999999999999' }] }
  })).status, 422);
  assert.equal((await api('/api/delta.php?action=upsert_product', {
    method: 'POST', token: adminToken,
    body: { product: { id: 'qa-count-20', code: '9102', name: 'QA-COUNT-20', rate: ['bad'], centralStock: 120 } }
  })).status, 422);

  // 6e. Allocate batch duplicate same-id must deduct ONLY once!
  const dupAlloc = await api('/api/delta.php?action=allocate_stock', {
    method: 'POST', token: adminToken,
    body: {
      productId: 'qa-count-20',
      allocations: [
        { id: 'alloc-batch-dup', toShopId: 'shop-1', toShopName: 'QA Store 1', qty: 10 },
        { id: 'alloc-batch-dup', toShopId: 'shop-1', toShopName: 'QA Store 1', qty: 10 }
      ]
    }
  });
  assert.equal(dupAlloc.status, 200);
  dbSnap = runSeeder('inspect');
  assert.equal(dbSnap.products['qa-count-20'].central_stock, 110, 'Duplicate ID in same batch must only deduct once (120 -> 110)');

  // 6f. Shop-to-Shop transfer Dispatch -> Receive & anti-spoof/cross-shop hijack guard
  const trId = 'ist-php-1';
  assert.equal((await api('/api/delta.php?action=shop_transfer', {
    method: 'POST', token: shop1Token,
    body: {
      operation: 'dispatch',
      transfer: { id: trId, transferNo: 'IST-PHP-1', date: '2026-12-19', fromShopId: 'shop-1', toShopId: 'shop-2', productId: 'qa-count-20', qty: 4, reason: 'Real PHP IST' },
      productUpdates: [{ productId: 'qa-count-20', shopStocks: { 'shop-1': 9999, 'shop-2': 9999 } }] // spoofed!
    }
  })).status, 200);
  // Restricted QASTAFF cannot transfer; SH2 cannot hijack SH1 dispatch
  assert.equal((await api('/api/delta.php?action=shop_transfer', {
    method: 'POST', token: staffToken,
    body: { operation: 'dispatch', transfer: { id: 'ist-unauth', fromShopId: 'shop-1', toShopId: 'shop-2', productId: 'qa-count-20', qty: 1 } }
  })).status, 403);
  assert.equal((await api('/api/delta.php?action=shop_transfer', {
    method: 'POST', token: shop2Token,
    body: { operation: 'receive', transfer: { id: trId, fromShopId: 'shop-1', toShopId: 'shop-2', productId: 'qa-count-20', qty: 4 } }
  })).status, 200);
  dbSnap = runSeeder('inspect');
  assert.equal(dbSnap.shop_stock_balances['shop-1:qa-count-20'], 6, 'Server must compute SH1 10 -> 6 despite spoofed 9999');
  assert.equal(dbSnap.shop_stock_balances['shop-2:qa-count-20'], 4, 'Server must compute SH2 0 -> 4');

  // 7. Real overlapping InnoDB SELECT ... FOR UPDATE concurrency race on QA-LEGACY-BOX (10 Box HQ)
  const [race1, race2] = await Promise.all([
    api('/api/delta.php?action=allocate_stock', {
      method: 'POST', token: adminToken,
      body: { productId: 'qa-legacy-box', allocations: [{ id: 'alloc-mysql-race-1', toShopId: 'shop-1', qty: 7 }] }
    }),
    api('/api/delta.php?action=allocate_stock', {
      method: 'POST', token: adminToken,
      body: { productId: 'qa-legacy-box', allocations: [{ id: 'alloc-mysql-race-2', toShopId: 'shop-2', qty: 7 }] }
    })
  ]);
  const raceStatuses = [race1.status, race2.status].sort();
  assert.deepEqual(raceStatuses, [200, 422], `Expected InnoDB lock serialization [200, 422], got ${JSON.stringify(raceStatuses)}`);

  // 8. Silent Admin Audit Persistence in MySQL (HQ_CORRECTION & PRICE_CHANGE)
  assert.equal((await api('/api/delta.php?action=upsert_product', {
    method: 'POST', token: adminToken,
    body: {
      product: {
        id: 'qa-price-floor', code: '9107', name: 'QA-PRICE-FLOOR', unit: 'Kg', boxSize: 25,
        purchasePrice: 140, mrp: 200, rate: 180.01, wholesaleRate: 180, branchRate: 180,
        centralStock: 49, shopRates: { 'shop-1': { '__base__': 185 } }, variants: []
      },
      preserveShopStocks: true
    }
  })).status, 200);

  dbSnap = runSeeder('inspect');
  assert.ok(dbSnap.admin_audit_logs.some(a => a.action_type === 'HQ_CORRECTION'));
  assert.ok(dbSnap.admin_audit_logs.some(a => a.action_type === 'PRICE_CHANGE'));

  // 9. POS-02 Weighted Pricing (₹1/Kg -> 250g = ₹0.25, 1g = ₹0.00 valid pass, spoofed 50g = ₹0.00 422 reject, 0.1255 Kg -> 0.126 conservation, lossless rate/cost metadata reload)
  assert.equal((await api('/api/pos_bill.php', {
    method: 'POST', token: shop1Token,
    body: {
      id: 'bill-wt-spoof-0', billNo: 'SH1-WT-BAD0', shopId: 'shop-1', date: '2026-12-20', time: '10:00 AM',
      customerCode: 'F1', customerName: 'Cash', cashier: 'QASHOP1',
      itemsCount: 1, totalQty: 250, grossAmount: 0, discountAmount: 0, netAmount: 0, paidAmount: 0, pendingAmount: 0, paymentMode: 'CASH',
      items: [{ productId: 'qa-manjal-kombu', code: '9109', name: 'QA-MANJAL-KOMBU [g]', unit: 'g', factorToBase: 0.001, baseQtyDeducted: 0.25, qty: 250, rate: 0, total: 0 }]
    }
  })).status, 422, 'Sub-paise ₹0.00 spoof against ₹0.001/g floor must be rejected 422');

  assert.equal((await api('/api/pos_bill.php', {
    method: 'POST', token: shop1Token,
    body: {
      id: 'bill-wt-spoof-50g', billNo: 'SH1-WT-BAD50', shopId: 'shop-1', date: '2026-12-20', time: '10:01 AM',
      customerCode: 'F1', customerName: 'Cash', cashier: 'QASHOP1',
      itemsCount: 1, totalQty: 50, grossAmount: 0, discountAmount: 0, netAmount: 0, paidAmount: 0, pendingAmount: 0, paymentMode: 'CASH',
      items: [{ productId: 'qa-manjal-kombu', code: '9109', name: 'QA-MANJAL-KOMBU [g]', unit: 'g', factorToBase: 0.001, baseQtyDeducted: 0.05, qty: 50, rate: 0.001, total: 0 }]
    }
  })).status, 422, 'Tampered ₹0.00 line total on 50g @ ₹0.001/g (min ₹0.05) must be rejected 422');

  assert.equal((await api('/api/pos_bill.php', {
    method: 'POST', token: shop1Token,
    body: {
      id: 'bill-wt-250g', billNo: 'SH1-WT-250G', shopId: 'shop-1', date: '2026-12-20', time: '10:02 AM',
      customerCode: 'F1', customerName: 'Cash', cashier: 'QASHOP1',
      itemsCount: 1, totalQty: 250, grossAmount: 0.25, discountAmount: 0, costTotal: 0.2, netAmount: 0.25, paidAmount: 0.25, pendingAmount: 0, paymentMode: 'CASH',
      items: [{ productId: 'qa-manjal-kombu', code: '9109', name: 'QA-MANJAL-KOMBU [g]', unit: 'g', factorToBase: 0.001, baseQtyDeducted: 0.25, qty: 250, rate: 0.001, cost: 0.00078, total: 0.25 }]
    }
  })).status, 201, 'Valid ₹1/Kg x 250g = ₹0.25 must save cleanly');

  assert.equal((await api('/api/pos_bill.php', {
    method: 'POST', token: shop1Token,
    body: {
      id: 'bill-wt-1g', billNo: 'SH1-WT-1G', shopId: 'shop-1', date: '2026-12-20', time: '10:03 AM',
      customerCode: 'F1', customerName: 'Cash', cashier: 'QASHOP1',
      itemsCount: 1, totalQty: 1, grossAmount: 0, discountAmount: 0, costTotal: 0, netAmount: 0, paidAmount: 0, pendingAmount: 0, paymentMode: 'CASH',
      items: [{ productId: 'qa-manjal-kombu', code: '9109', name: 'QA-MANJAL-KOMBU [g]', unit: 'g', factorToBase: 0.001, baseQtyDeducted: 0.001, qty: 1, rate: 0.001, cost: 0.00078, total: 0 }]
    }
  })).status, 201, 'Legitimate 1g @ ₹0.001/g whose rounded monetary total is ₹0.00 must be accepted');

  // POS-03 & STK-01: Fractional discrete unit (1.5 Nos) and 4-decimal non-3-dec (0.1255 Kg) must be rejected with 422
  assert.equal((await api('/api/pos_bill.php', {
    method: 'POST', token: shop1Token,
    body: {
      id: 'bill-pos03-frac', billNo: 'SH1-FRAC-1', shopId: 'shop-1', date: '2026-12-20', time: '10:03 AM',
      customerCode: 'F1', customerName: 'Cash', cashier: 'QASHOP1',
      itemsCount: 1, totalQty: 1.5, grossAmount: 66, discountAmount: 0, costTotal: 45, netAmount: 66, paidAmount: 66, pendingAmount: 0, paymentMode: 'CASH',
      items: [{ productId: 'qa-count-20', code: '9105', name: 'QA-COUNT-20', unit: 'Nos', factorToBase: 1, baseQtyDeducted: 1.5, qty: 1.5, rate: 44, cost: 30, total: 66 }]
    }
  })).status, 422, 'POS-03: 1.5 Nos must be rejected by PHP with 422');

  assert.equal((await api('/api/pos_bill.php', {
    method: 'POST', token: shop1Token,
    body: {
      id: 'bill-wt-4dec-rej', billNo: 'SH1-WT-01255', shopId: 'shop-1', date: '2026-12-20', time: '10:04 AM',
      customerCode: 'F1', customerName: 'Cash', cashier: 'QASHOP1',
      itemsCount: 1, totalQty: 0.1255, grossAmount: 23.22, discountAmount: 0, costTotal: 17.57, netAmount: 23, paidAmount: 23, pendingAmount: 0, paymentMode: 'CASH',
      items: [{ productId: 'qa-price-floor', code: '9107', name: 'QA-PRICE-FLOOR', unit: 'Kg', factorToBase: 1, baseQtyDeducted: 0.126, qty: 0.1255, rate: 185, cost: 140, total: 23.22 }]
    }
  })).status, 422, 'STK-01: 0.1255 Kg must be rejected by PHP with 422');

  // Accepted 3-decimal weighted sale (0.125 Kg) -> zero drift
  assert.equal((await api('/api/pos_bill.php', {
    method: 'POST', token: shop1Token,
    body: {
      id: 'bill-wt-3dec-ok', billNo: 'SH1-WT-0125', shopId: 'shop-1', date: '2026-12-20', time: '10:05 AM',
      customerCode: 'F1', customerName: 'Cash', cashier: 'QASHOP1',
      itemsCount: 1, totalQty: 0.125, grossAmount: 23.13, discountAmount: 0, costTotal: 17.5, netAmount: 23, roundOff: -0.13, paidAmount: 23, pendingAmount: 0, paymentMode: 'CASH',
      items: [{ productId: 'qa-price-floor', code: '9107', name: 'QA-PRICE-FLOOR', unit: 'Kg', factorToBase: 1, baseQtyDeducted: 0.125, qty: 0.125, rate: 185, cost: 140, total: 23.13 }]
    }
  })).status, 201, 'STK-01: 0.125 Kg weighted line must persist cleanly');

  // CON-01: Concurrent / duplicate collect_udhar must reject over-collection & prevent double-recording
  assert.equal((await api('/api/pos_bill.php', {
    method: 'POST', token: shop1Token,
    body: {
      id: 'bill-udhar-con', billNo: 'SH1-UDHAR-1', shopId: 'shop-1', date: '2026-12-20', time: '10:06 AM',
      customerCode: 'C900', customerName: 'QA Credit', cashier: 'QASHOP1',
      itemsCount: 1, totalQty: 1, grossAmount: 185, discountAmount: 0, costTotal: 140, netAmount: 185, paidAmount: 0, pendingAmount: 185, paymentMode: 'CREDIT',
      items: [{ productId: 'qa-price-floor', code: '9107', name: 'QA-PRICE-FLOOR', unit: 'Kg', factorToBase: 1, baseQtyDeducted: 1, qty: 1, rate: 185, cost: 140, total: 185 }]
    }
  })).status, 201);
  const [ud1, ud2] = await Promise.all([
    api('/api/delta.php?action=collect_udhar', {
      method: 'POST', token: adminToken,
      body: { customerCode: 'C900', payment: { id: 'cpay-con-1', date: '2026-12-20', time: '10:07 AM', customerCode: 'C900', customerName: 'QA Credit', billNo: 'SH1-UDHAR-1', amount: 185, method: 'CASH' } }
    }),
    api('/api/delta.php?action=collect_udhar', {
      method: 'POST', token: adminToken,
      body: { customerCode: 'C900', payment: { id: 'cpay-con-2', date: '2026-12-20', time: '10:07 AM', customerCode: 'C900', customerName: 'QA Credit', billNo: 'SH1-UDHAR-1', amount: 185, method: 'CASH' } }
    })
  ]);
  assert.deepEqual([ud1.status, ud2.status].sort(), [200, 422], 'CON-01: Concurrent overlapping collect_udhar must serialize and reject over-collection');

  // Phase 0/1: Order Edit Approval Revision Safety (forged new-bill edit ignored, 403 non-admin, 409 stale, 200 exact, server actor/timestamp, duplicate idempotency, approvalHistory preserved)
  assert.equal((await api('/api/pos_bill.php', {
    method: 'POST', token: shop1Token,
    body: {
      id: 'bill-edit-rev', billNo: 'SH1-EDIT-REV', shopId: 'shop-1', date: '2026-12-20', time: '10:08 AM',
      customerCode: 'F1', customerName: 'Cash', cashier: 'QASHOP1',
      itemsCount: 1, totalQty: 1, grossAmount: 185, discountAmount: 0, costTotal: 140, netAmount: 185, paidAmount: 185, pendingAmount: 0, paymentMode: 'CASH',
      isEdited: true, editCount: 5,
      items: [{ productId: 'qa-price-floor', code: '9107', name: 'QA-PRICE-FLOOR', unit: 'Kg', factorToBase: 1, baseQtyDeducted: 1, qty: 1, rate: 185, cost: 140, total: 185 }]
    }
  })).status, 201);
  const storeAfterNewForged = (await api('/api/store.php', { token: adminToken })).json.store;
  const newForgedBill = storeAfterNewForged.bills.find(b => b.id === 'bill-edit-rev');
  assert.equal(Boolean(newForgedBill.isEdited), false, 'New bill must ignore forged isEdited');
  assert.equal(Number(newForgedBill.editCount || 0), 0, 'New bill must ignore forged editCount');

  assert.equal((await api('/api/pos_bill.php', {
    method: 'POST', token: shop1Token,
    body: {
      id: 'bill-edit-rev', billNo: 'SH1-EDIT-REV', shopId: 'shop-1', date: '2026-12-20', time: '10:08 AM',
      customerCode: 'F1', customerName: 'Cash', cashier: 'QASHOP1',
      itemsCount: 1, totalQty: 1, grossAmount: 185, discountAmount: 0, costTotal: 140, netAmount: 185, paidAmount: 185, pendingAmount: 0, paymentMode: 'UPI',
      isEdited: true, editCount: 99, editHistory: [{ editedAt: '2026-12-20T10:08:00Z', editedBy: 'QASHOP1', previousNet: 185, newNet: 185, previousPayment: 'CASH', newPayment: 'UPI', summary: 'Payment CASH -> UPI' }],
      items: [{ productId: 'qa-price-floor', code: '9107', name: 'QA-PRICE-FLOOR', unit: 'Kg', factorToBase: 1, baseQtyDeducted: 1, qty: 1, rate: 185, cost: 140, total: 185 }]
    }
  })).status, 201);
  assert.equal((await api('/api/delta.php?action=approve_bill_edit', {
    method: 'POST', token: shop1Token,
    body: { billId: 'bill-edit-rev', approvedEditCount: 1 }
  })).status, 403, 'Non-admin cannot approve bill edits');
  assert.equal((await api('/api/delta.php?action=approve_bill_edit', {
    method: 'POST', token: adminToken,
    body: { billId: 'bill-edit-rev', approvedEditCount: 99 }
  })).status, 409, 'Stale/mismatched edit revision must be rejected with 409');
  assert.equal((await api('/api/delta.php?action=approve_bill_edit', {
    method: 'POST', token: adminToken,
    body: { billId: 'bill-edit-rev', approvedEditCount: 1 }
  })).status, 200, 'Exact edit revision v1 approval must succeed');
  assert.equal((await api('/api/pos_bill.php', {
    method: 'POST', token: shop1Token,
    body: {
      id: 'bill-edit-rev', billNo: 'SH1-EDIT-REV', shopId: 'shop-1', date: '2026-12-20', time: '10:08 AM',
      customerCode: 'F1', customerName: 'Cash', cashier: 'QASHOP1',
      itemsCount: 1, totalQty: 1, grossAmount: 185, discountAmount: 0, costTotal: 140, netAmount: 185, paidAmount: 185, pendingAmount: 0, paymentMode: 'CARD',
      isEdited: true, editCount: 2, approvedEditCount: 2, editApprovedAt: '2026-12-20T10:09:30Z',
      editHistory: [
        { editedAt: '2026-12-20T10:09:00Z', editedBy: 'QASHOP1', previousNet: 185, newNet: 185, previousPayment: 'UPI', newPayment: 'CARD', summary: 'Payment UPI -> CARD' },
        { editedAt: '2026-12-20T10:08:00Z', editedBy: 'QASHOP1', previousNet: 185, newNet: 185, previousPayment: 'CASH', newPayment: 'UPI', summary: 'Payment CASH -> UPI' }
      ],
      items: [{ productId: 'qa-price-floor', code: '9107', name: 'QA-PRICE-FLOOR', unit: 'Kg', factorToBase: 1, baseQtyDeducted: 1, qty: 1, rate: 185, cost: 140, total: 185 }]
    }
  })).status, 201);
  const storeAfterForgedEdit = (await api('/api/store.php', { token: adminToken })).json.store;
  const forgedBillCheck = storeAfterForgedEdit.bills.find(b => b.id === 'bill-edit-rev');
  assert.equal(Number(forgedBillCheck.editCount), 2, 'Server editCount must be 2');
  assert.equal(Number(forgedBillCheck.approvedEditCount), 1, 'Client-supplied approvedEditCount in pos_bill.php must NOT forge approval');
  assert.equal((await api('/api/delta.php?action=approve_bill_edit', {
    method: 'POST', token: adminToken,
    body: { billId: 'bill-edit-rev', approvedEditCount: 1 }
  })).status, 409, 'Approving stale v1 after concurrent v2 edit must return 409 Conflict');
  const approveV2First = await api('/api/delta.php?action=approve_bill_edit', {
    method: 'POST', token: adminToken,
    body: { billId: 'bill-edit-rev', approvedEditCount: 2, editApprovedAt: '1999-01-01T00:00:00Z' }
  });
  assert.equal(approveV2First.status, 200, 'Approving v2 edit must succeed');
  assert.equal(approveV2First.json.editApprovedBy, 'QAADMIN', 'Approving actor must be derived from authenticated server identity');
  assert.notEqual(approveV2First.json.editApprovedAt, '1999-01-01T00:00:00Z', 'Approval timestamp must be server-generated');
  const approveV2Dup = await api('/api/delta.php?action=approve_bill_edit', {
    method: 'POST', token: adminToken,
    body: { billId: 'bill-edit-rev', approvedEditCount: 2 }
  });
  assert.equal(approveV2Dup.status, 200, 'Duplicate approval of v2 must be safe/idempotent');
  assert.equal(approveV2Dup.json.idempotent, true);
  assert.equal(approveV2Dup.json.editApprovedAt, approveV2First.json.editApprovedAt, 'Duplicate approval must preserve original timestamp');
  assert.equal(approveV2Dup.json.editApprovedBy, approveV2First.json.editApprovedBy, 'Duplicate approval must preserve original actor');
  const storeAfterV2Approve = (await api('/api/store.php', { token: adminToken })).json.store;
  const approvedV2Bill = storeAfterV2Approve.bills.find(b => b.id === 'bill-edit-rev');
  assert.equal(Number(approvedV2Bill.approvedEditCount), 2, 'v2 approval must persist after independent retrieval');
  assert.equal(approvedV2Bill.editApprovedBy, 'QAADMIN');
  assert.ok(approvedV2Bill.editApprovedAt, 'editApprovedAt must persist');
  assert.ok(Array.isArray(approvedV2Bill.approvalHistory) && approvedV2Bill.approvalHistory.length >= 2, 'approvalHistory must retain previous revisions');
  assert.equal(approvedV2Bill.editHistory.length, 2, 'Historical edit information must be retained');

  // 14. Phase 0 Closure Gate: UOM Persistence (baseUnitId, semanticType, canonicalCode, isDefaultCount),
  //     Nos -> Pcs & Kg -> Kilogram rename, 3 Box (20) + 2 Pcs = 62 Pcs sale & return, weighted Bag
  const renamedBaseUnits = [
    { id: 'unit-seed-1', code: 'U-01', name: 'Kilogram', description: 'Standard UOM', semanticType: 'weight', canonicalCode: 'KG' },
    { id: 'unit-seed-2', code: 'U-02', name: 'g', description: 'Standard UOM', semanticType: 'weight', canonicalCode: 'G' },
    { id: 'unit-seed-3', code: 'U-03', name: 'L', description: 'Standard UOM', semanticType: 'volume', canonicalCode: 'L' },
    { id: 'unit-seed-4', code: 'U-04', name: 'ml', description: 'Standard UOM', semanticType: 'volume', canonicalCode: 'ML' },
    { id: 'unit-seed-5', code: 'U-05', name: 'Pcs', description: 'Standard UOM', semanticType: 'count', canonicalCode: 'NOS', isDefaultCount: true },
    { id: 'unit-seed-6', code: 'U-06', name: 'Box', description: 'Standard UOM', semanticType: 'pack', canonicalCode: 'BOX' },
    { id: 'unit-seed-7', code: 'U-07', name: 'Bag', description: 'Weighted Sack', semanticType: 'weight', canonicalCode: 'KG' }
  ];
  assert.equal((await api('/api/delta.php?action=save_erp_state', {
    method: 'POST', token: adminToken,
    body: { erpState: { baseUnits: renamedBaseUnits } }
  })).status, 200, 'Saving renamed Base Units with semantic metadata must succeed');

  const syncAfterUomRes = await api('/api/sync.php?action=catalog', { token: shop1Token });
  assert.equal(syncAfterUomRes.status, 200);
  const syncAfterUom = syncAfterUomRes.json;
  const syncedPcsUnit = (syncAfterUom.catalog?.baseUnits || []).find(u => u.id === 'unit-seed-5');
  assert.equal(syncedPcsUnit?.name, 'Pcs');
  assert.equal(syncedPcsUnit?.semanticType, 'count');
  assert.equal(syncedPcsUnit?.canonicalCode, 'NOS');
  assert.equal(syncedPcsUnit?.isDefaultCount, true);

  assert.equal((await api('/api/delta.php?action=upsert_product', {
    method: 'POST', token: adminToken,
    body: {
      product: {
        id: 'qa-uom-pcs', code: '9201', name: 'QA-UOM-PCS', category: 'Spices',
        unit: 'Pcs', baseUnitId: 'unit-seed-5', boxSize: 20, purchasePrice: 10, mrp: 20, rate: 15,
        wholesaleRate: 14, branchRate: 15, centralStock: 100, shopStocks: { 'shop-1': 100 }, lowStockThreshold: 5, taxSlabId: 'tax-0',
        variants: [
          { id: 'qa-uom-pcs-box', code: '9201-BOX', label: 'QA-UOM-PCS Box', unit: 'Box', factorToBase: 20, stockMode: 'master', mrp: 400, rate: 300, wholesaleRate: 280, branchRate: 300 },
          { id: 'qa-uom-pcs-one', code: '9201-PCS', label: 'QA-UOM-PCS Pcs', unit: 'Pcs', factorToBase: 1, stockMode: 'master', mrp: 20, rate: 15, wholesaleRate: 14, branchRate: 15 }
        ]
      }
    }
  })).status, 200);
  assert.equal((await api('/api/delta.php?action=upsert_product', {
    method: 'POST', token: adminToken,
    body: {
      product: {
        id: 'qa-uom-bag', code: '9202', name: 'QA-UOM-BAG', category: 'Spices',
        unit: 'Bag', baseUnitId: 'unit-seed-7', boxSize: 1, purchasePrice: 40, mrp: 60, rate: 50,
        wholesaleRate: 48, branchRate: 50, centralStock: 10, shopStocks: { 'shop-1': 10 }, lowStockThreshold: 2, taxSlabId: 'tax-0'
      }
    }
  })).status, 200);

  const storeAfterUomProd = (await api('/api/store.php', { token: adminToken })).json.store;
  const reloadedUomProd = storeAfterUomProd.products.find(p => p.id === 'qa-uom-pcs');
  assert.equal(reloadedUomProd?.baseUnitId, 'unit-seed-5', 'Product baseUnitId must survive server write/read round trip');

  // Spoofed semanticType / baseQtyDeducted on fractional Pcs must still be rejected by PHP
  assert.equal((await api('/api/pos_bill.php', {
    method: 'POST', token: shop1Token,
    body: {
      id: 'bill-uom-frac-fail', billNo: 'SH1-UOM-FAIL', shopId: 'shop-1', date: '2026-12-20', time: '10:15 AM',
      customerCode: 'F1', customerName: 'Cash', cashier: 'QASHOP1',
      itemsCount: 1, totalQty: 1.5, grossAmount: 22.5, discountAmount: 0, costTotal: 15, netAmount: 22.5, paidAmount: 22.5, pendingAmount: 0, paymentMode: 'CASH',
      items: [{ productId: 'qa-uom-pcs__qa-uom-pcs-one', variantId: 'qa-uom-pcs-one', code: '9201-PCS', name: 'QA-UOM-PCS Pcs', unit: 'Pcs', semanticType: 'weight', factorToBase: 1, baseQtyDeducted: 1.5, qty: 1.5, rate: 15, cost: 10, total: 22.5 }]
    }
  })).status, 422, 'Fractional Pcs must be rejected even with spoofed semanticType');

  // 3 Box (20) + 2 Pcs = 62 Pcs sale
  assert.equal((await api('/api/pos_bill.php', {
    method: 'POST', token: shop1Token,
    body: {
      id: 'bill-uom-62', billNo: 'SH1-UOM-62', shopId: 'shop-1', date: '2026-12-20', time: '10:16 AM',
      customerCode: 'F1', customerName: 'Cash', cashier: 'QASHOP1',
      itemsCount: 2, totalQty: 5, grossAmount: 930, discountAmount: 0, costTotal: 620, netAmount: 930, paidAmount: 930, pendingAmount: 0, paymentMode: 'CASH',
      items: [
        { productId: 'qa-uom-pcs__qa-uom-pcs-box', variantId: 'qa-uom-pcs-box', code: '9201-BOX', name: 'QA-UOM-PCS Box', unit: 'Box', factorToBase: 20, baseQtyDeducted: 60, qty: 3, rate: 300, cost: 200, total: 900 },
        { productId: 'qa-uom-pcs__qa-uom-pcs-one', variantId: 'qa-uom-pcs-one', code: '9201-PCS', name: 'QA-UOM-PCS Pcs', unit: 'Pcs', factorToBase: 1, baseQtyDeducted: 2, qty: 2, rate: 15, cost: 10, total: 30 }
      ]
    }
  })).status, 201, '3 Box (20) + 2 Pcs sale must succeed');
  let uomSnap = runSeeder('inspect');
  assert.equal(uomSnap.shop_stock_balances['shop-1:qa-uom-pcs'], 38, '100 - 62 = 38 Pcs remaining after 3 Box + 2 Pcs sale');

  // Return 62 Pcs via cancel_return_bill
  assert.equal((await api('/api/delta.php?action=cancel_return_bill', {
    method: 'POST', token: shop1Token,
    body: {
      billId: 'bill-uom-62',
      salesReturn: { id: 'sr-uom-62', returnNo: 'SR-UOM-62', originalBillNo: 'SH1-UOM-62', date: '2026-12-20', shopId: 'shop-1', shopName: 'QA Store 1', customerName: 'Cash', amount: 930, reason: 'Closure gate UOM return' }
    }
  })).status, 200);
  uomSnap = runSeeder('inspect');
  assert.equal(uomSnap.shop_stock_balances['shop-1:qa-uom-pcs'], 100, 'Sales return must restore exact 62 Pcs (38 + 62 = 100)');

  // Weighted Bag retains weight-based semantics and FIN-01 >= ₹1 nearest-rupee rounding (12.50 -> 13, +0.50 roundOff)
  assert.equal((await api('/api/pos_bill.php', {
    method: 'POST', token: shop1Token,
    body: {
      id: 'bill-uom-bag', billNo: 'SH1-UOM-BAG', shopId: 'shop-1', date: '2026-12-20', time: '10:18 AM',
      customerCode: 'F1', customerName: 'Cash', cashier: 'QASHOP1',
      itemsCount: 1, totalQty: 0.25, grossAmount: 12.5, discountAmount: 0, costTotal: 10, roundOff: 0.5, netAmount: 13, paidAmount: 13, pendingAmount: 0, paymentMode: 'CASH',
      items: [{ productId: 'qa-uom-bag', code: '9202', name: 'QA-UOM-BAG', unit: 'Bag', factorToBase: 1, baseQtyDeducted: 0.25, qty: 0.25, rate: 50, cost: 40, total: 12.5 }]
    }
  })).status, 201, 'Weighted Bag must accept 0.250 quantity');
  uomSnap = runSeeder('inspect');
  assert.equal(uomSnap.shop_stock_balances['shop-1:qa-uom-bag'], 9.75, '10 - 0.25 = 9.75 Bag');

  // 15. Phase 01 (v1.20.5) Full Isolated Business Lifecycle:
  //     100 Nos HQ -> Supplier -> PO (20x30, stock unchanged) -> Over-receipt rollback (422) ->
  //     GRN 20 (HQ 120, liability 600) -> Lost ack retry (idempotent, no double stock/liability) ->
  //     Changed payload same opId (409) -> Cross-branch receipt isolation -> Allocate 60 SH1 (60/60) ->
  //     Stale full-store snapshot rejected (409) -> Independent reauth reload
  const p1ProdPayload = {
    operationId: 'p1-op-prod-1',
    product: {
      id: 'p1-life-prod', code: '9301', name: 'P1-LIFE-COUNT', category: 'Spices',
      unit: 'Pcs', baseUnitId: 'unit-seed-5', boxSize: 20, purchasePrice: 30, mrp: 44, rate: 44,
      wholesaleRate: 40, branchRate: 42, centralStock: 100, shopStocks: {}, lowStockThreshold: 10, taxSlabId: 'tax-0'
    }
  };
  const p1Prod1 = await api('/api/delta.php?action=upsert_product', { method: 'POST', token: adminToken, body: p1ProdPayload });
  assert.equal(p1Prod1.status, 200, 'Create P1-LIFE product with 100 HQ stock');
  const p1ProdReplay = await api('/api/delta.php?action=upsert_product', { method: 'POST', token: adminToken, body: p1ProdPayload });
  assert.equal(p1ProdReplay.status, 200);
  assert.equal(p1ProdReplay.json.idempotent, true, 'Repeated identical product opId must replay receipt');
  const p1ProdConflict = await api('/api/delta.php?action=upsert_product', {
    method: 'POST', token: adminToken,
    body: { ...p1ProdPayload, product: { ...p1ProdPayload.product, centralStock: 999 } }
  });
  assert.equal(p1ProdConflict.status, 409, 'Changed payload with same operationId must return 409 Conflict');

  assert.equal((await api('/api/delta.php?action=upsert_vendor', {
    method: 'POST', token: adminToken,
    body: { operationId: 'p1-op-vend-1', vendor: { id: 'p1-life-vend', code: 'SUP-P1', name: 'P1 Test Supplier', phone: '9000000001', category: 'Spices' } }
  })).status, 200, 'Create P1 supplier');

  const p1PoPayload = {
    operationId: 'p1-op-po-1',
    purchaseOrder: {
      id: 'p1-life-po', poNumber: 'PO-P1-001', vendorId: 'p1-life-vend', productId: 'p1-life-prod',
      orderedQty: 20, unitCost: 30, taxRatePct: 0, targetLocation: 'Central', date: '2026-12-20'
    }
  };
  assert.equal((await api('/api/delta.php?action=create_purchase_order', { method: 'POST', token: adminToken, body: p1PoPayload })).status, 200);
  let p1Snap = runSeeder('inspect');
  assert.equal(p1Snap.products['p1-life-prod'].central_stock, 100, 'PO creation must NOT increase HQ stock');

  // Atomic rollback on over-receipt (25 > 20)
  assert.equal((await api('/api/delta.php?action=confirm_grn', {
    method: 'POST', token: adminToken,
    body: { operationId: 'p1-op-grn-bad', poId: 'p1-life-po', grnId: 'p1-life-grn-bad', receivedQty: 25, paidNow: 0, batchNo: 'P1-BAD-LOT' }
  })).status, 422, 'Over-receipt GRN must fail atomically with 422');
  p1Snap = runSeeder('inspect');
  assert.equal(p1Snap.products['p1-life-prod'].central_stock, 100, 'Failed GRN must not change HQ stock');

  // Valid GRN 20 Nos @ ₹30 (₹600 unpaid liability)
  const p1GrnPayload = {
    operationId: 'p1-op-grn-1',
    poId: 'p1-life-po', grnId: 'p1-life-grn-1', grnNo: 'GRN-P1-001',
    receivedQty: 20, paidNow: 0, batchNo: 'P1-LOT-1', binCode: 'A1-SPICE', date: '2026-12-20'
  };
  const p1GrnRes = await api('/api/delta.php?action=confirm_grn', { method: 'POST', token: adminToken, body: p1GrnPayload });
  assert.equal(p1GrnRes.status, 200, 'GRN 20 Nos must commit');
  assert.equal(p1GrnRes.json.centralStock, 120, 'Post-GRN HQ stock must be 120');
  assert.equal(p1GrnRes.json.vendorBalanceDue, 600, 'Supplier liability must be ₹600');

  // Simulate lost acknowledgment & repeat delivery
  const p1GrnReplay = await api('/api/delta.php?action=confirm_grn', { method: 'POST', token: adminToken, body: p1GrnPayload });
  assert.equal(p1GrnReplay.status, 200);
  assert.equal(p1GrnReplay.json.idempotent, true, 'Duplicate GRN retry must replay stored receipt');
  assert.equal(p1GrnReplay.json.centralStock, 120, 'Duplicate GRN must NOT double HQ stock');
  assert.equal(p1GrnReplay.json.vendorBalanceDue, 600, 'Duplicate GRN must NOT double liability');

  // Changed payload with same GRN opId -> 409
  assert.equal((await api('/api/delta.php?action=confirm_grn', {
    method: 'POST', token: adminToken,
    body: { ...p1GrnPayload, receivedQty: 10 }
  })).status, 409, 'Changed GRN payload with same opId must return 409');

  // Authorized operation receipt lookup (Admin sees it; SHOP1 scope does NOT)
  const adminRec = await api('/api/delta.php?action=operation_receipt&operationId=p1-op-grn-1', { token: adminToken });
  assert.equal(adminRec.json.found, true, 'Admin must retrieve own GRN receipt');
  const shop1Rec = await api('/api/delta.php?action=operation_receipt&operationId=p1-op-grn-1', { token: shop1Token });
  assert.equal(shop1Rec.status, 403, 'SHOP1 must not see HQ operation receipt (403)');

  // Allocate 60 Nos HQ -> SH1 (60 / 60 / Total 120)
  const p1AllocPayload = {
    operationId: 'p1-op-alloc-1',
    productId: 'p1-life-prod',
    allocations: [{ id: 'p1-alloc-60', date: '2026-12-20', toShopId: 'shop-1', toShopName: 'QA Store 1', productName: 'P1-LIFE-COUNT', qty: 60, unitLabel: 'Pcs', note: 'P1 Lifecycle D1' }]
  };
  assert.equal((await api('/api/delta.php?action=allocate_stock', { method: 'POST', token: adminToken, body: p1AllocPayload })).status, 200);
  const p1AllocReplay = await api('/api/delta.php?action=allocate_stock', { method: 'POST', token: adminToken, body: p1AllocPayload });
  assert.equal(p1AllocReplay.status, 200);
  assert.equal(p1AllocReplay.json.idempotent, true, 'Repeated allocation opId must replay receipt');

  // Stale full-store snapshot protection: missing expectedRevision AND stale expectedRevision: 1 must both return 409
  const currentStoreRes = await api('/api/store.php', { token: adminToken });
  assert.ok(currentStoreRes.json.storeRevision > 1, 'storeRevision must have incremented');
  const missingRevRes = await api('/api/store.php', {
    method: 'POST', token: adminToken,
    body: { store: currentStoreRes.json.store }
  });
  assert.equal(missingRevRes.status, 409, 'Full-store snapshot missing expectedRevision must be rejected with 409');
  const staleStoreRes = await api('/api/store.php', {
    method: 'POST', token: adminToken,
    body: { expectedRevision: 1, store: currentStoreRes.json.store }
  });
  assert.equal(staleStoreRes.status, 409, 'Stale full-store snapshot must be rejected with 409');

  // Unchanged invoice retry must NOT increment editCount
  const unchangedRetryRes = await api('/api/pos_bill.php', {
    method: 'POST', token: shop1Token,
    body: {
      id: 'bill-edit-rev', billNo: 'SH1-EDIT-REV', shopId: 'shop-1', date: '2026-12-20', time: '10:08 AM',
      customerCode: 'F1', customerName: 'Cash', cashier: 'QASHOP1',
      itemsCount: 1, totalQty: 1, grossAmount: 185, discountAmount: 0, costTotal: 140, netAmount: 185, paidAmount: 185, pendingAmount: 0, paymentMode: 'CARD',
      isEdited: true, editCount: 99,
      editHistory: [
        { editedAt: '2026-12-20T10:09:00Z', editedBy: 'QASHOP1', previousNet: 185, newNet: 185, previousPayment: 'UPI', newPayment: 'CARD', summary: 'Payment UPI -> CARD' },
        { editedAt: '2026-12-20T10:08:00Z', editedBy: 'QASHOP1', previousNet: 185, newNet: 185, previousPayment: 'CASH', newPayment: 'UPI', summary: 'Payment CASH -> UPI' }
      ],
      items: [{ productId: 'qa-price-floor', code: '9107', name: 'QA-PRICE-FLOOR', unit: 'Kg', factorToBase: 1, baseQtyDeducted: 1, qty: 1, rate: 185, cost: 140, total: 185 }]
    }
  });
  assert.equal(unchangedRetryRes.status, 201);
  assert.equal(unchangedRetryRes.json.unchangedRetry, true, 'Unchanged retry must report unchangedRetry=true');
  const storeAfterUnchangedRetry = (await api('/api/store.php', { token: adminToken })).json;
  const unchangedBill = storeAfterUnchangedRetry.store.bills.find(b => b.id === 'bill-edit-rev');
  assert.equal(Number(unchangedBill.editCount), 2, 'Unchanged invoice retry must NOT increment editCount');

  // Full-store replacement with valid expectedRevision must preserve server bill_metadata approval integrity
  const forgedStoreCopy = structuredClone(storeAfterUnchangedRetry.store);
  const targetBillInCopy = forgedStoreCopy.bills.find(b => b.id === 'bill-edit-rev');
  targetBillInCopy.editCount = 0;
  targetBillInCopy.approvedEditCount = 99;
  targetBillInCopy.editApprovedBy = 'SPOOFED';
  assert.equal((await api('/api/store.php', {
    method: 'POST', token: adminToken,
    body: { expectedRevision: storeAfterUnchangedRetry.storeRevision, store: forgedStoreCopy }
  })).status, 200);
  const storeAfterValidSnapshot = (await api('/api/store.php', { token: adminToken })).json.store;
  const protectedBill = storeAfterValidSnapshot.bills.find(b => b.id === 'bill-edit-rev');
  assert.equal(Number(protectedBill.editCount), 2, 'Full-store write must preserve server editCount');
  assert.equal(Number(protectedBill.approvedEditCount), 2, 'Full-store write must preserve server approvedEditCount');
  assert.equal(protectedBill.editApprovedBy, 'QAADMIN', 'Full-store write must preserve server editApprovedBy');

  // Partial GRN + concurrent duplicate operation_id check
  assert.equal((await api('/api/delta.php?action=create_purchase_order', {
    method: 'POST', token: adminToken,
    body: {
      operationId: 'p1-op-po-partial',
      purchaseOrder: {
        id: 'p1-po-partial', poNumber: 'PO-P1-PART', vendorId: 'p1-life-vend', productId: 'p1-life-prod',
        orderedQty: 20, unitCost: 30, taxRatePct: 0, targetLocation: 'Central', date: '2026-12-20'
      }
    }
  })).status, 200);
  const partialGrnPayload = {
    operationId: 'p1-op-grn-part-1',
    poId: 'p1-po-partial', grnId: 'p1-grn-part-1', grnNo: 'GRN-P1-P1',
    receivedQty: 8, paidNow: 0, batchNo: 'P1-PART-LOT1', binCode: 'A1-SPICE', date: '2026-12-20'
  };
  const [dupA, dupB] = await Promise.all([
    api('/api/delta.php?action=confirm_grn', { method: 'POST', token: adminToken, body: partialGrnPayload }),
    api('/api/delta.php?action=confirm_grn', { method: 'POST', token: adminToken, body: partialGrnPayload })
  ]);
  const dupStatuses = [dupA.status, dupB.status].sort();
  assert.deepEqual(dupStatuses, [200, 200], `Both concurrent duplicate GRNs must return HTTP 200 cleanly (got ${dupA.status}/${dupB.status})`);
  const snapAfterPart1 = runSeeder('inspect');
  assert.equal(snapAfterPart1.products['p1-life-prod'].central_stock, 68, 'Partial GRN (8) must yield HQ 60 + 8 = 68');
  const part2Res = await api('/api/delta.php?action=confirm_grn', {
    method: 'POST', token: adminToken,
    body: {
      operationId: 'p1-op-grn-part-2',
      poId: 'p1-po-partial', grnId: 'p1-grn-part-2', grnNo: 'GRN-P1-P2',
      receivedQty: 12, paidNow: 0, batchNo: 'P1-PART-LOT2', binCode: 'A1-SPICE', date: '2026-12-20'
    }
  });
  assert.equal(part2Res.status, 200);
  assert.equal(part2Res.json.purchaseOrder.status, 'GRN Completed', 'Remaining 12 closes partial PO');

  // 16. Root-Cause Closure Gate E2E:
  //     (a) SYNC-01G: return_to_hq, save_erp_state, shop_transfer, pos_bill.php, poll_live all bump/return storeRevision
  const revBeforeMutations = (await api('/api/store.php', { token: adminToken })).json.storeRevision;
  const erpSaveRes = await api('/api/delta.php?action=save_erp_state', {
    method: 'POST', token: adminToken,
    body: { erpState: { loyaltyEarnPer100: 2 } }
  });
  assert.equal(erpSaveRes.status, 200);
  assert.ok(erpSaveRes.json.storeRevision > revBeforeMutations, 'save_erp_state must bump and return storeRevision');

  const retHqRes = await api('/api/delta.php?action=return_to_hq', {
    method: 'POST', token: adminToken,
    body: {
      productId: 'p1-life-prod', shopId: 'shop-1', qty: 5,
      allocation: { id: 'p1-ret-hq-5', date: '2026-12-20', fromLocation: 'shop-1', toShopId: 'HQ', toShopName: 'HQ Warehouse', productName: 'P1-LIFE-COUNT', qty: 5, unitLabel: 'Pcs', note: 'Return 5 to HQ' }
    }
  });
  assert.equal(retHqRes.status, 200);
  assert.ok(retHqRes.json.storeRevision > erpSaveRes.json.storeRevision, 'return_to_hq must bump and return storeRevision');
  // Re-allocate those 5 back to shop-1 so downstream balance stays HQ 80 / SH1 60
  const realloc5 = await api('/api/delta.php?action=allocate_stock', {
    method: 'POST', token: adminToken,
    body: {
      operationId: 'p1-op-realloc-5', productId: 'p1-life-prod',
      allocations: [{ id: 'p1-alloc-back-5', date: '2026-12-20', toShopId: 'shop-1', toShopName: 'QA Store 1', productName: 'P1-LIFE-COUNT', qty: 5, unitLabel: 'Pcs', note: 'Restore 5' }]
    }
  });
  assert.equal(realloc5.status, 200);

  const pollLiveRes = await api('/api/delta.php?action=poll_live', { token: adminToken });
  assert.equal(pollLiveRes.status, 200);
  assert.equal(pollLiveRes.json.storeRevision, realloc5.json.storeRevision, 'poll_live must include current storeRevision');

  //     (b) P0-UOM-01 PHP: 0.5 Box on a Kilogram Master must be rejected with 422; upsert_shop_rates must preserve baseUnitId
  assert.equal((await api('/api/delta.php?action=upsert_shop_rates', {
    method: 'POST', token: adminToken,
    body: { productId: 'qa-uom-pcs', shopRates: { 'shop-1': { 'qa-uom-pcs-one': 16 } } }
  })).status, 200);
  const storeAfterShopRate = (await api('/api/store.php', { token: adminToken })).json.store;
  assert.equal(storeAfterShopRate.products.find(p => p.id === 'qa-uom-pcs')?.baseUnitId, 'unit-seed-5', 'upsert_shop_rates must preserve baseUnitId');

  assert.equal((await api('/api/delta.php?action=upsert_product', {
    method: 'POST', token: adminToken,
    body: {
      operationId: 'rc-op-kg-box-prod',
      product: {
        id: 'rc-kg-master', code: '9401', name: 'RC-KG-MASTER', category: 'Spices',
        unit: 'Kilogram', baseUnitId: 'unit-seed-1', boxSize: 10, purchasePrice: 80, mrp: 120, rate: 100,
        wholesaleRate: 95, branchRate: 98, centralStock: 50, shopStocks: { 'shop-1': 50 }, lowStockThreshold: 5,
        taxSlabId: 'TAX-5'
      }
    }
  })).status, 200);
  assert.equal((await api('/api/pos_bill.php', {
    method: 'POST', token: shop1Token,
    body: {
      id: 'bill-rc-half-box-fail', billNo: 'SH1-RC-HALFBOX', shopId: 'shop-1', date: '2026-12-20', time: '11:00 AM',
      customerCode: 'F1', customerName: 'Cash', cashier: 'QASHOP1',
      itemsCount: 1, totalQty: 0.5, grossAmount: 500, discountAmount: 0, costTotal: 400, netAmount: 500, paidAmount: 500, pendingAmount: 0, paymentMode: 'CASH',
      items: [{ productId: 'rc-kg-master', code: '9401', name: 'RC-KG-MASTER', unit: 'Box', factorToBase: 10, baseQtyDeducted: 5, qty: 0.5, rate: 1000, cost: 800, total: 500 }]
    }
  })).status, 422, '0.5 discrete Box on a Kilogram Master must be rejected with 422');

  //     (c) P0-TAX-01 PHP: unknown taxSlabId rejected on GST bill (422), isGstBill:false preserved across DB round-trip
  assert.equal((await api('/api/delta.php?action=upsert_product', {
    method: 'POST', token: adminToken,
    body: {
      operationId: 'rc-op-bad-tax-prod',
      product: {
        id: 'rc-bad-tax-prod', code: '9402', name: 'RC-BAD-TAX', category: 'Spices',
        unit: 'Pcs', baseUnitId: 'unit-seed-5', boxSize: 1, purchasePrice: 10, mrp: 20, rate: 15,
        wholesaleRate: 14, branchRate: 15, centralStock: 20, shopStocks: { 'shop-1': 20 }, lowStockThreshold: 2,
        taxSlabId: 'DELETED-SLAB-999'
      }
    }
  })).status, 200);
  assert.equal((await api('/api/pos_bill.php', {
    method: 'POST', token: shop1Token,
    body: {
      id: 'bill-rc-bad-tax', billNo: 'SH1-RC-BADTAX', shopId: 'shop-1', date: '2026-12-20', time: '11:05 AM',
      customerCode: 'F1', customerName: 'Cash', cashier: 'QASHOP1', isGstBill: true,
      itemsCount: 1, totalQty: 1, grossAmount: 15, discountAmount: 0, costTotal: 10, netAmount: 15, paidAmount: 15, pendingAmount: 0, paymentMode: 'CASH',
      items: [{ productId: 'rc-bad-tax-prod', code: '9402', name: 'RC-BAD-TAX', unit: 'Pcs', factorToBase: 1, baseQtyDeducted: 1, qty: 1, rate: 15, cost: 10, total: 15 }]
    }
  })).status, 422, 'GST bill with unknown/deleted product taxSlabId must be rejected with 422');
  assert.equal((await api('/api/pos_bill.php', {
    method: 'POST', token: shop1Token,
    body: {
      id: 'bill-rc-empty-tax', billNo: 'SH1-RC-EMPTYTAX', shopId: 'shop-1', date: '2026-12-20', time: '11:05 AM',
      customerCode: 'F1', customerName: 'Cash', cashier: 'QASHOP1', isGstBill: true,
      itemsCount: 1, totalQty: 1, grossAmount: 15, discountAmount: 0, costTotal: 10, netAmount: 15, paidAmount: 15, pendingAmount: 0, paymentMode: 'CASH',
      items: [{ productId: 'rc-bad-tax-prod', code: '9402', name: 'RC-BAD-TAX', taxSlabId: '', unit: 'Pcs', factorToBase: 1, baseQtyDeducted: 1, qty: 1, rate: 15, cost: 10, total: 15 }]
    }
  })).status, 422, 'GST bill with missing empty taxSlabId must be rejected with 422');

  const nonGstBillRes = await api('/api/pos_bill.php', {
    method: 'POST', token: shop1Token,
    body: {
      id: 'bill-rc-nongst', billNo: 'SH1-RC-NONGST', shopId: 'shop-1', date: '2026-12-20', time: '11:06 AM',
      customerCode: 'F1', customerName: 'Cash', cashier: 'QASHOP1', isGstBill: false, taxAmount: 0, cessAmount: 0,
      itemsCount: 1, totalQty: 1, grossAmount: 15, discountAmount: 0, costTotal: 10, netAmount: 15, paidAmount: 15, pendingAmount: 0, paymentMode: 'CASH',
      items: [{ productId: 'rc-bad-tax-prod', code: '9402', name: 'RC-BAD-TAX', unit: 'Pcs', factorToBase: 1, baseQtyDeducted: 1, qty: 1, rate: 15, cost: 10, total: 15 }]
    }
  });
  assert.equal(nonGstBillRes.status, 201, 'Non-GST bill (isGstBill:false) must succeed');
  assert.ok(nonGstBillRes.json.storeRevision > realloc5.json.storeRevision, 'pos_bill.php must return storeRevision');
  const reloadedNonGst = (await api('/api/store.php', { token: adminToken })).json.store.bills.find(b => b.id === 'bill-rc-nongst');
  assert.equal(reloadedNonGst.isGstBill, false, 'isGstBill:false must survive DB round-trip');

  //     (d) P0-APP-01 PHP: Frontend-shaped PREPENDED editHistory ([v2, v1]) + equal-total item swap + unchanged retry
  // Edit 1 on bill-rc-nongst: qty 1 -> 2 (net 30)
  const prepEditV1 = { editedAt: '2026-12-20T11:10:00Z', editedBy: 'QASHOP1', previousNet: 15, newNet: 30, previousPayment: 'CASH', newPayment: 'CASH', summary: 'Prepended v1' };
  assert.equal((await api('/api/pos_bill.php', {
    method: 'POST', token: shop1Token,
    body: {
      id: 'bill-rc-nongst', billNo: 'SH1-RC-NONGST', shopId: 'shop-1', date: '2026-12-20', time: '11:06 AM',
      customerCode: 'F1', customerName: 'Cash', cashier: 'QASHOP1', isGstBill: false,
      isEdited: true, editCount: 1, editHistory: [prepEditV1],
      itemsCount: 1, totalQty: 2, grossAmount: 30, discountAmount: 0, costTotal: 20, netAmount: 30, paidAmount: 30, pendingAmount: 0, paymentMode: 'CASH',
      items: [{ productId: 'rc-bad-tax-prod', code: '9402', name: 'RC-BAD-TAX', unit: 'Pcs', factorToBase: 1, baseQtyDeducted: 2, qty: 2, rate: 15, cost: 10, total: 30 }]
    }
  })).status, 201);

  // Edit 2 (frontend PREPENDS [prepEditV2, prepEditV1]): qty 2 -> 1 (net 15)
  const prepEditV2 = { editedAt: '2026-12-20T11:12:00Z', editedBy: 'QASHOP1', previousNet: 30, newNet: 15, previousPayment: 'CASH', newPayment: 'CASH', summary: 'Prepended v2' };
  const prepV2Payload = {
    id: 'bill-rc-nongst', billNo: 'SH1-RC-NONGST', shopId: 'shop-1', date: '2026-12-20', time: '11:06 AM',
    customerCode: 'F1', customerName: 'Cash', cashier: 'QASHOP1', isGstBill: false,
    isEdited: true, editCount: 2, editHistory: [prepEditV2, prepEditV1],
    itemsCount: 1, totalQty: 1, grossAmount: 15, discountAmount: 0, costTotal: 10, netAmount: 15, paidAmount: 15, pendingAmount: 0, paymentMode: 'CASH',
    items: [{ productId: 'rc-bad-tax-prod', code: '9402', name: 'RC-BAD-TAX', unit: 'Pcs', factorToBase: 1, baseQtyDeducted: 1, qty: 1, rate: 15, cost: 10, total: 15 }]
  };
  assert.equal((await api('/api/pos_bill.php', { method: 'POST', token: shop1Token, body: prepV2Payload })).status, 201);
  let billPrepCheck = (await api('/api/store.php', { token: adminToken })).json.store.bills.find(b => b.id === 'bill-rc-nongst');
  assert.equal(Number(billPrepCheck.editCount), 2);
  assert.equal(billPrepCheck.editHistory[0].summary, 'Prepended v2', 'Newest prepended edit must stay at index 0 (never duplicated v1)');
  assert.equal(billPrepCheck.editHistory[1].summary, 'Prepended v1');

  // Unchanged network retry of prepended Edit 2 must NOT increment editCount
  assert.equal((await api('/api/pos_bill.php', { method: 'POST', token: shop1Token, body: prepV2Payload })).status, 201);
  billPrepCheck = (await api('/api/store.php', { token: adminToken })).json.store.bills.find(b => b.id === 'bill-rc-nongst');
  assert.equal(Number(billPrepCheck.editCount), 2, 'Retry of prepended v2 payload must NOT increment editCount');

  // Approve v2, then perform EQUAL-TOTAL item swap (1 x ₹16 qa-uom-pcs vs 1 x ₹16 rc-bad-tax-prod -> net ₹16? No, 1 x ₹16 vs 0.16 x ₹100 rc-kg-master, both ₹16!) WITHOUT new client history entry
  assert.equal((await api('/api/delta.php?action=approve_bill_edit', {
    method: 'POST', token: adminToken, body: { billId: 'bill-rc-nongst', approvedEditCount: 2 }
  })).status, 200);
  assert.equal((await api('/api/pos_bill.php', {
    method: 'POST', token: shop1Token,
    body: {
      ...prepV2Payload,
      // Keep exact same netAmount: 15, paidAmount: 15, paymentMode: 'CASH', status: 'Completed', and stale editHistory!
      // Swap item from 1 Pcs rc-bad-tax-prod @ ₹15 to 0.150 Kilogram rc-kg-master @ ₹100 = ₹15!
      totalQty: 0.15,
      items: [{ productId: 'rc-kg-master', code: '9401', name: 'RC-KG-MASTER', unit: 'Kilogram', factorToBase: 1, baseQtyDeducted: 0.15, qty: 0.15, rate: 100, cost: 80, total: 15 }]
    }
  })).status, 201);
  billPrepCheck = (await api('/api/store.php', { token: adminToken })).json.store.bills.find(b => b.id === 'bill-rc-nongst');
  assert.equal(Number(billPrepCheck.editCount), 3, 'Equal-total item swap must increment editCount to 3');
  assert.equal(Number(billPrepCheck.approvedEditCount), 2, 'Equal-total item swap after v2 approval must restore pending review');
  assert.ok(billPrepCheck.editHistory[0].summary.includes('RC-KG-MASTER'), 'Server-synthesized summary must describe the equal-total item swap');

  // Terminate session & reauthenticate independently
  await api('/api/auth.php?action=logout', { method: 'POST', token: adminToken });
  assert.equal((await api('/api/store.php', { token: adminToken })).status, 401, 'Logged-out token must fail with 401');
  const freshAdminToken = await login('QAADMIN', creds.admin);

  const freshStore = (await api('/api/store.php', { token: freshAdminToken })).json.store;
  const freshProd = freshStore.products.find(p => p.id === 'p1-life-prod');
  const freshVend = freshStore.vendors.find(v => v.id === 'p1-life-vend');
  const freshPo = (freshStore.purchaseOrders || []).find(o => o.id === 'p1-life-po');
  assert.equal(freshProd.centralStock, 80, 'Independent reload: HQ must be 60 + 20 (partial GRN) = 80 Nos');
  assert.equal(freshProd.shopStocks['shop-1'], 60, 'Independent reload: SH1 must be 60 Nos');
  assert.equal(freshVend.balanceDue, 1200, 'Independent reload: supplier liability must be ₹600 + ₹600 (partial GRN) = ₹1,200');
  assert.equal(freshPo.status, 'GRN Completed', 'Independent reload: PO status must be GRN Completed');

  dbSnap = runSeeder('inspect');
  assert.equal(dbSnap.shop_stock_balances['shop-1:qa-manjal-kombu'], 17.749, '18 - 0.25 - 0.001 = 17.749 Kg');
  assert.equal(dbSnap.shop_stock_balances['shop-1:qa-price-floor'], 12.875, '15 - 0.125 - 1 - 1 = 12.875 Kg');

  const adminStoreReload = (await api('/api/store.php', { token: freshAdminToken })).json.store;
  const reloadedWtBill = adminStoreReload.bills.find(b => b.id === 'bill-wt-250g');
  assert.ok(reloadedWtBill, 'Reloaded store must include weighted 250g bill');
  assert.equal(Number(reloadedWtBill.items[0].rate), 0.001, 'bill_metadata must restore lossless sub-paise rate 0.001 on reload');
  assert.equal(Number(reloadedWtBill.items[0].cost), 0.00078, 'bill_metadata must restore lossless sub-paise cost 0.00078 on reload');
  assert.equal(Number(reloadedWtBill.items[0].factorToBase), 0.001, 'bill_metadata must restore exact factorToBase');

  // 17. Deterministic Transaction Recovery & P0-TAX-01 GST Persistence Verification
  const recSnapBefore = runSeeder('inspect');
  const custBalBefore = recSnapBefore.customers['C900']?.balance || 0;
  const custOrdersBefore = recSnapBefore.customers['C900']?.total_orders || 0;
  const prodBalBefore = recSnapBefore.shop_stock_balances['shop-1:qa-price-floor'] || 0;
  const receiptsBeforeCount = recSnapBefore.sync_operation_receipts.length;

  // (a) Interrupted-ack retry on new credit pos_bill with operationId + bill discount apportionment (5% GST)
  const recBillPayload = {
    operationId: 'op-rec-bill-credit-1',
    id: 'bill-rec-credit-1',
    billNo: 'SH1-REC-C1',
    shopId: 'shop-1',
    date: '2026-12-22',
    time: '09:00 AM',
    customerCode: 'C900',
    customerName: 'QA Credit',
    cashier: 'QASHOP1',
    isGstBill: true,
    itemsCount: 1,
    totalQty: 1,
    grossAmount: 210,
    discountAmount: 10,
    costTotal: 140,
    netAmount: 200,
    paidAmount: 0,
    pendingAmount: 200,
    paymentMode: 'CREDIT',
    items: [
      { productId: 'qa-price-floor', code: '9107', name: 'QA-PRICE-FLOOR', unit: 'Kg', factorToBase: 1, baseQtyDeducted: 1, qty: 1, rate: 210, cost: 140, total: 210, taxSlabId: 'TAX-5' }
    ]
  };
  const recBillFirst = await api('/api/pos_bill.php', { method: 'POST', token: shop1Token, body: recBillPayload });
  assert.equal(recBillFirst.status, 201, 'Credit GST bill with discount must commit');
  // Simulate lost ack -> client retries exact same operationId + bill
  const recBillRetry = await api('/api/pos_bill.php', { method: 'POST', token: shop1Token, body: recBillPayload });
  assert.equal(recBillRetry.status, 201);
  assert.equal(recBillRetry.json.idempotent, true, 'Interrupted ack retry on pos_bill.php must replay operation receipt safely');

  const recSnapAfterBill = runSeeder('inspect');
  assert.equal(Number((prodBalBefore - recSnapAfterBill.shop_stock_balances['shop-1:qa-price-floor']).toFixed(3)), 1, 'Credit bill retry must deduct stock exactly once');
  assert.equal(Number((recSnapAfterBill.customers['C900'].balance - custBalBefore).toFixed(2)), 200, 'Credit bill retry must increase customer liability exactly once');
  assert.equal(recSnapAfterBill.customers['C900'].total_orders - custOrdersBefore, 1, 'Credit bill retry must increment customer orders exactly once');
  const billOpReceipts = recSnapAfterBill.sync_operation_receipts.filter(r => r.operation_id === 'op-rec-bill-credit-1');
  assert.equal(billOpReceipts.length, 1, 'Must persist exact 1 operation receipt row on retry');
  assert.equal(recSnapAfterBill.sync_operation_receipts.length, receiptsBeforeCount + 1);

  // Verify transaction-time GST discount apportionment + rates survived DB round-trip
  const reloadedRecBill = (await api('/api/store.php', { token: freshAdminToken })).json.store.bills.find(b => b.id === 'bill-rec-credit-1');
  assert.equal(reloadedRecBill.taxAmount, 9.52, 'Bill taxAmount must reflect 5% GST on post-discount ₹200 (₹9.52)');
  assert.equal(reloadedRecBill.items[0].cgstRate, 2.5, 'Item must persist transaction-time cgstRate');
  assert.equal(reloadedRecBill.items[0].sgstRate, 2.5, 'Item must persist transaction-time sgstRate');
  assert.equal(reloadedRecBill.items[0].taxClassification, 'TAXABLE', 'Item must persist transaction-time taxClassification');

  // (b) Interrupted-ack retry on collect_udhar & record_pos_event with operationId
  const udharPayload = {
    operationId: 'op-rec-udhar-1',
    customerCode: 'C900',
    payment: { id: 'cpay-rec-1', date: '2026-12-22', time: '09:05 AM', customerCode: 'C900', customerName: 'QA Credit', billNo: 'SH1-REC-C1', amount: 200, method: 'CASH' }
  };
  assert.equal((await api('/api/delta.php?action=collect_udhar', { method: 'POST', token: freshAdminToken, body: udharPayload })).status, 200);
  const udharRetry = await api('/api/delta.php?action=collect_udhar', { method: 'POST', token: freshAdminToken, body: udharPayload });
  assert.equal(udharRetry.status, 200);
  assert.equal(udharRetry.json.idempotent, true, 'collect_udhar lost-ack retry must replay receipt without double-crediting customer');
  const expPayload = { operationId: 'op-rec-exp-1', type: 'expense', data: { id: 'exp-rec-1', date: '2026-12-22', title: 'Tea', category: 'Shop', amount: 50 } };
  assert.equal((await api('/api/delta.php?action=record_pos_event', { method: 'POST', token: shop1Token, body: expPayload })).status, 200);
  const expRetry = await api('/api/delta.php?action=record_pos_event', { method: 'POST', token: shop1Token, body: expPayload });
  assert.equal(expRetry.status, 200);
  assert.equal(expRetry.json.idempotent, true, 'record_pos_event lost-ack retry must replay operation receipt');

  const snapAfterUdhar = runSeeder('inspect');
  assert.equal(Number(snapAfterUdhar.customers['C900'].balance.toFixed(2)), custBalBefore, 'Customer balance must return to pre-bill baseline with zero double payment');
  assert.equal(snapAfterUdhar.sync_operation_receipts.filter(r => r.operation_id === 'op-rec-udhar-1').length, 1);
  assert.equal(snapAfterUdhar.sync_operation_receipts.filter(r => r.operation_id === 'op-rec-exp-1').length, 1);

  // (c) True mid-transaction failure & complete rollback on multi-item shop_transfer & multi-item allocate_stock
  const preFailSnap = runSeeder('inspect');
  const sh1FloorBefore = preFailSnap.shop_stock_balances['shop-1:qa-price-floor'] || 0;
  const sh2FloorBefore = preFailSnap.shop_stock_balances['shop-2:qa-price-floor'] || 0;
  const sh1CountBefore = preFailSnap.shop_stock_balances['shop-1:qa-count-20'] || 0;
  const hqCountBefore = preFailSnap.products['qa-count-20'].central_stock;
  const revBeforeFail = preFailSnap.store_revision;
  const mvBeforeFail = preFailSnap.stock_movements.length;
  const recCountBeforeFail = preFailSnap.sync_operation_receipts.length;
  const trCountBeforeFail = preFailSnap.shop_transfers.length;

  // sortedPids runs 'qa-count-20' FIRST (mutating shop_stock_balances & products) and 'qa-price-floor' SECOND (failing mid-tx)!
  const midFailTransferRes = await api('/api/delta.php?action=shop_transfer', {
    method: 'POST',
    token: freshAdminToken,
    body: {
      operationId: 'op-rec-tr-fail-1',
      operation: 'dispatch',
      transfer: {
        id: 'ist-mid-fail-1',
        transferNo: 'IST-FAIL-1',
        date: '2026-12-22',
        fromShopId: 'shop-1',
        fromShopName: 'QA Store 1',
        toShopId: 'shop-2',
        toShopName: 'QA Store 2',
        productId: 'qa-count-20',
        productName: 'Multi-item Fail Test',
        qty: 10000,
        status: 'Dispatched',
        items: [
          { productId: 'qa-count-20', qty: 1 },
          { productId: 'qa-price-floor', qty: 9999 }
        ]
      }
    }
  });
  assert.equal(midFailTransferRes.status, 422, 'Multi-item transfer failing on item 2 must return 422');

  // Multi-item allocate_stock failing on item 2 after item 1 succeeds in-tx
  const midFailAllocRes = await api('/api/delta.php?action=allocate_stock', {
    method: 'POST',
    token: freshAdminToken,
    body: {
      operationId: 'op-rec-alloc-fail-1',
      productId: 'qa-count-20',
      allocations: [
        { id: 'alloc-mid-ok-1', date: '2026-12-22', toShopId: 'shop-1', toShopName: 'QA Store 1', qty: 1, note: 'Item 1 ok' },
        { id: 'alloc-mid-fail-2', date: '2026-12-22', toShopId: 'shop-1', toShopName: 'QA Store 1', qty: 99999, note: 'Item 2 overflow' }
      ]
    }
  });
  assert.equal(midFailAllocRes.status, 422, 'Multi-item allocation failing on item 2 must return 422');

  const postFailSnap = runSeeder('inspect');
  assert.equal(postFailSnap.shop_stock_balances['shop-1:qa-price-floor'], sh1FloorBefore, 'Item 1 source stock must roll back completely');
  assert.equal(postFailSnap.shop_stock_balances['shop-2:qa-price-floor'] || 0, sh2FloorBefore, 'Item 1 dest stock must roll back completely');
  assert.equal(postFailSnap.shop_stock_balances['shop-1:qa-count-20'], sh1CountBefore, 'Alloc item 1 shop stock must roll back completely');
  assert.equal(postFailSnap.products['qa-count-20'].central_stock, hqCountBefore, 'HQ stock must roll back completely');
  assert.equal(postFailSnap.shop_transfers.length, trCountBeforeFail, 'No transfer header row may commit on rollback');
  assert.equal(postFailSnap.stock_movements.length, mvBeforeFail, 'No partial stock movements may commit on rollback');
  assert.equal(postFailSnap.sync_operation_receipts.length, recCountBeforeFail, 'Failed transactions must write zero operation receipts');
  assert.equal(postFailSnap.store_revision, revBeforeFail, 'Failed transactions must not increment store_revision');

  // 18. Final Release Closure E2E: P0-TAX-01-R2, TAX-CLASS-01, REC-01 (True Interrupted Ack), REC-02 (Deterministic Mid-Tx Allocation Fault Injection)
  // (a) P0-TAX-01-R2 & TAX-CLASS-01: Authoritative product/variant slab resolution + rejecting client override + persisted taxClassification + mixed invoice + historical preservation
  const tax18ProdRes = await api('/api/delta.php?action=upsert_product', {
    method: 'POST', token: freshAdminToken,
    body: {
      operationId: 'fc-op-tax18-prod',
      product: {
        id: 'fc-tax18-prod', code: '9501', name: 'FC-TAX18-PROD', category: 'Groceries',
        unit: 'Nos', boxSize: 1, purchasePrice: 80, mrp: 130, rate: 118, wholesaleRate: 118, branchRate: 118,
        centralStock: 20, shopStocks: { 'shop-1': 10 }, lowStockThreshold: 2, taxSlabId: 'TAX-18',
        variants: [
          { id: 'fc-var-nil', code: '9501-S1', label: 'Nil Pack', unit: 'Nos', factorToBase: 1, mrp: 50, rate: 45, wholesaleRate: 45, branchRate: 45, taxSlabId: 'TAX-NIL' }
        ]
      }
    }
  });
  assert.equal(tax18ProdRes.status, 200);

  // Client tampering: tries to bill FC-TAX18-PROD (TAX-18) with overridden taxSlabId 'tax-0' -> MUST REJECT 422!
  const overrideReject = await api('/api/pos_bill.php', {
    method: 'POST', token: shop1Token,
    body: {
      id: 'bill-fc-override-fail', billNo: 'SH1-FC-OVR', shopId: 'shop-1', date: '2026-12-22', time: '10:00 AM',
      customerCode: 'F1', customerName: 'CASH', cashier: 'QASHOP1', isGstBill: true,
      itemsCount: 1, totalQty: 1, grossAmount: 118, discountAmount: 0, costTotal: 80, netAmount: 118, paidAmount: 118, pendingAmount: 0, paymentMode: 'CASH',
      items: [{ productId: 'fc-tax18-prod', code: '9501', name: 'FC-TAX18-PROD', unit: 'Nos', factorToBase: 1, baseQtyDeducted: 1, qty: 1, rate: 118, cost: 80, total: 118, taxSlabId: 'tax-0' }]
    }
  });
  assert.equal(overrideReject.status, 422, 'Client overriding product TAX-18 with tax-0 MUST be rejected 422');

  // Client omits taxSlabId -> server MUST resolve authoritative product slab TAX-18 (18%) and variant slab TAX-NIL (NIL_RATED) on a mixed-classification invoice!
  const mixedBillRes = await api('/api/pos_bill.php', {
    method: 'POST', token: shop1Token,
    body: {
      operationId: 'fc-op-mixed-bill',
      id: 'bill-fc-mixed-1', billNo: 'SH1-FC-MIX', shopId: 'shop-1', date: '2026-12-22', time: '10:05 AM',
      customerCode: 'F1', customerName: 'CASH', cashier: 'QASHOP1', isGstBill: true,
      itemsCount: 2, totalQty: 2, grossAmount: 163, discountAmount: 0, costTotal: 110, netAmount: 163, paidAmount: 163, pendingAmount: 0, paymentMode: 'CASH',
      items: [
        { productId: 'fc-tax18-prod', code: '9501', name: 'FC-TAX18-PROD', unit: 'Nos', factorToBase: 1, baseQtyDeducted: 1, qty: 1, rate: 118, cost: 80, total: 118 },
        { productId: 'fc-tax18-prod__fc-var-nil', baseProductId: 'fc-tax18-prod', variantId: 'fc-var-nil', code: '9501-S1', name: 'Nil Pack', unit: 'Nos', factorToBase: 1, baseQtyDeducted: 1, qty: 1, rate: 45, cost: 30, total: 45 }
      ]
    }
  });
  assert.equal(mixedBillRes.status, 201, 'Mixed TAX-18 + variant TAX-NIL invoice must commit with server-resolved slabs');
  const mixedSaved = (await api('/api/store.php', { token: freshAdminToken })).json.store.bills.find(b => b.id === 'bill-fc-mixed-1');
  assert.equal(mixedSaved.taxClassification, 'MIXED', 'Bill summary taxClassification must persist as MIXED');
  assert.equal(mixedSaved.items[0].taxSlabId, 'TAX-18');
  assert.equal(mixedSaved.items[0].cgstRate, 9);
  assert.equal(mixedSaved.items[0].taxClassification, 'TAXABLE');
  assert.equal(mixedSaved.items[1].taxSlabId, 'TAX-NIL');
  assert.equal(mixedSaved.items[1].taxClassification, 'NIL_RATED');
  assert.equal(mixedSaved.taxAmount, 18, 'Server must compute ₹18 GST on ₹118 TAX-18 line and ₹0 on NIL_RATED line');

  // Verify explicit non-zero classification validation on upsert_tax_slab (cannot mark 0% slab as TAXABLE; custom slab name does NOT override explicit classification)
  const invalidZeroCls = await api('/api/delta.php?action=upsert_tax_slab', {
    method: 'POST', token: freshAdminToken,
    body: { taxSlab: { id: 'TAX-BAD-0', name: 'Nil Rated Label', cgst: 0, sgst: 0, cess: 0 } }
  });
  assert.equal(invalidZeroCls.status, 422, '0% slab missing explicit taxClassification must be rejected 422');
  const customClsSlab = await api('/api/delta.php?action=upsert_tax_slab', {
    method: 'POST', token: freshAdminToken,
    body: { taxSlab: { id: 'TAX-ZERO-CUSTOM', name: 'Special Export Bucket', cgst: 0, sgst: 0, cess: 0, taxClassification: 'ZERO_RATED' } }
  });
  assert.equal(customClsSlab.status, 200);
  const catalogCheck = (await api('/api/sync.php?action=catalog', { token: freshAdminToken })).json.catalog;
  assert.equal(catalogCheck.taxSlabs.find(t => t.id === 'TAX-ZERO-CUSTOM')?.taxClassification, 'ZERO_RATED', 'Persisted taxClassification must survive catalog read');

  // Historical preservation: if product later changes from TAX-18 -> TAX-5, editing mixed bill retains original TAX-18 (9%+9%) on historical line!
  assert.equal((await api('/api/delta.php?action=upsert_product', {
    method: 'POST', token: freshAdminToken,
    body: {
      operationId: 'fc-op-change-prod-tax',
      product: {
        id: 'fc-tax18-prod', code: '9501', name: 'FC-TAX18-PROD', category: 'Groceries',
        unit: 'Nos', boxSize: 1, purchasePrice: 80, mrp: 130, rate: 118, wholesaleRate: 118, branchRate: 118,
        centralStock: 20, shopStocks: { 'shop-1': 8 }, lowStockThreshold: 2, taxSlabId: 'TAX-5',
        variants: [
          { id: 'fc-var-nil', code: '9501-S1', label: 'Nil Pack', unit: 'Nos', factorToBase: 1, mrp: 50, rate: 45, wholesaleRate: 45, branchRate: 45, taxSlabId: 'TAX-NIL' }
        ]
      }
    }
  })).status, 200);
  assert.equal((await api('/api/pos_bill.php', {
    method: 'POST', token: shop1Token,
    body: {
      id: 'bill-fc-mixed-1', billNo: 'SH1-FC-MIX', shopId: 'shop-1', date: '2026-12-22', time: '10:05 AM',
      customerCode: 'F1', customerName: 'CASH', cashier: 'QASHOP1', isGstBill: true, isEdited: true,
      editHistory: [{ editedAt: '2026-12-22T10:20:00Z', editedBy: 'QASHOP1', previousNet: 163, newNet: 281, previousPayment: 'CASH', newPayment: 'CASH', summary: 'Qty 1 -> 2' }],
      itemsCount: 2, totalQty: 3, grossAmount: 281, discountAmount: 0, costTotal: 190, netAmount: 281, paidAmount: 281, pendingAmount: 0, paymentMode: 'CASH',
      items: [
        { productId: 'fc-tax18-prod', code: '9501', name: 'FC-TAX18-PROD', unit: 'Nos', factorToBase: 1, baseQtyDeducted: 2, qty: 2, rate: 118, cost: 80, total: 236, taxSlabId: 'TAX-18' },
        { productId: 'fc-tax18-prod__fc-var-nil', baseProductId: 'fc-tax18-prod', variantId: 'fc-var-nil', code: '9501-S1', name: 'Nil Pack', unit: 'Nos', factorToBase: 1, baseQtyDeducted: 1, qty: 1, rate: 45, cost: 30, total: 45, taxSlabId: 'TAX-NIL' }
      ]
    }
  })).status, 201);
  const editedMixedSaved = (await api('/api/store.php', { token: freshAdminToken })).json.store.bills.find(b => b.id === 'bill-fc-mixed-1');
  assert.equal(editedMixedSaved.items[0].cgstRate, 9, 'Edited historical bill line must preserve original transaction-time 9%+9% (TAX-18) rate even after catalog slab changed to TAX-5');
  assert.equal(editedMixedSaved.taxAmount, 36, 'Edited ₹236 historical TAX-18 line preserves ₹36 GST');

  // (b) REC-01: True interrupted acknowledgment (proxy lets PHP commit 201, then destroys downstream socket before client gets any ack!)
  let proxyUpstreamStatus = 0;
  const dropAckProxy = http.createServer((clientReq, _clientRes) => {
    const chunks = [];
    clientReq.on('data', c => chunks.push(c));
    clientReq.on('end', () => {
      const targetUrl = new URL(clientReq.url || '/', BASE);
      const upstreamReq = http.request(
        {
          hostname: targetUrl.hostname,
          port: Number(targetUrl.port || 80),
          path: targetUrl.pathname + targetUrl.search,
          method: clientReq.method,
          headers: clientReq.headers
        },
        upstreamRes => {
          upstreamRes.on('data', () => {});
          upstreamRes.on('end', () => {
            proxyUpstreamStatus = upstreamRes.statusCode || 0;
            clientReq.socket.destroy();
          });
        }
      );
      upstreamReq.write(Buffer.concat(chunks));
      upstreamReq.end();
    });
  });
  await new Promise(resolve => dropAckProxy.listen(0, '127.0.0.1', resolve));
  const proxyPort = dropAckProxy.address().port;

  const rec01Before = runSeeder('inspect');
  const rec01BalBefore = rec01Before.customers['C900'].balance;
  const rec01OrdersBefore = rec01Before.customers['C900'].total_orders;
  const rec01StockBefore = rec01Before.shop_stock_balances['shop-1:qa-price-floor'];
  const rec01MovBefore = rec01Before.stock_movements.length;

  const rec01BillPayload = {
    operationId: 'op-rec01-dropped-ack-1',
    id: 'bill-rec01-dropped-1',
    billNo: 'SH1-REC01-DROP',
    shopId: 'shop-1',
    date: '2026-12-22',
    time: '10:30 AM',
    customerCode: 'C900',
    customerName: 'QA Credit',
    cashier: 'QASHOP1',
    isGstBill: true,
    itemsCount: 1,
    totalQty: 1,
    grossAmount: 210,
    discountAmount: 0,
    costTotal: 140,
    netAmount: 210,
    paidAmount: 0,
    pendingAmount: 210,
    paymentMode: 'CREDIT',
    items: [
      { productId: 'qa-price-floor', code: '9107', name: 'QA-PRICE-FLOOR', unit: 'Kg', factorToBase: 1, baseQtyDeducted: 1, qty: 1, rate: 210, cost: 140, total: 210, taxSlabId: 'TAX-5' }
    ]
  };

  try {
    await assert.rejects(
      () =>
        fetch(`http://127.0.0.1:${proxyPort}/api/pos_bill.php`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${shop1Token}` },
          body: JSON.stringify(rec01BillPayload)
        }),
      'Client must experience genuine TCP/network failure when acknowledgment is dropped after commit'
    );
  } finally {
    dropAckProxy.close();
  }
  assert.equal(proxyUpstreamStatus, 201, 'Upstream PHP server must have committed (201) before proxy dropped client acknowledgment');

  // Client detects interrupted ack -> queries operation_receipt & retries exact original operationId!
  const receiptLookup = await api('/api/delta.php?action=operation_receipt&operationId=op-rec01-dropped-ack-1', { token: shop1Token });
  assert.equal(receiptLookup.status, 200);
  assert.equal(receiptLookup.json.found, true, 'operation_receipt must confirm original commit');

  const retryAfterDrop = await api('/api/pos_bill.php', { method: 'POST', token: shop1Token, body: rec01BillPayload });
  assert.equal(retryAfterDrop.status, 201);
  assert.equal(retryAfterDrop.json.idempotent, true, 'Retrying original operationId after dropped ack must replay receipt idempotently');

  const rec01After = runSeeder('inspect');
  assert.equal(Number((rec01StockBefore - rec01After.shop_stock_balances['shop-1:qa-price-floor']).toFixed(3)), 1, 'REC-01: stock deducted exactly once');
  assert.equal(Number((rec01After.customers['C900'].balance - rec01BalBefore).toFixed(2)), 210, 'REC-01: customer liability added exactly once');
  assert.equal(rec01After.customers['C900'].total_orders - rec01OrdersBefore, 1, 'REC-01: customer orders incremented exactly once');
  assert.equal(rec01After.stock_movements.length - rec01MovBefore, 1, 'REC-01: SALE ledger movement written exactly once');
  assert.equal(rec01After.sync_operation_receipts.filter(r => r.operation_id === 'op-rec01-dropped-ack-1').length, 1, 'REC-01: exact 1 operation receipt row');

  // (c) REC-02: Deterministic CI-only mid-transaction fault injection on allocate_stock AFTER first allocation mutation & BEFORE commit
  const rec02Before = runSeeder('inspect');
  const rec02HqBefore = rec02Before.products['qa-count-20'].central_stock;
  const rec02Sh1Before = rec02Before.shop_stock_balances['shop-1:qa-count-20'] || 0;
  const rec02Sh2Before = rec02Before.shop_stock_balances['shop-2:qa-count-20'] || 0;
  const rec02AllocsBefore = rec02Before.stock_allocations.length;
  const rec02MovBefore = rec02Before.stock_movements.length;
  const rec02RevBefore = rec02Before.store_revision;
  const rec02RecBefore = rec02Before.sync_operation_receipts.length;

  const allocFaultPayload = {
    operationId: 'op-rec02-alloc-fault-1',
    productId: 'qa-count-20',
    allocations: [
      { id: 'alloc-fault-item-1', date: '2026-12-22', toShopId: 'shop-1', toShopName: 'QA Store 1', qty: 2, note: 'Fault item 1' },
      { id: 'alloc-fault-item-2', date: '2026-12-22', toShopId: 'shop-2', toShopName: 'QA Store 2', qty: 3, note: 'Fault item 2' }
    ]
  };

  // Fault 1: throw right after first item's sync_relational_shop_balance + stock_allocations INSERT + record_stock_movement
  const fault1Res = await api('/api/delta.php?action=allocate_stock', {
    method: 'POST', token: freshAdminToken,
    headers: { 'X-QA-Fault-Inject': 'allocate_after_first_mutation' },
    body: allocFaultPayload
  });
  assert.equal(fault1Res.status, 500, 'Injected mid-tx allocation fault after first mutation must abort with 500');

  const afterFault1 = runSeeder('inspect');
  assert.equal(afterFault1.products['qa-count-20'].central_stock, rec02HqBefore, 'REC-02 Fault 1: HQ stock rolled back');
  assert.equal(afterFault1.shop_stock_balances['shop-1:qa-count-20'] || 0, rec02Sh1Before, 'REC-02 Fault 1: Item 1 shop-1 balance rolled back');
  assert.equal(afterFault1.stock_allocations.length, rec02AllocsBefore, 'REC-02 Fault 1: stock_allocations INSERT rolled back');
  assert.equal(afterFault1.stock_movements.length, rec02MovBefore, 'REC-02 Fault 1: stock_movements INSERT rolled back');
  assert.equal(afterFault1.store_revision, rec02RevBefore, 'REC-02 Fault 1: store_revision rolled back');
  assert.equal(afterFault1.sync_operation_receipts.length, rec02RecBefore, 'REC-02 Fault 1: zero operation receipt committed');

  // Fault 2: throw after products UPDATE + bump_store_revision + record_sync_operation_receipt, right BEFORE PDO::commit()
  const fault2Res = await api('/api/delta.php?action=allocate_stock', {
    method: 'POST', token: freshAdminToken,
    headers: { 'X-QA-Fault-Inject': 'allocate_before_commit' },
    body: allocFaultPayload
  });
  assert.equal(fault2Res.status, 500, 'Injected pre-commit allocation fault must abort with 500');

  const afterFault2 = runSeeder('inspect');
  assert.equal(afterFault2.products['qa-count-20'].central_stock, rec02HqBefore, 'REC-02 Fault 2: products.central_stock rolled back');
  assert.equal(afterFault2.shop_stock_balances['shop-1:qa-count-20'] || 0, rec02Sh1Before, 'REC-02 Fault 2: shop-1 balance rolled back');
  assert.equal(afterFault2.shop_stock_balances['shop-2:qa-count-20'] || 0, rec02Sh2Before, 'REC-02 Fault 2: shop-2 balance rolled back');
  assert.equal(afterFault2.stock_allocations.length, rec02AllocsBefore, 'REC-02 Fault 2: stock_allocations rolled back');
  assert.equal(afterFault2.stock_movements.length, rec02MovBefore, 'REC-02 Fault 2: stock_movements rolled back');
  assert.equal(afterFault2.store_revision, rec02RevBefore, 'REC-02 Fault 2: store_revision bump rolled back');
  assert.equal(afterFault2.sync_operation_receipts.length, rec02RecBefore, 'REC-02 Fault 2: sync_operation_receipts INSERT rolled back');

  // Subsequent clean allocation with exact same operationId must now succeed completely
  const cleanAllocRes = await api('/api/delta.php?action=allocate_stock', {
    method: 'POST', token: freshAdminToken,
    body: allocFaultPayload
  });
  assert.equal(cleanAllocRes.status, 200);
  const afterCleanAlloc = runSeeder('inspect');
  assert.equal(afterCleanAlloc.products['qa-count-20'].central_stock, rec02HqBefore - 5, 'Clean recovery allocation commits 5 total units');
  assert.equal(afterCleanAlloc.shop_stock_balances['shop-1:qa-count-20'], rec02Sh1Before + 2);
  assert.equal(afterCleanAlloc.shop_stock_balances['shop-2:qa-count-20'], rec02Sh2Before + 3);
  assert.equal(afterCleanAlloc.sync_operation_receipts.filter(r => r.operation_id === 'op-rec02-alloc-fault-1').length, 1);

  // 19. Breakthrough Suite: TAX-CLASS-01-A Migration Safety & P0-TAX-01-R2-A Historical Tax Integrity in Real MariaDB 12.3
  const migRes = runSeeder('migrate_verify');
  assert.equal(migRes.ok, true, 'TAX-CLASS-01-A: isolated MariaDB migration + interrupted recovery + rerun test must pass');

  const legSeed = runSeeder('seed_legacy_r2a');
  assert.equal(legSeed.seededLegacyBill, 'bill-legacy-r2a');

  // Scenario B (tax-affecting edit on legacy bill lacking historical tax metadata) -> MUST reject 422!
  const legTaxEditRes = await api('/api/pos_bill.php', {
    method: 'POST', token: shop1Token,
    body: {
      id: 'bill-legacy-r2a', billNo: 'SH1-LEG-R2A', shopId: 'shop-1', date: '2026-10-01', time: '09:00 AM',
      customerCode: 'C900', customerName: 'QA Credit', cashier: 'QASHOP1',
      itemsCount: 1, totalQty: 2, grossAmount: 370, discountAmount: 0, costTotal: 280, netAmount: 370, paidAmount: 0, pendingAmount: 370, paymentMode: 'CREDIT',
      isEdited: true,
      items: [{ productId: 'qa-price-floor', code: '9107', name: 'QA-PRICE-FLOOR', unit: 'Kg', factorToBase: 1, baseQtyDeducted: 2, qty: 2, rate: 185, cost: 140, total: 370 }]
    }
  });
  assert.equal(legTaxEditRes.status, 422, 'P0-TAX-01-R2-A Scenario B: tax-affecting qty edit on unattributed legacy bill must be rejected 422');

  // Scenario C (client submits invented historical tax components on legacy bill) -> MUST reject 422!
  const legInventRes = await api('/api/pos_bill.php', {
    method: 'POST', token: shop1Token,
    body: {
      id: 'bill-legacy-r2a', billNo: 'SH1-LEG-R2A', shopId: 'shop-1', date: '2026-10-01', time: '09:00 AM',
      customerCode: 'C900', customerName: 'QA Credit', cashier: 'QASHOP1',
      itemsCount: 1, totalQty: 1, grossAmount: 185, discountAmount: 0, costTotal: 140, netAmount: 185, paidAmount: 0, pendingAmount: 185, paymentMode: 'CREDIT',
      taxAmount: 18,
      items: [{ productId: 'qa-price-floor', code: '9107', name: 'QA-PRICE-FLOOR', unit: 'Kg', factorToBase: 1, baseQtyDeducted: 1, qty: 1, rate: 185, cost: 140, total: 185, cgstRate: 9, sgstRate: 9, taxClassification: 'TAXABLE' }]
    }
  });
  assert.equal(legInventRes.status, 422, 'P0-TAX-01-R2-A Scenario C: invented client historical tax fields on legacy bill must be rejected 422');

  // Scenario D (non-tax-affecting payment/collection via collect_udhar AND non-tax note update via pos_bill.php) -> succeeds WITHOUT fabricating EXEMPT!
  const legNonTaxNote = await api('/api/pos_bill.php', {
    method: 'POST', token: shop1Token,
    body: {
      id: 'bill-legacy-r2a', billNo: 'SH1-LEG-R2A', shopId: 'shop-1', date: '2026-10-01', time: '09:00 AM',
      customerCode: 'C900', customerName: 'QA Credit', cashier: 'QASHOP1',
      itemsCount: 1, totalQty: 1, grossAmount: 185, discountAmount: 0, costTotal: 140, netAmount: 185, paidAmount: 0, pendingAmount: 185, paymentMode: 'CREDIT',
      isEdited: true, notes: 'Verified credit customer phone',
      items: [{ productId: 'qa-price-floor', code: '9107', name: 'QA-PRICE-FLOOR', unit: 'Kg', factorToBase: 1, baseQtyDeducted: 1, qty: 1, rate: 185, cost: 140, total: 185 }]
    }
  });
  assert.equal(legNonTaxNote.status, 201, 'P0-TAX-01-R2-A Scenario D: non-tax note edit on legacy bill must succeed');
  const legLoaded = (await api('/api/store.php', { token: freshAdminToken })).json.store.bills.find(b => b.id === 'bill-legacy-r2a');
  assert.equal(legLoaded.taxClassification, 'UNRESOLVED', 'Legacy bill must NEVER be auto-stamped EXEMPT');
  assert.equal(legLoaded.items[0].taxClassification, undefined, 'Legacy item must NOT fabricate EXEMPT classification');
  assert.equal(legLoaded.items[0].cgstRate, undefined, 'Legacy item must NOT fabricate cgstRate');

  const legUdharPay = await api('/api/delta.php?action=collect_udhar', {
    method: 'POST', token: freshAdminToken,
    body: { customerCode: 'C900', payment: { id: 'cpay-leg-r2a', date: '2026-12-22', time: '11:30 AM', customerCode: 'C900', customerName: 'QA Credit', billNo: 'SH1-LEG-R2A', amount: 85, method: 'CASH' } }
  });
  assert.equal(legUdharPay.status, 200, 'P0-TAX-01-R2-A Scenario D: collect_udhar payment on legacy bill must succeed safely');
  const legAfterUdhar = (await api('/api/store.php', { token: freshAdminToken })).json.store.bills.find(b => b.id === 'bill-legacy-r2a');
  assert.equal(legAfterUdhar.paidAmount, 85);
  assert.equal(legAfterUdhar.pendingAmount, 100);
  assert.equal(legAfterUdhar.taxClassification, 'UNRESOLVED', 'Payment collection must preserve UNRESOLVED status');

  // Scenario A: client cannot alter historical rate on complete snapshot (bill-fc-mixed-1 recorded at 9+9 even after product changed to TAX-5)
  const histTamper = await api('/api/pos_bill.php', {
    method: 'POST', token: shop1Token,
    body: {
      id: 'bill-fc-mixed-1', billNo: 'SH1-FC-MIX', shopId: 'shop-1', date: '2026-12-22', time: '10:05 AM',
      customerCode: 'F1', customerName: 'CASH', cashier: 'QASHOP1', isGstBill: true, isEdited: true,
      itemsCount: 2, totalQty: 3, grossAmount: 281, discountAmount: 0, costTotal: 190, netAmount: 281, paidAmount: 281, pendingAmount: 0, paymentMode: 'CASH',
      items: [
        { productId: 'fc-tax18-prod', code: '9501', name: 'FC-TAX18-PROD', unit: 'Nos', factorToBase: 1, baseQtyDeducted: 2, qty: 2, rate: 118, cost: 80, total: 236, taxSlabId: 'TAX-18', cgstRate: 2.5, sgstRate: 2.5 },
        { productId: 'fc-tax18-prod__fc-var-nil', baseProductId: 'fc-tax18-prod', variantId: 'fc-var-nil', code: '9501-S1', name: 'Nil Pack', unit: 'Nos', factorToBase: 1, baseQtyDeducted: 1, qty: 1, rate: 45, cost: 30, total: 45, taxSlabId: 'TAX-NIL' }
      ]
    }
  });
  assert.equal(histTamper.status, 422, 'P0-TAX-01-R2-A Scenario A/C: client altering recorded historical CGST/SGST rate must be rejected 422');

  // Phase 2 (v1.20.6): REP-02 / REP-03 / CON-01 PHP + MariaDB round-trip & concurrency checks
  const denSh1Res = await api('/api/delta.php?action=record_pos_event', {
    method: 'POST', token: shop1Token,
    body: {
      operationId: 'p2-den-sh1-1',
      type: 'denomination',
      data: { id: 'p2-denom-sh1', date: '2026-12-23', shopId: 'shop-1', cashier: 'QASHOP1', notesTotal: 1460, paidIn: 0, paidOut: 40, closingNet: 1460, note: 'SH1 Z-Tally' }
    }
  });
  assert.equal(denSh1Res.status, 200, 'REP-02: Shop 1 denomination must persist');

  const denSh2Res = await api('/api/delta.php?action=record_pos_event', {
    method: 'POST', token: shop2Token,
    body: {
      operationId: 'p2-den-sh2-1',
      type: 'denomination',
      data: { id: 'p2-denom-sh2', date: '2026-12-23', shopId: 'shop-2', cashier: 'QASHOP2', notesTotal: 700, paidIn: 0, paidOut: 0, closingNet: 700, note: 'SH2 Z-Tally' }
    }
  });
  assert.equal(denSh2Res.status, 200, 'REP-02: Shop 2 denomination must persist');

  assert.equal((await api('/api/delta.php?action=record_pos_event', {
    method: 'POST', token: shop1Token,
    body: {
      operationId: 'p2-den-neg',
      type: 'denomination',
      data: { id: 'p2-denom-neg', date: '2026-12-23', shopId: 'shop-1', cashier: 'QASHOP1', notesTotal: -50, paidIn: 0, paidOut: 0, closingNet: 0 }
    }
  })).status, 422, 'REP-02: Negative denomination amount must be rejected 422');

  const sh1StoreRes = await api('/api/store.php', { token: shop1Token });
  assert.equal(sh1StoreRes.status, 200);
  const sh1ScopedStore = sh1StoreRes.json.store;
  const sh1Denoms = sh1ScopedStore.denominationLogs.filter(d => d.id === 'p2-denom-sh1' || d.id === 'p2-denom-sh2');
  assert.equal(sh1Denoms.length, 1, 'REP-02: Non-admin store GET must strictly isolate denominationLogs by shopId');
  assert.equal(sh1Denoms[0].id, 'p2-denom-sh1');
  assert.equal(sh1Denoms[0].shopId, 'shop-1');

  const adminP2Res = await api('/api/store.php', { token: freshAdminToken });
  assert.equal(adminP2Res.status, 200);
  const adminStoreP2 = adminP2Res.json.store;
  const adminDen2 = adminStoreP2.denominationLogs.find(d => d.id === 'p2-denom-sh2');
  assert.equal(adminDen2?.shopId, 'shop-2', 'REP-02: Admin store GET must preserve shop-2 on denomination_logs');

  // REP-03 + CON-01: ₹220 credit sale -> ₹100 CASH + ₹120 UPI -> 0 outstanding + concurrent race
  assert.equal((await api('/api/pos_bill.php', {
    method: 'POST', token: shop1Token,
    body: {
      operationId: 'p2-bill-220-op',
      id: 'bill-p2-220', billNo: 'SH1-P2-220', shopId: 'shop-1', date: '2026-12-23', time: '10:00 AM',
      customerCode: 'C902', customerName: 'QA Credit P2', cashier: 'QASHOP1',
      itemsCount: 1, totalQty: 1, grossAmount: 220, discountAmount: 0, costTotal: 140, netAmount: 220, paidAmount: 0, pendingAmount: 220, paymentMode: 'CREDIT',
      items: [{ productId: 'qa-price-floor', code: '9107', name: 'QA-PRICE-FLOOR', unit: 'Kg', factorToBase: 1, baseQtyDeducted: 1, qty: 1, rate: 220, cost: 140, total: 220 }]
    }
  })).status, 201, 'REP-03: ₹220 credit bill must persist');

  const col100 = await api('/api/delta.php?action=collect_udhar', {
    method: 'POST', token: freshAdminToken,
    body: {
      customerCode: 'C902',
      billUpdates: [{ id: 'bill-p2-220', paidAmount: 100, pendingAmount: 120, status: 'Credit Pending' }],
      payment: { id: 'cpay-p2-100', date: '2026-12-23', time: '11:00 AM', customerCode: 'C902', customerName: 'QA Credit P2', billNo: 'SH1-P2-220', amount: 100, method: 'CASH' }
    }
  });
  assert.equal(col100.status, 200, 'REP-03: First ₹100 cash collection must succeed');

  // Stale edited bill overwriting ₹100 RECOVERY settlement back to paidAmount 0 must be rejected with 409 Conflict
  const staleEditAfterRecovery = await api('/api/pos_bill.php', {
    method: 'POST', token: shop1Token,
    body: {
      operationId: 'p2-stale-edit-after-col',
      id: 'bill-p2-220', billNo: 'SH1-P2-220', shopId: 'shop-1', date: '2026-12-23', time: '10:00 AM',
      customerCode: 'C902', customerName: 'QA Credit P2', cashier: 'QASHOP1', isEdited: true,
      itemsCount: 1, totalQty: 1, grossAmount: 220, discountAmount: 0, costTotal: 140, netAmount: 220, paidAmount: 0, pendingAmount: 220, paymentMode: 'CREDIT',
      items: [{ productId: 'qa-price-floor', code: '9107', name: 'QA-PRICE-FLOOR', unit: 'Kg', factorToBase: 1, baseQtyDeducted: 1, qty: 1, rate: 220, cost: 140, total: 220 }]
    }
  });
  assert.equal(staleEditAfterRecovery.status, 409, 'CON-01: Stale edited bill rewinding committed Udhaar recovery must fail 409 Conflict');

  // Conflicting collect_udhar payload reusing cpay-p2-100 without operationId must fail 409 Conflict (never 500)
  assert.equal((await api('/api/delta.php?action=collect_udhar', {
    method: 'POST', token: freshAdminToken,
    body: {
      customerCode: 'C902',
      billUpdates: [{ id: 'bill-p2-220', paidAmount: 100, pendingAmount: 120, status: 'Credit Pending' }],
      payment: { id: 'cpay-p2-100', date: '2026-12-23', time: '11:00 AM', customerCode: 'C902', customerName: 'QA Credit P2', billNo: 'SH1-P2-220', amount: 110, method: 'CASH' }
    }
  })).status, 409, 'CON-01: Conflicting collect_udhar payment ID reuse must return 409 Conflict');

  const col120 = await api('/api/delta.php?action=collect_udhar', {
    method: 'POST', token: freshAdminToken,
    body: {
      operationId: 'p2-col-120-op',
      customerCode: 'C902',
      billUpdates: [{ id: 'bill-p2-220', paidAmount: 220, pendingAmount: 0, status: 'Completed' }],
      payment: { id: 'cpay-p2-120', date: '2026-12-23', time: '12:00 PM', customerCode: 'C902', customerName: 'QA Credit P2', billNo: 'SH1-P2-220', amount: 120, method: 'UPI' }
    }
  });
  assert.equal(col120.status, 200, 'REP-03: Second ₹120 UPI collection must succeed');

  const storeAfter220 = (await api('/api/store.php', { token: freshAdminToken })).json.store;
  const p2BillAfter = storeAfter220.bills.find(b => b.id === 'bill-p2-220');
  assert.equal(p2BillAfter.pendingAmount, 0, 'REP-03: Outstanding after ₹100 + ₹120 collections must be 0');
  assert.equal(p2BillAfter.paidAmount, 220);
  const cpay100Row = storeAfter220.customerPayments.find(p => p.id === 'cpay-p2-100');
  const cpay120Row = storeAfter220.customerPayments.find(p => p.id === 'cpay-p2-120');
  assert.equal(cpay100Row?.shopId, 'shop-1', 'REP-02/03: Collection must infer single bill shop_id');
  assert.equal(cpay100Row?.receiptPhase, 'RECOVERY', 'REP-03: Collection must persist RECOVERY phase');
  assert.equal(cpay120Row?.shopId, 'shop-1');
  assert.equal(cpay120Row?.receiptPhase, 'RECOVERY');

  // CON-01: Concurrent collect_udhar (Admin) vs customer_receipt (Shop) must serialize and block overpayment
  assert.equal((await api('/api/pos_bill.php', {
    method: 'POST', token: shop1Token,
    body: {
      operationId: 'p2-bill-con-race-op',
      id: 'bill-p2-race', billNo: 'SH1-P2-RACE', shopId: 'shop-1', date: '2026-12-23', time: '01:00 PM',
      customerCode: 'C903', customerName: 'QA Credit Race', cashier: 'QASHOP1',
      itemsCount: 1, totalQty: 1, grossAmount: 190, discountAmount: 0, costTotal: 140, netAmount: 190, paidAmount: 0, pendingAmount: 190, paymentMode: 'CREDIT',
      items: [{ productId: 'qa-price-floor', code: '9107', name: 'QA-PRICE-FLOOR', unit: 'Kg', factorToBase: 1, baseQtyDeducted: 1, qty: 1, rate: 190, cost: 140, total: 190 }]
    }
  })).status, 201);
  const [rCol, rRec] = await Promise.all([
    api('/api/delta.php?action=collect_udhar', {
      method: 'POST', token: freshAdminToken,
      body: { customerCode: 'C903', payment: { id: 'cpay-race-adm', date: '2026-12-23', time: '01:05 PM', customerCode: 'C903', customerName: 'QA Credit Race', billNo: 'SH1-P2-RACE', amount: 190, method: 'CASH' } }
    }),
    api('/api/delta.php?action=record_pos_event', {
      method: 'POST', token: shop1Token,
      body: {
        type: 'customer_receipt',
        data: { id: 'cpay-race-shp', date: '2026-12-23', time: '01:05 PM', customerCode: 'C903', billNo: 'SH1-P2-RACE', amount: 190, method: 'UPI' }
      }
    })
  ]);
  assert.deepEqual([rCol.status, rRec.status].sort(), [200, 422], 'CON-01: Concurrent collect_udhar and POS customer_receipt must never double-collect');

  // CON-01: zero customer_receipt rejected 422; concurrent duplicate payment.id with distinct opId must return [200, 409] (never 500)
  assert.equal((await api('/api/delta.php?action=record_pos_event', {
    method: 'POST', token: shop1Token,
    body: { type: 'customer_receipt', data: { id: 'cpay-zero', date: '2026-12-23', customerCode: 'C903', amount: 0, method: 'CASH' } }
  })).status, 422, 'CON-01: Zero customer_receipt must be rejected 422');

  // Upfront partial (200) + recovery (100) on 500 bill -> stale edited bill sending paidAmount:200 must reject 409 Conflict
  assert.equal((await api('/api/pos_bill.php', {
    method: 'POST', token: shop1Token,
    body: {
      operationId: 'p2-bill-upfront-rec-op',
      id: 'bill-p2-upf', billNo: 'SH1-P2-UPF', shopId: 'shop-1', date: '2026-12-23', time: '02:00 PM',
      customerCode: 'C904', customerName: 'QA Credit Upfront', cashier: 'QASHOP1',
      itemsCount: 1, totalQty: 1, grossAmount: 500, discountAmount: 0, costTotal: 300, netAmount: 500, paidAmount: 200, pendingAmount: 300,
      paymentMode: 'SPLIT', paymentBreakdown: { cashAmount: 0, upiAmount: 200, cardAmount: 0, creditAmount: 300 },
      items: [{ productId: 'qa-price-floor', code: '9107', name: 'QA-PRICE-FLOOR', unit: 'Kg', factorToBase: 1, baseQtyDeducted: 1, qty: 1, rate: 500, cost: 300, total: 500 }]
    }
  })).status, 201);
  assert.equal((await api('/api/delta.php?action=collect_udhar', {
    method: 'POST', token: freshAdminToken,
    body: {
      operationId: 'p2-upf-col-100',
      customerCode: 'C904',
      billUpdates: [{ id: 'bill-p2-upf', paidAmount: 300, pendingAmount: 200, status: 'Credit Pending' }],
      payment: { id: 'cpay-p2-upf-100', date: '2026-12-23', time: '02:05 PM', customerCode: 'C904', customerName: 'QA Credit Upfront', billNo: 'SH1-P2-UPF', amount: 100, method: 'CASH' }
    }
  })).status, 200);
  assert.equal((await api('/api/pos_bill.php', {
    method: 'POST', token: shop1Token,
    body: {
      operationId: 'p2-upf-stale-edit-rewinds',
      id: 'bill-p2-upf', billNo: 'SH1-P2-UPF', shopId: 'shop-1', date: '2026-12-23', time: '02:00 PM',
      customerCode: 'C904', customerName: 'QA Credit Upfront', cashier: 'QASHOP1', isEdited: true,
      itemsCount: 1, totalQty: 1, grossAmount: 500, discountAmount: 0, costTotal: 300, netAmount: 500, paidAmount: 200, pendingAmount: 300,
      paymentMode: 'SPLIT', paymentBreakdown: { cashAmount: 0, upiAmount: 200, cardAmount: 0, creditAmount: 300 },
      items: [{ productId: 'qa-price-floor', code: '9107', name: 'QA-PRICE-FLOOR', unit: 'Kg', factorToBase: 1, baseQtyDeducted: 1, qty: 1, rate: 500, cost: 300, total: 500 }]
    }
  })).status, 409, 'CON-01: Stale edit on upfront+recovery bill rewinding paidAmount 300->200 must reject 409');

  const [dupPayA, dupPayB] = await Promise.all([
    api('/api/delta.php?action=collect_udhar', {
      method: 'POST', token: freshAdminToken,
      body: {
        operationId: 'p2-dup-id-op-a',
        customerCode: 'C904',
        payment: { id: 'cpay-dup-pk-race', date: '2026-12-23', time: '02:10 PM', customerCode: 'C904', customerName: 'QA Credit Upfront', billNo: 'SH1-P2-UPF', amount: 50, method: 'CASH' }
      }
    }),
    api('/api/delta.php?action=record_pos_event', {
      method: 'POST', token: shop1Token,
      body: {
        operationId: 'p2-dup-id-op-b',
        type: 'customer_receipt',
        data: { id: 'cpay-dup-pk-race', date: '2026-12-23', time: '02:10 PM', customerCode: 'C904', billNo: 'SH1-P2-UPF', amount: 50, method: 'UPI' }
      }
    })
  ]);
  assert.deepEqual([dupPayA.status, dupPayB.status].sort(), [200, 409], 'CON-01: Concurrent duplicate payment.id with distinct opId must return [200, 409], never 500');

  // 16. FIN-01-A & CON-01-A Targeted Closure (PHP/MariaDB Authoritative Calculation & Exact Integer-Paisa Settlement)
  const finValidCases = [
    { id: 'fin-025', billNo: 'SH1-FIN-025', rate: 1, qty: 0.25, baseQty: 0.25, gross: 0.25, roundOff: 0, net: 0.25, prod: 'qa-manjal-kombu', code: '144', unit: 'Kg' },
    { id: 'fin-2249', billNo: 'SH1-FIN-2249', rate: 22.49, qty: 1, baseQty: 1, gross: 22.49, roundOff: -0.49, net: 22, prod: 'qa-manjal-kombu', code: '144', unit: 'Kg' },
    { id: 'fin-2250', billNo: 'SH1-FIN-2250', rate: 180, qty: 0.125, baseQty: 0.125, gross: 22.5, roundOff: 0.5, net: 23, prod: 'qa-manjal-kombu', code: '144', unit: 'Kg' },
    { id: 'fin-2251', billNo: 'SH1-FIN-2251', rate: 22.51, qty: 1, baseQty: 1, gross: 22.51, roundOff: 0.49, net: 23, prod: 'qa-manjal-kombu', code: '144', unit: 'Kg' },
    { id: 'fin-card-10030', billNo: 'SH1-FIN-C10030', rate: 100.3, qty: 1, baseQty: 1, gross: 100.3, cardSurchargePercent: 2.5, cardSurchargeAmount: 2.5, roundOff: 0.2, net: 103, mode: 'CARD', prod: 'qa-manjal-kombu', code: '144', unit: 'Kg' },
    { id: 'fin-card-3950', billNo: 'SH1-FIN-C3950', rate: 39.5, qty: 1, baseQty: 1, gross: 39.5, cardSurchargePercent: 2.5, cardSurchargeAmount: 1, roundOff: 0.5, net: 41, mode: 'CARD', prod: 'qa-manjal-kombu', code: '144', unit: 'Kg' }
  ];
  for (const fc of finValidCases) {
    assert.equal((await api('/api/pos_bill.php', {
      method: 'POST', token: shop1Token,
      body: {
        operationId: `op-${fc.id}`,
        id: fc.id, billNo: fc.billNo, shopId: 'shop-1', date: '2026-12-24', time: '10:00 AM',
        customerCode: 'F1', customerName: 'Cash', cashier: 'QASHOP1',
        itemsCount: 1, totalQty: fc.qty, grossAmount: fc.gross, discountAmount: 0, costTotal: 1,
        ...(fc.cardSurchargePercent ? { cardSurchargePercent: fc.cardSurchargePercent, cardSurchargeAmount: fc.cardSurchargeAmount } : {}),
        roundOff: fc.roundOff, netAmount: fc.net, paidAmount: fc.net, pendingAmount: 0, paymentMode: fc.mode || 'CASH',
        items: [{ productId: fc.prod, code: fc.code, name: 'QA Manjal', unit: fc.unit, factorToBase: 1, baseQtyDeducted: fc.baseQty, qty: fc.qty, rate: fc.rate, cost: 1, total: fc.gross }]
      }
    })).status, 201, `FIN-01-A valid rounding case ${fc.id} must be accepted 201`);
  }

  // Invalid FIN-01-A submissions must reject 422 without deducting stock
  const finStockBeforeRej = runSeeder('inspect').shop_stock_balances['shop-1:qa-manjal-kombu'];
  const finInvalidCases = [
    { label: 'unrounded 22.50 omitted roundOff', id: 'fin-bad-omit', gross: 22.5, net: 22.5 },
    { label: 'wrong direction 22.49 -> 23', id: 'fin-bad-dir', gross: 22.49, net: 23, roundOff: 0.51 },
    { label: 'tampered net 22.50 -> 22', id: 'fin-bad-net', gross: 22.5, net: 22, roundOff: -0.5 },
    { label: 'sub-rupee rounded 0.25 -> 1', id: 'fin-bad-sub1', gross: 0.25, net: 1, roundOff: 0.75 },
    { label: 'wrong card surcharge base on 39.50', id: 'fin-bad-card', gross: 39.5, cardSurchargePercent: 2.5, cardSurchargeAmount: 0.99, roundOff: 0.51, net: 41, mode: 'CARD' }
  ];
  for (const fic of finInvalidCases) {
    assert.equal((await api('/api/pos_bill.php', {
      method: 'POST', token: shop1Token,
      body: {
        operationId: `op-${fic.id}`,
        id: fic.id, billNo: `SH1-${fic.id}`, shopId: 'shop-1', date: '2026-12-24', time: '10:05 AM',
        customerCode: 'F1', customerName: 'Cash', cashier: 'QASHOP1',
        itemsCount: 1, totalQty: 1, grossAmount: fic.gross, discountAmount: 0, costTotal: 1,
        ...(fic.cardSurchargePercent ? { cardSurchargePercent: fic.cardSurchargePercent, cardSurchargeAmount: fic.cardSurchargeAmount } : {}),
        ...(fic.roundOff !== undefined ? { roundOff: fic.roundOff } : {}),
        netAmount: fic.net, paidAmount: fic.net, pendingAmount: 0, paymentMode: fic.mode || 'CASH',
        items: [{ productId: 'qa-manjal-kombu', code: '144', name: 'QA Manjal', unit: 'Kg', factorToBase: 1, baseQtyDeducted: 1, qty: 1, rate: fic.gross, cost: 1, total: fic.gross }]
      }
    })).status, 422, `FIN-01-A invalid case (${fic.label}) must reject 422`);
  }
  assert.equal(runSeeder('inspect').shop_stock_balances['shop-1:qa-manjal-kombu'], finStockBeforeRej, 'Rejected FIN-01-A bills must leave shop stock untouched');

  // CON-01-A exact integer-paisa overpayment prevention (0.01 slack removed) + concurrent race
  assert.equal((await api('/api/delta.php?action=upsert_customer', {
    method: 'POST', token: freshAdminToken,
    body: { customer: { code: 'C905', name: 'CON01 Exact Cust', phone1: '9888877777', balance: 0, points: 0, customerType: 'Retail', creditLimit: 5000 } }
  })).status, 200);
  assert.equal((await api('/api/pos_bill.php', {
    method: 'POST', token: shop1Token,
    body: {
      operationId: 'op-con01-100',
      id: 'bill-con01-100', billNo: 'SH1-CON-100', shopId: 'shop-1', date: '2026-12-24', time: '11:00 AM',
      customerCode: 'C905', customerName: 'CON01 Exact Cust', cashier: 'QASHOP1',
      itemsCount: 1, totalQty: 1, grossAmount: 100, discountAmount: 0, costTotal: 70, roundOff: 0, netAmount: 100, paidAmount: 0, pendingAmount: 100, paymentMode: 'CREDIT',
      items: [{ productId: 'qa-manjal-kombu', code: '144', name: 'QA Manjal', unit: 'Kg', factorToBase: 1, baseQtyDeducted: 1, qty: 1, rate: 100, cost: 70, total: 100 }]
    }
  })).status, 201);

  const revBeforeOver1 = (await api('/api/store.php', { token: freshAdminToken })).json.storeRevision;
  const rej10001 = await api('/api/delta.php?action=collect_udhar', {
    method: 'POST', token: freshAdminToken,
    body: { customerCode: 'C905', payment: { id: 'cpay-c905-bad1', date: '2026-12-24', time: '11:05 AM', customerCode: 'C905', customerName: 'CON01 Exact Cust', billNo: 'SH1-CON-100', amount: 100.01, method: 'CASH' } }
  });
  assert.equal(rej10001.status, 422, 'CON-01-A: ₹100.01 on ₹100 must be rejected 422 (zero ₹0.01 slack)');
  assert.equal((await api('/api/store.php', { token: freshAdminToken })).json.storeRevision, revBeforeOver1, 'CON-01-A: Rejected overpayment must leave storeRevision unchanged');

  assert.equal((await api('/api/delta.php?action=collect_udhar', {
    method: 'POST', token: freshAdminToken,
    body: { operationId: 'op-c905-9999', customerCode: 'C905', payment: { id: 'cpay-c905-9999', date: '2026-12-24', time: '11:06 AM', customerCode: 'C905', customerName: 'CON01 Exact Cust', billNo: 'SH1-CON-100', amount: 99.99, method: 'CASH' } }
  })).status, 200, 'CON-01-A: ₹99.99 on ₹100 accepted');
  assert.equal(runSeeder('inspect').customers['C905'].balance, 0.01, 'CON-01-A: Exact ₹0.01 balance remains after ₹99.99');

  assert.equal((await api('/api/delta.php?action=record_pos_event', {
    method: 'POST', token: shop1Token,
    body: { type: 'customer_receipt', data: { id: 'cpay-c905-002', date: '2026-12-24', time: '11:07 AM', customerCode: 'C905', billNo: 'SH1-CON-100', amount: 0.02, method: 'UPI' } }
  })).status, 422, 'CON-01-A: ₹0.02 on remaining ₹0.01 must reject 422');

  const [exact01A, exact01B] = await Promise.all([
    api('/api/delta.php?action=collect_udhar', {
      method: 'POST', token: freshAdminToken,
      body: { operationId: 'op-c905-001-a', customerCode: 'C905', payment: { id: 'cpay-c905-001-a', date: '2026-12-24', time: '11:08 AM', customerCode: 'C905', customerName: 'CON01 Exact Cust', billNo: 'SH1-CON-100', amount: 0.01, method: 'CASH' } }
    }),
    api('/api/delta.php?action=record_pos_event', {
      method: 'POST', token: shop1Token,
      body: { operationId: 'op-c905-001-b', type: 'customer_receipt', data: { id: 'cpay-c905-001-b', date: '2026-12-24', time: '11:08 AM', customerCode: 'C905', billNo: 'SH1-CON-100', amount: 0.01, method: 'UPI' } }
    })
  ]);
  assert.deepEqual([exact01A.status, exact01B.status].sort(), [200, 422], 'CON-01-A: Simultaneous final ₹0.01 settlements allow exactly one 200 and one 422');
  assert.equal(runSeeder('inspect').customers['C905'].balance, 0, 'CON-01-A: Final balance must be exact 0.00');
  assert.equal((await api('/api/delta.php?action=collect_udhar', {
    method: 'POST', token: freshAdminToken,
    body: { customerCode: 'C905', payment: { id: 'cpay-c905-post0', date: '2026-12-24', time: '11:09 AM', customerCode: 'C905', customerName: 'CON01 Exact Cust', billNo: 'SH1-CON-100', amount: 0.01, method: 'CASH' } }
  })).status, 422, 'CON-01-A: ₹0.01 after full settlement must reject 422');

  // CON-01-A simultaneous [₹60.00, ₹40.01] race against ₹100.00 balance + idempotent replay on ₹60.00
  assert.equal((await api('/api/delta.php?action=upsert_customer', {
    method: 'POST', token: freshAdminToken,
    body: { customer: { code: 'C906', name: 'CON01 Race2 Cust', phone1: '9888866666', balance: 0, points: 0, customerType: 'Retail', creditLimit: 5000 } }
  })).status, 200);
  assert.equal((await api('/api/pos_bill.php', {
    method: 'POST', token: shop1Token,
    body: {
      operationId: 'op-con01-c906',
      id: 'bill-con01-c906', billNo: 'SH1-CON-906', shopId: 'shop-1', date: '2026-12-24', time: '11:15 AM',
      customerCode: 'C906', customerName: 'CON01 Race2 Cust', cashier: 'QASHOP1',
      itemsCount: 1, totalQty: 1, grossAmount: 100, discountAmount: 0, costTotal: 70, roundOff: 0, netAmount: 100, paidAmount: 0, pendingAmount: 100, paymentMode: 'CREDIT',
      items: [{ productId: 'qa-manjal-kombu', code: '144', name: 'QA Manjal', unit: 'Kg', factorToBase: 1, baseQtyDeducted: 1, qty: 1, rate: 100, cost: 70, total: 100 }]
    }
  })).status, 201);
  assert.equal((await api('/api/delta.php?action=collect_udhar', {
    method: 'POST', token: freshAdminToken,
    body: { operationId: 'op-c906-60', customerCode: 'C906', payment: { id: 'cpay-c906-60', date: '2026-12-24', time: '11:16 AM', customerCode: 'C906', customerName: 'CON01 Race2 Cust', billNo: 'SH1-CON-906', amount: 60, method: 'CASH' } }
  })).status, 200);
  const [race40A, race40B] = await Promise.all([
    api('/api/delta.php?action=collect_udhar', {
      method: 'POST', token: freshAdminToken,
      body: { operationId: 'op-c906-4001', customerCode: 'C906', payment: { id: 'cpay-c906-4001', date: '2026-12-24', time: '11:17 AM', customerCode: 'C906', customerName: 'CON01 Race2 Cust', billNo: 'SH1-CON-906', amount: 40.01, method: 'CASH' } }
    }),
    api('/api/delta.php?action=record_pos_event', {
      method: 'POST', token: shop1Token,
      body: { operationId: 'op-c906-4000', type: 'customer_receipt', data: { id: 'cpay-c906-4000', date: '2026-12-24', time: '11:17 AM', customerCode: 'C906', billNo: 'SH1-CON-906', amount: 40, method: 'UPI' } }
    })
  ]);
  assert.equal(race40A.status, 422, 'CON-01-A: ₹40.01 against ₹40.00 remaining must reject 422');
  assert.equal(race40B.status, 200, 'CON-01-A: Exact ₹40.00 settlement succeeds');
  assert.equal(runSeeder('inspect').customers['C906'].balance, 0);
  const c906Replay = await api('/api/delta.php?action=collect_udhar', {
    method: 'POST', token: freshAdminToken,
    body: { operationId: 'op-c906-60', customerCode: 'C906', payment: { id: 'cpay-c906-60', date: '2026-12-24', time: '11:16 AM', customerCode: 'C906', customerName: 'CON01 Race2 Cust', billNo: 'SH1-CON-906', amount: 60, method: 'CASH' } }
  });
  assert.equal(c906Replay.status, 200);
  assert.equal(c906Replay.json.idempotent, true, 'CON-01-A: Duplicate operationId after settlement replays idempotently without double collection');

  // Adversarial Finding #2 & #3: SPLIT non-scalar / negative legs must return 422 (never 500) & roundOff tampering on edit must reject 422
  assert.equal((await api('/api/pos_bill.php', {
    method: 'POST', token: shop1Token,
    body: {
      operationId: 'op-split-neg-leg',
      id: 'bill-split-neg', billNo: 'SH1-SPLIT-NEG', shopId: 'shop-1', date: '2026-12-24', time: '11:20 AM',
      customerCode: 'C906', customerName: 'CON01 Race2 Cust', cashier: 'QASHOP1',
      itemsCount: 1, totalQty: 1, grossAmount: 100, discountAmount: 0, costTotal: 70, roundOff: 0, netAmount: 100, paidAmount: 100, pendingAmount: 0,
      paymentMode: 'SPLIT', paymentBreakdown: { cashAmount: 200, upiAmount: -100, cardAmount: 0, creditAmount: 0 },
      items: [{ productId: 'qa-manjal-kombu', code: '144', name: 'QA Manjal', unit: 'Kg', factorToBase: 1, baseQtyDeducted: 1, qty: 1, rate: 100, cost: 70, total: 100 }]
    }
  })).status, 422, 'FIN-01-A: SPLIT negative leg must be rejected 422');
  assert.equal((await api('/api/pos_bill.php', {
    method: 'POST', token: shop1Token,
    body: {
      operationId: 'op-split-bool-leg',
      id: 'bill-split-bool', billNo: 'SH1-SPLIT-BOOL', shopId: 'shop-1', date: '2026-12-24', time: '11:21 AM',
      customerCode: 'F1', customerName: 'Cash', cashier: 'QASHOP1',
      itemsCount: 1, totalQty: 1, grossAmount: 100, discountAmount: 0, costTotal: 70, roundOff: 0, netAmount: 100, paidAmount: 100, pendingAmount: 0,
      paymentMode: 'SPLIT', paymentBreakdown: { cashAmount: true, upiAmount: 99, cardAmount: 0, creditAmount: 0 },
      items: [{ productId: 'qa-manjal-kombu', code: '144', name: 'QA Manjal', unit: 'Kg', factorToBase: 1, baseQtyDeducted: 1, qty: 1, rate: 100, cost: 70, total: 100 }]
    }
  })).status, 422, 'FIN-01-A: SPLIT non-scalar boolean leg must return 422 (never PHP 8.3 TypeError 500)');
  assert.equal((await api('/api/pos_bill.php', {
    method: 'POST', token: shop1Token,
    body: {
      operationId: 'op-fin-ro-tamper-edit',
      id: 'fin-2250', billNo: 'SH1-FIN-2250', shopId: 'shop-1', date: '2026-12-24', time: '10:00 AM',
      customerCode: 'F1', customerName: 'Cash', cashier: 'QASHOP1', isEdited: true,
      itemsCount: 1, totalQty: 0.125, grossAmount: 22.5, discountAmount: 0, costTotal: 1, roundOff: 9.99, netAmount: 23, paidAmount: 23, pendingAmount: 0, paymentMode: 'CASH',
      items: [{ productId: 'qa-manjal-kombu', code: '144', name: 'QA Manjal', unit: 'Kg', factorToBase: 1, baseQtyDeducted: 0.125, qty: 0.125, rate: 180, cost: 1, total: 22.5 }]
    }
  })).status, 422, 'FIN-01-A: Tampering roundOff on edited invoice must reject 422');

  // ── CR-01 (v1.20.7): REAL PHP 8.3 + MARIADB 12.3 ACCEPTANCE LIFECYCLE (FIXTURES A–H) ──
  assert.equal((await api('/api/delta.php?action=upsert_vendor', {
    method: 'POST', token: freshAdminToken,
    body: {
      vendor: {
        id: 'ven-cr01', code: 'SUP-CR01', name: 'Ameer Spices CR01', phone: '9876501111',
        category: 'Spices', totalPurchased: 0, totalPaid: 0, balanceDue: 0
      }
    }
  })).status, 200);

  // Create zero-stock shared product + Sub-Masters
  assert.equal((await api('/api/delta.php?action=upsert_product', {
    method: 'POST', token: freshAdminToken,
    body: {
      operationId: 'op-cr01-create-zero',
      product: {
        id: 'prod-cr01-manjal', code: '6140', name: 'CR01-MANJAL', tamilName: 'மஞ்சள்',
        category: 'Spices', unit: 'Kg', boxSize: 1, purchasePrice: 0, mrp: 180, rate: 160,
        wholesaleRate: 150, branchRate: 155, centralStock: 0, shopStocks: {}, lowStockThreshold: 10,
        taxSlabId: 'TAX-5', defaultVendorId: 'ven-cr01', defaultVendorName: 'Ameer Spices CR01',
        variants: [{ id: 'cr01-v-250g', code: '6140-S1', label: 'CR01-MANJAL 250g', unit: 'g', factorToBase: 0.25, mrp: 45, rate: 42, wholesaleRate: 40, branchRate: 41, taxSlabId: 'TAX-5' }]
      }
    }
  })).status, 200);

  // Amendment #2 guard: editing existing product to add HQ or Shop stock without purchase/transfer must reject 422
  assert.equal((await api('/api/delta.php?action=upsert_product', {
    method: 'POST', token: freshAdminToken,
    body: {
      product: {
        id: 'prod-cr01-manjal', code: '6140', name: 'CR01-MANJAL', unit: 'Kg', boxSize: 1,
        purchasePrice: 150, mrp: 180, rate: 160, wholesaleRate: 150, branchRate: 155,
        centralStock: 25, shopStocks: {}, lowStockThreshold: 10, taxSlabId: 'TAX-5', variants: []
      }
    }
  })).status, 422, 'CR-01: Unpurchased HQ replenishment via upsert_product must reject 422');

  // Fixture A: Receive 100 Kg to HQ @ ₹150/Kg, Paid ₹15,000 (Lot LOT-CR-A)
  const purA = await api('/api/delta.php?action=purchase_inward', {
    method: 'POST', token: freshAdminToken,
    body: {
      operationId: 'op-cr01-pur-a',
      purchase: {
        id: 'pur-cr01-a', invoiceNo: 'PINV-CR01-A', date: '2026-12-24',
        vendorId: 'ven-cr01', productId: 'prod-cr01-manjal',
        packType: 'Loose', selectedUnit: 'Kg', packCount: 100, costPerSelectedUnit: 150,
        paidAmount: 15000, paymentMode: 'CASH', targetLocation: 'Central', lotNo: 'LOT-CR-A', sourceScreen: 'Masters'
      }
    }
  });
  assert.equal(purA.status, 200);
  assert.equal(purA.json.productBalance.centralStock, 100);
  assert.equal(purA.json.productBalance.currentStock, 0);

  // Fixture B: Direct Shop SH1 Receive 30 Kg @ ₹150/Kg, Paid ₹4,500 -> HQ remains 100, SH1 = 30
  const purB = await api('/api/delta.php?action=purchase_inward', {
    method: 'POST', token: freshAdminToken,
    body: {
      operationId: 'op-cr01-pur-b',
      purchase: {
        id: 'pur-cr01-b', invoiceNo: 'PINV-CR01-B', date: '2026-12-24',
        vendorId: 'ven-cr01', productId: 'prod-cr01-manjal',
        packType: 'Loose', selectedUnit: 'Kg', packCount: 30, costPerSelectedUnit: 150,
        paidAmount: 4500, paymentMode: 'UPI', targetLocation: 'shop-1', lotNo: 'LOT-CR-A', sourceScreen: 'Masters'
      }
    }
  });
  assert.equal(purB.status, 200);
  assert.equal(purB.json.productBalance.centralStock, 100);
  assert.equal(purB.json.productBalance.shopStocks['shop-1'], 30);

  // Fixture C: Transfer 50 Kg HQ -> SH1 (HQ = 50, SH1 = 80)
  assert.equal((await api('/api/delta.php?action=allocate_stock', {
    method: 'POST', token: freshAdminToken,
    body: {
      operationId: 'op-cr01-alloc-c',
      productId: 'prod-cr01-manjal',
      allocations: [{ id: 'alloc-cr01-c', date: '2026-12-24', toShopId: 'shop-1', toShopName: 'QA Store 1', qty: 50, lotNo: 'LOT-CR-A', note: 'CR01 Fixture C' }]
    }
  })).status, 200);

  // Fixture D: Direct Admin Shop-to-Shop Transfer 20 Kg SH1 -> SH2 (HQ = 50, SH1 = 60, SH2 = 20)
  assert.equal((await api('/api/delta.php?action=shop_transfer', {
    method: 'POST', token: freshAdminToken,
    body: {
      operationId: 'op-cr01-tr-d',
      operation: 'direct',
      transfer: {
        id: 'ist-cr01-d', transferNo: 'IST-CR01-D', date: '2026-12-24',
        fromShopId: 'shop-1', fromShopName: 'QA Store 1', toShopId: 'shop-2', toShopName: 'QA Store 2',
        productId: 'prod-cr01-manjal', productName: 'CR01-MANJAL', qty: 20, unitLabel: 'Kg', reason: 'CR01 Fixture D'
      }
    }
  })).status, 200);

  // Non-Admin direct shop_transfer must reject 403
  assert.equal((await api('/api/delta.php?action=shop_transfer', {
    method: 'POST', token: shop1Token,
    body: {
      operation: 'direct',
      transfer: { id: 'ist-cr01-unauth', transferNo: 'IST-NO', date: '2026-12-24', fromShopId: 'shop-1', toShopId: 'shop-2', productId: 'prod-cr01-manjal', qty: 5 }
    }
  })).status, 403);

  // Fixture E: Return 10 Kg SH2 -> HQ (HQ = 60, SH1 = 60, SH2 = 10)
  assert.equal((await api('/api/delta.php?action=return_to_hq', {
    method: 'POST', token: freshAdminToken,
    body: { operationId: 'op-cr01-ret-e', id: 'ret-cr01-e', date: '2026-12-24', productId: 'prod-cr01-manjal', shopId: 'shop-2', qty: 10, note: 'CR01 Fixture E' }
  })).status, 200);

  // Fixture F: Bill 250g Sub-Master at SH1 (deducts 0.250 Kg => SH1 = 59.750, Total = 129.750)
  assert.equal((await api('/api/pos_bill.php', {
    method: 'POST', token: shop1Token,
    body: {
      operationId: 'op-cr01-bill-f',
      id: 'bill-cr01-f', billNo: 'SH1-CR01-F', shopId: 'shop-1', date: '2026-12-24', time: '12:00 PM',
      customerCode: 'F1', customerName: 'Cash', cashier: 'QASHOP1',
      itemsCount: 1, totalQty: 1, grossAmount: 42, discountAmount: 0, costTotal: 37.5, netAmount: 42, paidAmount: 42, pendingAmount: 0, paymentMode: 'CASH',
      items: [{ productId: 'prod-cr01-manjal__cr01-v-250g', baseProductId: 'prod-cr01-manjal', variantId: 'cr01-v-250g', code: '6140-S1', name: 'CR01-MANJAL 250g', unit: 'g', factorToBase: 0.25, baseQtyDeducted: 0.25, qty: 1, rate: 42, total: 42 }]
    }
  })).status, 201);

  // Fixture G & H: Purchase 50 Kg @ ₹150 (₹7,500), ₹2,500 Paid (due +₹5,000), + interrupted ack replay (same operationId) -> zero duplicate stock/due!
  const purGPayload = {
    operationId: 'op-cr01-pur-g',
    purchase: {
      id: 'pur-cr01-g', invoiceNo: 'PINV-CR01-G', date: '2026-12-24',
      vendorId: 'ven-cr01', productId: 'prod-cr01-manjal',
      packType: 'Loose', selectedUnit: 'Kg', packCount: 50, costPerSelectedUnit: 150,
      paidAmount: 2500, paymentMode: 'BANK', targetLocation: 'Central', sourceScreen: 'Purchase'
    }
  };
  const purGRes1 = await api('/api/delta.php?action=purchase_inward', { method: 'POST', token: freshAdminToken, body: purGPayload });
  assert.equal(purGRes1.status, 200);
  const purGReplay = await api('/api/delta.php?action=purchase_inward', { method: 'POST', token: freshAdminToken, body: purGPayload });
  assert.equal(purGReplay.status, 200);
  assert.equal(purGReplay.json.idempotent, true, 'CR-01 Fixture H: interrupted ack / retry must replay idempotently');

  // Overpayment > total rejected 422
  assert.equal((await api('/api/delta.php?action=purchase_inward', {
    method: 'POST', token: freshAdminToken,
    body: {
      operationId: 'op-cr01-overpay',
      purchase: {
        id: 'pur-cr01-overpay', invoiceNo: 'PINV-BAD', date: '2026-12-24',
        vendorId: 'ven-cr01', productId: 'prod-cr01-manjal',
        packType: 'Loose', selectedUnit: 'Kg', packCount: 10, costPerSelectedUnit: 100,
        paidAmount: 1000.01, targetLocation: 'Central'
      }
    }
  })).status, 422, 'CR-01: purchase overpayment must reject 422');

  // Reload / Reauth persistence check on GET /api/store.php
  const crStoreReload = await api('/api/store.php', { token: freshAdminToken });
  assert.equal(crStoreReload.status, 200);
  const reloadedManjal = crStoreReload.json.store.products.find(p => p.id === 'prod-cr01-manjal');
  const reloadedVen = crStoreReload.json.store.vendors.find(v => v.id === 'ven-cr01');
  assert.equal(reloadedManjal.centralStock, 110, 'HQ should be 60 + 50 from G = 110 Kg');
  assert.equal(reloadedManjal.shopStocks['shop-1'], 59.75, 'SH1 should be 59.750 Kg');
  assert.equal(reloadedManjal.shopStocks['shop-2'], 10, 'SH2 should be 10 Kg');
  assert.equal(reloadedVen.balanceDue, 5000, 'Vendor due balance must be exact ₹5,000 across A/B/G/H');
  assert.equal(reloadedManjal.defaultVendorId, 'ven-cr01', 'defaultVendorId must survive reload');
  assert.ok(crStoreReload.json.store.stockMovements.some(m => m.productId === 'prod-cr01-manjal' && m.lotNo === 'LOT-CR-A'), 'stockMovements with lotNo must hydrate on store.php');
  assert.equal(crStoreReload.json.store.stockMovements.filter(m => m.referenceId === 'ist-cr01-d' && m.movementType === 'SHOP_TO_SHOP').length, 1, 'Direct SHOP_TO_SHOP transfer emits single clean SHOP_TO_SHOP movement row');

  // Verify allocate_stock rejects fractional discrete quantity (1.5 Nos -> 422) & upsert_product price edit records PRICE_CHANGE audit log
  assert.equal((await api('/api/delta.php?action=allocate_stock', {
    method: 'POST', token: freshAdminToken,
    body: { productId: 'qa-count-20', allocations: [{ id: 'alloc-frac-bad', toShopId: 'shop-1', qty: 1.5 }] }
  })).status, 422, 'Fractional count allocation (1.5 Nos) must reject 422');
  assert.equal((await api('/api/delta.php?action=upsert_product', {
    method: 'POST', token: freshAdminToken,
    body: {
      product: {
        id: 'prod-cr01-manjal', code: '6140', name: 'CR01-MANJAL', unit: 'Kg', boxSize: 1,
        purchasePrice: 150, mrp: 185, rate: 162, wholesaleRate: 152, branchRate: 157,
        centralStock: 110, shopStocks: {}, lowStockThreshold: 10, taxSlabId: 'TAX-5', variants: []
      },
      preserveShopStocks: true
    }
  })).status, 200);
  dbSnap = runSeeder('inspect');
  assert.ok(dbSnap.admin_audit_logs.some(a => a.entity_id === 'prod-cr01-manjal' && a.action_type === 'PRICE_CHANGE'), 'Editing existing product price must persist PRICE_CHANGE audit log');

  // 17. FIN-01-A-R1 Financial Input Authority & Historical Invoice Protection (PHP 8.3 + MariaDB)
  assert.equal((await api('/api/delta.php?action=upsert_customer', {
    method: 'POST', token: freshAdminToken,
    body: { customer: { code: 'C907', name: 'FIN-R1 Loyalty Cust', phone1: '9888855555', balance: 0, points: 25, customerType: 'Retail', creditLimit: 5000 } }
  })).status, 200);

  // Historical CARD invoice with 1.5% surcharge & 20% discount created BEFORE tightening terminal caps
  assert.equal((await api('/api/pos_bill.php', {
    method: 'POST', token: shop1Token,
    body: {
      operationId: 'op-fin-r1-hist',
      id: 'bill-fin-r1-hist', billNo: 'SH1-FIN-HIST', shopId: 'shop-1', date: '2026-12-24', time: '11:30 AM',
      customerCode: 'C907', customerName: 'FIN-R1 Loyalty Cust', cashier: 'QASHOP1',
      itemsCount: 1, totalQty: 1, grossAmount: 100, discountAmount: 20, pointsRedeemed: 5, deliveryCharge: 25, miscAmount: 0,
      cardSurchargePercent: 1.5, cardSurchargeAmount: 1.5, costTotal: 70, roundOff: 0.5, netAmount: 102, paidAmount: 102, pendingAmount: 0, paymentMode: 'CARD',
      items: [{ productId: 'qa-manjal-kombu', code: '144', name: 'QA Manjal', unit: 'Kg', factorToBase: 1, baseQtyDeducted: 1, qty: 1, rate: 100, cost: 70, total: 100 }]
    }
  })).status, 201, 'FIN-01-A-R1: Initial bill with valid 5pt loyalty redemption accepted 201');
  assert.equal(runSeeder('inspect').customers['C907'].points, 22, 'FIN-01-A-R1: C907 points updated 25 - 5 + 2 (loyaltyEarnPer100=2) = 22');

  // Admin enables locked 2.5% card surcharge, 10% cashier discount cap, ₹50 delivery cap
  assert.equal((await api('/api/delta.php?action=save_erp_state', {
    method: 'POST', token: freshAdminToken,
    body: {
      erpState: {
        posFinancialConfig: {
          cardSurchargePercent: 2.5,
          lockCardSurcharge: true,
          maxDiscountPercent: 10,
          maxDeliveryCharge: 50,
          maxMiscAmount: 20,
          loyaltyEnabled: true,
          loyaltyPointValue: 1
        }
      }
    }
  })).status, 200);

  // Reject Walk-In loyalty, excess points (>22), >10% cashier discount, >₹50 delivery, waived locked card surcharge, SPLIT surcharge with 0 cardAmount, >2-dec discount
  const r1RejectPayloads = [
    { op: 'op-r1-f1-pts', id: 'bill-r1-f1-pts', cust: 'F1', disc: 0, pts: 5, deliv: 0, misc: 0, mode: 'CASH', surPct: 0, raw: 100, ro: 0, net: 95 },
    { op: 'op-r1-ex-pts', id: 'bill-r1-ex-pts', cust: 'C907', disc: 0, pts: 23, deliv: 0, misc: 0, mode: 'CASH', surPct: 0, raw: 100, ro: 0, net: 77 },
    { op: 'op-r1-disc', id: 'bill-r1-disc', cust: 'F1', disc: 15, pts: 0, deliv: 0, misc: 0, mode: 'CASH', surPct: 0, raw: 100, ro: 0, net: 85 },
    { op: 'op-r1-deliv', id: 'bill-r1-deliv', cust: 'F1', disc: 0, pts: 0, deliv: 60, misc: 0, mode: 'CASH', surPct: 0, raw: 100, ro: 0, net: 160 },
    { op: 'op-r1-sur0', id: 'bill-r1-sur0', cust: 'F1', disc: 0, pts: 0, deliv: 0, misc: 0, mode: 'CARD', surPct: 0, raw: 100, ro: 0, net: 100 },
    { op: 'op-r1-split-sur', id: 'bill-r1-split-sur', cust: 'F1', disc: 0, pts: 0, deliv: 0, misc: 0, mode: 'SPLIT', surPct: 2.5, pb: { cashAmount: 50, upiAmount: 53, cardAmount: 0, creditAmount: 0 }, raw: 100, ro: 0, net: 103 },
    { op: 'op-r1-dec3', id: 'bill-r1-dec3', cust: 'F1', disc: 5.125, pts: 0, deliv: 0, misc: 0, mode: 'CASH', surPct: 0, raw: 100, ro: 0.13, net: 95 }
  ];
  for (const rp of r1RejectPayloads) {
    assert.equal((await api('/api/pos_bill.php', {
      method: 'POST', token: shop1Token,
      body: {
        operationId: rp.op, id: rp.id, billNo: `SH1-${rp.id}`, shopId: 'shop-1', date: '2026-12-24', time: '11:35 AM',
        customerCode: rp.cust, customerName: rp.cust === 'F1' ? 'Cash' : 'FIN-R1 Loyalty Cust', cashier: 'QASHOP1',
        itemsCount: 1, totalQty: 1, grossAmount: 100, discountAmount: rp.disc, pointsRedeemed: rp.pts, deliveryCharge: rp.deliv, miscAmount: rp.misc,
        ...(rp.mode === 'CARD' || rp.surPct > 0 ? { cardSurchargePercent: rp.surPct, cardSurchargeAmount: rp.surPct > 0 ? 2.5 : 0 } : {}),
        ...(rp.pb ? { paymentBreakdown: rp.pb } : {}),
        costTotal: 70, roundOff: rp.ro, netAmount: rp.net, paidAmount: rp.net, pendingAmount: 0, paymentMode: rp.mode,
        items: [{ productId: 'qa-manjal-kombu', code: '144', name: 'QA Manjal', unit: 'Kg', factorToBase: 1, baseQtyDeducted: 1, qty: 1, rate: 100, cost: 70, total: 100 }]
      }
    })).status, 422, `FIN-01-A-R1 invalid payload ${rp.id} must reject 422`);
  }
  assert.equal(runSeeder('inspect').customers['C907'].points, 22, 'FIN-01-A-R1: Rejected redemptions must leave C907 points untouched');

  // Historical bill edit preserving original 1.5% surcharge, ₹20 discount, ₹5 pts must still succeed 201 after config tightened
  assert.equal((await api('/api/pos_bill.php', {
    method: 'POST', token: shop1Token,
    body: {
      operationId: 'op-fin-r1-hist-edit',
      id: 'bill-fin-r1-hist', billNo: 'SH1-FIN-HIST', shopId: 'shop-1', date: '2026-12-24', time: '11:30 AM',
      customerCode: 'C907', customerName: 'FIN-R1 Loyalty Cust', cashier: 'QASHOP1', isEdited: true,
      notes: 'Historical phone note updated cleanly',
      itemsCount: 1, totalQty: 1, grossAmount: 100, discountAmount: 20, pointsRedeemed: 5, deliveryCharge: 25, miscAmount: 0,
      cardSurchargePercent: 1.5, cardSurchargeAmount: 1.5, costTotal: 70, roundOff: 0.5, netAmount: 102, paidAmount: 102, pendingAmount: 0, paymentMode: 'CARD',
      items: [{ productId: 'qa-manjal-kombu', code: '144', name: 'QA Manjal', unit: 'Kg', factorToBase: 1, baseQtyDeducted: 1, qty: 1, rate: 100, cost: 70, total: 100 }]
    }
  })).status, 201, 'FIN-01-A-R1: Historical invoice protected when edited after config tightening');

  // 18. Phase 2 Closure: Concurrent loyalty redemptions exceeding points, idempotent retry, and full state preservation on reject
  const preRaceSnap = runSeeder('inspect');
  const sh1ManjalBeforeRace = preRaceSnap.shop_stock_balances['shop-1:qa-manjal-kombu'];
  const c907BeforeRace = preRaceSnap.customers['C907'];
  assert.equal(c907BeforeRace.points, 22, 'Pre-race C907 points verified as 22');

  const buildLoyaltyRaceBill = (suffix, pts) => ({
    operationId: `op-r1-loy-${suffix}`,
    id: `bill-r1-loy-${suffix}`,
    billNo: `SH1-LOY-${suffix}`,
    shopId: 'shop-1',
    date: '2026-12-24',
    time: '12:15 PM',
    customerCode: 'C907',
    customerName: 'FIN-R1 Loyalty Cust',
    cashier: 'QASHOP1',
    itemsCount: 1,
    totalQty: 1,
    grossAmount: 100,
    discountAmount: 0,
    pointsRedeemed: pts,
    deliveryCharge: 0,
    miscAmount: 0,
    costTotal: 70,
    roundOff: 0,
    netAmount: 100 - pts,
    paidAmount: 100 - pts,
    pendingAmount: 0,
    paymentMode: 'CASH',
    items: [{ productId: 'qa-manjal-kombu', code: '144', name: 'QA Manjal', unit: 'Kg', factorToBase: 1, baseQtyDeducted: 1, qty: 1, rate: 100, cost: 70, total: 100 }]
  });

  const [loyR1, loyR2] = await Promise.all([
    api('/api/pos_bill.php', { method: 'POST', token: shop1Token, body: buildLoyaltyRaceBill('race-a', 15) }),
    api('/api/pos_bill.php', { method: 'POST', token: shop1Token, body: buildLoyaltyRaceBill('race-b', 15) })
  ]);
  const loyStatuses = [loyR1.status, loyR2.status].sort();
  assert.deepEqual(loyStatuses, [201, 422], 'Concurrent loyalty redemptions (15+15 vs 22 pts) must allow exactly one 201 and reject one 422');
  const winnerSuffix = loyR1.status === 201 ? 'race-a' : 'race-b';
  const afterRaceSnap = runSeeder('inspect');
  assert.ok(afterRaceSnap.customers['C907'].points >= 7 && afterRaceSnap.customers['C907'].points <= 9, `C907 points after single 15pt redemption must stay exact (7..9), got ${afterRaceSnap.customers['C907'].points}`);
  assert.equal(afterRaceSnap.shop_stock_balances['shop-1:qa-manjal-kombu'], sh1ManjalBeforeRace - 1, 'Stock deducted for winning loyalty bill only');

  const ptsBeforeRetry = afterRaceSnap.customers['C907'].points;
  const revBeforeRetry = afterRaceSnap.store_revision;
  const retryLoy = await api('/api/pos_bill.php', { method: 'POST', token: shop1Token, body: buildLoyaltyRaceBill(winnerSuffix, 15) });
  assert.equal(retryLoy.status, 201);
  assert.equal(retryLoy.json.idempotent, true, 'Identical invoice retry must return idempotent: true');
  const afterRetrySnap = runSeeder('inspect');
  assert.equal(afterRetrySnap.customers['C907'].points, ptsBeforeRetry, 'Retry must NOT deduct or accrue duplicate points');
  assert.equal(afterRetrySnap.shop_stock_balances['shop-1:qa-manjal-kombu'], sh1ManjalBeforeRace - 1, 'Retry must NOT double-deduct stock');
  assert.equal(afterRetrySnap.store_revision, revBeforeRetry, 'Retry must NOT bump storeRevision');

  const preFailSnapFin = runSeeder('inspect');
  const badLoyRes = await api('/api/pos_bill.php', {
    method: 'POST', token: shop1Token,
    body: { ...buildLoyaltyRaceBill('bad-excess', 15), operationId: 'op-r1-loy-bad-excess', id: 'bill-r1-loy-bad-excess', billNo: 'SH1-LOY-BAD' }
  });
  assert.equal(badLoyRes.status, 422, 'Excess 15pt redemption against remaining <=9 pts must reject 422');
  const postFailSnapFin = runSeeder('inspect');
  assert.equal(postFailSnapFin.bills.length, preFailSnapFin.bills.length, 'Rejected tx creates 0 invoices');
  assert.equal(postFailSnapFin.shop_stock_balances['shop-1:qa-manjal-kombu'], preFailSnapFin.shop_stock_balances['shop-1:qa-manjal-kombu'], 'Rejected tx preserves stock');
  assert.equal(postFailSnapFin.customers['C907'].balance, preFailSnapFin.customers['C907'].balance, 'Rejected tx preserves customer balance');
  assert.equal(postFailSnapFin.customers['C907'].points, preFailSnapFin.customers['C907'].points, 'Rejected tx preserves customer points');
  assert.equal(postFailSnapFin.stock_movements.length, preFailSnapFin.stock_movements.length, 'Rejected tx creates 0 movements');
  assert.equal(postFailSnapFin.sync_operation_receipts.length, preFailSnapFin.sync_operation_receipts.length, 'Rejected tx creates 0 operation receipts');
  assert.equal(postFailSnapFin.store_revision, preFailSnapFin.store_revision, 'Rejected tx preserves store revision');

  // ════════════════════════════════════════════════════════════════════════════
  // 19. CR-01 FINAL CLOSURE VERIFICATION (CR01-TEST-01/02, CR01-INV-01, CR01-REP-01-R1)
  // ════════════════════════════════════════════════════════════════════════════
  // 18a. Opening stock without fabricating purchases or vendor AP
  assert.equal((await api('/api/delta.php?action=upsert_product', {
    method: 'POST', token: freshAdminToken,
    body: {
      operationId: 'op-cr01-opening-only',
      openingDate: '2026-12-25',
      product: {
        id: 'prod-cr01-open-oil', code: '6160', name: 'CR01-OPEN-OIL', unit: 'Nos', boxSize: 10,
        purchasePrice: 80, mrp: 110, rate: 100, wholesaleRate: 95, branchRate: 98,
        centralStock: 25, shopStocks: { 'shop-1': 5 }, lowStockThreshold: 5, taxSlabId: 'TAX-5',
        variants: [{ id: 'v-open-1', code: '6160-S1', label: 'OIL 1Pc', unit: 'Nos', factorToBase: 1, mrp: 110, rate: 100, wholesaleRate: 95, branchRate: 98, taxSlabId: 'TAX-5' }]
      }
    }
  })).status, 200, 'CR01-TEST-01: Opening stock new product accepted');
  const afterOpenSnap = await api('/api/store.php', { token: freshAdminToken });
  assert.equal(
    afterOpenSnap.json.store.purchases.some(p => p.productId === 'prod-cr01-open-oil'),
    false,
    'CR01-INV-01: Opening stock must NOT fabricate purchase invoices'
  );
  assert.ok(
    afterOpenSnap.json.store.stockMovements.some(m => m.productId === 'prod-cr01-open-oil' && m.movementType === 'OPENING_STOCK'),
    'CR01-TEST-01: Opening stock records OPENING_STOCK movement'
  );

  // 18b. Box * Pieces exact cost & quantity: 10 Box * 20 Nos = 200 Nos @ ₹600/Box = ₹30/Nos = ₹6,000
  const purBoxRes = await api('/api/delta.php?action=purchase_inward', {
    method: 'POST', token: freshAdminToken,
    body: {
      operationId: 'op-cr01-box-200',
      purchase: {
        id: 'pur-cr01-box-200', invoiceNo: 'PINV-BOX-200', date: '2026-12-25',
        vendorId: 'ven-cr01', productId: 'qa-count-20',
        packType: 'Box', selectedUnit: 'Box', packCount: 10, unitsPerPack: 20,
        costPerSelectedUnit: 600, paidAmount: 2000, paymentMode: 'UPI', targetLocation: 'shop-2',
        lotNo: 'LOT-BOX-200', sourceScreen: 'Masters'
      }
    }
  });
  assert.equal(purBoxRes.status, 200, '10 Box * 20 Pcs purchase accepted');
  assert.equal(purBoxRes.json.purchase.totalUnitsAdded, 200, 'Exact 200 Pcs added');
  assert.equal(Number(purBoxRes.json.purchase.costPerUnit), 30, 'Exact ₹30/Pcs normalized base cost');
  assert.equal(Number(purBoxRes.json.purchase.totalAmount), 6000, 'Exact ₹6,000 total amount');
  const sh2AfterBox = purBoxRes.json.productBalance.shopStocks['shop-2'];

  // 18c. True Interrupted HTTP ACK Proxy -> Socket Destroyed After Server Commit -> Reload/Reauth Receipt Recovery -> Safe Retry
  const crTargetUrl = new URL(BASE);
  const beforeProxySnap = runSeeder('inspect');
  const hqBeforeProxy = beforeProxySnap.products['qa-count-20'].central_stock;
  const venBeforeProxy = beforeProxySnap.vendors['ven-cr01'];
  const purCountBeforeProxy = beforeProxySnap.purchases.length;
  const vpCountBeforeProxy = beforeProxySnap.vendor_payments.length;
  const mvCountBeforeProxy = beforeProxySnap.stock_movements.length;
  const auditCountBeforeProxy = beforeProxySnap.admin_audit_logs.length;
  const recCountBeforeProxy = beforeProxySnap.sync_operation_receipts.length;
  const revBeforeProxy = beforeProxySnap.store_revision;
  const intBatchQtyBefore = beforeProxySnap.stock_batches
    .filter(b => b.productId === 'qa-count-20' && b.locationId === 'Central' && b.batchNo === 'LOT-INT-1')
    .reduce((s, b) => s + Number(b.qty || 0), 0);

  let crProxySawCommit = false;
  const crFaultProxy = http.createServer((req, clientRes) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const upReq = http.request({
        hostname: crTargetUrl.hostname,
        port: Number(crTargetUrl.port || 80),
        path: req.url,
        method: req.method,
        headers: req.headers
      }, upRes => {
        upRes.on('data', () => {});
        upRes.on('end', () => {
          crProxySawCommit = upRes.statusCode === 200;
          clientRes.socket.destroy();
        });
      });
      upReq.write(Buffer.concat(chunks));
      upReq.end();
    });
  });
  await new Promise(resolve => crFaultProxy.listen(0, '127.0.0.1', resolve));
  const crProxyPort = crFaultProxy.address().port;
  const interruptedOpId = 'op-cr01-interrupted-proxy';
  const interruptedPurId = 'pur-cr01-interrupted-proxy';
  const interruptedPayload = {
    operationId: interruptedOpId,
    purchase: {
      id: interruptedPurId, invoiceNo: 'PINV-INT-1', date: '2026-12-25',
      vendorId: 'ven-cr01', productId: 'qa-count-20',
      packType: 'Loose', selectedUnit: 'Nos', packCount: 15, unitsPerPack: 1,
      costPerSelectedUnit: 30, paidAmount: 450, paymentMode: 'CASH', targetLocation: 'Central',
      lotNo: 'LOT-INT-1', sourceScreen: 'Purchase'
    }
  };
  let crProxyThrew = false;
  try {
    await fetch(`http://127.0.0.1:${crProxyPort}/api/delta.php?action=purchase_inward`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${freshAdminToken}` },
      body: JSON.stringify(interruptedPayload)
    });
  } catch {
    crProxyThrew = true;
  }
  await new Promise(resolve => crFaultProxy.close(resolve));
  assert.equal(crProxyThrew, true, 'Interrupted ACK proxy must drop TCP socket before response');
  assert.equal(crProxySawCommit, true, 'PHP server actually committed purchase before client received ACK');

  // Simulate browser reload & fresh login reauthentication, then probe operation_receipt & retry same opId
  const reauthAdminToken = await login('QAADMIN', creds.admin);
  const receiptCheck = await api(`/api/delta.php?action=operation_receipt&operationId=${encodeURIComponent(interruptedOpId)}`, {
    token: reauthAdminToken
  });
  assert.equal(receiptCheck.status, 200);
  assert.equal(receiptCheck.json.found, true, 'CR01-IDEM-02: Receipt must survive reload/reauth');
  const postProxyRetry = await api('/api/delta.php?action=purchase_inward', {
    method: 'POST', token: reauthAdminToken, body: interruptedPayload
  });
  assert.equal(postProxyRetry.status, 200);
  assert.equal(postProxyRetry.json.idempotent, true, 'CR01-IDEM-01: Safe retry of exact intent returns idempotent: true');

  const afterProxySnap = runSeeder('inspect');
  const proxyPurRows = afterProxySnap.purchases.filter(p => p.id === interruptedPurId);
  assert.equal(proxyPurRows.length, 1, 'Recovered purchase created exactly 1 purchases row');
  assert.equal(afterProxySnap.purchases.length, purCountBeforeProxy + 1, 'Purchases count +1 only');
  assert.equal(Number(proxyPurRows[0].total_units_added), 15, 'Purchases row exact qty 15');
  assert.equal(Number(proxyPurRows[0].cost_per_unit), 30, 'Purchases row exact cost 30');
  assert.equal(Number(proxyPurRows[0].total_amount), 450, 'Purchases row exact total 450');
  assert.equal(Number(proxyPurRows[0].paid_amount), 450, 'Purchases row exact paid 450');
  assert.equal(afterProxySnap.products['qa-count-20'].central_stock, hqBeforeProxy + 15, 'HQ central_stock +15 exactly');
  assert.deepEqual(afterProxySnap.shop_stock_balances, beforeProxySnap.shop_stock_balances, 'Shop balances untouched by Central purchase');
  assert.equal(afterProxySnap.vendor_payments.length, vpCountBeforeProxy + 1, 'Exactly +1 vendor_payments row');
  const proxyVp = afterProxySnap.vendor_payments.find(vp => vp.purchase_id === interruptedPurId);
  assert.ok(proxyVp && Number(proxyVp.amount) === 450, 'Vendor payment reconciles exact ₹450 for interruptedPurId');
  assert.equal(afterProxySnap.vendors['ven-cr01'].total_purchased, venBeforeProxy.total_purchased + 450, 'Vendor totalPurchased +450');
  assert.equal(afterProxySnap.vendors['ven-cr01'].total_paid, venBeforeProxy.total_paid + 450, 'Vendor totalPaid +450');
  assert.equal(afterProxySnap.vendors['ven-cr01'].balance_due, venBeforeProxy.balance_due, 'Vendor balanceDue unchanged (paid in full)');
  const intBatchQtyAfter = afterProxySnap.stock_batches
    .filter(b => b.productId === 'qa-count-20' && b.locationId === 'Central' && b.batchNo === 'LOT-INT-1')
    .reduce((s, b) => s + Number(b.qty || 0), 0);
  assert.equal(intBatchQtyAfter, intBatchQtyBefore + 15, 'stock_batches LOT-INT-1 at Central +15');
  assert.equal(afterProxySnap.stock_movements.length, mvCountBeforeProxy + 1, 'Exactly +1 stock_movements row');
  assert.equal(afterProxySnap.admin_audit_logs.length, auditCountBeforeProxy + 1, 'Exactly +1 admin_audit_logs row');
  assert.equal(afterProxySnap.store_revision, revBeforeProxy + 1, 'Exactly +1 store_revision');
  assert.equal(afterProxySnap.sync_operation_receipts.length, recCountBeforeProxy + 1, 'Exactly +1 sync_operation_receipts row');

  // 18d. Concurrent overlapping Promise.all same-opId purchase + 409 edited payload + distinct identical purchases
  const snapBeforeConc = runSeeder('inspect');
  const concPayload = {
    operationId: 'op-cr01-conc-same',
    purchase: {
      id: 'pur-cr01-conc-same', invoiceNo: 'PINV-CONC-1', date: '2026-12-25',
      vendorId: 'ven-cr01', productId: 'qa-count-20',
      packType: 'Loose', selectedUnit: 'Nos', packCount: 10, unitsPerPack: 1,
      costPerSelectedUnit: 30, paidAmount: 300, paymentMode: 'CASH', targetLocation: 'Central', sourceScreen: 'Purchase'
    }
  };
  const [c1, c2] = await Promise.all([
    api('/api/delta.php?action=purchase_inward', { method: 'POST', token: reauthAdminToken, body: concPayload }),
    api('/api/delta.php?action=purchase_inward', { method: 'POST', token: reauthAdminToken, body: concPayload })
  ]);
  assert.equal(c1.status, 200);
  assert.equal(c2.status, 200);
  assert.ok(c1.json.idempotent === true || c2.json.idempotent === true, 'Concurrent duplicate POST must collapse to exactly-once');
  const snapAfterConc = runSeeder('inspect');
  assert.equal(snapAfterConc.purchases.length, snapBeforeConc.purchases.length + 1, 'Concurrent duplicate creates +1 purchase only');
  assert.equal(snapAfterConc.products['qa-count-20'].central_stock, snapBeforeConc.products['qa-count-20'].central_stock + 10, 'Concurrent duplicate adds +10 stock only');
  assert.equal(snapAfterConc.vendor_payments.length, snapBeforeConc.vendor_payments.length + 1, 'Concurrent duplicate creates +1 vendor payment');
  assert.equal(snapAfterConc.vendors['ven-cr01'].total_purchased, snapBeforeConc.vendors['ven-cr01'].total_purchased + 300, 'Concurrent duplicate adds +300 totalPurchased');
  assert.equal(snapAfterConc.vendors['ven-cr01'].total_paid, snapBeforeConc.vendors['ven-cr01'].total_paid + 300, 'Concurrent duplicate adds +300 totalPaid');
  assert.equal(snapAfterConc.vendors['ven-cr01'].balance_due, snapBeforeConc.vendors['ven-cr01'].balance_due, 'Concurrent duplicate leaves balanceDue unchanged');
  assert.equal(snapAfterConc.stock_movements.length, snapBeforeConc.stock_movements.length + 1, 'Concurrent duplicate creates +1 movement');
  assert.equal(snapAfterConc.admin_audit_logs.length, snapBeforeConc.admin_audit_logs.length + 1, 'Concurrent duplicate creates +1 audit log');
  assert.equal(snapAfterConc.store_revision, snapBeforeConc.store_revision + 1, 'Concurrent duplicate bumps store_revision by +1 only');
  assert.equal(snapAfterConc.sync_operation_receipts.length, snapBeforeConc.sync_operation_receipts.length + 1, 'Concurrent duplicate writes +1 operation receipt');

  // Edited payload reusing same purId or same operationId -> MUST reject 409 Conflict
  assert.equal((await api('/api/delta.php?action=purchase_inward', {
    method: 'POST', token: reauthAdminToken,
    body: {
      operationId: 'op-cr01-edited-op',
      purchase: { ...concPayload.purchase, packCount: 99 }
    }
  })).status, 409, 'CR01-IDEM-01: Reusing committed purchaseId with new operationId/payload must return 409');
  assert.equal((await api('/api/delta.php?action=purchase_inward', {
    method: 'POST', token: reauthAdminToken,
    body: {
      operationId: 'op-cr01-conc-same',
      purchase: { ...concPayload.purchase, id: 'pur-cr01-edited-diff', packCount: 99 }
    }
  })).status, 409, 'CR01-IDEM-01: Reusing committed operationId with changed payload must return 409');

  // Two genuinely separate identical purchases under distinct (purchaseId, operationId) BOTH succeed
  const sep1 = await api('/api/delta.php?action=purchase_inward', {
    method: 'POST', token: reauthAdminToken,
    body: {
      operationId: 'op-cr01-sep-1',
      purchase: {
        id: 'pur-cr01-sep-1', invoiceNo: 'PINV-SEP', date: '2026-12-25', vendorId: 'ven-cr01', productId: 'qa-count-20',
        packType: 'Loose', selectedUnit: 'Nos', packCount: 4, unitsPerPack: 1, costPerSelectedUnit: 30, paidAmount: 120, targetLocation: 'Central'
      }
    }
  });
  const sep2 = await api('/api/delta.php?action=purchase_inward', {
    method: 'POST', token: reauthAdminToken,
    body: {
      operationId: 'op-cr01-sep-2',
      purchase: {
        id: 'pur-cr01-sep-2', invoiceNo: 'PINV-SEP', date: '2026-12-25', vendorId: 'ven-cr01', productId: 'qa-count-20',
        packType: 'Loose', selectedUnit: 'Nos', packCount: 4, unitsPerPack: 1, costPerSelectedUnit: 30, paidAmount: 120, targetLocation: 'Central'
      }
    }
  });
  assert.equal(sep1.status, 200);
  assert.equal(sep2.status, 200);
  assert.equal(sep2.json.idempotent, undefined, 'Second genuinely distinct purchase must NOT be collapsed as idempotent duplicate');

  // 18e. Mid-transaction rollback on fault injection (purchase_after_write & purchase_before_commit)
  const snapBeforePurFault = runSeeder('inspect');
  for (const faultHdr of ['purchase_after_write', 'purchase_before_commit']) {
    const fRes = await api('/api/delta.php?action=purchase_inward', {
      method: 'POST',
      token: reauthAdminToken,
      headers: { 'X-QA-Fault-Inject': faultHdr },
      body: {
        operationId: `op-cr01-fault-${faultHdr}`,
        purchase: {
          id: `pur-cr01-fault-${faultHdr}`, invoiceNo: 'PINV-FAULT', date: '2026-12-25',
          vendorId: 'ven-cr01', productId: 'qa-count-20', packType: 'Loose', selectedUnit: 'Nos',
          packCount: 7, unitsPerPack: 1, costPerSelectedUnit: 30, paidAmount: 100, targetLocation: 'Central', lotNo: 'LOT-FAULT'
        }
      }
    });
    assert.equal(fRes.status, 500, `Injected ${faultHdr} fault returns 500`);
    const snapAfterFault = runSeeder('inspect');
    assert.equal(snapAfterFault.purchases.length, snapBeforePurFault.purchases.length, `Rollback (${faultHdr}): purchases count unchanged`);
    assert.equal(snapAfterFault.products['qa-count-20'].central_stock, snapBeforePurFault.products['qa-count-20'].central_stock, `Rollback (${faultHdr}): HQ stock unchanged`);
    assert.deepEqual(snapAfterFault.shop_stock_balances, snapBeforePurFault.shop_stock_balances, `Rollback (${faultHdr}): shop stock balances unchanged`);
    assert.equal(snapAfterFault.vendor_payments.length, snapBeforePurFault.vendor_payments.length, `Rollback (${faultHdr}): vendor_payments count unchanged`);
    assert.deepEqual(snapAfterFault.vendors['ven-cr01'], snapBeforePurFault.vendors['ven-cr01'], `Rollback (${faultHdr}): vendor total_purchased, total_paid & balance_due unchanged`);
    assert.equal(snapAfterFault.stock_batches.length, snapBeforePurFault.stock_batches.length, `Rollback (${faultHdr}): stock_batches count unchanged`);
    assert.equal(snapAfterFault.stock_movements.length, snapBeforePurFault.stock_movements.length, `Rollback (${faultHdr}): stock_movements count unchanged`);
    assert.equal(snapAfterFault.admin_audit_logs.length, snapBeforePurFault.admin_audit_logs.length, `Rollback (${faultHdr}): admin_audit_logs count unchanged`);
    assert.equal(snapAfterFault.store_revision, snapBeforePurFault.store_revision, `Rollback (${faultHdr}): store_revision unchanged`);
    assert.equal(snapAfterFault.sync_operation_receipts.length, snapBeforePurFault.sync_operation_receipts.length, `Rollback (${faultHdr}): sync_operation_receipts unchanged`);
  }

  // 18f. Invalid input rejections (qty<=0, fractional discrete, inactive shop-4, missing vendor)
  const badPurPayloads = [
    { op: 'op-cr01-bad-qty0', id: 'pur-bad-q0', vendorId: 'ven-cr01', productId: 'qa-count-20', selectedUnit: 'Nos', packCount: 0, targetLocation: 'Central' },
    { op: 'op-cr01-bad-frac', id: 'pur-bad-fr', vendorId: 'ven-cr01', productId: 'qa-count-20', selectedUnit: 'Nos', packCount: 1.5, targetLocation: 'Central' },
    { op: 'op-cr01-bad-shop', id: 'pur-bad-sh', vendorId: 'ven-cr01', productId: 'qa-count-20', selectedUnit: 'Nos', packCount: 5, targetLocation: 'shop-4' },
    { op: 'op-cr01-bad-ven', id: 'pur-bad-vn', vendorId: 'ven-unknown', productId: 'qa-count-20', selectedUnit: 'Nos', packCount: 5, targetLocation: 'Central' }
  ];
  for (const bp of badPurPayloads) {
    assert.equal((await api('/api/delta.php?action=purchase_inward', {
      method: 'POST', token: reauthAdminToken,
      body: { operationId: bp.op, purchase: { id: bp.id, date: '2026-12-25', packType: 'Loose', unitsPerPack: 1, costPerSelectedUnit: 30, paidAmount: 0, ...bp } }
    })).status, 422, `Invalid purchase payload ${bp.id} must reject 422`);
  }

  // 18g. CR01-INV-01 Transfers: in-transit blocking, duplicate receipt idempotency, concurrent tight race
  // Step 1: Put exactly 5 Nos at shop-1 on prod-cr01-open-oil (from 18a).
  // Dispatch 3 Nos shop-1 -> shop-2 via 2-step dispatch (moves to IN_TRANSIT, NOT shop-2 yet)
  assert.equal((await api('/api/delta.php?action=shop_transfer', {
    method: 'POST', token: shop1Token,
    body: {
      operationId: 'op-cr01-disp-transit',
      operation: 'dispatch',
      transfer: {
        id: 'ist-cr01-transit', transferNo: 'IST-TR-1', date: '2026-12-25',
        fromShopId: 'shop-1', toShopId: 'shop-2', productId: 'prod-cr01-open-oil', qty: 3
      }
    }
  })).status, 200);
  // Selling the in-transit 3 Nos at shop-2 before receive confirmation MUST fail 422!
  assert.equal((await api('/api/pos_bill.php', {
    method: 'POST', token: shop2Token,
    body: {
      operationId: 'op-cr01-sell-transit',
      id: 'bill-sell-transit', billNo: 'SH2-TRANSIT-1', shopId: 'shop-2', date: '2026-12-25', time: '01:00 PM',
      customerCode: 'F1', customerName: 'Cash', cashier: 'QASHOP2',
      itemsCount: 1, totalQty: 1, grossAmount: 100, netAmount: 100, paidAmount: 100, pendingAmount: 0, paymentMode: 'CASH',
      items: [{ productId: 'prod-cr01-open-oil', code: '6160', name: 'CR01-OPEN-OIL', unit: 'Nos', factorToBase: 1, baseQtyDeducted: 1, qty: 1, rate: 100, total: 100 }]
    }
  })).status, 422, 'CR01-INV-01: In-transit stock must NOT be sellable at destination shop before receive');

  // Receive confirmation + duplicate receive confirmation must be strictly idempotent (shop-2 becomes 3 Nos, never 6!)
  const recvBody = {
    operationId: 'op-cr01-recv-transit',
    operation: 'receive',
    transfer: {
      id: 'ist-cr01-transit', transferNo: 'IST-TR-1', date: '2026-12-25',
      fromShopId: 'shop-1', toShopId: 'shop-2', productId: 'prod-cr01-open-oil', qty: 3
    }
  };
  assert.equal((await api('/api/delta.php?action=shop_transfer', { method: 'POST', token: shop2Token, body: recvBody })).status, 200);
  const dupRecv = await api('/api/delta.php?action=shop_transfer', { method: 'POST', token: shop2Token, body: recvBody });
  assert.equal(dupRecv.status, 200);
  assert.equal(dupRecv.json.idempotent, true, 'Duplicate dispatch receive must be idempotent');

  // Shop-2 now has 3 Nos -> POS bill for 1 Nos succeeds 201 (leaving 2 Nos)
  assert.equal((await api('/api/pos_bill.php', {
    method: 'POST', token: shop2Token,
    body: {
      operationId: 'op-cr01-sell-after-recv',
      id: 'bill-after-recv', billNo: 'SH2-RECV-1', shopId: 'shop-2', date: '2026-12-25', time: '01:05 PM',
      customerCode: 'F1', customerName: 'Cash', cashier: 'QASHOP2',
      itemsCount: 1, totalQty: 1, grossAmount: 100, netAmount: 100, paidAmount: 100, pendingAmount: 0, paymentMode: 'CASH',
      items: [{ productId: 'prod-cr01-open-oil', code: '6160', name: 'CR01-OPEN-OIL', unit: 'Nos', factorToBase: 1, baseQtyDeducted: 1, qty: 1, rate: 100, total: 100 }]
    }
  })).status, 201);

  // Concurrent tight-balance direct transfer race: shop-1 has 2 Nos left; two parallel direct transfers of 2 Nos -> 1 succeeds (200), 1 rejects (422)
  const [trRace1, trRace2] = await Promise.all([
    api('/api/delta.php?action=shop_transfer', {
      method: 'POST', token: reauthAdminToken,
      body: {
        operationId: 'op-cr01-race-a', operation: 'direct',
        transfer: { id: 'ist-race-a', transferNo: 'IST-RA', date: '2026-12-25', fromShopId: 'shop-1', toShopId: 'shop-2', productId: 'prod-cr01-open-oil', qty: 2 }
      }
    }),
    api('/api/delta.php?action=shop_transfer', {
      method: 'POST', token: reauthAdminToken,
      body: {
        operationId: 'op-cr01-race-b', operation: 'direct',
        transfer: { id: 'ist-race-b', transferNo: 'IST-RB', date: '2026-12-25', fromShopId: 'shop-1', toShopId: 'shop-2', productId: 'prod-cr01-open-oil', qty: 2 }
      }
    })
  ]);
  const trStatuses = [trRace1.status, trRace2.status].sort();
  assert.deepEqual(trStatuses, [200, 422], 'Concurrent direct shop_transfer race must allow exactly one winner');

  // Verify sh2AfterBox untouched by open-oil tests and lot preservation on MANJAL LOT-CR-A weighted unit cost
  const storeAfterAllTransfers = await api('/api/store.php', { token: reauthAdminToken });
  const manjalBatches = (storeAfterAllTransfers.json.store.stockBatches || []).filter(b => b.productId === 'prod-cr01-manjal');
  assert.ok(manjalBatches.length >= 1, 'MANJAL stockBatches persisted');
  assert.equal(sh2AfterBox >= 200, true, 'SH2 received >=200 Pcs from Box purchase');

  // 18h. CR01-REP-01 Backend API Financial Cost RBAC (store.php, sync.php?action=catalog, poll_live)
  const cashierMe = await api('/api/auth.php?action=me', { token: shop1Token });
  assert.equal(cashierMe.json.canViewFinancialCosts, false, 'Cashier me must report canViewFinancialCosts: false');
  const cashierStore = await api('/api/store.php', { token: shop1Token });
  assert.equal(cashierStore.status, 200);
  assert.equal(cashierStore.json.canViewFinancialCosts, false);
  assert.equal(cashierStore.json.store.purchases.length, 0, 'RBAC: restricted user receives 0 purchases');
  assert.equal(cashierStore.json.store.vendorPayments.length, 0, 'RBAC: restricted user receives 0 vendorPayments');
  for (const p of cashierStore.json.store.products) {
    assert.equal('purchasePrice' in p, false, 'RBAC: restricted store.php omits product.purchasePrice');
  }
  for (const b of cashierStore.json.store.bills) {
    assert.equal('costTotal' in b, false, 'RBAC: restricted store.php omits bill.costTotal');
  }
  const cashierCatalog = await api('/api/sync.php?action=catalog', { token: shop1Token });
  assert.equal(cashierCatalog.status, 200);
  assert.equal(cashierCatalog.json.canViewFinancialCosts, false);
  for (const p of cashierCatalog.json.catalog.products) {
    assert.equal('purchasePrice' in p, false, 'RBAC: restricted catalog omits product.purchasePrice');
  }
  assert.equal((await api('/api/delta.php?action=poll_live', { token: shop1Token })).status, 403, 'RBAC: restricted poll_live returns 403');
  assert.equal(storeAfterAllTransfers.json.canViewFinancialCosts, true, 'Admin store.php reports canViewFinancialCosts: true');

  // 19i. CR01-REP-01-R1: Operation receipt authorization + recursive nested cost redaction + server-authoritative POS invoice costs
  assert.equal((await api(`/api/delta.php?action=operation_receipt&operationId=${encodeURIComponent(interruptedOpId)}`, {
    token: shop1Token
  })).status, 403, 'CR01-REP-01-R1: Non-admin / unauthorized user blocked 403 from Admin purchase_inward operation_receipt');
  assert.equal((await api(`/api/delta.php?action=operation_receipt&operationId=${encodeURIComponent(interruptedOpId)}`, {
    token: shop2Token
  })).status, 403, 'CR01-REP-01-R1: Another branch cashier blocked 403 from Admin purchase_inward receipt');

  // Shop1 CAN read its own POS bill receipt op-cr01-bill-f (permitted info intact, zero cost keys anywhere nested)
  const sh1OwnReceipt = await api('/api/delta.php?action=operation_receipt&operationId=op-cr01-bill-f', { token: shop1Token });
  assert.equal(sh1OwnReceipt.status, 200);
  assert.equal(sh1OwnReceipt.json.found, true);
  assert.equal(sh1OwnReceipt.json.result.billNo, 'SH1-CR01-F');
  assert.equal('costTotal' in sh1OwnReceipt.json.result, false, 'CR01-REP-01-R1: Restricted receipt strips top-level costTotal');
  // Cross-shop user SH2 cannot read SH1 POS bill receipt
  assert.equal((await api('/api/delta.php?action=operation_receipt&operationId=op-cr01-bill-f', { token: shop2Token })).status, 403, 'CR01-REP-01-R1: SH2 blocked 403 from SH1 POS receipt');

  // Admin reading same purchase receipt gets full purchase details cleanly
  const adminOwnReceipt = await api(`/api/delta.php?action=operation_receipt&operationId=${encodeURIComponent(interruptedOpId)}`, { token: reauthAdminToken });
  assert.equal(adminOwnReceipt.status, 200);
  assert.equal(adminOwnReceipt.json.found, true);
  assert.equal(Number(adminOwnReceipt.json.result.purchase.costPerUnit), 30);

  // Tampered nonzero client cost on POS invoice CANNOT override authoritative server purchase_price (qa-manjal-kombu = ₹0.78)
  assert.equal((await api('/api/pos_bill.php', {
    method: 'POST', token: shop1Token,
    body: {
      operationId: 'op-cr01-tamper-cost',
      id: 'bill-cr01-tamper-cost', billNo: 'SH1-CR01-TAMPER', shopId: 'shop-1', date: '2026-12-25', time: '02:00 PM',
      customerCode: 'F1', customerName: 'Cash', cashier: 'QASHOP1',
      itemsCount: 1, totalQty: 1, grossAmount: 1, discountAmount: 0, costTotal: 999.99, roundOff: 0, netAmount: 1, paidAmount: 1, pendingAmount: 0, paymentMode: 'CASH',
      items: [{ productId: 'qa-manjal-kombu', code: '9109', name: 'QA-MANJAL-KOMBU', unit: 'Kg', factorToBase: 1, baseQtyDeducted: 1, qty: 1, rate: 1, cost: 999.99, total: 1 }]
    }
  })).status, 201);
  const storeAfterTamper = await api('/api/store.php', { token: reauthAdminToken });
  const savedTamperBill = storeAfterTamper.json.store.bills.find(b => b.id === 'bill-cr01-tamper-cost');
  assert.ok(savedTamperBill, 'Bill created');
  assert.equal(Number(savedTamperBill.items[0].cost), 0.78, 'CR01-REP-01-R1: Authoritative server purchase_price 0.78 overrides tampered nonzero cost 999.99');
  assert.equal(Number(savedTamperBill.costTotal), 0.78, 'CR01-REP-01-R1: Authoritative server costTotal 0.78 overrides tampered 999.99');

  // 20. CR01-COST-01: Historical invoice cost preservation & exact inventory valuation (Real PHP + MariaDB)
  // 20a. Create product @ ₹100 cost, selling ₹180 -> allocate to shop-1 -> record historical bill (qty 1 -> cost ₹100, GP ₹80)
  assert.equal((await api('/api/delta.php?action=upsert_product', {
    method: 'POST', token: reauthAdminToken,
    body: {
      operationId: 'op-cost01-create-prod',
      product: {
        id: 'prod-cost01-soap', code: '8101', name: 'COST01-SOAP', unit: 'Nos', boxSize: 1,
        purchasePrice: 100, mrp: 200, rate: 180, wholesaleRate: 170, branchRate: 175,
        centralStock: 20, shopStocks: { 'shop-1': 10 }, lowStockThreshold: 5, taxSlabId: 'TAX-5',
        variants: [{ id: 'v-c01-1', code: '8101-S1', label: 'SOAP 1Pc', unit: 'Nos', factorToBase: 1, mrp: 200, rate: 180, wholesaleRate: 170, branchRate: 175, taxSlabId: 'TAX-5' }]
      }
    }
  })).status, 200);
  // Zero-cost historical product & weighted Kg historical product
  assert.equal((await api('/api/delta.php?action=upsert_product', {
    method: 'POST', token: reauthAdminToken,
    body: {
      operationId: 'op-cost01-create-zero',
      product: {
        id: 'prod-cost01-zero', code: '8102', name: 'COST01-ZERO', unit: 'Nos', boxSize: 1,
        purchasePrice: 0, mrp: 60, rate: 50, wholesaleRate: 45, branchRate: 48,
        centralStock: 10, shopStocks: { 'shop-1': 5 }, lowStockThreshold: 2, taxSlabId: 'TAX-5',
        variants: [{ id: 'v-z01-1', code: '8102-S1', label: 'ZERO 1Pc', unit: 'Nos', factorToBase: 1, mrp: 60, rate: 50, wholesaleRate: 45, branchRate: 48, taxSlabId: 'TAX-5' }]
      }
    }
  })).status, 200);
  assert.equal((await api('/api/delta.php?action=upsert_product', {
    method: 'POST', token: reauthAdminToken,
    body: {
      operationId: 'op-cost01-create-wt',
      product: {
        id: 'prod-cost01-wt', code: '8103', name: 'COST01-GHEE', unit: 'Kg', boxSize: 1,
        purchasePrice: 100, mrp: 240, rate: 200, wholesaleRate: 190, branchRate: 195,
        centralStock: 10, shopStocks: { 'shop-1': 5 }, lowStockThreshold: 2, taxSlabId: 'TAX-5',
        variants: [{ id: 'v-w01-250g', code: '8103-S1', label: 'GHEE 250g', unit: 'g', factorToBase: 0.001, mrp: 60, rate: 0.2, wholesaleRate: 0.19, branchRate: 0.195, taxSlabId: 'TAX-5' }]
      }
    }
  })).status, 200);

  // Record original historical bill with ₹100 SOAP (qty 1), zero-cost item (qty 1), and 250g GHEE @ ₹100/Kg (₹25 cost)
  assert.equal((await api('/api/pos_bill.php', {
    method: 'POST', token: shop1Token,
    body: {
      operationId: 'op-cost01-bill-orig',
      id: 'bill-cost01-hist', billNo: 'SH1-COST01-1', shopId: 'shop-1', date: '2026-12-20', time: '10:00 AM',
      customerCode: 'F1', customerName: 'Cash', cashier: 'QASHOP1',
      itemsCount: 3, totalQty: 252, grossAmount: 280, discountAmount: 0, costTotal: 125, roundOff: 0,
      netAmount: 280, paidAmount: 280, pendingAmount: 0, paymentMode: 'CASH', isGstBill: true,
      items: [
        { productId: 'prod-cost01-soap', variantId: 'v-c01-1', code: '8101-S1', name: 'SOAP 1Pc', unit: 'Nos', factorToBase: 1, baseQtyDeducted: 1, qty: 1, rate: 180, taxSlabId: 'TAX-5', cgstRate: 2.5, sgstRate: 2.5, cessRate: 0, taxClassification: 'TAXABLE', total: 180 },
        { productId: 'prod-cost01-zero', variantId: 'v-z01-1', code: '8102-S1', name: 'ZERO 1Pc', unit: 'Nos', factorToBase: 1, baseQtyDeducted: 1, qty: 1, rate: 50, taxSlabId: 'TAX-5', cgstRate: 2.5, sgstRate: 2.5, cessRate: 0, taxClassification: 'TAXABLE', total: 50 },
        { productId: 'prod-cost01-wt', variantId: 'v-w01-250g', code: '8103-S1', name: 'GHEE 250g', unit: 'g', factorToBase: 0.001, baseQtyDeducted: 0.25, qty: 250, rate: 0.2, taxSlabId: 'TAX-5', cgstRate: 2.5, sgstRate: 2.5, cessRate: 0, taxClassification: 'TAXABLE', total: 50 }
      ]
    }
  })).status, 201);

  // Verify historical bill DB state: soap cost 100, zero cost 0, ghee 0.1/g (25 total), costTotal 125
  const histPreUpdateSnap = runSeeder('inspect');
  const histPreBill = histPreUpdateSnap.bills.find(b => b.id === 'bill-cost01-hist');
  assert.equal(Number(histPreBill.cost_total), 125, 'Original costTotal is ₹125');

  // Also create single-item mandatory fixture bill: cost ₹100, selling ₹180 -> GP ₹80
  assert.equal((await api('/api/pos_bill.php', {
    method: 'POST', token: shop1Token,
    body: {
      operationId: 'op-cost01-mand-orig',
      id: 'bill-cost01-mand', billNo: 'SH1-COST01-M1', shopId: 'shop-1', date: '2026-12-20', time: '10:05 AM',
      customerCode: 'F1', customerName: 'Cash', cashier: 'QASHOP1',
      itemsCount: 1, totalQty: 1, grossAmount: 180, discountAmount: 0, costTotal: 100, roundOff: 0,
      netAmount: 180, paidAmount: 180, pendingAmount: 0, paymentMode: 'CASH', isGstBill: true,
      items: [
        { productId: 'prod-cost01-soap', variantId: 'v-c01-1', code: '8101-S1', name: 'SOAP 1Pc', unit: 'Nos', factorToBase: 1, baseQtyDeducted: 1, qty: 1, rate: 180, taxSlabId: 'TAX-5', cgstRate: 2.5, sgstRate: 2.5, cessRate: 0, taxClassification: 'TAXABLE', total: 180 }
      ]
    }
  })).status, 201);

  // Update catalog purchase_price to ₹150 for SOAP, ZERO, and GHEE while preserving shop stocks & selling rates!
  for (const [opSuffix, pObj] of [
    ['s', { id: 'prod-cost01-soap', code: '8101', name: 'COST01-SOAP', unit: 'Nos', boxSize: 1, purchasePrice: 150, mrp: 200, rate: 180, wholesaleRate: 170, branchRate: 175, taxSlabId: 'TAX-5', preserveShopStocks: true, variants: [{ id: 'v-c01-1', code: '8101-S1', label: 'SOAP 1Pc', unit: 'Nos', factorToBase: 1, mrp: 200, rate: 180, wholesaleRate: 170, branchRate: 175, taxSlabId: 'TAX-5' }] }],
    ['z', { id: 'prod-cost01-zero', code: '8102', name: 'COST01-ZERO', unit: 'Nos', boxSize: 1, purchasePrice: 150, mrp: 60, rate: 50, wholesaleRate: 45, branchRate: 48, taxSlabId: 'TAX-5', preserveShopStocks: true, variants: [{ id: 'v-z01-1', code: '8102-S1', label: 'ZERO 1Pc', unit: 'Nos', factorToBase: 1, mrp: 60, rate: 50, wholesaleRate: 45, branchRate: 48, taxSlabId: 'TAX-5' }] }],
    ['w', { id: 'prod-cost01-wt', code: '8103', name: 'COST01-GHEE', unit: 'Kg', boxSize: 1, purchasePrice: 150, mrp: 240, rate: 200, wholesaleRate: 190, branchRate: 195, taxSlabId: 'TAX-5', preserveShopStocks: true, variants: [{ id: 'v-w01-250g', code: '8103-S1', label: 'GHEE 250g', unit: 'g', factorToBase: 0.001, mrp: 60, rate: 0.2, wholesaleRate: 0.19, branchRate: 0.195, taxSlabId: 'TAX-5' }] }]
  ]) {
    assert.equal((await api('/api/delta.php?action=upsert_product', {
      method: 'POST', token: reauthAdminToken,
      body: { operationId: `op-cost01-rise-${opSuffix}`, product: pObj }
    })).status, 200);
  }

  // Unrelated historical edit on mandatory ₹180/₹100 bill (change notes & customer phone, plus tamper client cost=999)
  assert.equal((await api('/api/pos_bill.php', {
    method: 'POST', token: reauthAdminToken,
    body: {
      operationId: 'op-cost01-mand-edit',
      id: 'bill-cost01-mand', billNo: 'SH1-COST01-M1', shopId: 'shop-1', date: '2026-12-20', time: '10:05 AM',
      customerCode: 'F1', customerName: 'Cash', customerPhone: '9888877777', cashier: 'QASHOP1',
      notes: 'Unrelated phone edit', isEdited: true,
      itemsCount: 1, totalQty: 1, grossAmount: 180, discountAmount: 0, costTotal: 999.99, roundOff: 0,
      netAmount: 180, paidAmount: 180, pendingAmount: 0, paymentMode: 'CASH', isGstBill: true,
      items: [
        { productId: 'prod-cost01-soap', variantId: 'v-c01-1', code: '8101-S1', name: 'SOAP 1Pc', unit: 'Nos', factorToBase: 1, baseQtyDeducted: 1, qty: 1, rate: 180, cost: 999.99, taxSlabId: 'TAX-5', cgstRate: 2.5, sgstRate: 2.5, cessRate: 0, taxClassification: 'TAXABLE', total: 180 }
      ]
    }
  })).status, 201);

  const mandAfterSnap = runSeeder('inspect');
  const mandBillDb = mandAfterSnap.bills.find(b => b.id === 'bill-cost01-mand');
  const mandItemDb = mandAfterSnap.bill_items.find(bi => bi.bill_id === 'bill-cost01-mand');
  assert.equal(Number(mandItemDb.cost), 100, 'CR01-COST-01: Historical ₹100 unit cost preserved after catalog rose to ₹150');
  assert.equal(Number(mandBillDb.cost_total), 100, 'CR01-COST-01: Historical costTotal ₹100 preserved');
  assert.equal(Number(mandBillDb.net_amount) - Number(mandBillDb.cost_total), 80, 'CR01-COST-01: Historical Gross Profit ₹80 preserved');

  // Multi-line edit on bill-cost01-hist: keep original ₹100 SOAP, zero-cost item, 250g GHEE + ADD duplicate SOAP line (must get ₹150!) with tampered costs
  assert.equal((await api('/api/pos_bill.php', {
    method: 'POST', token: reauthAdminToken,
    body: {
      operationId: 'op-cost01-hist-edit',
      id: 'bill-cost01-hist', billNo: 'SH1-COST01-1', shopId: 'shop-1', date: '2026-12-20', time: '10:00 AM',
      customerCode: 'F1', customerName: 'Cash', cashier: 'QASHOP1',
      notes: 'Add duplicate SOAP line', isEdited: true,
      itemsCount: 4, totalQty: 253, grossAmount: 460, discountAmount: 0, costTotal: 9999, roundOff: 0,
      netAmount: 460, paidAmount: 460, pendingAmount: 0, paymentMode: 'CASH', isGstBill: true,
      items: [
        { productId: 'prod-cost01-soap', variantId: 'v-c01-1', code: '8101-S1', name: 'SOAP 1Pc', unit: 'Nos', factorToBase: 1, baseQtyDeducted: 1, qty: 1, rate: 180, cost: 1, taxSlabId: 'TAX-5', cgstRate: 2.5, sgstRate: 2.5, cessRate: 0, taxClassification: 'TAXABLE', total: 180 },
        { productId: 'prod-cost01-zero', variantId: 'v-z01-1', code: '8102-S1', name: 'ZERO 1Pc', unit: 'Nos', factorToBase: 1, baseQtyDeducted: 1, qty: 1, rate: 50, cost: 999, taxSlabId: 'TAX-5', cgstRate: 2.5, sgstRate: 2.5, cessRate: 0, taxClassification: 'TAXABLE', total: 50 },
        { productId: 'prod-cost01-wt', variantId: 'v-w01-250g', code: '8103-S1', name: 'GHEE 250g', unit: 'g', factorToBase: 0.001, baseQtyDeducted: 0.25, qty: 250, rate: 0.2, cost: 9, taxSlabId: 'TAX-5', cgstRate: 2.5, sgstRate: 2.5, cessRate: 0, taxClassification: 'TAXABLE', total: 50 },
        { productId: 'prod-cost01-soap', variantId: 'v-c01-1', code: '8101-S1', name: 'SOAP 1Pc', unit: 'Nos', factorToBase: 1, baseQtyDeducted: 1, qty: 1, rate: 180, cost: 0, taxSlabId: 'TAX-5', cgstRate: 2.5, sgstRate: 2.5, cessRate: 0, taxClassification: 'TAXABLE', total: 180 }
      ]
    }
  })).status, 201);

  const histAfterSnap = runSeeder('inspect');
  const histAfterItems = histAfterSnap.bill_items.filter(bi => bi.bill_id === 'bill-cost01-hist');
  const histAfterBill = histAfterSnap.bills.find(b => b.id === 'bill-cost01-hist');
  assert.equal(histAfterItems.length, 4);
  assert.equal(Number(histAfterItems[0].cost), 100, 'CR01-COST-01: Historical SOAP line keeps ₹100');
  assert.equal(Number(histAfterItems[1].cost), 0, 'CR01-COST-01: Historical ZERO line keeps ₹0');
  assert.equal(Number(histAfterItems[2].cost), 0.1, 'CR01-COST-01: Historical weighted GHEE line keeps ₹0.1/g');
  assert.equal(Number(histAfterItems[3].cost), 150, 'CR01-COST-01: Added duplicate SOAP line receives current ₹150');
  assert.equal(Number(histAfterBill.cost_total), 275, 'CR01-COST-01: Combined bill costTotal is exact ₹275 (100 + 0 + 25 + 150)');

  // 20b. Quantity edit on separate historical bill: 1 -> 2 after catalog rose ₹100 -> ₹150 => blended ₹125/unit = ₹250
  assert.equal((await api('/api/pos_bill.php', {
    method: 'POST', token: shop1Token,
    body: {
      operationId: 'op-cost01-qty-edit-1',
      id: 'bill-cost01-qty', billNo: 'SH1-COST01-Q1', shopId: 'shop-1', date: '2026-12-20', time: '11:00 AM',
      customerCode: 'F1', customerName: 'Cash', cashier: 'QASHOP1',
      itemsCount: 1, totalQty: 1, grossAmount: 180, discountAmount: 0, costTotal: 150, roundOff: 0,
      netAmount: 180, paidAmount: 180, pendingAmount: 0, paymentMode: 'CASH', isGstBill: true,
      items: [{ productId: 'prod-cost01-soap', variantId: 'v-c01-1', code: '8101-S1', name: 'SOAP 1Pc', unit: 'Nos', factorToBase: 1, baseQtyDeducted: 1, qty: 1, rate: 180, taxSlabId: 'TAX-5', cgstRate: 2.5, sgstRate: 2.5, cessRate: 0, taxClassification: 'TAXABLE', total: 180 }]
    }
  })).status, 201);
  assert.equal((await api('/api/delta.php?action=upsert_product', {
    method: 'POST', token: reauthAdminToken,
    body: { operationId: 'op-cost01-rise-200', product: { id: 'prod-cost01-soap', code: '8101', name: 'COST01-SOAP', unit: 'Nos', boxSize: 1, purchasePrice: 200, mrp: 200, rate: 180, wholesaleRate: 170, branchRate: 175, taxSlabId: 'TAX-5', preserveShopStocks: true, variants: [{ id: 'v-c01-1', code: '8101-S1', label: 'SOAP 1Pc', unit: 'Nos', factorToBase: 1, mrp: 200, rate: 180, wholesaleRate: 170, branchRate: 175, taxSlabId: 'TAX-5' }] } }
  })).status, 200);
  assert.equal((await api('/api/pos_bill.php', {
    method: 'POST', token: reauthAdminToken,
    body: {
      operationId: 'op-cost01-qty-edit-2',
      id: 'bill-cost01-qty', billNo: 'SH1-COST01-Q1', shopId: 'shop-1', date: '2026-12-20', time: '11:00 AM',
      customerCode: 'F1', customerName: 'Cash', cashier: 'QASHOP1', isEdited: true,
      itemsCount: 1, totalQty: 2, grossAmount: 360, discountAmount: 0, costTotal: 999, roundOff: 0,
      netAmount: 360, paidAmount: 360, pendingAmount: 0, paymentMode: 'CASH', isGstBill: true,
      items: [{ productId: 'prod-cost01-soap', variantId: 'v-c01-1', code: '8101-S1', name: 'SOAP 1Pc', unit: 'Nos', factorToBase: 1, baseQtyDeducted: 2, qty: 2, rate: 180, cost: 999, taxSlabId: 'TAX-5', cgstRate: 2.5, sgstRate: 2.5, cessRate: 0, taxClassification: 'TAXABLE', total: 360 }]
    }
  })).status, 201);
  const qtyEditSnap = runSeeder('inspect');
  const qtyEditBill = qtyEditSnap.bills.find(b => b.id === 'bill-cost01-qty');
  const qtyEditItem = qtyEditSnap.bill_items.find(bi => bi.bill_id === 'bill-cost01-qty');
  assert.equal(Number(qtyEditItem.cost), 175, 'CR01-COST-01: Increasing qty 1->2 blends ₹150 + ₹200 = ₹175/unit');
  assert.equal(Number(qtyEditBill.cost_total), 350, 'CR01-COST-01: Combined qty-edited costTotal is ₹350');

  // 20c. Exact Inventory Valuation Conservation in MariaDB: 100 Kg @ ₹100 + 30 Kg @ ₹150 -> Transfer 20 Kg => 80 @ ₹100 + 50 @ ₹130 = ₹14,500
  assert.equal((await api('/api/delta.php?action=upsert_product', {
    method: 'POST', token: reauthAdminToken,
    body: {
      operationId: 'op-val-create',
      product: {
        id: 'prod-val-kg', code: '8104', name: 'VALUATION-CARDAMOM', unit: 'Kg', boxSize: 1,
        purchasePrice: 100, mrp: 200, rate: 180, wholesaleRate: 170, branchRate: 175,
        centralStock: 0, shopStocks: {}, lowStockThreshold: 5, taxSlabId: 'TAX-5',
        variants: [{ id: 'v-val-1', code: '8104-S1', label: 'CARDAMOM 1Kg', unit: 'Kg', factorToBase: 1, mrp: 200, rate: 180, wholesaleRate: 170, branchRate: 175, taxSlabId: 'TAX-5' }]
      }
    }
  })).status, 200);
  assert.equal((await api('/api/delta.php?action=purchase_inward', {
    method: 'POST', token: reauthAdminToken,
    body: {
      operationId: 'op-val-pur-src',
      purchase: {
        id: 'pur-val-src', invoiceNo: 'PINV-VAL-1', date: '2026-12-26', vendorId: 'ven-cr01', productId: 'prod-val-kg',
        packType: 'Loose', selectedUnit: 'Kg', packCount: 100, unitsPerPack: 1, costPerSelectedUnit: 100,
        paidAmount: 10000, paymentMode: 'CASH', targetLocation: 'Central', lotNo: 'LOT-VAL-MIX', sourceScreen: 'Purchase'
      }
    }
  })).status, 200);
  assert.equal((await api('/api/delta.php?action=purchase_inward', {
    method: 'POST', token: reauthAdminToken,
    body: {
      operationId: 'op-val-pur-dst',
      purchase: {
        id: 'pur-val-dst', invoiceNo: 'PINV-VAL-2', date: '2026-12-26', vendorId: 'ven-cr01', productId: 'prod-val-kg',
        packType: 'Loose', selectedUnit: 'Kg', packCount: 30, unitsPerPack: 1, costPerSelectedUnit: 150,
        paidAmount: 4500, paymentMode: 'CASH', targetLocation: 'shop-1', lotNo: 'LOT-VAL-MIX', sourceScreen: 'Purchase'
      }
    }
  })).status, 200);

  const valBeforeSnap = runSeeder('inspect');
  const totalSalesRevBefore = valBeforeSnap.bills.reduce((s, b) => s + Number(b.net_amount || 0), 0);
  assert.equal((await api('/api/delta.php?action=allocate_stock', {
    method: 'POST', token: reauthAdminToken,
    body: {
      operationId: 'op-val-alloc-20',
      productId: 'prod-val-kg',
      allocation: { id: 'alloc-val-20', toShopId: 'shop-1', qty: 20, lotNo: 'LOT-VAL-MIX', note: 'Exact valuation transfer 20 Kg' }
    }
  })).status, 200);
  const valAfterSnap = runSeeder('inspect');
  const valSrcBatch = valAfterSnap.stock_batches.find(b => b.productId === 'prod-val-kg' && b.locationId === 'Central' && b.batchNo === 'LOT-VAL-MIX');
  const valDstBatch = valAfterSnap.stock_batches.find(b => b.productId === 'prod-val-kg' && b.locationId === 'shop-1' && b.batchNo === 'LOT-VAL-MIX');
  assert.equal(valAfterSnap.products['prod-val-kg'].central_stock, 80, 'Valuation source stock = 80 Kg');
  assert.equal(valAfterSnap.shop_stock_balances['shop-1:prod-val-kg'], 50, 'Valuation dest stock = 50 Kg');
  assert.equal(Number(valSrcBatch.qty), 80, 'Source batch qty = 80 Kg');
  assert.equal(Number(valSrcBatch.unitCost), 100, 'Source batch cost = ₹100/Kg');
  assert.equal(Number(valDstBatch.qty), 50, 'Destination batch qty = 50 Kg');
  assert.equal(Number(valDstBatch.unitCost), 130, 'Destination batch weighted avg cost = ₹130/Kg');
  assert.equal(Number(valSrcBatch.qty) * Number(valSrcBatch.unitCost) + Number(valDstBatch.qty) * Number(valDstBatch.unitCost), 14500, 'Combined valuation strictly conserved at ₹14,500');
  assert.deepEqual(valAfterSnap.vendors, valBeforeSnap.vendors, 'Transfer leaves supplier AP & totals strictly unchanged');
  assert.equal(valAfterSnap.vendor_payments.length, valBeforeSnap.vendor_payments.length, 'Transfer creates 0 vendor_payments');
  assert.equal(valAfterSnap.purchases.length, valBeforeSnap.purchases.length, 'Transfer creates 0 purchases');
  assert.equal(valAfterSnap.bills.reduce((s, b) => s + Number(b.net_amount || 0), 0), totalSalesRevBefore, 'Transfer leaves sales revenue unchanged');

  // Verify earlier unedited historical bill cost never rewritten
  assert.equal(Number(valAfterSnap.bills.find(b => b.id === 'bill-cost01-mand').cost_total), 100, 'Mandatory historical bill cost remains ₹100');

  // 20d. COST-01-R1 Mandatory Fixture: Historical 2 units @ ₹100, catalog rises to ₹150, add 1 unit in BOTH arrangements => ₹350 each
  assert.equal((await api('/api/delta.php?action=upsert_product', {
    method: 'POST', token: reauthAdminToken,
    body: {
      operationId: 'op-cost01r1-create',
      product: {
        id: 'prod-cost01-r1', code: '8105', name: 'COST01-R1-ITEM', unit: 'Nos', boxSize: 1,
        purchasePrice: 100, mrp: 200, rate: 180, wholesaleRate: 170, branchRate: 175,
        centralStock: 20, shopStocks: { 'shop-1': 20 }, lowStockThreshold: 5, taxSlabId: 'TAX-5',
        variants: [{ id: 'v-r1-1', code: '8105-S1', label: 'R1 1Pc', unit: 'Nos', factorToBase: 1, mrp: 200, rate: 180, wholesaleRate: 170, branchRate: 175, taxSlabId: 'TAX-5' }]
      }
    }
  })).status, 200);

  for (const billKey of ['a', 'b']) {
    assert.equal((await api('/api/pos_bill.php', {
      method: 'POST', token: shop1Token,
      body: {
        operationId: `op-cost01r1-orig-${billKey}`,
        id: `bill-cost01r1-${billKey}`, billNo: `SH1-CR1-${billKey.toUpperCase()}`, shopId: 'shop-1', date: '2026-12-20', time: '12:00 PM',
        customerCode: 'F1', customerName: 'Cash', cashier: 'QASHOP1',
        itemsCount: 1, totalQty: 2, grossAmount: 360, discountAmount: 0, costTotal: 200, roundOff: 0,
        netAmount: 360, paidAmount: 360, pendingAmount: 0, paymentMode: 'CASH', isGstBill: true,
        items: [{ productId: 'prod-cost01-r1', variantId: 'v-r1-1', code: '8105-S1', name: 'R1 1Pc', unit: 'Nos', factorToBase: 1, baseQtyDeducted: 2, qty: 2, rate: 180, taxSlabId: 'TAX-5', cgstRate: 2.5, sgstRate: 2.5, cessRate: 0, taxClassification: 'TAXABLE', total: 360 }]
      }
    })).status, 201);
  }

  // Raise catalog cost to ₹150 while preserving shop stocks
  assert.equal((await api('/api/delta.php?action=upsert_product', {
    method: 'POST', token: reauthAdminToken,
    body: {
      operationId: 'op-cost01r1-rise-150',
      product: {
        id: 'prod-cost01-r1', code: '8105', name: 'COST01-R1-ITEM', unit: 'Nos', boxSize: 1,
        purchasePrice: 150, mrp: 200, rate: 180, wholesaleRate: 170, branchRate: 175,
        taxSlabId: 'TAX-5', preserveShopStocks: true,
        variants: [{ id: 'v-r1-1', code: '8105-S1', label: 'R1 1Pc', unit: 'Nos', factorToBase: 1, mrp: 200, rate: 180, wholesaleRate: 170, branchRate: 175, taxSlabId: 'TAX-5' }]
      }
    }
  })).status, 200);

  // Arrangement A: Original 2 units, then New 1 unit => ₹350
  assert.equal((await api('/api/pos_bill.php', {
    method: 'POST', token: reauthAdminToken,
    body: {
      operationId: 'op-cost01r1-edit-a',
      id: 'bill-cost01r1-a', billNo: 'SH1-CR1-A', shopId: 'shop-1', date: '2026-12-20', time: '12:00 PM',
      customerCode: 'F1', customerName: 'Cash', cashier: 'QASHOP1', isEdited: true,
      itemsCount: 2, totalQty: 3, grossAmount: 540, discountAmount: 0, costTotal: 999, roundOff: 0,
      netAmount: 540, paidAmount: 540, pendingAmount: 0, paymentMode: 'CASH', isGstBill: true,
      items: [
        { productId: 'prod-cost01-r1', variantId: 'v-r1-1', code: '8105-S1', name: 'R1 1Pc', unit: 'Nos', factorToBase: 1, baseQtyDeducted: 2, qty: 2, rate: 180, cost: 999, taxSlabId: 'TAX-5', cgstRate: 2.5, sgstRate: 2.5, cessRate: 0, taxClassification: 'TAXABLE', total: 360 },
        { productId: 'prod-cost01-r1', variantId: 'v-r1-1', code: '8105-S1', name: 'R1 1Pc', unit: 'Nos', factorToBase: 1, baseQtyDeducted: 1, qty: 1, rate: 180, cost: 1, taxSlabId: 'TAX-5', cgstRate: 2.5, sgstRate: 2.5, cessRate: 0, taxClassification: 'TAXABLE', total: 180 }
      ]
    }
  })).status, 201);

  // Arrangement B: New 1 unit prepended BEFORE Original 2 units => ₹350
  assert.equal((await api('/api/pos_bill.php', {
    method: 'POST', token: reauthAdminToken,
    body: {
      operationId: 'op-cost01r1-edit-b',
      id: 'bill-cost01r1-b', billNo: 'SH1-CR1-B', shopId: 'shop-1', date: '2026-12-20', time: '12:00 PM',
      customerCode: 'F1', customerName: 'Cash', cashier: 'QASHOP1', isEdited: true,
      itemsCount: 2, totalQty: 3, grossAmount: 540, discountAmount: 0, costTotal: 999, roundOff: 0,
      netAmount: 540, paidAmount: 540, pendingAmount: 0, paymentMode: 'CASH', isGstBill: true,
      items: [
        { productId: 'prod-cost01-r1', variantId: 'v-r1-1', code: '8105-S1', name: 'R1 1Pc', unit: 'Nos', factorToBase: 1, baseQtyDeducted: 1, qty: 1, rate: 180, cost: 1, taxSlabId: 'TAX-5', cgstRate: 2.5, sgstRate: 2.5, cessRate: 0, taxClassification: 'TAXABLE', total: 180 },
        { productId: 'prod-cost01-r1', variantId: 'v-r1-1', code: '8105-S1', name: 'R1 1Pc', unit: 'Nos', factorToBase: 1, baseQtyDeducted: 2, qty: 2, rate: 180, cost: 999, taxSlabId: 'TAX-5', cgstRate: 2.5, sgstRate: 2.5, cessRate: 0, taxClassification: 'TAXABLE', total: 360 }
      ]
    }
  })).status, 201);

  const r1AfterSnap = runSeeder('inspect');
  const billA = r1AfterSnap.bills.find(b => b.id === 'bill-cost01r1-a');
  const billB = r1AfterSnap.bills.find(b => b.id === 'bill-cost01r1-b');
  const itemsA = r1AfterSnap.bill_items.filter(bi => bi.bill_id === 'bill-cost01r1-a');
  const itemsB = r1AfterSnap.bill_items.filter(bi => bi.bill_id === 'bill-cost01r1-b');
  assert.equal(Number(billA.cost_total), 350, 'COST-01-R1: Arrangement A [orig 2, new 1] cost_total === ₹350');
  assert.equal(Number(billB.cost_total), 350, 'COST-01-R1: Arrangement B [new 1, orig 2] cost_total === ₹350');
  assert.equal(Number(itemsA[0].cost), 100);
  assert.equal(Number(itemsA[1].cost), 150);
  assert.equal(Number(itemsB[0].cost), 150);
  assert.equal(Number(itemsB[1].cost), 100);

  // Verify transfer did not fabricate AP / purchases / revenue & depleted/preserved LOT-CR-A weighted unit cost cleanly
  const lotBatchesManjal = (storeAfterTamper.json.store.stockBatches || []).filter(b => b.productId === 'prod-cr01-manjal');
  const lotTotalQty = lotBatchesManjal.reduce((s, b) => s + Number(b.qty || 0), 0);
  assert.ok(lotTotalQty > 0 && lotBatchesManjal.every(b => Number(b.unitCost) > 0), 'Transfer preserved weighted batch unit costs cleanly');
  const zeroTransferPurchases = (storeAfterTamper.json.store.purchases || []).filter(p => String(p.id || '').startsWith('ist-'));
  assert.equal(zeroTransferPurchases.length, 0, 'Transfers never create purchase records');
  const zeroOpenPurchases = (storeAfterTamper.json.store.purchases || []).filter(p => p.productId === 'prod-cr01-open-oil');
  assert.equal(zeroOpenPurchases.length, 0, 'Opening stock never creates purchase or AP records');

  // 21. PHASE 3: Authentication, Session Integrity, RBAC & Branch Isolation Acceptance Suite
  {
  // 21a. Unauthenticated requests rejected (401)
  assert.equal((await api('/api/store.php')).status, 401, 'Phase3: unauthenticated store.php -> 401');
  assert.equal((await api('/api/pos_bill.php', { method: 'POST', body: { id: 'unauth-bill', billNo: 'X1', shopId: 'shop-1', netAmount: 10, items: [] } })).status, 401, 'Phase3: unauthenticated pos_bill.php -> 401');
  assert.equal((await api('/api/users.php?action=list')).status, 401, 'Phase3: unauthenticated users.php -> 401');
  assert.equal((await api('/api/delta.php?action=allocate_stock', { method: 'POST', body: { productId: 'qa-count-20', allocations: [] } })).status, 401, 'Phase3: unauthenticated delta.php -> 401');
  assert.equal((await api('/api/sync.php?action=batch', { method: 'POST', body: { bills: [] } })).status, 401, 'Phase3: unauthenticated sync.php -> 401');

  // Unauthenticated health.php omits sensitive environment/DB counts while Admin gets full summary
  const unauthHealth = await api('/api/health.php');
  assert.equal(unauthHealth.status, 200);
  assert.equal('phpVersion' in unauthHealth.json, false, 'Phase3: unauthenticated health.php omits phpVersion');
  assert.equal('counts' in unauthHealth.json, false, 'Phase3: unauthenticated health.php omits table counts');
  const adminHealth = await api('/api/health.php', { token: reauthAdminToken });
  assert.equal(adminHealth.status, 200);
  assert.ok(adminHealth.json.counts && typeof adminHealth.json.counts.products === 'number', 'Phase3: Admin health.php returns telemetry counts');

  // Fake bearer token rejected (401)
  assert.equal((await api('/api/store.php', { token: 'forged-invalid-bearer-token-xyz' })).status, 401, 'Phase3: invalid token -> 401');

  // 21b. Temporary synthetic user: session revocation on logout & immediate block on disable (update_status)
  const tempPass = 'TempSecPass!99';
  assert.equal((await api('/api/users.php', {
    method: 'POST', token: reauthAdminToken,
    body: { username: 'QATEMPSEC', password: tempPass, level: 'User', shopId: 'shop-1' }
  })).status, 201);
  assert.equal((await api('/api/users.php?action=save_permissions', {
    method: 'POST', token: reauthAdminToken,
    body: { username: 'QATEMPSEC', permissions: { salesInformation: true } }
  })).status, 200);
  const tempTok1 = await login('QATEMPSEC', tempPass);
  assert.equal((await api('/api/auth.php?action=logout', { method: 'POST', token: tempTok1 })).status, 200);
  assert.equal((await api('/api/pos_bill.php', {
    method: 'POST', token: tempTok1,
    body: { id: 'bill-revoked-tok', billNo: 'REV-1', shopId: 'shop-1', netAmount: 10, items: [] }
  })).status, 401, 'Phase3: logged-out/revoked session token must reject 401');

  const tempTok2 = await login('QATEMPSEC', tempPass);
  assert.equal((await api('/api/users.php?action=update_status', {
    method: 'POST', token: reauthAdminToken,
    body: { username: 'QATEMPSEC', isActive: false }
  })).status, 200);
  assert.equal((await api('/api/store.php', { token: tempTok2 })).status, 401, 'Phase3: disabled user session rejected 401');
  assert.equal((await api('/api/auth.php?action=login', {
    method: 'POST', body: { username: 'QATEMPSEC', password: tempPass }
  })).status, 403, 'Phase3: disabled user login rejected 403');
  assert.equal((await api('/api/users.php?username=QATEMPSEC', { method: 'DELETE', token: reauthAdminToken })).status, 200);

  // 21c. Login rate limiting (429 after 5 failed attempts on isolated username)
  for (let i = 0; i < 5; i++) {
    const failRes = await api('/api/auth.php?action=login', {
      method: 'POST', body: { username: 'RATELIMIT_USR', password: `wrong-${i}` }
    });
    assert.equal(failRes.status, 401);
  }
  const lockedRes = await api('/api/auth.php?action=login', {
    method: 'POST', body: { username: 'RATELIMIT_USR', password: 'wrong-6' }
  });
  assert.equal(lockedRes.status, 429, 'Phase3: 6th consecutive failed login must trigger 429 rate limit');

  // 21d. RBAC enforcement on backend endpoints (QASTAFF zero-perm & QASHOP1 cashier)
  assert.equal((await api('/api/pos_bill.php', {
    method: 'POST', token: staffToken,
    body: { id: 'bill-staff-forb', billNo: 'STF-1', shopId: 'shop-1', netAmount: 10, items: [] }
  })).status, 403, 'Phase3: QASTAFF without salesInformation cannot bill');
  assert.equal((await api('/api/users.php?action=list', { token: shop1Token })).status, 403, 'Phase3: cashier blocked from users list');
  assert.equal((await api('/api/delta.php?action=record_pos_event', {
    method: 'POST', token: staffToken,
    body: { type: 'expense', data: { id: 'exp-forb-1', shopId: 'shop-1', amount: 100, category: 'Tea', date: '2026-12-25' } }
  })).status, 403, 'Phase3: QASTAFF without voucher/sales permission blocked 403 from recording expense');
  assert.equal((await api('/api/delta.php?action=record_pos_event', {
    method: 'POST', token: staffToken,
    body: { type: 'denomination', data: { id: 'den-forb-1', shopId: 'shop-1', notesTotal: 500, date: '2026-12-25' } }
  })).status, 403, 'Phase3: QASTAFF without permission blocked 403 from recording denomination');
  assert.equal((await api('/api/delta.php?action=record_pos_event', {
    method: 'POST', token: shop1Token,
    body: { type: 'expense', data: { id: 'exp-forged-sh2', shopId: 'shop-2', amount: 100, category: 'Tea', date: '2026-12-25' } }
  })).status, 403, 'Phase3: QASHOP1 forged shopId=shop-2 on record_pos_event blocked 403');
  assert.equal((await api('/api/delta.php?action=upsert_vendor', {
    method: 'POST', token: shop1Token,
    body: { vendor: { id: 'ven-forb', code: 'V99', name: 'Unauthorized Vendor' } }
  })).status, 403, 'Phase3: cashier blocked 403 from vendor mutation');
  assert.equal((await api('/api/delta.php?action=upsert_staff', {
    method: 'POST', token: shop1Token,
    body: { staff: { id: 'stf-forb', name: 'Hack Staff', role: 'Manager', shopId: 'shop-1', pinFallback: '9999' } }
  })).status, 403, 'Phase3: non-Admin blocked 403 from creating staff / setting role/PIN');
  assert.equal((await api('/api/delta.php?action=verify_staff_pin', {
    method: 'POST', token: staffToken,
    body: { staffId: 'any-staff', pin: '1234' }
  })).status, 403, 'Phase3: QASTAFF without attendance permission blocked 403 from verify_staff_pin');
  assert.equal((await api('/api/delta.php?action=create_purchase_order', {
    method: 'POST', token: shop1Token,
    body: { order: { id: 'po-forb', vendorId: 'ven-cr01', targetLocation: 'Central', items: [] } }
  })).status, 403, 'Phase3: cashier blocked 403 from create_purchase_order');

  // 21e. Branch isolation & forged shopId rejection (DB & store_revision must stay unchanged!)
  const preSecuritySnap = runSeeder('inspect');
  const preRev = preSecuritySnap.store_revision;
  const preSh2Count20 = preSecuritySnap.shop_stock_balances['shop-2:qa-count-20'] || 0;

  assert.equal((await api('/api/pos_bill.php', {
    method: 'POST', token: shop1Token,
    body: {
      operationId: 'op-forged-shop-bill',
      id: 'bill-forged-sh2', billNo: 'FORGE-1', shopId: 'shop-2', date: '2026-12-25', time: '03:00 PM',
      customerCode: 'F1', customerName: 'Cash', cashier: 'QASHOP1',
      itemsCount: 1, totalQty: 1, grossAmount: 50, netAmount: 50, paidAmount: 50, pendingAmount: 0, paymentMode: 'CASH',
      items: [{ productId: 'qa-count-20', code: '9102', name: 'QA-COUNT-20', unit: 'Nos', factorToBase: 1, baseQtyDeducted: 1, qty: 1, rate: 50, total: 50 }]
    }
  })).status, 403, 'Phase3: QASHOP1 forged shopId=shop-2 on pos_bill.php must reject 403');

  assert.equal((await api('/api/sync.php?action=batch', {
    method: 'POST', token: shop1Token,
    body: {
      bills: [{
        operationId: 'op-forged-sync-bill',
        id: 'bill-forged-sync', billNo: 'FSYNC-1', shopId: 'shop-2', date: '2026-12-25', time: '03:05 PM',
        customerCode: 'F1', customerName: 'Cash', cashier: 'QASHOP1',
        itemsCount: 1, totalQty: 1, grossAmount: 50, netAmount: 50, paidAmount: 50, pendingAmount: 0, paymentMode: 'CASH',
        items: [{ productId: 'qa-count-20', code: '9102', name: 'QA-COUNT-20', unit: 'Nos', factorToBase: 1, baseQtyDeducted: 1, qty: 1, rate: 50, total: 50 }]
      }]
    }
  })).status, 403, 'Phase3: QASHOP1 forged shopId=shop-2 in sync.php batch must reject 403');

  assert.equal((await api('/api/delta.php?action=return_to_hq', {
    method: 'POST', token: shop1Token,
    body: { id: 'ret-forged-sh2', productId: 'qa-count-20', shopId: 'shop-2', qty: 1 }
  })).status, 403, 'Phase3: QASHOP1 cross-shop return_to_hq for shop-2 rejected 403');

  assert.equal((await api('/api/delta.php?action=shop_transfer', {
    method: 'POST', token: shop1Token,
    body: {
      operation: 'receive',
      transfer: { id: 'ist-fake-nodispatch', fromShopId: 'shop-2', toShopId: 'shop-1', productId: 'qa-count-20', qty: 5 }
    }
  })).status, 403, 'Phase3: non-Admin un-dispatched shop_transfer receive rejected 403');

  assert.equal((await api('/api/delta.php?action=shop_transfer', {
    method: 'POST', token: shop1Token,
    body: {
      operation: 'direct',
      transfer: { id: 'ist-forb-direct', fromShopId: 'shop-1', toShopId: 'shop-2', productId: 'qa-count-20', qty: 1 }
    }
  })).status, 403, 'Phase3: non-Admin direct shop_transfer rejected 403');

  assert.equal((await api('/api/delta.php?action=purchase_return', {
    method: 'POST', token: shop1Token,
    body: { purchaseReturn: { id: 'pr-forb-hq', shopId: 'Central', vendorId: 'ven-cr01', productId: 'qa-count-20', qty: 1 } }
  })).status, 403, 'Phase3: non-Admin purchase_return targeting Central/unpermitted rejected 403');

  // Verify QASHOP1 store.php & sync.php catalog branch scoping (no shop-2 bills, no shop-2 balances, no vendors/staff PII)
  const p3Sh1StoreRes = await api('/api/store.php', { token: shop1Token });
  assert.equal(p3Sh1StoreRes.status, 200);
  const p3Sh1Store = p3Sh1StoreRes.json.store;
  assert.equal(p3Sh1Store.bills.every(b => b.shopId === 'shop-1'), true, 'Phase3: QASHOP1 store.php only includes shop-1 bills');
  assert.equal(p3Sh1Store.vendors.length, 0, 'Phase3: QASHOP1 without vendor permission sees 0 vendors');
  assert.equal(p3Sh1Store.staff.length, 0, 'Phase3: QASHOP1 sees 0 unseeded staff PII');
  for (const prod of p3Sh1Store.products) {
    const shopKeys = Object.keys(prod.shopStocks || {});
    assert.equal(shopKeys.every(k => k === 'shop-1'), true, `Phase3: product ${prod.id} shopStocks scoped strictly to shop-1`);
  }
  const p3Sh1CatalogRes = await api('/api/sync.php?action=catalog', { token: shop1Token });
  assert.equal(p3Sh1CatalogRes.status, 200);
  assert.equal(p3Sh1CatalogRes.json.catalog.vendors.length, 0, 'Phase3: catalog scopes out vendors for cashier');
  for (const prod of p3Sh1CatalogRes.json.catalog.products) {
    assert.equal(Object.keys(prod.shopStocks || {}).every(k => k === 'shop-1'), true, 'Phase3: catalog shopStocks scoped to shop-1');
  }

  // Verify QASTAFF with zero permissions gets empty scoped operational collections
  const p3StaffStoreRes = await api('/api/store.php', { token: staffToken });
  assert.equal(p3StaffStoreRes.status, 200);
  assert.equal(p3StaffStoreRes.json.store.bills.length, 0, 'Phase3: QASTAFF with salesInformation=false gets 0 bills');
  assert.equal(p3StaffStoreRes.json.store.expenses.length, 0, 'Phase3: QASTAFF gets 0 expenses');

  const postSecuritySnap = runSeeder('inspect');
  assert.equal(postSecuritySnap.store_revision, preRev, 'Phase3: all rejected 401/403 requests must leave store_revision unchanged');
  assert.equal(postSecuritySnap.shop_stock_balances['shop-2:qa-count-20'] || 0, preSh2Count20, 'Phase3: shop-2 balance unchanged after cross-shop attack attempts');
  }

  // ════════════════════════════════════════════════════════════════════════════
  // 22. PHASE 3 FINAL CLOSURE: LOYALTY DEADLOCK RETRY, UNKNOWN COMMIT RECONCILIATION,
  //     BOUNDED OFFLINE GRANTS, CONCURRENT PIN MIGRATION & SAME-SHOP SYNC OWNERSHIP
  // ════════════════════════════════════════════════════════════════════════════
  {
    // 22a. Verify server login & me issue bounded, ECDSA-P256-signed offline authorization grants
    const sh1LoginFull = await api('/api/auth.php?action=login', {
      method: 'POST', body: { username: 'QASHOP1', password: creds.shop1, loginMode: 'shop' }
    });
    assert.equal(sh1LoginFull.status, 200);
    const pinnedServerJwk = verifySignedOfflineGrantBundle(sh1LoginFull.json, 'User', 'shop-1', 'QASHOP1 login');
    const sh1TtlMs = Date.parse(sh1LoginFull.json.offlineGrant.expiresAt) - Date.parse(sh1LoginFull.json.offlineGrant.issuedAt);
    assert.ok(sh1TtlMs > 0 && sh1TtlMs <= 72 * 3600 * 1000, 'Phase3Closure: User offline grant bounded <= 72h');

    const sh1MeRes = await api('/api/auth.php?action=me', { token: sh1LoginFull.json.token });
    assert.equal(sh1MeRes.status, 200);
    const sh1MeJwk = verifySignedOfflineGrantBundle(sh1MeRes.json, 'User', 'shop-1', 'QASHOP1 me');
    assert.deepEqual(sh1MeJwk, pinnedServerJwk, 'Phase3Closure: /me reuses pinned server ECDSA JWK');

    const admLoginFull = await api('/api/auth.php?action=login', {
      method: 'POST', body: { username: 'QAADMIN', password: creds.admin, loginMode: 'admin' }
    });
    assert.equal(admLoginFull.status, 200);
    const admLoginJwk = verifySignedOfflineGrantBundle(admLoginFull.json, 'Administrator', 'shop-1', 'QAADMIN login');
    assert.deepEqual(admLoginJwk, pinnedServerJwk, 'Phase3Closure: Admin login reuses pinned server ECDSA JWK');
    const admTtlMs = Date.parse(admLoginFull.json.offlineGrant.expiresAt) - Date.parse(admLoginFull.json.offlineGrant.issuedAt);
    assert.ok(admTtlMs > 0 && admTtlMs <= 24 * 3600 * 1000, 'Phase3Closure: Admin offline grant bounded <= 24h');

    const admMeRes = await api('/api/auth.php?action=me', { token: admLoginFull.json.token });
    assert.equal(admMeRes.status, 200);
    const admMeJwk = verifySignedOfflineGrantBundle(admMeRes.json, 'Administrator', 'shop-1', 'QAADMIN me');
    assert.deepEqual(admMeJwk, pinnedServerJwk, 'Phase3Closure: Admin /me reuses pinned server ECDSA JWK');
    const closureAdminTok = admLoginFull.json.token;

    // 22b. Repeated concurrent loyalty redemption stress test (5 rounds of 15+15 vs 22 pts)
    // Ensure ample shop-1 stock of qa-manjal-kombu before 5 concurrency rounds + deadlock recovery checks
    await api('/api/delta.php?action=allocate_stock', {
      method: 'POST', token: closureAdminTok,
      body: {
        operationId: 'op-p3c-alloc-manjal',
        productId: 'qa-manjal-kombu',
        allocations: [{ id: 'alloc-p3c-manjal', toShopId: 'shop-1', toShopName: 'QA Store 1', qty: 20 }]
      }
    });

    for (let r = 1; r <= 5; r++) {
      const cCode = `LCON${r}`;
      assert.equal((await api('/api/delta.php?action=upsert_customer', {
        method: 'POST', token: closureAdminTok,
        body: { customer: { code: cCode, name: `Race Cust ${r}`, phone1: `984001000${r}`, balance: 0, points: 22, customerType: 'Retail' } }
      })).status, 200);

      const preRoundSnap = runSeeder('inspect');
      const preRoundStock = preRoundSnap.shop_stock_balances['shop-1:qa-manjal-kombu'];
      const makeRacePayload = (tag) => ({
        operationId: `op-p3c-loy-${r}-${tag}`,
        id: `bill-p3c-loy-${r}-${tag}`,
        billNo: `SH1-P3C-L${r}-${tag.toUpperCase()}`,
        shopId: 'shop-1',
        date: '2026-12-28',
        time: '12:30 PM',
        customerCode: cCode,
        customerName: `Race Cust ${r}`,
        cashier: 'QASHOP1',
        itemsCount: 1,
        totalQty: 1,
        grossAmount: 100,
        discountAmount: 0,
        pointsRedeemed: 15,
        deliveryCharge: 0,
        miscAmount: 0,
        costTotal: 70,
        roundOff: 0,
        netAmount: 85,
        paidAmount: 85,
        pendingAmount: 0,
        paymentMode: 'CASH',
        items: [{ productId: 'qa-manjal-kombu', code: '9109', name: 'QA-MANJAL-KOMBU', unit: 'Kg', factorToBase: 1, baseQtyDeducted: 1, qty: 1, rate: 100, cost: 70, total: 100 }]
      });

      const [resA, resB] = await Promise.all([
        api('/api/pos_bill.php', { method: 'POST', token: sh1LoginFull.json.token, body: makeRacePayload('a') }),
        api('/api/pos_bill.php', { method: 'POST', token: sh1LoginFull.json.token, body: makeRacePayload('b') })
      ]);
      const statuses = [resA.status, resB.status].sort();
      assert.deepEqual(statuses, [201, 422], `Phase3Closure round ${r}: concurrent 15+15 vs 22 pts must yield exactly [201, 422], got ${JSON.stringify([resA, resB])}`);
      const winTag = resA.status === 201 ? 'a' : 'b';
      const postRoundSnap = runSeeder('inspect');
      assert.equal(postRoundSnap.shop_stock_balances['shop-1:qa-manjal-kombu'], preRoundStock - 1, `Round ${r}: single stock deduction`);
      assert.ok(postRoundSnap.customers[cCode].points >= 7 && postRoundSnap.customers[cCode].points <= 9, `Round ${r}: valid loyalty points remaining (${postRoundSnap.customers[cCode].points})`);

      // Idempotent replay produces zero additional effects
      const replayWin = await api('/api/pos_bill.php', { method: 'POST', token: sh1LoginFull.json.token, body: makeRacePayload(winTag) });
      assert.equal(replayWin.status, 201);
      assert.equal(replayWin.json.idempotent, true);
      const postReplaySnap = runSeeder('inspect');
      assert.equal(postReplaySnap.customers[cCode].points, postRoundSnap.customers[cCode].points);
      assert.equal(postReplaySnap.shop_stock_balances['shop-1:qa-manjal-kombu'], preRoundStock - 1);
      assert.equal(postReplaySnap.store_revision, postRoundSnap.store_revision);
    }

    // 22c. Deterministic MariaDB 1213 deadlock retry recovery before commit
    assert.equal((await api('/api/delta.php?action=upsert_customer', {
      method: 'POST', token: closureAdminTok,
      body: { customer: { code: 'LDL01', name: 'Deadlock Recovery Cust', phone1: '9840020001', balance: 0, points: 22, customerType: 'Retail' } }
    })).status, 200);
    const preDlSnap = runSeeder('inspect');
    const dlBody = {
      operationId: 'op-p3c-dl-retry-1',
      id: 'bill-p3c-dl-retry-1',
      billNo: 'SH1-DL-REC-1',
      shopId: 'shop-1',
      date: '2026-12-28',
      time: '01:00 PM',
      customerCode: 'LDL01',
      customerName: 'Deadlock Recovery Cust',
      cashier: 'QASHOP1',
      itemsCount: 1,
      totalQty: 1,
      grossAmount: 100,
      discountAmount: 0,
      pointsRedeemed: 15,
      roundOff: 0,
      netAmount: 85,
      paidAmount: 85,
      pendingAmount: 0,
      paymentMode: 'CASH',
      items: [{ productId: 'qa-manjal-kombu', code: '9109', name: 'QA-MANJAL-KOMBU', unit: 'Kg', factorToBase: 1, baseQtyDeducted: 1, qty: 1, rate: 100, cost: 70, total: 100 }]
    };
    const dlRes = await api('/api/pos_bill.php', {
      method: 'POST',
      token: sh1LoginFull.json.token,
      headers: { 'X-QA-Fault-Inject': 'pos_bill_deadlock_once_before_commit' },
      body: dlBody
    });
    assert.equal(dlRes.status, 201, `Simulated 1213 deadlock before commit must cleanly recover and commit 201: ${JSON.stringify(dlRes.json)}`);
    const postDlSnap = runSeeder('inspect');
    assert.equal(postDlSnap.shop_stock_balances['shop-1:qa-manjal-kombu'], preDlSnap.shop_stock_balances['shop-1:qa-manjal-kombu'] - 1, 'Deadlock retry deducts stock exactly once');
    assert.ok(postDlSnap.customers['LDL01'].points >= 7 && postDlSnap.customers['LDL01'].points <= 9, 'Deadlock retry deducts points once');
    assert.equal(postDlSnap.store_revision, preDlSnap.store_revision + 1, 'Deadlock retry bumps revision once');
    assert.equal(
      postDlSnap.sync_operation_receipts.filter(rc => rc.operation_id === 'op-p3c-dl-retry-1').length,
      1,
      'Original operationId receipt recorded exactly once after deadlock retry'
    );
    const dlTamperedReplay = await api('/api/pos_bill.php', {
      method: 'POST', token: sh1LoginFull.json.token,
      body: { ...dlBody, netAmount: 84, paidAmount: 84 }
    });
    assert.equal(dlTamperedReplay.status, 409, 'Original request fingerprint preserved across deadlock recovery');

    // 22d. Deterministic unknown commit outcome reconciliation via authoritative receipt
    const preUnkSnap = runSeeder('inspect');
    const unkBody = {
      ...dlBody,
      operationId: 'op-p3c-unk-commit-1',
      id: 'bill-p3c-unk-commit-1',
      billNo: 'SH1-UNK-REC-1',
      pointsRedeemed: 5,
      netAmount: 95,
      paidAmount: 95
    };
    const unkRes = await api('/api/pos_bill.php', {
      method: 'POST',
      token: sh1LoginFull.json.token,
      headers: { 'X-QA-Fault-Inject': 'pos_bill_ambiguous_after_commit' },
      body: unkBody
    });
    assert.equal(unkRes.status, 201, `Unknown commit outcome after DB commit must reconcile cleanly via receipt: ${JSON.stringify(unkRes.json)}`);
    assert.equal(unkRes.json.idempotent, true, 'Unknown commit reconciliation reports authoritative receipt replay');
    const postUnkSnap = runSeeder('inspect');
    assert.equal(postUnkSnap.shop_stock_balances['shop-1:qa-manjal-kombu'], preUnkSnap.shop_stock_balances['shop-1:qa-manjal-kombu'] - 1, 'Unknown commit outcome did not double-deduct stock');
    assert.equal(postUnkSnap.store_revision, preUnkSnap.store_revision + 1);

    // 22e. Repeated concurrent Legacy Staff PIN compatibility & race-free hash migration
    for (let pinRound = 1; pinRound <= 3; pinRound++) {
      if (pinRound > 1) {
        const [del1, del2] = await Promise.all([
          api('/api/delta.php?action=delete_staff', { method: 'POST', token: closureAdminTok, body: { staffId: 'stf-leg-pin-1' } }),
          api('/api/delta.php?action=delete_staff', { method: 'POST', token: closureAdminTok, body: { staffId: 'stf-leg-pin-2' } })
        ]);
        assert.equal(del1.status, 200, `Round ${pinRound}: concurrent delete_staff 1 must succeed`);
        assert.equal(del2.status, 200, `Round ${pinRound}: concurrent delete_staff 2 must succeed`);
      }

      const legPinSeed = runSeeder('seed_legacy_staff_pins');
      assert.equal(legPinSeed.ok, true);
      const prePinSnap = runSeeder('inspect');
      assert.equal(prePinSnap.staff['stf-leg-pin-1'].pin_fallback, '2580', `Round ${pinRound}: legacy PIN 1 seeded`);
      assert.equal(prePinSnap.staff['stf-leg-pin-2'].pin_fallback, '3690', `Round ${pinRound}: legacy PIN 2 seeded`);
      assert.equal(prePinSnap.staff_pin_hashes['stf-leg-pin-1'], undefined, `Round ${pinRound}: PIN 1 hash absent before migration`);
      assert.equal(prePinSnap.staff_pin_hashes['stf-leg-pin-2'], undefined, `Round ${pinRound}: PIN 2 hash absent before migration`);

      const concurrentPinBatch = await Promise.all([
        api('/api/delta.php?action=verify_staff_pin', { method: 'POST', token: sh1LoginFull.json.token, body: { staffId: 'stf-leg-pin-1', pin: '2580' } }),
        api('/api/delta.php?action=verify_staff_pin', { method: 'POST', token: sh1LoginFull.json.token, body: { staffId: 'stf-leg-pin-2', pin: '3690' } }),
        api('/api/delta.php?action=verify_staff_pin', { method: 'POST', token: sh1LoginFull.json.token, body: { staffId: 'stf-leg-pin-1', pin: '2580' } }),
        api('/api/delta.php?action=verify_staff_pin', { method: 'POST', token: sh1LoginFull.json.token, body: { staffId: 'stf-leg-pin-2', pin: '3690' } })
      ]);
      for (const [idx, pinRes] of concurrentPinBatch.entries()) {
        assert.equal(pinRes.status, 200, `Round ${pinRound} batch[${idx}]: concurrent legacy PIN migration must return 200 (never 500 deadlock), got ${JSON.stringify(pinRes)}`);
      }

      const postPinSnap = runSeeder('inspect');
      assert.equal(postPinSnap.staff['stf-leg-pin-1'].pin_fallback, '__HASHED__', `Round ${pinRound}: Legacy PIN 1 migrated cleanly`);
      assert.equal(postPinSnap.staff['stf-leg-pin-2'].pin_fallback, '__HASHED__', `Round ${pinRound}: Legacy PIN 2 migrated cleanly`);
      assert.ok(String(postPinSnap.staff_pin_hashes['stf-leg-pin-1'] || '').startsWith('$2y$') && String(postPinSnap.staff_pin_hashes['stf-leg-pin-1'] || '').length > 20, `Round ${pinRound}: PIN 1 bcrypt hash persisted`);
      assert.ok(String(postPinSnap.staff_pin_hashes['stf-leg-pin-2'] || '').startsWith('$2y$') && String(postPinSnap.staff_pin_hashes['stf-leg-pin-2'] || '').length > 20, `Round ${pinRound}: PIN 2 bcrypt hash persisted (zero lost update)`);

      assert.equal((await api('/api/delta.php?action=verify_staff_pin', { method: 'POST', token: sh1LoginFull.json.token, body: { staffId: 'stf-leg-pin-1', pin: '9999' } })).status, 403, `Round ${pinRound}: Wrong PIN 1 rejected 403`);
      assert.equal((await api('/api/delta.php?action=verify_staff_pin', { method: 'POST', token: sh1LoginFull.json.token, body: { staffId: 'stf-leg-pin-2', pin: '8888' } })).status, 403, `Round ${pinRound}: Wrong PIN 2 rejected 403`);
      assert.equal((await api('/api/delta.php?action=verify_staff_pin', { method: 'POST', token: sh1LoginFull.json.token, body: { staffId: 'stf-leg-pin-1', pin: '2580' } })).status, 200, `Round ${pinRound}: Migrated PIN 1 hash verifies cleanly`);
      assert.equal((await api('/api/delta.php?action=verify_staff_pin', { method: 'POST', token: sh1LoginFull.json.token, body: { staffId: 'stf-leg-pin-2', pin: '3690' } })).status, 200, `Round ${pinRound}: Migrated PIN 2 hash verifies cleanly`);
    }

    // 22f. Same-shop cross-user sync ownership & HQ Admin cross-shop receipt access
    const userBPass = 'SameShopB!2026';
    assert.equal((await api('/api/users.php', {
      method: 'POST', token: closureAdminTok,
      body: { username: 'QASHOP1B', password: userBPass, level: 'User', shopId: 'shop-1' }
    })).status, 201);
    assert.equal((await api('/api/users.php?action=save_permissions', {
      method: 'POST', token: closureAdminTok,
      body: { username: 'QASHOP1B', permissions: { salesInformation: true } }
    })).status, 200);
    const userBTok = await login('QASHOP1B', userBPass);

    const preSameShopStock = runSeeder('inspect').shop_stock_balances['shop-1:qa-manjal-kombu'];
    const sameShopBill = {
      operationId: 'op-p3c-same-shop-1',
      id: 'bill-p3c-same-shop-1',
      billNo: 'SH1-CROSSUSR-1',
      shopId: 'shop-1',
      date: '2026-12-28',
      time: '02:00 PM',
      customerCode: 'F1',
      customerName: 'CASH',
      cashier: 'QASHOP1',
      itemsCount: 1,
      totalQty: 1,
      grossAmount: 50,
      discountAmount: 0,
      roundOff: 0,
      netAmount: 50,
      paidAmount: 50,
      pendingAmount: 0,
      paymentMode: 'CASH',
      items: [{ productId: 'qa-manjal-kombu', code: '9109', name: 'QA-MANJAL-KOMBU', unit: 'Kg', factorToBase: 1, baseQtyDeducted: 1, qty: 1, rate: 50, cost: 30, total: 50 }]
    };
    assert.equal((await api('/api/pos_bill.php', { method: 'POST', token: sh1LoginFull.json.token, body: sameShopBill })).status, 201);

    // Same-shop authorized user QASHOP1B replaying QASHOP1's operationId receives idempotent cached receipt without duplicate deduction
    const replaySameShop = await api('/api/pos_bill.php', {
      method: 'POST', token: userBTok,
      body: { ...sameShopBill, ownerUsername: 'QASHOP1B', ownerLevel: 'User', ownerShopId: 'shop-1' }
    });
    assert.equal(replaySameShop.status, 201);
    assert.equal(replaySameShop.json.idempotent, true, 'Same-shop authorized user replay hits store-scoped idempotent receipt');
    assert.equal(runSeeder('inspect').shop_stock_balances['shop-1:qa-manjal-kombu'], preSameShopStock - 1, 'Same-shop replay caused 0 duplicate stock deduction');

    // Cross-shop user QASHOP2 gets 403 on QASHOP1's receipt, while HQ Admin gets 200
    assert.equal((await api('/api/delta.php?action=operation_receipt&operationId=op-p3c-same-shop-1', { token: shop2Token })).status, 403, 'Cross-shop SHOP2 blocked from shop-1 receipt');
    const adminRecCheck = await api('/api/delta.php?action=operation_receipt&operationId=op-p3c-same-shop-1', { token: closureAdminTok });
    assert.equal(adminRecCheck.status, 200);
    assert.equal(adminRecCheck.json.found, true, 'HQ Admin can inspect shop-scoped operation receipt without false 403');
    await api('/api/users.php?username=QASHOP1B', { method: 'DELETE', token: closureAdminTok });

    // 23. CR-02: addCustomer RBAC, zero-debt non-Admin enforcement, duplicate phone 409, and CR-02-08 Paid transfer metadata
    assert.equal((await api('/api/users.php', {
      method: 'POST', token: closureAdminTok,
      body: { username: 'CR02BILLONLY', password: userBPass, level: 'User', shopId: 'shop-1' }
    })).status, 201);
    assert.equal((await api('/api/users.php?action=save_permissions', {
      method: 'POST', token: closureAdminTok,
      body: { username: 'CR02BILLONLY', permissions: { salesInformation: true, addCustomer: false } }
    })).status, 200);
    const billOnlyTok = await login('CR02BILLONLY', userBPass);

    // 23a. User without addCustomer rejected 403 on both upsert_customer and pos_bill with unknown customerCode
    assert.equal((await api('/api/delta.php?action=upsert_customer', {
      method: 'POST', token: billOnlyTok,
      body: { operationId: 'op-cr02-no-perm-c1', customer: { code: 'CR02NOP1', name: 'Blocked Cust', phone1: '9840900001', balance: 0 } }
    })).status, 403, 'CR-02-05: upsert_customer without addCustomer must reject 403');
    assert.equal((await api('/api/pos_bill.php', {
      method: 'POST', token: billOnlyTok,
      body: {
        operationId: 'op-cr02-no-perm-b1', id: 'bill-cr02-noperm', billNo: 'SH1-CR02-NP1', shopId: 'shop-1',
        date: '2026-12-30', time: '10:00 AM', customerCode: 'CR02NEWNP', customerName: 'Blocked Bill Cust',
        cashier: 'CR02BILLONLY', itemsCount: 1, totalQty: 1, grossAmount: 50, netAmount: 50, paidAmount: 50, pendingAmount: 0, paymentMode: 'CASH',
        items: [{ productId: 'qa-manjal-kombu', code: '9109', name: 'QA-MANJAL-KOMBU', unit: 'Kg', factorToBase: 1, baseQtyDeducted: 1, qty: 1, rate: 50, cost: 30, total: 50 }]
      }
    })).status, 403, 'CR-02-05: pos_bill creating unknown customer without addCustomer must reject 403');

    // 23b. Authorized cashier QASHOP1 creates new customer with forced zero opening debt + normalized duplicate phone 409 + idempotent retry
    const cr02CustOp = 'op-cr02-cust-create-1';
    const cr02CreateRes = await api('/api/delta.php?action=upsert_customer', {
      method: 'POST', token: sh1LoginFull.json.token,
      body: { operationId: cr02CustOp, customer: { code: 'CR02C1', name: 'Velan Stores CR02', phone1: '+91 98409-12345', balance: 5000, creditLimit: 9999, customerType: 'Retail' } }
    });
    assert.equal(cr02CreateRes.status, 200, 'CR-02-05: Cashier with addCustomer can register new customer');
    assert.equal(runSeeder('inspect').customers['CR02C1'].balance, 0, 'CR-02-05: Non-Admin customer creation enforces 0 opening balance');

    const cr02CustReplay = await api('/api/delta.php?action=upsert_customer', {
      method: 'POST', token: sh1LoginFull.json.token,
      body: { operationId: cr02CustOp, customer: { code: 'CR02C1', name: 'Velan Stores CR02', phone1: '+91 98409-12345', balance: 5000, creditLimit: 9999, customerType: 'Retail' } }
    });
    assert.equal(cr02CustReplay.status, 200);
    assert.equal(cr02CustReplay.json.idempotent, true, 'CR-02-05: Retrying upsert_customer with same operationId hits idempotent receipt');

    const cr02DupPhone = await api('/api/delta.php?action=upsert_customer', {
      method: 'POST', token: sh1LoginFull.json.token,
      body: { operationId: 'op-cr02-cust-dup-1', customer: { code: 'CR02C2', name: 'Duplicate Phone', phone1: '9840912345', balance: 0 } }
    });
    assert.equal(cr02DupPhone.status, 409, 'CR-02-05: Duplicate normalized phone under different code must reject 409');

    // 23c. CR-02-08 Paid transfer metadata & isolation from bills
    const preCr02TrStore = (await api('/api/store.php', { token: closureAdminTok })).json.store;
    const billsCountBeforeTr = (preCr02TrStore.bills || []).length;
    const cr02TrId = 'ist-cr02-paid-1';
    assert.equal((await api('/api/delta.php?action=shop_transfer', {
      method: 'POST', token: sh1LoginFull.json.token,
      body: {
        operationId: 'op-cr02-tr-disp-1',
        operation: 'dispatch',
        transfer: {
          id: cr02TrId, transferNo: 'IST-CR02-1', date: '2026-12-30',
          fromShopId: 'shop-1', toShopId: 'shop-2',
          productId: 'qa-manjal-kombu', productName: 'QA-MANJAL-KOMBU', qty: 1, unitLabel: 'Kg',
          totalValue: 150, paidAmount: 150, creditStatus: 'Settled', settlementMode: 'UPI',
          items: [{ productId: 'qa-manjal-kombu', code: '9109', productName: 'QA-MANJAL-KOMBU', qty: 1, unitLabel: 'Kg', unitRate: 150, lineValue: 150, displayUnit: 'Kg', displayQty: 1, displayRate: 150, factorToBase: 1 }]
        }
      }
    })).status, 200);
    assert.equal((await api('/api/delta.php?action=shop_transfer', {
      method: 'POST', token: shop2Token,
      body: {
        operationId: 'op-cr02-tr-recv-1',
        operation: 'receive',
        transfer: { id: cr02TrId, transferNo: 'IST-CR02-1', fromShopId: 'shop-1', toShopId: 'shop-2', productId: 'qa-manjal-kombu', qty: 1 }
      }
    })).status, 200);
    const postCr02TrStore = (await api('/api/store.php', { token: closureAdminTok })).json.store;
    const savedCr02Tr = (postCr02TrStore.shopTransfers || []).find(t => t.id === cr02TrId);
    assert.ok(savedCr02Tr && savedCr02Tr.status === 'Received', 'CR-02-08: Transfer persisted Received');
    assert.equal(savedCr02Tr.creditStatus, 'Settled', 'CR-02-08: Paid settlement status preserved');
    assert.equal(savedCr02Tr.paidAmount, 150, 'CR-02-08: Paid amount preserved');
    assert.equal((postCr02TrStore.bills || []).length, billsCountBeforeTr, 'CR-02-08: Transfer does not create sales bills');

    await api('/api/users.php?username=CR02BILLONLY', { method: 'DELETE', token: closureAdminTok });
  }

  // 24. v1.21.3: Confirmed legacy GST mapping ('T1' -> 'TAX-5', 'T4' -> 'TAX-18') & uncertain-slab preservation in real MariaDB
  {
    const legacyAdminTok = await login('QAADMIN', creds.admin);
    const seedLegacySqls = [
      "INSERT INTO products (id, code, name, tamil_name, category, unit, box_size, purchase_price, mrp, rate, wholesale_rate, branch_rate, extra_rates_json, current_stock, low_stock_threshold, central_stock, shop_stocks_json, barcode, tax_slab_id, last_sold_days_ago) VALUES ('prod-leg-t1', '9191', 'LEGACY-T1-MANJAL', 'மஞ்சள்', 'Spices & Masala', 'Nos', 1.00, 30.00, 50.00, 45.00, 42.00, 44.00, '{\"extraRates\":[],\"variants\":[{\"id\":\"var-leg-t1\",\"code\":\"9191-S1\",\"label\":\"T1 Sub\",\"unit\":\"Nos\",\"factorToBase\":1,\"mrp\":50,\"rate\":45,\"wholesaleRate\":42,\"branchRate\":44,\"taxSlabId\":\"T1\"}]}', 20.000, 5.000, 10.000, '{\"shop-1\":20}', '890919100001', 'T1', 0)",
      "INSERT INTO products (id, code, name, tamil_name, category, unit, box_size, purchase_price, mrp, rate, wholesale_rate, branch_rate, extra_rates_json, current_stock, low_stock_threshold, central_stock, shop_stocks_json, barcode, tax_slab_id, last_sold_days_ago) VALUES ('prod-leg-t4', '9192', 'LEGACY-T4-CLINIC', 'கிளினிக்', 'Personal Care', 'Nos', 1.00, 34.00, 47.00, 44.00, 42.00, 40.00, '{\"extraRates\":[],\"variants\":[{\"id\":\"var-leg-t4\",\"code\":\"9192-S1\",\"label\":\"T4 Sub\",\"unit\":\"Nos\",\"factorToBase\":1,\"mrp\":47,\"rate\":44,\"wholesaleRate\":42,\"branchRate\":40,\"taxSlabId\":\"T4\"}]}', 20.000, 5.000, 10.000, '{\"shop-1\":20}', '890919200001', 'T4', 0)",
      "INSERT INTO products (id, code, name, tamil_name, category, unit, box_size, purchase_price, mrp, rate, wholesale_rate, branch_rate, extra_rates_json, current_stock, low_stock_threshold, central_stock, shop_stocks_json, barcode, tax_slab_id, last_sold_days_ago) VALUES ('prod-leg-empty', '9193', 'UNCERTAIN-EMPTY-613', 'டெஸ்ட்', 'Spices & Masala', 'Nos', 1.00, 20.00, 33.00, 33.00, 30.00, 31.00, '{\"extraRates\":[],\"variants\":[{\"id\":\"var-leg-empty\",\"code\":\"9193-S1\",\"label\":\"Empty Sub\",\"unit\":\"Nos\",\"factorToBase\":1,\"mrp\":33,\"rate\":33,\"wholesaleRate\":30,\"branchRate\":31,\"taxSlabId\":\"\"}]}', 20.000, 5.000, 10.000, '{\"shop-1\":20}', '890919300001', '', 0)",
      "INSERT IGNORE INTO shop_stock_balances (shop_id, product_id, qty) VALUES ('shop-1', 'prod-leg-t1', 20.000), ('shop-1', 'prod-leg-t4', 20.000), ('shop-1', 'prod-leg-empty', 20.000)"
    ];
    const b64Sqls = Buffer.from(JSON.stringify(seedLegacySqls), 'utf8').toString('base64');
    execFileSync(
      'php',
      ['-r', `require __DIR__ . '/api/db.php'; $pdo = get_pdo(); foreach (json_decode(base64_decode('${b64Sqls}'), true) as $q) { $pdo->exec($q); }`],
      { cwd: ROOT, stdio: 'pipe' }
    );

    // Hit store.php which invokes ensure_all_runtime_tables -> ensure_legacy_gst_slab_mappings
    const migratedStoreRes = await api('/api/store.php', { token: legacyAdminTok });
    assert.equal(migratedStoreRes.status, 200);
    const prodsAfterMig = migratedStoreRes.json.store.products || [];
    const t1ProdAfter = prodsAfterMig.find(p => p.id === 'prod-leg-t1');
    const t4ProdAfter = prodsAfterMig.find(p => p.id === 'prod-leg-t4');
    const emptyProdAfter = prodsAfterMig.find(p => p.id === 'prod-leg-empty');
    assert.equal(t1ProdAfter?.taxSlabId, 'TAX-5', 'v1.21.3: T1 product migrated to TAX-5');
    assert.equal(t1ProdAfter?.variants?.[0]?.taxSlabId, 'TAX-5', 'v1.21.3: T1 Sub-Master migrated to TAX-5');
    assert.equal(t4ProdAfter?.taxSlabId, 'TAX-18', 'v1.21.3: T4 product migrated to TAX-18');
    assert.equal(t4ProdAfter?.variants?.[0]?.taxSlabId, 'TAX-18', 'v1.21.3: T4 Sub-Master migrated to TAX-18');
    assert.equal(emptyProdAfter?.taxSlabId || '', '', 'v1.21.3: Empty uncertain slab must NOT be guessed');
    assert.equal(emptyProdAfter?.variants?.[0]?.taxSlabId || '', '', 'v1.21.3: Empty Sub-Master slab must NOT be guessed');

    // Verify GST billing now succeeds cleanly for migrated T1 (TAX-5) & T4 (TAX-18) and still blocks uncertain empty slab
    const sh1TokMig = await login('QASHOP1', creds.shop1);
    const billMigOk = await api('/api/pos_bill.php', {
      method: 'POST',
      token: sh1TokMig,
      body: {
        id: 'bill-mig-v1213-1',
        billNo: 'SH1-MIG-1',
        operationId: 'op-bill-mig-v1213-1',
        shopId: 'shop-1',
        shopName: 'QA Store 1',
        date: '2026-12-30',
        time: '11:00 AM',
        customerCode: 'F1',
        customerName: 'Cash',
        cashier: 'QASHOP1',
        paymentMode: 'CASH',
        isGstEnabled: true,
        grossAmount: 89,
        discountAmount: 0,
        netAmount: 89,
        paidAmount: 89,
        pendingAmount: 0,
        items: [
          {
            productId: 'prod-leg-t1__var-leg-t1',
            baseProductId: 'prod-leg-t1',
            variantId: 'var-leg-t1',
            code: '9191-S1',
            name: 'T1 Sub',
            qty: 1,
            unit: 'Nos',
            factorToBase: 1,
            baseQtyDeducted: 1,
            rate: 45,
            total: 45,
            taxSlabId: 'TAX-5'
          },
          {
            productId: 'prod-leg-t4__var-leg-t4',
            baseProductId: 'prod-leg-t4',
            variantId: 'var-leg-t4',
            code: '9192-S1',
            name: 'T4 Sub',
            qty: 1,
            unit: 'Nos',
            factorToBase: 1,
            baseQtyDeducted: 1,
            rate: 44,
            total: 44,
            taxSlabId: 'TAX-18'
          }
        ]
      }
    });
    assert.ok(billMigOk.status === 200 || billMigOk.status === 201, 'Migrated T1 (TAX-5) and T4 (TAX-18) Sub-Masters must bill cleanly under GST');
    const billUncertainRej = await api('/api/pos_bill.php', {
      method: 'POST',
      token: sh1TokMig,
      body: {
        id: 'bill-mig-v1213-uncert',
        billNo: 'SH1-MIG-2',
        operationId: 'op-bill-mig-v1213-2',
        shopId: 'shop-1',
        shopName: 'QA Store 1',
        date: '2026-12-30',
        time: '11:01 AM',
        customerCode: 'F1',
        customerName: 'Cash',
        cashier: 'QASHOP1',
        paymentMode: 'CASH',
        isGstEnabled: true,
        grossAmount: 33,
        discountAmount: 0,
        netAmount: 33,
        paidAmount: 33,
        pendingAmount: 0,
        items: [
          {
            productId: 'prod-leg-empty__var-leg-empty',
            baseProductId: 'prod-leg-empty',
            variantId: 'var-leg-empty',
            code: '9193-S1',
            name: 'Empty Sub',
            qty: 1,
            unit: 'Nos',
            factorToBase: 1,
            baseQtyDeducted: 1,
            rate: 33,
            total: 33
          }
        ]
      }
    });
    assert.equal(billUncertainRej.status, 422, 'Unassigned uncertain product must remain blocked from GST billing until configured');
  }

  // Refresh snapshot after v1.21.3 section
  dbSnap = runSeeder('inspect');
  assert.ok(
    dbSnap.admin_audit_logs.some(a => a.action_type === 'LEGACY_GST_SLAB_MAPPED' && a.entity_id === 'prod-leg-t1'),
    'v1.21.3: Legacy T1 migration must record LEGACY_GST_SLAB_MAPPED audit log'
  );
  assert.ok(
    dbSnap.admin_audit_logs.some(a => a.action_type === 'LEGACY_GST_SLAB_MAPPED' && a.entity_id === 'prod-leg-t4'),
    'v1.21.3: Legacy T4 migration must record LEGACY_GST_SLAB_MAPPED audit log'
  );

  // =========================================================================
  // CR-03: Universal UOM (Bag=10Kg / Can=5L), AUD-01 Bill Movement Ref,
  //        Rent/EB/Salary Accounting, Staff Allocations & Shop Manager RBAC
  // =========================================================================
  {
    const adminToken = await login('QAADMIN', creds.admin);
    const shop1Token = await login('QASHOP1', creds.shop1);
    const canCreate = await api('/api/delta.php?action=upsert_product', {
    method: 'POST',
    token: adminToken,
    body: {
      operationId: 'op-cr03-can-create',
      product: {
        id: 'prod-cr03-can',
        code: '9701',
        name: 'CR03 GROUNDNUT OIL CAN',
        category: 'Groceries',
        unit: 'Can',
        baseUnitId: 'U-10',
        boxSize: 5,
        packContentQty: 5,
        packContentUnit: 'L',
        packContentUnitId: 'U-03',
        uomConfigStatus: 'resolved',
        purchasePrice: 700,
        mrp: 950,
        rate: 900,
        wholesaleRate: 880,
        branchRate: 860,
        centralStock: 10,
        shopStocks: { 'shop-1': 5 },
        barcode: '890970100001',
        taxSlabId: 'TAX-5',
        variants: [
          {
            id: 'var-cr03-can-500ml',
            code: '9701-S1',
            label: '500 ml Oil',
            unit: 'ml',
            factorToBase: 0.1,
            mrp: 100,
            rate: 95,
            wholesaleRate: 92,
            branchRate: 90,
            taxSlabId: 'TAX-5'
          }
        ]
      }
    }
  });
  assert.equal(canCreate.status, 200, `CR-03 Can product creation failed: ${JSON.stringify(canCreate.json)}`);

  // Sell 500 ml from 1 Can = 5 L -> deducts 0.100 Can (5.000 -> 4.900) with cost preserved (700 * 0.1 = 70)
  const canBill = await api('/api/pos_bill.php', {
    method: 'POST',
    token: shop1Token,
    body: {
      id: 'bill-cr03-can-e2e',
      billNo: 'SH1-CR03-E2E',
      operationId: 'op-cr03-bill-can',
      shopId: 'shop-1',
      shopName: 'QA Store 1',
      date: '2026-12-30',
      time: '12:00 PM',
      customerCode: 'F1',
      customerName: 'Cash',
      cashier: 'QASHOP1',
      paymentMode: 'CASH',
      isGstEnabled: true,
      grossAmount: 95,
      discountAmount: 0,
      netAmount: 95,
      paidAmount: 95,
      pendingAmount: 0,
      items: [
        {
          productId: 'prod-cr03-can__var-cr03-can-500ml',
          baseProductId: 'prod-cr03-can',
          variantId: 'var-cr03-can-500ml',
          code: '9701-S1',
          name: '500 ml Oil',
          qty: 1,
          unit: 'ml',
          factorToBase: 0.1,
          baseQtyDeducted: 0.1,
          rate: 95,
          total: 95
        }
      ]
    }
  });
  assert.equal(canBill.status, 201, `CR-03 Can 500ml POS billing failed: ${JSON.stringify(canBill.json)}`);

  dbSnap = runSeeder('inspect');
  assert.equal(Number(dbSnap.shop_stock_balances['shop-1:prod-cr03-can']), 4.9, 'CR-03: 5 Can - 500 ml = 4.900 Can');
  const audMove = dbSnap.stock_movements.find(m => m.product_id === 'prod-cr03-can' && m.movement_type === 'SALE');
  assert.ok(audMove && audMove.reference_id === 'SH1-CR03-E2E' && audMove.note === 'Bill SH1-CR03-E2E', 'AUD-01: Stock movement must record Bill SH1-CR03-E2E');

  // Create Shop Manager user on shop-1 and verify branch + cost + rent RBAC
  const mgrPass = 'Cr03Mgr!2026';
  const createMgr = await api('/api/users.php', {
    method: 'POST',
    token: adminToken,
    body: { username: 'QAMGR1', password: mgrPass, level: 'User', shopId: 'shop-1' }
  });
  assert.ok(createMgr.status === 200 || createMgr.status === 201, `CR-03: Create QAMGR1 user (got ${createMgr.status})`);
  const mgrPermsRes = await api('/api/users.php?action=save_permissions', {
    method: 'POST',
    token: adminToken,
    body: {
      username: 'QAMGR1',
      permissions: {
        salesInformation: true,
        addCustomer: true,
        receiptInformation: true,
        viewShopStaff: true,
        manageShopShifts: true,
        viewShopSalary: true,
        manageShopExpenses: true,
        viewShopRent: true,
        viewShopProfit: true
      }
    }
  });
  assert.equal(mgrPermsRes.status, 200, 'CR-03: Grant 6 Shop Manager permissions to QAMGR1');
  const mgrToken = await login('QAMGR1', mgrPass);

  // Cashier vs Shop Manager cannot approve Shop Rent
  const mgrRentDenied = await api('/api/delta.php?action=pay_shop_rent', {
    method: 'POST',
    token: mgrToken,
    body: {
      operationId: 'op-cr03-mgr-rent-deny',
      payment: { id: 'rent-deny', shopId: 'shop-1', billingMonth: '2026-12', paidAmount: 18000 }
    }
  });
  assert.equal(mgrRentDenied.status, 403, 'CR-03: Shop Manager must be blocked (403) from HQ Admin pay_shop_rent');

  // HQ Admin configures and approves monthly Shop Rent (with duplicate-month guard)
  const rentCfg = await api('/api/delta.php?action=upsert_shop_rent_config', {
    method: 'POST',
    token: adminToken,
    body: {
      operationId: 'op-cr03-rent-cfg',
      config: { id: 'rent-cfg-shop-1', shopId: 'shop-1', landlordName: 'Haji A. Rahman', monthlyRent: 18000, dueDay: 5, status: 'Active' }
    }
  });
  assert.equal(rentCfg.status, 200, 'CR-03: HQ Admin saves shop rent config');

  const rentPay = await api('/api/delta.php?action=pay_shop_rent', {
    method: 'POST',
    token: adminToken,
    body: {
      operationId: 'op-cr03-rent-pay-1',
      payment: {
        id: 'rent-sh1-202612',
        shopId: 'shop-1',
        rentConfigId: 'rent-cfg-shop-1',
        billingMonth: '2026-12',
        dueDate: '2026-12-05',
        dueAmount: 18000,
        paidAmount: 18000,
        paidDate: '2026-12-05',
        paymentMethod: 'BANK'
      },
      expense: { id: 'exp-cr03-rent-1', title: 'Shop Rent — SH1 (2026-12)' }
    }
  });
  assert.equal(rentPay.status, 200, 'CR-03: HQ Admin posts single Shop Rent payment + expense');

  const rentDup = await api('/api/delta.php?action=pay_shop_rent', {
    method: 'POST',
    token: adminToken,
    body: {
      operationId: 'op-cr03-rent-pay-dup',
      payment: { id: 'rent-sh1-dup', shopId: 'shop-1', billingMonth: '2026-12', paidAmount: 18000 }
    }
  });
  assert.equal(rentDup.status, 422, 'CR-03: Duplicate monthly rent for same shop+month must reject with 422');

  // Shop Manager configures custom EB Slab Tariff & calculates + pays EB bill for shop-1 (blocked on shop-2)
  const ebCfgOther = await api('/api/delta.php?action=upsert_eb_config', {
    method: 'POST',
    token: mgrToken,
    body: {
      operationId: 'op-cr03-eb-sh2-deny',
      config: { shopId: 'shop-2', tariffName: 'Tamper SH2', tariffType: 'Flat', flatRatePerUnit: 5 }
    }
  });
  assert.equal(ebCfgOther.status, 403, 'CR-03: Manager of shop-1 must be blocked from configuring EB for shop-2');

  const ebCfgOk = await api('/api/delta.php?action=upsert_eb_config', {
    method: 'POST',
    token: mgrToken,
    body: {
      operationId: 'op-cr03-eb-sh1-cfg',
      config: {
        id: 'eb-cfg-shop-1',
        shopId: 'shop-1',
        tariffName: 'Custom Commercial Slab',
        meterNumber: 'SC-1001',
        tariffType: 'Slab',
        flatRatePerUnit: 0,
        slabs: [
          { fromUnit: 0, toUnit: 100, ratePerUnit: 5 },
          { fromUnit: 100, toUnit: null, ratePerUnit: 8 }
        ],
        fixedMonthlyCharge: 100,
        dutyPercent: 0,
        additionalSurcharge: 0
      }
    }
  });
  assert.equal(ebCfgOk.status, 200, 'CR-03: Shop-1 Manager saves custom Slab EB tariff');

  const ebBillSave = await api('/api/delta.php?action=record_eb_bill', {
    method: 'POST',
    token: mgrToken,
    body: {
      operationId: 'op-cr03-eb-bill-1',
      ebBill: {
        id: 'eb-sh1-202612',
        shopId: 'shop-1',
        billingMonth: '2026-12',
        readingDate: '2026-12-30',
        previousReading: 1000,
        currentReading: 1250,
        paymentStatus: 'Pending'
      }
    }
  });
  assert.equal(ebBillSave.status, 200, 'CR-03: Shop-1 Manager records Pending EB bill (250 kWh)');

  const ebPayOk = await api('/api/delta.php?action=pay_eb_bill', {
    method: 'POST',
    token: mgrToken,
    body: {
      operationId: 'op-cr03-eb-pay-1',
      ebBill: { id: 'eb-sh1-202612', paidDate: '2026-12-30', paymentMethod: 'CASH' },
      expense: { id: 'exp-cr03-eb-1', title: 'EB Bill SH1 2026-12' }
    }
  });
  assert.equal(ebPayOk.status, 200, 'CR-03: Shop-1 Manager marks EB bill Paid -> 100*5 + 150*8 + 100 = Rs 1800');

  // Verify Manager vs Cashier store payload cost & CR-03 isolation
  const mgrStore = await api('/api/store.php', { token: mgrToken });
  assert.equal(mgrStore.status, 200);
  const sh1CanBill = (mgrStore.json.store.bills || []).find(b => b.id === 'bill-cr03-can-e2e');
  assert.ok(sh1CanBill && Number(sh1CanBill.costTotal) === 70, 'CR-03: Shop Manager with viewShopProfit sees own-shop COGS (70.00)');
  assert.ok((mgrStore.json.store.products || []).every(p => p.purchasePrice === undefined), 'CR-03: Shop Manager still never receives product purchasePrice');
  assert.ok((mgrStore.json.store.shopRentPayments || []).every(r => r.shopId === 'shop-1'), 'CR-03: Shop Manager sees only own-shop rent payments');

  const cashierStore = await api('/api/store.php', { token: shop1Token });
  const cashierCanBill = (cashierStore.json.store.bills || []).find(b => b.id === 'bill-cr03-can-e2e');
  assert.ok(cashierCanBill && cashierCanBill.costTotal === undefined, 'CR-03: Standard Cashier never sees costTotal even on own-shop bills');

  // Reverse the EB expense as HQ Admin -> reverts EB bill to Pending & marks expense Reversed
  const revEb = await api('/api/delta.php?action=reverse_expense', {
    method: 'POST',
    token: adminToken,
    body: { operationId: 'op-cr03-rev-eb', expenseId: 'exp-cr03-eb-1', reason: 'Wrong meter reading' }
  });
  assert.equal(revEb.status, 200, 'CR-03: HQ Admin reverses EB expense');

  // Staff allocation overlap check + Salary settlement deducting already-expensed advance
  const staffCreateRes = await api('/api/delta.php?action=upsert_staff', {
    method: 'POST',
    token: adminToken,
    body: {
      staff: { id: 'stf-cr03-1', empCode: 'EMP-901', deviceUserId: '901', name: 'CR03 Staff SH1', phone: '9000010101', shopId: 'shop-1', role: 'Cashier', shiftId: 'shf-1', payType: 'Monthly', basePay: 15000, status: 'Active', joinedDate: '2026-12-01' }
    }
  });
  assert.equal(staffCreateRes.status, 200, 'CR-03: Seed staff stf-cr03-1 via upsert_staff');

  const advCreateRes = await api('/api/delta.php?action=staff_advance', {
    method: 'POST',
    token: adminToken,
    body: {
      advance: { id: 'adv-cr03-1', date: '2026-12-15', staffId: 'stf-cr03-1', staffName: 'CR03 Staff SH1', shopId: 'shop-1', amount: 3000, method: 'CASH', note: 'Advance', expenseId: 'exp-adv-cr03-1', expensePosted: true },
      expense: { id: 'exp-adv-cr03-1', date: '2026-12-15', title: 'Staff Advance — CR03 Staff SH1', category: 'Staff Salary Advance', shopId: 'shop-1', amount: 3000 }
    }
  });
  assert.equal(advCreateRes.status, 200, 'CR-03: Record staff advance + expense via staff_advance');

  const allocOk = await api('/api/delta.php?action=upsert_staff_allocation', {
    method: 'POST',
    token: mgrToken,
    body: {
      operationId: 'op-cr03-alloc-1',
      allocation: { id: 'salloc-1', staffId: 'stf-cr03-1', staffName: 'CR03 Staff SH1', shopId: 'shop-1', shiftId: 'shf-1', shiftName: '1st Shift', allocationType: 'Permanent', effectiveFrom: '2026-12-01', status: 'Active' }
    }
  });
  assert.equal(allocOk.status, 200, 'CR-03: Shop-1 Manager schedules active allocation for own shop staff');

  const allocOverlap = await api('/api/delta.php?action=upsert_staff_allocation', {
    method: 'POST',
    token: mgrToken,
    body: {
      operationId: 'op-cr03-alloc-overlap',
      allocation: { id: 'salloc-2', staffId: 'stf-cr03-1', shopId: 'shop-1', shiftId: 'shf-2', allocationType: 'Temporary', effectiveFrom: '2026-12-10', effectiveTo: '2026-12-20', status: 'Active' }
    }
  });
  assert.equal(allocOverlap.status, 422, 'CR-03: Overlapping active staff allocation must be rejected with 422');

  const salSettle = await api('/api/delta.php?action=settle_staff_salary', {
    method: 'POST',
    token: adminToken,
    body: {
      operationId: 'op-cr03-sal-1',
      settlement: {
        id: 'sal-cr03-1',
        staffId: 'stf-cr03-1',
        staffName: 'CR03 Staff SH1',
        shopId: 'shop-1',
        billingMonth: '2026-12',
        grossEarned: 15000,
        paymentMethod: 'BANK',
        paidDate: '2026-12-31'
      },
      expense: { id: 'exp-cr03-sal-1', title: 'Salary Settlement — CR03 Staff SH1 (2026-12)' }
    }
  });
  assert.equal(salSettle.status, 200, 'CR-03: HQ Admin settles monthly salary');
  assert.equal(Number(salSettle.json.expensePostedAmount), 12000, 'CR-03: Salary settlement must deduct already-expensed 3000 advance (post 12000 incremental)');
  }

  // =========================================================================
  // 19. CR-04 (v1.22.0) VIMBAR P0 ZERO-STOCK, OPENING RECOVERY & LIFECYCLE
  // =========================================================================
  {
    const adminToken = await login('QAADMIN', creds.admin);
    const shop1Token = await login('QASHOP1', creds.shop1);

    // 19a. Zero-stock Vimbar created with 0 stock, then recovered via recordOpeningStock ONLY while untouched
    assert.equal((await api('/api/delta.php?action=upsert_product', {
      method: 'POST',
      token: adminToken,
      body: {
        operationId: 'op-cr04-vim-open-init',
        product: {
          id: 'prod-cr04-vimbar-open',
          code: '6181',
          name: 'VIM BAR OPEN TEST',
          tamilName: 'விம் பார்',
          category: 'Personal Care',
          unit: 'Pcs',
          baseUnitId: 'U-05',
          boxSize: 60,
          packContentQty: 60,
          packContentUnit: 'Pcs',
          packContentUnitId: 'U-05',
          uomConfigStatus: 'resolved',
          purchasePrice: 16.6667,
          mrp: 30,
          rate: 20,
          wholesaleRate: 18,
          branchRate: 19,
          centralStock: 0,
          shopStocks: {},
          lowStockThreshold: 10,
          barcode: '890618100001',
          taxSlabId: 'TAX-0',
          variants: [
            { id: 'v-6181-box', code: '6181-S1', label: 'VIM BAR Box', unit: 'Box', factorToBase: 60, mrp: 1150, rate: 1150, wholesaleRate: 1120, branchRate: 1130, taxSlabId: 'TAX-0' },
            { id: 'v-6181-pcs', code: '6181-S2', label: 'VIM BAR PCS', unit: 'Pcs', factorToBase: 1, mrp: 30, rate: 20, wholesaleRate: 18, branchRate: 19, taxSlabId: 'TAX-0' }
          ]
        }
      }
    })).status, 200, 'CR-04: Create zero-stock Vimbar opening test product');

    const openRecover = await api('/api/delta.php?action=upsert_product', {
      method: 'POST',
      token: adminToken,
      body: {
        operationId: 'op-cr04-vim-open-recover',
        recordOpeningStock: true,
        product: {
          id: 'prod-cr04-vimbar-open',
          code: '6181',
          name: 'VIM BAR OPEN TEST',
          tamilName: 'விம் பார்',
          category: 'Personal Care',
          unit: 'Pcs',
          baseUnitId: 'U-05',
          boxSize: 60,
          packContentQty: 60,
          packContentUnit: 'Pcs',
          packContentUnitId: 'U-05',
          uomConfigStatus: 'resolved',
          purchasePrice: 16.6667,
          mrp: 30,
          rate: 20,
          wholesaleRate: 18,
          branchRate: 19,
          centralStock: 300,
          shopStocks: {},
          lowStockThreshold: 10,
          barcode: '890618100001',
          taxSlabId: 'TAX-0',
          variants: [
            { id: 'v-6181-box', code: '6181-S1', label: 'VIM BAR Box', unit: 'Box', factorToBase: 60, mrp: 1150, rate: 1150, wholesaleRate: 1120, branchRate: 1130, taxSlabId: 'TAX-0' },
            { id: 'v-6181-pcs', code: '6181-S2', label: 'VIM BAR PCS', unit: 'Pcs', factorToBase: 1, mrp: 30, rate: 20, wholesaleRate: 18, branchRate: 19, taxSlabId: 'TAX-0' }
          ]
        }
      }
    });
    assert.equal(openRecover.status, 200, `CR-04: Untouched zero-stock initial opening recovery must succeed (got ${JSON.stringify(openRecover.json)})`);

    dbSnap = runSeeder('inspect');
    assert.equal(Number(dbSnap.products['prod-cr04-vimbar-open'].central_stock), 300, 'CR-04: Opening stock recovery sets HQ stock to 300 Pcs');
    assert.ok(dbSnap.stock_movements.some(m => m.product_id === 'prod-cr04-vimbar-open' && m.movement_type === 'OPENING_STOCK'), 'CR-04: OPENING_STOCK movement persisted');
    assert.ok(dbSnap.admin_audit_logs.some(a => a.entity_id === 'prod-cr04-vimbar-open' && a.action_type === 'OPENING_STOCK'), 'CR-04: OPENING_STOCK audit log persisted');

    // Second recordOpeningStock attempt on same product MUST reject 422 because stock & movement history now exist
    const openRecoverAgain = await api('/api/delta.php?action=upsert_product', {
      method: 'POST',
      token: adminToken,
      body: {
        operationId: 'op-cr04-vim-open-dup',
        recordOpeningStock: true,
        product: {
          id: 'prod-cr04-vimbar-open',
          code: '6181',
          name: 'VIM BAR OPEN TEST',
          unit: 'Pcs',
          boxSize: 60,
          purchasePrice: 16.6667,
          mrp: 30,
          rate: 20,
          wholesaleRate: 18,
          branchRate: 19,
          centralStock: 600,
          shopStocks: {},
          lowStockThreshold: 10,
          taxSlabId: 'TAX-0',
          variants: []
        }
      }
    });
    assert.equal(openRecoverAgain.status, 422, 'CR-04: Repeat recordOpeningStock after stock/history exists must reject 422');

    // 19b. Full Vimbar lifecycle: New Product (0 stock) -> 5 Box Purchase Inward (300 Pcs) -> Allocate 1 Box (60 Pcs) -> POS Sale (10 Pcs)
    assert.equal((await api('/api/delta.php?action=upsert_product', {
      method: 'POST',
      token: adminToken,
      body: {
        operationId: 'op-cr04-vim-init',
        product: {
          id: 'prod-cr04-vimbar',
          code: '6182',
          name: 'VIM BAR',
          tamilName: 'விம் பார்',
          category: 'Personal Care',
          unit: 'Pcs',
          baseUnitId: 'U-05',
          boxSize: 60,
          packContentQty: 60,
          packContentUnit: 'Pcs',
          packContentUnitId: 'U-05',
          uomConfigStatus: 'resolved',
          purchasePrice: 16.6667,
          mrp: 30,
          rate: 20,
          wholesaleRate: 18,
          branchRate: 19,
          centralStock: 0,
          shopStocks: {},
          lowStockThreshold: 10,
          barcode: '890618200001',
          taxSlabId: 'TAX-0',
          variants: [
            { id: 'v-6182-box', code: '6182-S1', label: 'VIM BAR Box', unit: 'Box', factorToBase: 60, mrp: 1150, rate: 1150, wholesaleRate: 1120, branchRate: 1130, taxSlabId: 'TAX-0' },
            { id: 'v-6182-pcs', code: '6182-S2', label: 'VIM BAR PCS', unit: 'Pcs', factorToBase: 1, mrp: 30, rate: 20, wholesaleRate: 18, branchRate: 19, taxSlabId: 'TAX-0' }
          ]
        }
      }
    })).status, 200, 'CR-04: Create Vimbar product for purchase lifecycle');

    const vimPur = await api('/api/delta.php?action=purchase_inward', {
      method: 'POST',
      token: adminToken,
      body: {
        operationId: 'op-cr04-vim-pur',
        purchase: {
          id: 'pur-cr04-vim',
          invoiceNo: 'PINV-CR04-VIM',
          date: '2026-12-30',
          vendorId: 'ven-cr01',
          productId: 'prod-cr04-vimbar',
          packType: 'Box',
          selectedUnit: 'Box',
          packCount: 5,
          costPerSelectedUnit: 1000,
          paidAmount: 5000,
          paymentMode: 'CASH',
          targetLocation: 'Central',
          lotNo: 'LOT-VIM-60',
          sourceScreen: 'Masters'
        }
      }
    });
    assert.equal(vimPur.status, 200, `CR-04: Vimbar 5 Box purchase inward failed: ${JSON.stringify(vimPur.json)}`);
    assert.equal(Number(vimPur.json.productBalance.centralStock), 300, 'CR-04: 5 Box * 60 = 300 Pcs in HQ');

    assert.equal((await api('/api/delta.php?action=allocate_stock', {
      method: 'POST',
      token: adminToken,
      body: { productId: 'prod-cr04-vimbar', allocations: [{ id: 'alloc-vim-1', toShopId: 'shop-1', qty: 60 }] }
    })).status, 200, 'CR-04: Allocate 60 Pcs (1 Box) to shop-1');

    const vimSale = await api('/api/pos_bill.php', {
      method: 'POST',
      token: shop1Token,
      body: {
        id: 'bill-cr04-vim-e2e',
        billNo: 'SH1-CR04-VIM',
        operationId: 'op-cr04-vim-bill',
        shopId: 'shop-1',
        shopName: 'QA Store 1',
        date: '2026-12-30',
        time: '12:30 PM',
        customerCode: 'F1',
        customerName: 'Cash',
        cashier: 'QASHOP1',
        paymentMode: 'CASH',
        isGstEnabled: true,
        grossAmount: 200,
        discountAmount: 0,
        netAmount: 200,
        paidAmount: 200,
        pendingAmount: 0,
        items: [
          {
            productId: 'prod-cr04-vimbar__v-6182-pcs',
            baseProductId: 'prod-cr04-vimbar',
            variantId: 'v-6182-pcs',
            code: '6182-S2',
            name: 'VIM BAR PCS',
            qty: 10,
            unit: 'Pcs',
            factorToBase: 1,
            baseQtyDeducted: 10,
            rate: 20,
            total: 200
          }
        ]
      }
    });
    assert.equal(vimSale.status, 201, `CR-04: Vimbar 10 Pcs POS billing failed: ${JSON.stringify(vimSale.json)}`);

    const vimStore = await api('/api/store.php', { token: adminToken });
    const reloadedVim = vimStore.json.store.products.find(p => p.id === 'prod-cr04-vimbar');
    assert.ok(reloadedVim, 'CR-04: Vimbar product must hydrate from GET /api/store.php');
    assert.equal(reloadedVim.centralStock, 240, 'CR-04: Vimbar HQ stock after allocation = 240 Pcs');
    assert.equal(reloadedVim.shopStocks['shop-1'], 50, 'CR-04: Vimbar shop-1 stock after 10 Pcs sale = 50 Pcs');

    // =========================================================================
    // 20. CR-04 FIVE-SHOP (SH1–SH5) SERVER SCOPING & CROSS-SHOP ISOLATION
    // =========================================================================
    for (const s of [
      { id: 'shop-4', code: 'SH4', name: 'QA Store 4', location: 'Branch 4', cashierUsername: 'QASHOP4', status: 'Active' },
      { id: 'shop-5', code: 'SH5', name: 'QA Store 5', location: 'Branch 5', cashierUsername: 'QASHOP5', status: 'Active' }
    ]) {
      assert.equal((await api('/api/delta.php?action=upsert_shop', {
        method: 'POST',
        token: adminToken,
        body: { shop: s }
      })).status, 200, `CR-04: Seed ${s.id} via upsert_shop`);
    }

    const sh4Pass = 'Cr04Shop4!2026';
    const sh5Pass = 'Cr04Shop5!2026';
    for (const u of [
      { username: 'QASHOP4', password: sh4Pass, shopId: 'shop-4' },
      { username: 'QASHOP5', password: sh5Pass, shopId: 'shop-5' }
    ]) {
      const cu = await api('/api/users.php', {
        method: 'POST',
        token: adminToken,
        body: { username: u.username, password: u.password, level: 'User', shopId: u.shopId }
      });
      assert.ok(cu.status === 200 || cu.status === 201, `CR-04: Create ${u.username} assigned to ${u.shopId}`);
      const permRes = await api('/api/users.php?action=save_permissions', {
        method: 'POST',
        token: adminToken,
        body: {
          username: u.username,
          permissions: { salesInformation: true, addCustomer: true, receiptInformation: true }
        }
      });
      assert.equal(permRes.status, 200, `CR-04: Grant POS permissions to ${u.username}`);
    }

    // Allocate distinct Vimbar stock to SH4 (30 Pcs) and SH5 (45 Pcs): HQ 240 -> 165
    assert.equal((await api('/api/delta.php?action=allocate_stock', {
      method: 'POST',
      token: adminToken,
      body: {
        productId: 'prod-cr04-vimbar',
        allocations: [
          { id: 'alloc-vim-sh4', toShopId: 'shop-4', qty: 30 },
          { id: 'alloc-vim-sh5', toShopId: 'shop-5', qty: 45 }
        ]
      }
    })).status, 200, 'CR-04: Allocate Vimbar independently to shop-4 (30) and shop-5 (45)');

    const shop4Token = await login('QASHOP4', sh4Pass);
    const shop5Token = await login('QASHOP5', sh5Pass);

    // Server-scoped GET /api/store.php must isolate SH4 vs SH5 shopStocks and hide HQ purchasePrice
    const sh4StoreRes = await api('/api/store.php', { token: shop4Token });
    const sh5StoreRes = await api('/api/store.php', { token: shop5Token });
    const sh4Vim = sh4StoreRes.json.store.products.find(p => p.id === 'prod-cr04-vimbar');
    const sh5Vim = sh5StoreRes.json.store.products.find(p => p.id === 'prod-cr04-vimbar');
    assert.equal(sh4Vim.shopStocks['shop-4'], 30, 'CR-04: QASHOP4 sees own shop-4 stock (30)');
    assert.equal(sh4Vim.shopStocks['shop-5'], undefined, 'CR-04: QASHOP4 must NOT see shop-5 stock');
    assert.equal(sh4Vim.shopStocks['shop-1'], undefined, 'CR-04: QASHOP4 must NOT see shop-1 stock');
    assert.equal(sh4Vim.purchasePrice, undefined, 'CR-04: QASHOP4 must never receive HQ purchasePrice');
    assert.equal(sh5Vim.shopStocks['shop-5'], 45, 'CR-04: QASHOP5 sees own shop-5 stock (45)');
    assert.equal(sh5Vim.shopStocks['shop-4'], undefined, 'CR-04: QASHOP5 must NOT see shop-4 stock');

    // Cross-shop POS bill attempt (QASHOP4 trying to bill shop-5) MUST reject 403
    const crossShopBill = await api('/api/pos_bill.php', {
      method: 'POST',
      token: shop4Token,
      body: {
        id: 'bill-cr04-cross-deny',
        billNo: 'SH5-CROSS-BAD',
        operationId: 'op-cr04-cross-deny',
        shopId: 'shop-5',
        shopName: 'QA Store 5',
        date: '2026-12-30',
        time: '12:40 PM',
        customerCode: 'F1',
        customerName: 'Cash',
        cashier: 'QASHOP4',
        paymentMode: 'CASH',
        isGstEnabled: true,
        grossAmount: 20,
        discountAmount: 0,
        netAmount: 20,
        paidAmount: 20,
        pendingAmount: 0,
        items: [
          {
            productId: 'prod-cr04-vimbar__v-6182-pcs',
            baseProductId: 'prod-cr04-vimbar',
            variantId: 'v-6182-pcs',
            code: '6182-S2',
            name: 'VIM BAR PCS',
            qty: 1,
            unit: 'Pcs',
            factorToBase: 1,
            baseQtyDeducted: 1,
            rate: 20,
            total: 20
          }
        ]
      }
    });
    assert.equal(crossShopBill.status, 403, 'CR-04: QASHOP4 billing against shop-5 must reject 403');

    // Valid QASHOP4 bill (5 Pcs) deducts ONLY shop-4 (30 -> 25), leaving shop-5 (45) and HQ (165) intact
    const sh4Sale = await api('/api/pos_bill.php', {
      method: 'POST',
      token: shop4Token,
      body: {
        id: 'bill-cr04-sh4-1',
        billNo: 'SH4-CR04-1',
        operationId: 'op-cr04-sh4-1',
        shopId: 'shop-4',
        shopName: 'QA Store 4',
        date: '2026-12-30',
        time: '12:45 PM',
        customerCode: 'F1',
        customerName: 'Cash',
        cashier: 'QASHOP4',
        paymentMode: 'CASH',
        isGstEnabled: true,
        grossAmount: 100,
        discountAmount: 0,
        netAmount: 100,
        paidAmount: 100,
        pendingAmount: 0,
        items: [
          {
            productId: 'prod-cr04-vimbar__v-6182-pcs',
            baseProductId: 'prod-cr04-vimbar',
            variantId: 'v-6182-pcs',
            code: '6182-S2',
            name: 'VIM BAR PCS',
            qty: 5,
            unit: 'Pcs',
            factorToBase: 1,
            baseQtyDeducted: 5,
            rate: 20,
            total: 100
          }
        ]
      }
    });
    assert.equal(sh4Sale.status, 201, `CR-04: QASHOP4 valid bill must succeed (got ${JSON.stringify(sh4Sale.json)})`);

    const finalAdminVim = (await api('/api/store.php', { token: adminToken })).json.store.products.find(p => p.id === 'prod-cr04-vimbar');
    assert.equal(finalAdminVim.centralStock, 165, 'CR-04: HQ stock after SH4+SH5 allocations = 165 Pcs');
    assert.equal(finalAdminVim.shopStocks['shop-1'], 50, 'CR-04: shop-1 unchanged (50 Pcs)');
    assert.equal(finalAdminVim.shopStocks['shop-4'], 25, 'CR-04: shop-4 deducted 30 -> 25 Pcs');
    assert.equal(finalAdminVim.shopStocks['shop-5'], 45, 'CR-04: shop-5 isolated (45 Pcs)');
  }

  console.log(JSON.stringify({
    ok: true,
    engine: 'REAL_PHP_8_3_AND_MARIADB_12_3_INNODB',
    ledger,
    concurrentInnoDbRace: raceStatuses,
    movementsInMysql: dbSnap.stock_movements.length,
    auditLogsInMysql: dbSnap.admin_audit_logs.length,
    finalBalancesSample: {
      'qa-count-60:hq': dbSnap.products['qa-count-60'].central_stock,
      'qa-count-60:sh1': dbSnap.shop_stock_balances['shop-1:qa-count-60'],
      'qa-count-20:hq': dbSnap.products['qa-count-20'].central_stock,
      'qa-count-20:sh1': dbSnap.shop_stock_balances['shop-1:qa-count-20'],
      'qa-count-20:sh2': dbSnap.shop_stock_balances['shop-2:qa-count-20'],
      'qa-legacy-box:hq': dbSnap.products['qa-legacy-box'].central_stock,
      'qa-manjal-kombu:sh1': dbSnap.shop_stock_balances['shop-1:qa-manjal-kombu'],
      'qa-price-floor:sh1': dbSnap.shop_stock_balances['shop-1:qa-price-floor']
    }
  }, null, 2));
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
