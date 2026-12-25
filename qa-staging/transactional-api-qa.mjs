/**
 * Full Staging Transactional, Audit, Security & Concurrency Verification (§9 & §10)
 * Exercises real HTTP APIs against http://127.0.0.1:4173 (isolated qa-staging/server.mjs).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const BASE = process.env.QA_BASE_URL || 'http://127.0.0.1:4173';
const CREDS_PATH = path.resolve(import.meta.dirname, '.qa-runtime.json');

function readCreds() {
  return JSON.parse(fs.readFileSync(CREDS_PATH, 'utf8'));
}

async function api(urlPath, { method = 'GET', token = null, body = null } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${BASE}${urlPath}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined
  });
  const json = await res.json();
  return { status: res.status, json };
}

async function login(username, password) {
  const r = await api('/api/auth.php?action=login', {
    method: 'POST',
    body: { username, password }
  });
  assert.equal(r.status, 200, `Login failed for ${username}`);
  return r.json.token;
}

async function main() {
  // 0. Reset clean staging DB
  const reset = await api('/api/qa_reset.php', { method: 'POST' });
  assert.equal(reset.status, 200);
  const creds = readCreds();

  const adminToken = await login('QAADMIN', creds.admin);
  const shop1Token = await login('QASHOP1', creds.shop1);
  const staffToken = await login('QASTAFF', creds.staff);

  const ledgerRows = [];
  const logLedger = (step, pId, hq, sh1, mvType) => ledgerRows.push({ step, pId, hq, sh1, mvType });

  // Verify initial QA-COUNT-60: HQ 600, SH1 0
  let st = (await api('/api/store.php', { token: adminToken })).json.store;
  let c60 = st.products.find(p => p.id === 'qa-count-60');
  assert.equal(c60.centralStock, 600);
  assert.equal(c60.shopStocks['shop-1'] || 0, 0);
  logLedger('Initial Seed', 'QA-COUNT-60', 600, 0, 'SEED');

  // Operation 1: Allocate 2 Boxes (120 Nos) to SH1
  const op1AllocId = 'alloc-qa-op1-fixed';
  const op1 = await api('/api/delta.php?action=allocate_stock', {
    method: 'POST',
    token: adminToken,
    body: {
      productId: 'qa-count-60',
      allocations: [{
        id: op1AllocId,
        date: '2026-12-19',
        toShopId: 'shop-1',
        toShopName: 'QA Store 1',
        qty: 120,
        note: '§9 Op 1: 2 Box'
      }]
    }
  });
  assert.equal(op1.status, 200);
  st = (await api('/api/store.php', { token: adminToken })).json.store;
  c60 = st.products.find(p => p.id === 'qa-count-60');
  assert.equal(c60.centralStock, 480);
  assert.equal(c60.shopStocks['shop-1'], 120);
  logLedger('Op 1: Allocate 2 Box -> SH1', 'QA-COUNT-60', 480, 120, 'ALLOCATE');

  // Operation 2: Bill 1 Box (60 Nos) + 1 PCS (1 Nos) = 61 Nos at SH1
  const billId = 'bill-qa-op2';
  const op2 = await api('/api/pos_bill.php', {
    method: 'POST',
    token: shop1Token,
    body: {
      id: billId,
      billNo: 'SH1-QA-1',
      shopId: 'shop-1',
      date: '2026-12-19',
      time: '22:15 PM',
      customerCode: 'F1',
      customerName: 'QA Walk-in Customer',
      cashier: 'QASHOP1',
      itemsCount: 2,
      totalQty: 2,
      netAmount: 1680,
      paidAmount: 1680,
      pendingAmount: 0,
      paymentMode: 'CASH',
      items: [
        { productId: 'qa-count-60__qa-c60-box', variantId: 'qa-c60-box', code: '9101-S1', name: 'QA-COUNT-60 Box', qty: 1, baseQtyDeducted: 60, rate: 1650, total: 1650 },
        { productId: 'qa-count-60__qa-c60-pcs', variantId: 'qa-c60-pcs', code: '9101-S2', name: 'QA-COUNT-60 PCS', qty: 1, baseQtyDeducted: 1, rate: 30, total: 30 }
      ]
    }
  });
  assert.equal(op2.status, 201);
  st = (await api('/api/store.php', { token: adminToken })).json.store;
  c60 = st.products.find(p => p.id === 'qa-count-60');
  assert.equal(c60.centralStock, 480);
  assert.equal(c60.shopStocks['shop-1'], 59);
  logLedger('Op 2: Bill 1 Box + 1 PCS', 'QA-COUNT-60', 480, 59, 'SALE');

  // Operation 3: Return remaining 59 Nos to HQ
  const op3 = await api('/api/delta.php?action=return_to_hq', {
    method: 'POST',
    token: adminToken,
    body: { productId: 'qa-count-60', shopId: 'shop-1', qty: 59, note: '§9 Op 3 Return' }
  });
  assert.equal(op3.status, 200);
  st = (await api('/api/store.php', { token: adminToken })).json.store;
  c60 = st.products.find(p => p.id === 'qa-count-60');
  assert.equal(c60.centralStock, 539);
  assert.equal(c60.shopStocks['shop-1'], 0);
  logLedger('Op 3: Return 59 Nos -> HQ', 'QA-COUNT-60', 539, 0, 'SHOP_TO_HQ_RETURN');

  // Operation 4: Full Sales Return on originating SH1 -> SH1 gets +61 (HQ 539, SH1 61, Total 600!)
  const op4 = await api('/api/delta.php?action=cancel_return_bill', {
    method: 'POST',
    token: shop1Token,
    body: {
      billId,
      salesReturn: { id: 'sr-qa-op4', returnNo: 'SR-QA-1', originalBillNo: 'SH1-QA-1', amount: 1680 },
      productUpdates: [{ id: 'qa-count-60', shopStocks: { 'shop-1': 61 }, currentStock: 61 }]
    }
  });
  assert.equal(op4.status, 200);
  st = (await api('/api/store.php', { token: adminToken })).json.store;
  c60 = st.products.find(p => p.id === 'qa-count-60');
  assert.equal(c60.centralStock, 539);
  assert.equal(c60.shopStocks['shop-1'], 61);
  assert.equal(c60.centralStock + c60.currentStock, 600);
  logLedger('Op 4: Full Sales Return', 'QA-COUNT-60', 539, 61, 'SALES_RETURN');

  // Weight flow: QA-WEIGHT-50 allocate 50.5 Kg -> bill 0.250 Kg -> 50.250 Kg remaining (HQ 49.5)
  assert.equal((await api('/api/delta.php?action=allocate_stock', {
    method: 'POST',
    token: adminToken,
    body: { productId: 'qa-weight-50', allocations: [{ id: 'alloc-w50', toShopId: 'shop-1', toShopName: 'QA Store 1', qty: 50.5 }] }
  })).status, 200);
  assert.equal((await api('/api/pos_bill.php', {
    method: 'POST',
    token: shop1Token,
    body: {
      id: 'bill-w50', billNo: 'SH1-QA-2', shopId: 'shop-1', date: '2026-12-19', time: '22:16 PM',
      customerCode: 'F1', customerName: 'Cash', cashier: 'QASHOP1', itemsCount: 1, totalQty: 0.25,
      netAmount: 45, paidAmount: 45, pendingAmount: 0, paymentMode: 'CASH',
      items: [{ productId: 'qa-weight-50__qa-w50-kg', variantId: 'qa-w50-kg', code: '9103-S2', name: 'QA-WEIGHT-50 Kg', qty: 0.25, baseQtyDeducted: 0.25, rate: 180, total: 45 }]
    }
  })).status, 201);
  st = (await api('/api/store.php', { token: adminToken })).json.store;
  const w50 = st.products.find(p => p.id === 'qa-weight-50');
  assert.equal(w50.centralStock, 49.5);
  assert.equal(w50.shopStocks['shop-1'], 50.25);

  // Price floor & offer tests
  assert.equal((await api('/api/pos_bill.php', {
    method: 'POST', token: shop1Token,
    body: {
      id: 'bill-floor-fail', billNo: 'SH1-QA-F1', shopId: 'shop-1', date: '2026-12-19', time: '22:17 PM',
      customerCode: 'F1', customerName: 'Cash', cashier: 'QASHOP1', itemsCount: 1, totalQty: 1,
      netAmount: 150, paidAmount: 150, pendingAmount: 0, paymentMode: 'CASH',
      items: [{ productId: 'qa-price-floor', code: '9107', name: 'QA-PRICE-FLOOR', qty: 1, baseQtyDeducted: 1, rate: 150, total: 150 }]
    }
  })).status, 422);

  assert.equal((await api('/api/pos_bill.php', {
    method: 'POST', token: shop1Token,
    body: {
      id: 'bill-offer-ok', billNo: 'SH1-QA-O1', shopId: 'shop-1', date: '2026-12-19', time: '22:18 PM',
      customerCode: 'F1', customerName: 'Cash', cashier: 'QASHOP1', itemsCount: 1, totalQty: 2,
      netAmount: 80, paidAmount: 80, pendingAmount: 0, paymentMode: 'CASH',
      items: [{ productId: 'qa-offer', code: '9108', name: 'QA-OFFER', qty: 2, baseQtyDeducted: 2, rate: 40, total: 80 }]
    }
  })).status, 201);

  // Bill edit test on bill-offer-ok: restore old 2 Nos, change to 3 Nos (SH1 18 -> 17)
  assert.equal((await api('/api/pos_bill.php', {
    method: 'POST', token: shop1Token,
    body: {
      id: 'bill-offer-ok', billNo: 'SH1-QA-O1', shopId: 'shop-1', date: '2026-12-19', time: '22:19 PM',
      customerCode: 'F1', customerName: 'Cash', cashier: 'QASHOP1', itemsCount: 1, totalQty: 3,
      netAmount: 120, paidAmount: 120, pendingAmount: 0, paymentMode: 'CASH',
      items: [{ productId: 'qa-offer', code: '9108', name: 'QA-OFFER', qty: 3, baseQtyDeducted: 3, rate: 40, total: 120 }]
    }
  })).status, 201);
  st = (await api('/api/store.php', { token: adminToken })).json.store;
  assert.equal(st.products.find(p => p.id === 'qa-offer').shopStocks['shop-1'], 17);

  // Equal split 40 Nos (QA-COUNT-20: 2 Boxes x 20) -> 14 / 13 / 13 & Zero-stock strict block (QA-ZERO-STOCK)
  assert.equal((await api('/api/delta.php?action=allocate_stock', {
    method: 'POST', token: adminToken,
    body: {
      productId: 'qa-count-20',
      allocations: [
        { id: 'alloc-eq-1', toShopId: 'shop-1', toShopName: 'QA Store 1', qty: 14 },
        { id: 'alloc-eq-2', toShopId: 'shop-2', toShopName: 'QA Store 2', qty: 13 },
        { id: 'alloc-eq-3', toShopId: 'shop-3', toShopName: 'QA Store 3', qty: 13 }
      ]
    }
  })).status, 200);
  assert.equal((await api('/api/pos_bill.php', {
    method: 'POST', token: shop1Token,
    body: {
      id: 'bill-zero-fail', billNo: 'SH1-QA-Z1', shopId: 'shop-1', date: '2026-12-19', time: '22:19 PM',
      customerCode: 'F1', customerName: 'Cash', cashier: 'QASHOP1', itemsCount: 1, totalQty: 1,
      netAmount: 50, paidAmount: 50, pendingAmount: 0, paymentMode: 'CASH',
      items: [{ productId: 'qa-zero-stock', code: '9106', name: 'QA-ZERO-STOCK', qty: 1, baseQtyDeducted: 1, rate: 50, total: 50 }]
    }
  })).status, 422);

  // Shop-to-Shop Transfer (IST SH1 -> SH2 on QA-COUNT-20: 4 Nos)
  assert.equal((await api('/api/delta.php?action=shop_transfer', {
    method: 'POST', token: adminToken,
    body: {
      transfer: { id: 'ist-qa-1', transferNo: 'IST-QA-1', date: '2026-12-19', fromShopId: 'shop-1', fromShopName: 'QA Store 1', toShopId: 'shop-2', toShopName: 'QA Store 2', productId: 'qa-count-20', qty: 4, status: 'Received' },
      productUpdates: [{ id: 'qa-count-20', shopStocks: { 'shop-1': 10, 'shop-2': 17, 'shop-3': 13 } }]
    }
  })).status, 200);

  // Silent HQ_CORRECTION & PRICE_CHANGE audit checks
  const pf = st.products.find(p => p.id === 'qa-price-floor');
  assert.equal((await api('/api/delta.php?action=upsert_product', {
    method: 'POST', token: adminToken,
    body: { product: { ...pf, centralStock: 49, rate: 180.01 }, preserveShopStocks: true }
  })).status, 200);
  assert.equal((await api('/api/delta.php?action=upsert_shop_rates', {
    method: 'POST', token: adminToken,
    body: { productId: 'qa-price-floor', shopRates: { 'shop-1': { '__base__': 190 } } }
  })).status, 200);

  // §10 Security, Boundaries, Concurrency & Idempotency checks
  // 1. Giant INV-01 API payload rejected with 422
  assert.equal((await api('/api/delta.php?action=allocate_stock', {
    method: 'POST', token: adminToken,
    body: { productId: 'qa-count-20', allocations: [{ id: 'alloc-giant', toShopId: 'shop-1', qty: '99999999999999999999' }] }
  })).status, 422);

  // 2. Non-Admin auth guards (403)
  assert.equal((await api('/api/delta.php?action=allocate_stock', {
    method: 'POST', token: shop1Token,
    body: { productId: 'qa-count-20', allocations: [{ id: 'alloc-unauth', toShopId: 'shop-1', qty: 5 }] }
  })).status, 403);
  assert.equal((await api('/api/qa_ledger.php', { token: staffToken })).status, 403);

  // 3. Unknown & Inactive shop targets rejected (422)
  assert.equal((await api('/api/delta.php?action=allocate_stock', {
    method: 'POST', token: adminToken,
    body: { productId: 'qa-count-20', allocations: [{ id: 'alloc-bad-shop', toShopId: 'shop-999', qty: 5 }] }
  })).status, 422);
  assert.equal((await api('/api/delta.php?action=allocate_stock', {
    method: 'POST', token: adminToken,
    body: { productId: 'qa-count-20', allocations: [{ id: 'alloc-inact-shop', toShopId: 'shop-4', qty: 5 }] }
  })).status, 422);

  // 4. Idempotent retry on op1AllocId returns 200 without duplicating movement!
  const retry = await api('/api/delta.php?action=allocate_stock', {
    method: 'POST', token: adminToken,
    body: { productId: 'qa-count-60', allocations: [{ id: op1AllocId, toShopId: 'shop-1', qty: 120 }] }
  });
  assert.equal(retry.status, 200);
  assert.equal(retry.json.idempotent, true);

  // 5. Concurrent allocation race on QA-LEGACY-BOX (10 Box HQ -> two parallel 7 Box requests)
  const [raceA, raceB] = await Promise.all([
    api('/api/delta.php?action=allocate_stock', {
      method: 'POST', token: adminToken,
      body: { productId: 'qa-legacy-box', allocations: [{ id: 'alloc-race-1', toShopId: 'shop-1', qty: 7 }] }
    }),
    api('/api/delta.php?action=allocate_stock', {
      method: 'POST', token: adminToken,
      body: { productId: 'qa-legacy-box', allocations: [{ id: 'alloc-race-2', toShopId: 'shop-2', qty: 7 }] }
    })
  ]);
  const statuses = [raceA.status, raceB.status].sort();
  assert.deepEqual(statuses, [200, 422], 'Exactly one concurrent allocation must succeed and the second must be blocked 422');

  // Verify ledger audit records
  const ledger = (await api('/api/qa_ledger.php', { token: adminToken })).json;
  const op1Moves = ledger.stockMovements.filter(m => m.referenceId === op1AllocId);
  assert.equal(op1Moves.length, 1, 'Idempotent retry must not create duplicate movement');
  assert.ok(ledger.adminAuditLogs.some(a => a.actionType === 'HQ_CORRECTION'));
  assert.ok(ledger.adminAuditLogs.some(a => a.actionType === 'PRICE_CHANGE'));

  // §11 CR-01 (v1.20.7) Stock Receiving, Unified Transfer & Guard Checks
  assert.equal((await api('/api/delta.php?action=upsert_product', {
    method: 'POST', token: adminToken,
    body: {
      operationId: 'op-cr01-qa-new',
      product: {
        id: 'prod-cr01-qa', code: '6141', name: 'CR01-QA-TURMERIC', unit: 'Kg', boxSize: 1,
        purchasePrice: 0, mrp: 180, rate: 160, wholesaleRate: 150, branchRate: 155,
        centralStock: 0, shopStocks: {}, lowStockThreshold: 10, variants: []
      }
    }
  })).status, 200);
  assert.equal((await api('/api/delta.php?action=upsert_product', {
    method: 'POST', token: adminToken,
    body: {
      product: {
        id: 'prod-cr01-qa', code: '6141', name: 'CR01-QA-TURMERIC', unit: 'Kg', boxSize: 1,
        purchasePrice: 150, mrp: 180, rate: 160, wholesaleRate: 150, branchRate: 155,
        centralStock: 10, shopStocks: {}, lowStockThreshold: 10, variants: []
      }
    }
  })).status, 422, 'CR-01: unpurchased HQ replenishment on existing product rejected 422');
  const crPur = await api('/api/delta.php?action=purchase_inward', {
    method: 'POST', token: adminToken,
    body: {
      operationId: 'op-cr01-qa-pur',
      purchase: {
        id: 'pur-cr01-qa-1', invoiceNo: 'PINV-QA-1', date: '2026-12-24',
        vendorId: st.vendors[0].id, productId: 'prod-cr01-qa',
        packType: 'Loose', selectedUnit: 'Kg', packCount: 50, costPerSelectedUnit: 150,
        paidAmount: 2500, targetLocation: 'shop-1', lotNo: 'LOT-QA-1'
      }
    }
  });
  assert.equal(crPur.status, 200);
  assert.equal(crPur.json.productBalance.centralStock, 0, 'Direct shop receipt leaves HQ unchanged');
  assert.equal(crPur.json.productBalance.shopStocks['shop-1'], 50);
  assert.equal((await api('/api/delta.php?action=purchase_inward', {
    method: 'POST', token: adminToken,
    body: {
      operationId: 'op-cr01-qa-pur',
      purchase: {
        id: 'pur-cr01-qa-1', invoiceNo: 'PINV-QA-1', date: '2026-12-24',
        vendorId: st.vendors[0].id, productId: 'prod-cr01-qa',
        packType: 'Loose', selectedUnit: 'Kg', packCount: 50, costPerSelectedUnit: 150,
        paidAmount: 2500, targetLocation: 'shop-1', lotNo: 'LOT-QA-1'
      }
    }
  })).json.idempotent, true, 'Repeated purchase_inward with same operationId replays idempotently');
  const trDirect = await api('/api/delta.php?action=shop_transfer', {
    method: 'POST', token: adminToken,
    body: {
      operationId: 'op-cr01-qa-direct', operation: 'direct',
      transfer: {
        id: 'ist-cr01-qa', transferNo: 'IST-CR01-QA', date: '2026-12-24',
        fromShopId: 'shop-1', fromShopName: 'QA Store 1', toShopId: 'shop-2', toShopName: 'QA Store 2',
        productId: 'prod-cr01-qa', productName: 'CR01-QA-TURMERIC', qty: 15, unitLabel: 'Kg', reason: 'Direct transfer QA'
      }
    }
  });
  assert.equal(trDirect.status, 200, `Direct shop_transfer failed: ${JSON.stringify(trDirect.json)}`);

  // Clean DB back to baseline for Playwright / manual QA
  await api('/api/qa_reset.php', { method: 'POST' });

  console.log(JSON.stringify({
    ok: true,
    stockConservationLedger: ledgerRows,
    concurrentRaceStatuses: statuses,
    auditLogsVerified: ledger.adminAuditLogs.length,
    movementsVerified: ledger.stockMovements.length
  }, null, 2));
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
