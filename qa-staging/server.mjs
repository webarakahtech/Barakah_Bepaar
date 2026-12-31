/**
 * Isolated Local Staging QA Server for Barakah Bepaar v1.20.2.
 *
 * - Strictly bound to 127.0.0.1 (no public exposure)
 * - Serves web/dist with an unmistakable [QA STAGING] badge & sandboxes external WhatsApp intents
 * - Implements /api/* endpoints against an isolated file DB (qa-staging/staging-db.json)
 * - Zero connection to production Hostinger DB, production config.php, or production tokens
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { buildQaFixtures } from './fixtures.mjs';

const HOST = '127.0.0.1';
const PORT = Number(process.env.QA_PORT || 4173);
const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const DIST_DIR = path.join(REPO_ROOT, 'web', 'dist');
const DB_PATH = path.resolve(import.meta.dirname, 'staging-db.json');

const MAX_SCHEMA_STOCK_QTY = 999999999.999;
const MAX_SCHEMA_STOCK_MILLI = 999999999999;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.webmanifest': 'application/manifest+json'
};

function toMilli(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.round((n + Number.EPSILON) * 1000);
}
function fromMilli(m) {
  return Math.round(m) / 1000;
}
function sumShopStocks(shopStocks) {
  let m = 0;
  for (const q of Object.values(shopStocks || {})) {
    m += Math.max(0, toMilli(q));
  }
  return fromMilli(m);
}

function parseSupportedMilli(raw, label = 'Quantity', allowZero = false) {
  let milli;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!/^\d+(\.\d{1,3})?$/.test(trimmed)) {
      throw Object.assign(new Error(`${label} must be a valid non-negative number with up to 3 decimals.`), { status: 422 });
    }
    const [whole, frac = ''] = trimmed.split('.');
    const wTrim = whole.replace(/^0+/, '') || '0';
    if (wTrim.length > 9) {
      throw Object.assign(new Error(`${label} exceeds supported limit (max 999,999,999.999).`), { status: 422 });
    }
    milli = Number(wTrim) * 1000 + Number(frac.padEnd(3, '0'));
  } else if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0 || raw > MAX_SCHEMA_STOCK_QTY) {
      throw Object.assign(new Error(`${label} exceeds supported limit (max 999,999,999.999).`), { status: 422 });
    }
    const scaled = raw * 1000;
    if (Math.abs(scaled - Math.round(scaled)) > 0.001) {
      throw Object.assign(new Error(`${label} supports at most 3 decimal places.`), { status: 422 });
    }
    milli = Math.round(scaled);
  } else {
    throw Object.assign(new Error(`${label} must be numeric.`), { status: 422 });
  }
  if (!allowZero && milli <= 0) {
    throw Object.assign(new Error(`${label} must be greater than zero.`), { status: 422 });
  }
  if (milli > MAX_SCHEMA_STOCK_MILLI) {
    throw Object.assign(new Error(`${label} exceeds supported limit (max 999,999,999.999).`), { status: 422 });
  }
  return milli;
}

function loadOrInitDb() {
  if (fs.existsSync(DB_PATH)) {
    return JSON.parse(fs.readFileSync(DB_PATH, 'utf8'));
  }
  const initial = buildQaFixtures();
  fs.writeFileSync(DB_PATH, JSON.stringify(initial, null, 2), 'utf8');
  return initial;
}

function saveDb(db) {
  fs.writeFileSync(DB_PATH, JSON.stringify(db, null, 2), 'utf8');
}

// Strict serial transaction mutex so concurrent HTTP allocations serialize like SQL FOR UPDATE
let mutexChain = Promise.resolve();
function withDbTransaction(fn) {
  const run = mutexChain.then(async () => {
    const db = loadOrInitDb();
    const cloned = structuredClone(db);
    const result = await fn(cloned);
    saveDb(cloned);
    return result;
  });
  mutexChain = run.catch(() => {});
  return run;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let buf = '';
    req.on('data', c => {
      buf += c;
      if (buf.length > 5_000_000) reject(Object.assign(new Error('Body too large'), { status: 413 }));
    });
    req.on('end', () => {
      if (!buf.trim()) return resolve({});
      try {
        resolve(JSON.parse(buf));
      } catch {
        reject(Object.assign(new Error('Invalid JSON'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  const payload = JSON.stringify({ ok: status >= 200 && status < 300, ...data });
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(payload);
}

const DEFAULT_PERMS_FALSE = {
  taxInformation: false,
  addProductCategory: false,
  addProduct: false,
  addCustomer: false,
  addSupplier: false,
  addLedger: false,
  barcodeGenerator: false,
  editProduct: false,
  salesInformation: false,
  salesReturnInformation: false,
  purchaseInformation: false,
  purchaseReturnInformation: false,
  receiptInformation: false,
  paymentInformation: false,
  voucherInformation: false,
  stockConvertor: false,
  stockUpdate: false,
  redemption: false,
  supplierReport: false,
  purchaseReport: false,
  purchaseReturnReport: false,
  stockDetails: false,
  customerReport: false,
  salesReport: false,
  salesReturnReport: false,
  accountsReports: false,
  viewShopStaff: false,
  manageShopShifts: false,
  viewShopSalary: false,
  manageShopExpenses: false,
  viewShopRent: false,
  viewShopProfit: false
};

let cachedEcSigningKeys = null;
function getOfflineGrantSigningKeys() {
  if (cachedEcSigningKeys) return cachedEcSigningKeys;
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const rawJwk = publicKey.export({ format: 'jwk' });
  const ecPublicJwk = {
    kty: rawJwk.kty,
    crv: rawJwk.crv,
    x: rawJwk.x,
    y: rawJwk.y,
    ext: true,
    key_ops: ['verify']
  };
  const hmacKeyHex = crypto.randomBytes(32).toString('hex');
  cachedEcSigningKeys = { privateKey, ecPublicJwk, hmacKeyHex };
  return cachedEcSigningKeys;
}

function canonicalizeGrantValue(value) {
  if (Array.isArray(value)) {
    return value.map(canonicalizeGrantValue);
  }
  if (value !== null && typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value).sort()) {
      out[k] = canonicalizeGrantValue(value[k]);
    }
    return out;
  }
  return value;
}

function buildSignedOfflineGrantPayload(user, effectiveShopId, perms, canViewCosts) {
  const nowMs = Date.now();
  const ttlMs = user.level === 'Administrator' ? 24 * 3600 * 1000 : 72 * 3600 * 1000;
  const normalizedPerms =
    user.level === 'Administrator'
      ? Object.fromEntries(Object.keys(DEFAULT_PERMS_FALSE).map(k => [k, true]))
      : { ...DEFAULT_PERMS_FALSE, ...(perms || {}) };
  const grant = {
    v: 2,
    grantId: crypto.randomBytes(16).toString('hex'),
    username: String(user.username || '').trim().toUpperCase(),
    role: user.level,
    shopId: effectiveShopId || 'shop-1',
    permissions: normalizedPerms,
    canViewFinancialCosts: Boolean(canViewCosts),
    issuedAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + ttlMs).toISOString()
  };
  const canonicalJson = JSON.stringify(canonicalizeGrantValue(grant));
  const signing = getOfflineGrantSigningKeys();
  const sigBuf = crypto.sign('sha256', Buffer.from(canonicalJson, 'utf8'), {
    key: signing.privateKey,
    dsaEncoding: 'ieee-p1363'
  });
  const offlineGrantHmac = crypto
    .createHmac('sha256', signing.hmacKeyHex)
    .update(canonicalJson, 'utf8')
    .digest('hex');
  return {
    offlineGrantAvailable: true,
    offlineGrant: grant,
    offlineGrantCanonical: canonicalJson,
    offlineGrantHmac,
    offlineGrantSig: sigBuf.toString('base64url'),
    offlineGrantPubKeyJwk: signing.ecPublicJwk
  };
}

function requireAuth(req, db) {
  const authHdr = String(req.headers.authorization || '');
  const m = authHdr.match(/^Bearer\s+(.+)$/i);
  if (!m) throw Object.assign(new Error('Authentication required'), { status: 401 });
  const token = m[1].trim();
  const sess = db.sessions[token];
  if (!sess) throw Object.assign(new Error('Session expired or invalid'), { status: 401 });
  const user = db.users.find(u => u.username === sess.username);
  if (!user) throw Object.assign(new Error('User not found'), { status: 401 });
  return { user, token };
}

function requirePerm(authUser, ...keys) {
  if (authUser.level === 'Administrator') return;
  for (const k of keys) {
    if (authUser.permissions?.[k]) return;
  }
  throw Object.assign(new Error(`Permission denied (${keys.join(', ')}).`), { status: 403 });
}

function recordMovement(db, type, productId, fromLoc, toLoc, qty, refId, actor, note) {
  const cleanQty = fromMilli(Math.max(0, toMilli(qty)));
  if (cleanQty <= 0) return;
  db.stockMovements.push({
    id: `mv-${crypto.randomBytes(6).toString('hex')}`,
    movementType: type,
    productId,
    fromLocation: fromLoc,
    toLocation: toLoc,
    qty: cleanQty,
    referenceId: refId || null,
    actor,
    note: note || '',
    createdAt: new Date().toISOString()
  });
}

function recordAudit(db, entityType, entityId, actionType, actor, summary, oldVal, newVal) {
  db.adminAuditLogs.push({
    id: `aud-${crypto.randomBytes(6).toString('hex')}`,
    entityType,
    entityId,
    actionType,
    actor,
    summary: String(summary).slice(0, 255),
    oldValue: oldVal,
    newValue: newVal,
    createdAt: new Date().toISOString()
  });
}

function detectAuditDiff(oldProd, newProd) {
  const oldHq = fromMilli(toMilli(oldProd.centralStock || 0));
  const newHq = fromMilli(toMilli(newProd.centralStock || 0));
  const hqChanged = toMilli(oldHq) !== toMilli(newHq);
  const priceChanges = {};
  for (const k of ['purchasePrice', 'mrp', 'rate', 'wholesaleRate', 'branchRate']) {
    if (Math.round(Number(oldProd[k] || 0) * 100) !== Math.round(Number(newProd[k] || 0) * 100)) {
      priceChanges[k] = { old: Number(oldProd[k] || 0), new: Number(newProd[k] || 0) };
    }
  }
  const oldSubs = new Map((oldProd.variants || []).map(v => [v.id, v]));
  for (const v of newProd.variants || []) {
    const pv = oldSubs.get(v.id);
    if (!pv) {
      priceChanges[`sub_added:${v.id}`] = { old: null, new: v.rate };
      continue;
    }
    for (const k of ['mrp', 'rate', 'wholesaleRate', 'branchRate']) {
      if (Math.round(Number(pv[k] || 0) * 100) !== Math.round(Number(v[k] || 0) * 100)) {
        priceChanges[`sub:${v.id}:${k}`] = { old: pv[k], new: v[k] };
      }
    }
  }
  if (JSON.stringify(oldProd.shopRates || {}) !== JSON.stringify(newProd.shopRates || {})) {
    priceChanges.shopRates = { old: oldProd.shopRates || {}, new: newProd.shopRates || {} };
  }
  return { hqChanged, oldHq, newHq, priceChanges };
}

function resolveBaseFloorForLine(prod, item, schemes) {
  const sub = (prod.variants || []).find(v => v.id === item.variantId);
  const row = sub || prod;
  const vals = [row.rate, row.branchRate, row.wholesaleRate].map(Number).filter(n => n > 0);
  let floor = vals.length > 0 ? Math.min(...vals) : Number(prod.rate || 0);
  const soldQty = Number(item.qty || 0);
  const baseQty = item.baseQtyDeducted !== undefined ? Number(item.baseQtyDeducted) : (soldQty * Number(item.factorToBase || 1));
  if (floor > 0 && soldQty > 0 && baseQty > 0) {
    const qtyFactor = baseQty / soldQty;
    const expectedFactor = sub ? Math.max(1e-6, Number(sub.factorToBase || 1)) : 1;
    if (Math.abs(qtyFactor - expectedFactor) >= 0.00005) {
      const parentVals = [prod.rate, prod.branchRate, prod.wholesaleRate].map(Number).filter(n => n > 0);
      const perBaseFloor = parentVals.length > 0 ? Math.min(...parentVals) : floor / expectedFactor;
      floor = Number((perBaseFloor * qtyFactor).toFixed(6));
    }
  }
  const code = String(prod.code || '').toUpperCase();
  const qty = Number(item.qty || 1);
  for (const s of schemes || []) {
    if (!s.active) continue;
    if (s.type === 'MIN_QTY_DISCOUNT' && String(s.productCode || '').toUpperCase() === code && qty >= (s.buyQty || 2)) {
      floor = Number((floor * (1 - (s.discountPct || 0) / 100)).toFixed(6));
    }
  }
  return floor;
}

function processPosBillInDb(db, b, user) {
  requirePerm(user, 'salesInformation');
  if (!b.id || !b.billNo) throw Object.assign(new Error('Invalid bill payload.'), { status: 400 });
  const shopId = user.level === 'Administrator' && b.shopId ? String(b.shopId) : String(user.shopId);

  const existing = db.store.bills.find(x => x.id === b.id);
  if (existing && String(existing.status).toLowerCase() === 'cancelled') {
    throw Object.assign(new Error('Cancelled bills cannot be modified.'), { status: 422 });
  }
  if (existing && user.level !== 'Administrator' && existing.shopId !== shopId) {
    throw Object.assign(new Error('Cannot modify another shop bill.'), { status: 403 });
  }

  // Restore old bill items first when editing
  if (existing) {
    for (const oldIt of existing.items || []) {
      const masterId = oldIt.productId.includes('__') ? oldIt.productId.split('__')[0] : oldIt.productId;
      const p = db.store.products.find(x => x.id === masterId);
      if (!p) continue;
      const restoreBase = oldIt.baseQtyDeducted ?? Number(oldIt.qty || 0);
      const nextQ = fromMilli(toMilli(p.shopStocks?.[existing.shopId] || 0) + toMilli(restoreBase));
      p.shopStocks = { ...(p.shopStocks || {}), [existing.shopId]: nextQ };
      p.currentStock = sumShopStocks(p.shopStocks);
      db.shopStockBalances[`${existing.shopId}:${p.id}`] = nextQ;
      recordMovement(db, 'BILL_EDIT_RESTORE', p.id, 'CUSTOMER_BILL', existing.shopId, restoreBase, b.id, user.username, 'POS Edit Restore');
    }
  }

  // Validate negative/zero qty, price floor + strict shop stock
  const reqByMaster = new Map();
  for (const it of b.items || []) {
    const soldQ = Number(it.qty);
    const baseQ = it.baseQtyDeducted !== undefined ? Number(it.baseQtyDeducted) : soldQ;
    if (!Number.isFinite(soldQ) || soldQ <= 0 || !Number.isFinite(baseQ) || baseQ <= 0) {
      throw Object.assign(new Error('Cart item quantities must be positive numbers.'), { status: 422 });
    }
    const masterId = String(it.productId || '').includes('__') ? String(it.productId).split('__')[0] : String(it.productId || '');
    const p = db.store.products.find(x => x.id === masterId);
    if (!p) throw Object.assign(new Error(`Unknown product "${masterId}".`), { status: 422 });
    const floor = resolveBaseFloorForLine(p, it, db.store.schemes);
    const soldRate = Number(it.rate || 0);
    const tol = floor < 1 ? Math.min(1e-5, floor * 0.001) : 0.009;
    if (floor > 0 && soldRate + tol < floor) {
      throw Object.assign(new Error(`Line rate ${soldRate} below minimum price floor ${floor}.`), { status: 422 });
    }
    reqByMaster.set(masterId, (reqByMaster.get(masterId) || 0) + toMilli(baseQ));
  }

  for (const [masterId, reqMilli] of reqByMaster.entries()) {
    if (reqMilli <= 0) continue;
    const p = db.store.products.find(x => x.id === masterId);
    if (!p) continue;
    const availMilli = toMilli(p.shopStocks?.[shopId] || 0);
    if (availMilli <= 0 || reqMilli > availMilli) {
      if (availMilli <= 0 && Number(p.centralStock || 0) > 0) {
        throw Object.assign(new Error(`${p.name} has 0 stock assigned to ${shopId} (HQ has ${p.centralStock} ${p.unit}). Allocate stock to shop first.`), { status: 422 });
      }
      throw Object.assign(new Error(`Insufficient ${shopId} stock for ${p.name}: requested ${fromMilli(reqMilli)}, available ${fromMilli(availMilli)}.`), { status: 422 });
    }
  }

  // Deduct stock
  for (const it of b.items || []) {
    const masterId = String(it.productId || '').includes('__') ? String(it.productId).split('__')[0] : String(it.productId || '');
    const p = db.store.products.find(x => x.id === masterId);
    if (!p) continue;
    const baseQ = it.baseQtyDeducted ?? Number(it.qty || 0);
    const nextQ = fromMilli(Math.max(0, toMilli(p.shopStocks?.[shopId] || 0) - toMilli(baseQ)));
    p.shopStocks = { ...(p.shopStocks || {}), [shopId]: nextQ };
    p.currentStock = sumShopStocks(p.shopStocks);
    db.shopStockBalances[`${shopId}:${p.id}`] = nextQ;
    recordMovement(db, 'SALE', p.id, shopId, 'CUSTOMER_BILL', baseQ, b.billNo || b.id, user.username, `Bill ${b.billNo || b.id}`);
  }

  const custCode = String(b.customerCode || 'F1').trim().toUpperCase();
  if (custCode && custCode !== 'F1') {
    const existsCust = (db.store.customers || []).some(c => String(c.code || '').toUpperCase() === custCode);
    if (!existsCust) {
      if (user.level !== 'Administrator') requirePerm(user, 'addCustomer');
      db.store.customers = db.store.customers || [];
      db.store.customers.push({
        code: custCode,
        name: b.customerName || custCode,
        phone1: b.customerPhone || '',
        balance: Number(b.pendingAmount || 0),
        points: 0,
        customerType: 'Retail',
        creditLimit: 0,
        totalOrders: 1,
        totalSpent: Number(b.netAmount || 0)
      });
    } else if (Number(b.pendingAmount || 0) > 0) {
      const targetCust = db.store.customers.find(c => String(c.code || '').toUpperCase() === custCode);
      if (targetCust) {
        targetCust.balance = Number(((targetCust.balance || 0) + Number(b.pendingAmount || 0)).toFixed(2));
      }
    }
  }

  const shop = db.store.shops.find(s => s.id === shopId);
  const savedBill = {
    ...b,
    shopId,
    shopName: shop?.name || b.shopName || 'QA Store',
    status: Number(b.pendingAmount || 0) > 0.01 ? 'Credit Pending' : 'Completed'
  };
  const idx = db.store.bills.findIndex(x => x.id === b.id);
  if (idx >= 0) db.store.bills[idx] = savedBill;
  else db.store.bills.unshift(savedBill);

  return { billNo: savedBill.billNo };
}

async function handleApi(req, res, urlObj) {
  const apiName = urlObj.pathname.replace(/^\/api\//, '');
  const action = urlObj.searchParams.get('action') || '';
  const method = req.method || 'GET';

  if (apiName === 'health.php') {
    const db = loadOrInitDb();
    return sendJson(res, 200, {
      mode: 'QA_STAGING_ISOLATED',
      version: '1.20.2',
      products: db.store.products.length,
      shops: db.store.shops.length
    });
  }

  if (apiName === 'qa_reset.php' && method === 'POST') {
    return withDbTransaction(async db => {
      const fresh = buildQaFixtures();
      for (const k of Object.keys(db)) delete db[k];
      Object.assign(db, fresh, { opReceipts: {} });
      return {
        status: 200,
        body: { reset: true, products: db.store.products.length, shops: db.store.shops.length }
      };
    }).then(r => sendJson(res, r.status, r.body));
  }

  if (apiName === 'qa_ledger.php' && method === 'GET') {
    const db = loadOrInitDb();
    const { user } = requireAuth(req, db);
    if (user.level !== 'Administrator') {
      throw Object.assign(new Error('Administrator permission required'), { status: 403 });
    }
    return sendJson(res, 200, {
      shopStockBalances: db.shopStockBalances,
      stockMovements: db.stockMovements,
      adminAuditLogs: db.adminAuditLogs,
      allocations: db.store.allocations,
      bills: db.store.bills,
      shopTransfers: db.store.shopTransfers
    });
  }

  if (apiName === 'auth.php') {
    if (method === 'POST' && action === 'login') {
      const body = await readJsonBody(req);
      return withDbTransaction(async db => {
        const uname = String(body.username || '').trim().toUpperCase();
        const pass = String(body.password || '');
        const loginMode = String(body.loginMode || '').trim();
        const user = db.users.find(u => u.username.toUpperCase() === uname && u.password === pass);
        if (!user) throw Object.assign(new Error('Invalid username or password.'), { status: 401 });
        if (loginMode === 'admin' && user.level !== 'Administrator') {
          throw Object.assign(new Error('This is a Shop/Staff account. Please use the "Shop / Staff" tab to open POS.'), { status: 403 });
        }
        if (loginMode === 'shop' && user.level === 'Administrator') {
          throw Object.assign(new Error('This is an Admin account. Please use the "Admin" tab to access HQ Dashboard.'), { status: 403 });
        }
        const token = `qa_${crypto.randomBytes(24).toString('hex')}`;
        db.sessions[token] = { username: user.username, createdAt: Date.now() };
        const effectiveShopId = (user.shopId && String(user.shopId).trim()) || 'shop-1';
        const shop = db.store.shops.find(s => s.id === effectiveShopId);
        const canViewCosts =
          user.level === 'Administrator' ||
          Boolean(user.permissions?.accountsReports || user.permissions?.purchaseReport || user.permissions?.purchaseInformation);
        const expiresAt = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
        const signedGrantBundle = buildSignedOfflineGrantPayload(
          user,
          effectiveShopId,
          user.permissions,
          canViewCosts
        );
        return {
          token,
          expiresAt,
          user: {
            username: user.username,
            role: user.level,
            level: user.level,
            shopId: effectiveShopId,
            shopCode: shop?.code || 'SH1',
            canViewFinancialCosts: canViewCosts
          },
          permissions: user.permissions,
          canViewFinancialCosts: canViewCosts,
          ...signedGrantBundle
        };
      }).then(data => sendJson(res, 200, data));
    }
    if (method === 'GET' && action === 'me') {
      const db = loadOrInitDb();
      const { user } = requireAuth(req, db);
      const effectiveShopId = (user.shopId && String(user.shopId).trim()) || 'shop-1';
      const shop = db.store.shops.find(s => s.id === effectiveShopId);
      const canViewCosts =
        user.level === 'Administrator' ||
        Boolean(user.permissions?.accountsReports || user.permissions?.purchaseReport || user.permissions?.purchaseInformation);
      const signedGrantBundle = buildSignedOfflineGrantPayload(
        user,
        effectiveShopId,
        user.permissions,
        canViewCosts
      );
      return sendJson(res, 200, {
        user: {
          username: user.username,
          role: user.level,
          level: user.level,
          shopId: effectiveShopId,
          shopCode: shop?.code || 'SH1',
          canViewFinancialCosts: canViewCosts
        },
        permissions: user.permissions,
        canViewFinancialCosts: canViewCosts,
        ...signedGrantBundle
      });
    }
    if (method === 'POST' && action === 'logout') {
      return withDbTransaction(async db => {
        const authHdr = String(req.headers.authorization || '');
        const m = authHdr.match(/^Bearer\s+(.+)$/i);
        if (m) delete db.sessions[m[1].trim()];
        return {};
      }).then(() => sendJson(res, 200, {}));
    }
  }

  const redactFinancialCosts = (storeObj, canView, billCostScopeShopId = '') => {
    if (canView) return storeObj;
    const clone = structuredClone(storeObj);
    clone.products = (clone.products || []).map(p => {
      const { purchasePrice: _pp, ...rest } = p;
      return rest;
    });
    clone.bills = (clone.bills || []).map(b => {
      if (billCostScopeShopId && String(b.shopId || '') === billCostScopeShopId) {
        return b;
      }
      const { costTotal: _ct, ...bRest } = b;
      return {
        ...bRest,
        items: (b.items || []).map(it => {
          const { cost: _c, ...iRest } = it;
          return iRest;
        })
      };
    });
    clone.stockBatches = (clone.stockBatches || []).map(sb => {
      const { unitCost: _uc, sourceGrnNo: _grn, ...sRest } = sb;
      return sRest;
    });
    clone.purchases = [];
    clone.purchaseReturns = [];
    clone.vendorPayments = [];
    return clone;
  };

  const scopeStoreForQaAuth = (user, storeObj) => {
    const isAdmin = user.level === 'Administrator';
    const perms = user.permissions || {};
    const canViewCosts = isAdmin || Boolean(perms.accountsReports || perms.purchaseReport || perms.purchaseInformation);
    const billCostShop = (!isAdmin && perms.viewShopProfit) ? String(user.shopId || '') : '';
    const redacted = redactFinancialCosts(storeObj, canViewCosts, billCostShop);
    if (isAdmin) return redacted;
    const sid = String(user.shopId || 'shop-1');
    const canMgrStaff = Boolean(perms.viewShopStaff || perms.manageShopShifts || perms.viewShopSalary);
    const canMgrSalary = Boolean(perms.viewShopSalary);
    const canMgrExp = Boolean(perms.manageShopExpenses || perms.viewShopProfit);
    const canMgrRent = Boolean(perms.viewShopRent || perms.viewShopProfit);
    const canStaff = Boolean(perms.salesInformation || perms.stockUpdate || perms.redemption || canMgrStaff);
    const filterByShop = arr => (arr || []).filter(x => String(x?.shopId || '') === sid);
    return {
      ...redacted,
      products: (redacted.products || []).map(p => ({
        ...p,
        currentStock: Number(p.shopStocks?.[sid] || 0),
        shopStocks: { [sid]: Number(p.shopStocks?.[sid] || 0) }
      })),
      bills: filterByShop(redacted.bills),
      expenses: canMgrExp ? filterByShop(redacted.expenses) : [],
      staffAdvances: canMgrSalary ? filterByShop(redacted.staffAdvances) : [],
      shopRentConfigs: canMgrRent ? filterByShop(redacted.shopRentConfigs) : [],
      shopRentPayments: canMgrRent ? filterByShop(redacted.shopRentPayments) : [],
      ebConfigs: canMgrExp ? filterByShop(redacted.ebConfigs) : [],
      ebBills: canMgrExp ? filterByShop(redacted.ebBills) : [],
      staffAllocations: canMgrStaff ? filterByShop(redacted.staffAllocations) : [],
      staffSalarySettlements: canMgrSalary ? filterByShop(redacted.staffSalarySettlements) : [],
      staff: canStaff ? (redacted.staff || []).filter(st => !st.shopId || String(st.shopId) === sid) : [],
      shifts: (redacted.shifts || []).filter(sh => !sh.shopId || String(sh.shopId) === sid)
    };
  };

  if (apiName === 'users.php') {
    if (method === 'GET') {
      const db = loadOrInitDb();
      const { user } = requireAuth(req, db);
      if (user.level !== 'Administrator') throw Object.assign(new Error('Administrator permission required'), { status: 403 });
      const permsObj = {};
      for (const u of db.users || []) permsObj[u.username.toUpperCase()] = { ...DEFAULT_PERMS_FALSE, ...(u.permissions || {}) };
      return sendJson(res, 200, {
        users: (db.users || []).map(u => ({ username: u.username, level: u.level, shopId: u.shopId })),
        permissions: permsObj
      });
    }
    if (method === 'DELETE') {
      return withDbTransaction(async db => {
        const { user } = requireAuth(req, db);
        if (user.level !== 'Administrator') throw Object.assign(new Error('Administrator required'), { status: 403 });
        const target = String(urlObj.searchParams.get('username') || '').trim().toUpperCase();
        db.users = (db.users || []).filter(u => u.username.toUpperCase() !== target);
        return {};
      }).then(() => sendJson(res, 200, {}));
    }
    const body = await readJsonBody(req);
    return withDbTransaction(async db => {
      const { user } = requireAuth(req, db);
      if (user.level !== 'Administrator') throw Object.assign(new Error('Administrator required'), { status: 403 });
      if (action === 'save_permissions') {
        const target = String(body.username || '').trim().toUpperCase();
        const idx = (db.users || []).findIndex(u => u.username.toUpperCase() === target);
        if (idx < 0) throw Object.assign(new Error('User not found'), { status: 404 });
        db.users[idx].permissions = { ...DEFAULT_PERMS_FALSE, ...(body.permissions || {}) };
        return { permissions: db.users[idx].permissions };
      }
      if (action === 'update_password') {
        const target = String(body.username || '').trim().toUpperCase();
        const idx = (db.users || []).findIndex(u => u.username.toUpperCase() === target);
        if (idx < 0) throw Object.assign(new Error('User not found'), { status: 404 });
        db.users[idx].password = String(body.password || '');
        return {};
      }
      const uname = String(body.username || '').trim().toUpperCase();
      if (!uname || (db.users || []).some(u => u.username.toUpperCase() === uname)) {
        throw Object.assign(new Error('Duplicate or invalid username'), { status: 409 });
      }
      const lvl = body.level === 'Administrator' ? 'Administrator' : 'User';
      const perms = lvl === 'Administrator'
        ? Object.fromEntries(Object.keys(DEFAULT_PERMS_FALSE).map(k => [k, true]))
        : { ...DEFAULT_PERMS_FALSE, ...(body.permissions || {}) };
      const created = { username: uname, password: String(body.password || ''), level: lvl, shopId: lvl === 'User' ? (body.shopId || 'shop-1') : 'shop-1', permissions: perms };
      db.users.push(created);
      return { user: { username: created.username, level: created.level, shopId: created.shopId }, permissions: perms };
    }).then(d => sendJson(res, 200, d));
  }

  if (apiName === 'store.php') {
    if (method === 'GET') {
      const db = loadOrInitDb();
      const { user } = requireAuth(req, db);
      const canView = user.level === 'Administrator';
      const rawStore = {
        ...db.store,
        stockMovements: db.stockMovements || []
      };
      return sendJson(res, 200, {
        empty: false,
        canViewFinancialCosts: canView,
        store: scopeStoreForQaAuth(user, rawStore)
      });
    }
    if (method === 'POST') {
      if (method === 'GET' && action === 'operation_receipt') {
      const db = loadOrInitDb();
      const { user } = requireAuth(req, db);
      const qOpId = String(urlObj.searchParams.get('operationId') || '').trim();
      const opKey = qOpId ? `${user.shopId || '__hq__'}::${qOpId}` : '';
      const receipt = (opKey && db.opReceipts && db.opReceipts[opKey]) ? db.opReceipts[opKey] : null;
      return sendJson(res, 200, receipt
        ? { found: true, operationId: qOpId, operationType: receipt.action || 'purchase_inward', entityId: receipt.purchase?.id || '', result: receipt }
        : { found: false, operationId: qOpId }
      );
    }

    const body = await readJsonBody(req);
      return withDbTransaction(async db => {
        const { user } = requireAuth(req, db);
        if (user.level !== 'Administrator') throw Object.assign(new Error('Administrator permission required'), { status: 403 });
        if (!body.store || !Array.isArray(body.store.products)) {
          throw Object.assign(new Error('Invalid store payload'), { status: 400 });
        }
        db.store = body.store;
        return {};
      }).then(() => sendJson(res, 200, {}));
    }
  }

  if (apiName === 'sync.php') {
    if (method === 'GET' && action === 'catalog') {
      const db = loadOrInitDb();
      const { user } = requireAuth(req, db);
      const canView = user.level === 'Administrator';
      const scoped = scopeStoreForQaAuth(user, db.store);
      return sendJson(res, 200, {
        serverTime: new Date().toISOString(),
        canViewFinancialCosts: canView,
        catalog: {
          shops: db.store.shops,
          categories: db.store.categories,
          taxSlabs: db.store.taxSlabs,
          products: scoped.products,
          customers: db.store.customers,
          vendors: canView ? db.store.vendors : (db.store.vendors || []).map(v => ({ id: v.id, code: v.code, name: v.name, category: v.category })),
          shopTransfers: db.store.shopTransfers,
          shifts: scoped.shifts,
          staff: scoped.staff,
          attendanceLogs: db.store.attendanceLogs,
          expenses: scoped.expenses,
          staffAdvances: scoped.staffAdvances,
          shopRentConfigs: scoped.shopRentConfigs,
          shopRentPayments: scoped.shopRentPayments,
          ebConfigs: scoped.ebConfigs,
          ebBills: scoped.ebBills,
          staffAllocations: scoped.staffAllocations,
          staffSalarySettlements: scoped.staffSalarySettlements,
          ownerWhatsapp: db.store.ownerWhatsapp,
          company: db.store.company,
          baseUnits: db.store.baseUnits,
          schemes: db.store.schemes
        }
      });
    }
    if (method === 'POST') {
      if (method === 'GET' && action === 'operation_receipt') {
      const db = loadOrInitDb();
      const { user } = requireAuth(req, db);
      const qOpId = String(urlObj.searchParams.get('operationId') || '').trim();
      const opKey = qOpId ? `${user.shopId || '__hq__'}::${qOpId}` : '';
      const receipt = (opKey && db.opReceipts && db.opReceipts[opKey]) ? db.opReceipts[opKey] : null;
      return sendJson(res, 200, receipt
        ? { found: true, operationId: qOpId, operationType: receipt.action || 'purchase_inward', entityId: receipt.purchase?.id || '', result: receipt }
        : { found: false, operationId: qOpId }
      );
    }

    const body = await readJsonBody(req);
      return withDbTransaction(async db => {
        const { user } = requireAuth(req, db);
        let synced = 0;
        for (const bill of body.bills || []) {
          processPosBillInDb(db, bill, user);
          synced++;
        }
        return { syncedBills: synced };
      }).then(d => sendJson(res, 200, d));
    }
  }

  if (apiName === 'pos_bill.php' && method === 'POST') {
    const b = await readJsonBody(req);
    return withDbTransaction(async db => {
      const { user } = requireAuth(req, db);
      return processPosBillInDb(db, b, user);
    }).then(d => sendJson(res, 201, d));
  }

  if (apiName === 'delta.php') {
    if (method === 'GET' && action === 'poll_live') {
      const db = loadOrInitDb();
      const { user } = requireAuth(req, db);
      if (user.level !== 'Administrator') throw Object.assign(new Error('Administrator permission required'), { status: 403 });
      return sendJson(res, 200, {
        live: {
          bills: db.store.bills,
          products: db.store.products,
          customers: db.store.customers,
          vendors: db.store.vendors,
          purchases: db.store.purchases,
          allocations: db.store.allocations,
          categories: db.store.categories,
          taxSlabs: db.store.taxSlabs,
          purchaseReturns: db.store.purchaseReturns,
          vendorPayments: db.store.vendorPayments,
          shopTransfers: db.store.shopTransfers,
          shops: db.store.shops,
          shifts: db.store.shifts,
          staff: db.store.staff,
          staffAttendanceLogs: db.store.attendanceLogs,
          attendanceLogs: db.store.attendanceLogs,
          salesReturns: db.store.salesReturns,
          expenses: db.store.expenses,
          staffAdvances: db.store.staffAdvances || [],
          shopRentConfigs: db.store.shopRentConfigs || [],
          shopRentPayments: db.store.shopRentPayments || [],
          ebConfigs: db.store.ebConfigs || [],
          ebBills: db.store.ebBills || [],
          staffAllocations: db.store.staffAllocations || [],
          staffSalarySettlements: db.store.staffSalarySettlements || [],
          baseUnits: db.store.baseUnits,
          schemes: db.store.schemes,
          stockBatches: db.store.stockBatches,
          stockMovements: db.stockMovements || [],
          company: db.store.company,
          ownerWhatsapp: db.store.ownerWhatsapp
        }
      });
    }

    if (method === 'GET' && action === 'operation_receipt') {
      const db = loadOrInitDb();
      const { user } = requireAuth(req, db);
      const qOpId = String(urlObj.searchParams.get('operationId') || '').trim();
      const opKey = qOpId ? `${user.shopId || '__hq__'}::${qOpId}` : '';
      const receipt = (opKey && db.opReceipts && db.opReceipts[opKey]) ? db.opReceipts[opKey] : null;
      return sendJson(res, 200, receipt
        ? { found: true, operationId: qOpId, operationType: receipt.action || 'purchase_inward', entityId: receipt.purchase?.id || '', result: receipt }
        : { found: false, operationId: qOpId }
      );
    }

    const body = await readJsonBody(req);
    return withDbTransaction(async db => {
      const { user } = requireAuth(req, db);

      if (action === 'allocate_stock') {
        if (user.level !== 'Administrator') throw Object.assign(new Error('Administrator permission required'), { status: 403 });
        const productId = String(body.productId || '');
        const allocList = Array.isArray(body.allocations) ? body.allocations : (body.allocation ? [body.allocation] : []);
        const prod = db.store.products.find(p => p.id === productId);
        if (!prod) throw Object.assign(new Error('Product not found.'), { status: 404 });

        const centralMilli = toMilli(prod.centralStock);
        const pending = [];
        let totalAllocMilli = 0;
        for (const alloc of allocList) {
          const sid = String(alloc.toShopId || '').trim();
          const shop = db.store.shops.find(s => s.id === sid);
          if (!shop) throw Object.assign(new Error(`Unknown target shop "${sid}".`), { status: 422 });
          if (String(shop.status).toLowerCase() === 'inactive') throw Object.assign(new Error(`Target shop "${sid}" is inactive.`), { status: 422 });
          const aid = String(alloc.id || `alloc-${Date.now()}`);
          if (db.store.allocations.some(a => a.id === aid)) continue;
          const qMilli = parseSupportedMilli(alloc.qty ?? 0, 'Allocation quantity', false);
          const uLower = String(prod.unit || 'Nos').trim().toLowerCase();
          if (!/^(kg|kgs|kilo|kilogram|g|gm|gms|gram|l|lt|ltr|litre|liter|ml)$/.test(uLower) && qMilli % 1000 !== 0) {
            throw Object.assign(new Error(`Fractional count allocation (${fromMilli(qMilli)} ${prod.unit}) is not allowed.`), { status: 422 });
          }
          totalAllocMilli += qMilli;
          if (totalAllocMilli > MAX_SCHEMA_STOCK_MILLI) throw Object.assign(new Error('Total allocation exceeds schema limit.'), { status: 422 });
          pending.push({ aid, sid, alloc, qMilli });
        }
        if (pending.length === 0) return { action: 'allocate_stock', idempotent: true };
        if (totalAllocMilli > centralMilli) {
          throw Object.assign(new Error(`Allocation (${fromMilli(totalAllocMilli)}) exceeds available HQ stock (${fromMilli(centralMilli)}).`), { status: 422 });
        }
        for (const item of pending) {
          const prevShop = prod.shopStocks?.[item.sid] ?? 0;
          const nextMilli = toMilli(prevShop) + item.qMilli;
          if (nextMilli > MAX_SCHEMA_STOCK_MILLI) throw Object.assign(new Error('Destination stock exceeds limit.'), { status: 422 });
          const nextShop = fromMilli(nextMilli);
          prod.shopStocks = { ...(prod.shopStocks || {}), [item.sid]: nextShop };
          db.shopStockBalances[`${item.sid}:${prod.id}`] = nextShop;
          const q = fromMilli(item.qMilli);
          db.store.allocations.unshift({
            id: item.aid,
            date: item.alloc.date || new Date().toISOString().slice(0, 10),
            fromLocation: 'HQ Warehouse',
            toShopId: item.sid,
            toShopName: item.alloc.toShopName || '',
            productId: prod.id,
            productName: prod.name,
            qty: q,
            unitLabel: prod.unit,
            note: item.alloc.note || ''
          });
          recordMovement(db, 'ALLOCATE', prod.id, 'HQ', item.sid, q, item.aid, user.username, item.alloc.note || 'HQ Allocation');
        }
        prod.centralStock = fromMilli(Math.max(0, centralMilli - totalAllocMilli));
        prod.currentStock = sumShopStocks(prod.shopStocks);
        return { action: 'allocate_stock' };
      }

      if (action === 'return_to_hq') {
        if (user.level !== 'Administrator') requirePerm(user, 'stockUpdate');
        const productId = String(body.productId || '');
        const shopId = user.level === 'Administrator' && body.shopId ? String(body.shopId) : String(user.shopId || '');
        const reqMilli = parseSupportedMilli(body.qty ?? 0, 'Return quantity', false);
        const prod = db.store.products.find(p => p.id === productId);
        if (!prod) throw Object.assign(new Error('Product not found.'), { status: 404 });
        const prevShopMilli = toMilli(prod.shopStocks?.[shopId] ?? 0);
        if (reqMilli > prevShopMilli) {
          throw Object.assign(new Error(`Return quantity (${fromMilli(reqMilli)}) exceeds shop stock (${fromMilli(prevShopMilli)}).`), { status: 422 });
        }
        const nextShop = fromMilli(prevShopMilli - reqMilli);
        prod.shopStocks = { ...(prod.shopStocks || {}), [shopId]: nextShop };
        db.shopStockBalances[`${shopId}:${prod.id}`] = nextShop;
        const nextCentralMilli = toMilli(prod.centralStock) + reqMilli;
        if (nextCentralMilli > MAX_SCHEMA_STOCK_MILLI) throw Object.assign(new Error('Returned stock exceeds limit.'), { status: 422 });
        prod.centralStock = fromMilli(nextCentralMilli);
        prod.currentStock = sumShopStocks(prod.shopStocks);
        const retId = `ret-hq-${Date.now()}-${Math.floor(Math.random() * 900 + 100)}`;
        const retQty = fromMilli(reqMilli);
        db.store.allocations.unshift({
          id: retId,
          date: new Date().toISOString().slice(0, 10),
          fromLocation: shopId,
          toShopId: 'Central',
          toShopName: 'HQ Warehouse',
          productId: prod.id,
          productName: prod.name,
          qty: retQty,
          unitLabel: prod.unit,
          note: body.note || 'Shop -> HQ stock return'
        });
        recordMovement(db, 'SHOP_TO_HQ_RETURN', prod.id, shopId, 'HQ', retQty, retId, user.username, body.note || 'Return to HQ');
        return { action: 'return_to_hq' };
      }

      if (action === 'upsert_product') {
        if (user.level !== 'Administrator') throw Object.assign(new Error('Only Administrator can edit Masters.'), { status: 403 });
        const p = body.product;
        if (!p || !p.id) throw Object.assign(new Error('Invalid product.'), { status: 400 });
        parseSupportedMilli(p.centralStock ?? 0, 'HQ stock', true);
        const idx = db.store.products.findIndex(x => x.id === p.id);
        if (idx >= 0) {
          const oldP = db.store.products[idx];
          if (toMilli(p.centralStock ?? 0) > toMilli(oldP.centralStock ?? 0) && !body.allowHqAuditAdjustment) {
            throw Object.assign(new Error('Use Add Stock / Purchase Receiving or Transfer Stock to add HQ inventory to an existing product.'), { status: 422 });
          }
          const finalShopStocks = body.preserveShopStocks ? (oldP.shopStocks || {}) : (p.shopStocks || {});
          if (!body.preserveShopStocks) {
            for (const [sid, sq] of Object.entries(finalShopStocks)) {
              if (toMilli(sq ?? 0) > toMilli(oldP.shopStocks?.[sid] ?? 0)) {
                throw Object.assign(new Error('Use Purchase Receiving or Transfer Stock to add shop inventory to an existing product.'), { status: 422 });
              }
            }
          }
          const updated = { ...p, shopStocks: finalShopStocks, currentStock: sumShopStocks(finalShopStocks) };
          const diff = detectAuditDiff(oldP, updated);
          if (diff.hqChanged) {
            recordMovement(db, 'HQ_CORRECTION', p.id, diff.newHq >= diff.oldHq ? 'MANUAL_COUNT' : 'HQ', diff.newHq >= diff.oldHq ? 'HQ' : 'MANUAL_COUNT', Math.abs(diff.newHq - diff.oldHq), null, user.username, `HQ ${diff.oldHq} -> ${diff.newHq}`);
            recordAudit(db, 'product', p.id, 'HQ_CORRECTION', user.username, `${p.name}: HQ ${diff.oldHq} -> ${diff.newHq}`, { centralStock: diff.oldHq }, { centralStock: diff.newHq });
          }
          if (Object.keys(diff.priceChanges).length > 0) {
            recordAudit(db, 'product', p.id, 'PRICE_CHANGE', user.username, `${p.name}: price changed`, diff.priceChanges, diff.priceChanges);
          }
          db.store.products[idx] = updated;
        } else {
          const cleanShops = { ...(p.shopStocks || {}) };
          db.store.products.push({ ...p, shopStocks: cleanShops, currentStock: sumShopStocks(cleanShops) });
          if (toMilli(p.centralStock ?? 0) > 0) {
            recordMovement(db, 'OPENING_STOCK', p.id, 'OPENING_BALANCE', 'HQ', Number(p.centralStock), p.id, user.username, `Opening HQ stock ${p.centralStock} ${p.unit || 'Nos'}`);
          }
          for (const [sid, sq] of Object.entries(cleanShops)) {
            if (toMilli(sq ?? 0) > 0) {
              db.shopStockBalances[`${sid}:${p.id}`] = Number(sq);
              recordMovement(db, 'OPENING_STOCK', p.id, 'OPENING_BALANCE', sid, Number(sq), p.id, user.username, `Opening ${sid} stock ${sq}`);
            }
          }
        }
        return { action: 'upsert_product', id: p.id };
      }

      if (action === 'purchase_inward') {
        requirePerm(user, 'purchaseInformation');
        const pur = body.purchase || {};
        const prodPayload = body.product;
        const vendorId = String(pur.vendorId || body.vendor?.id || '').trim();
        const productId = String(pur.productId || prodPayload?.id || '').trim();
        if (!productId || !vendorId) {
          throw Object.assign(new Error('Valid product and supplier from Supplier Masters are required.'), { status: 422 });
        }
        const vendor = db.store.vendors.find(v => v.id === vendorId);
        if (!vendor) throw Object.assign(new Error(`Supplier '${vendorId}' not found.`), { status: 422 });
        db.opReceipts = db.opReceipts || {};
        const opKey = body.operationId ? `${user.shopId || '__hq__'}::${body.operationId}` : '';
        if (opKey && db.opReceipts[opKey]) {
          return { ...db.opReceipts[opKey], idempotent: true, duplicate: true };
        }
        const purId = String(pur.id || `pur-${Date.now()}`);
        const existingPur = db.store.purchases.find(x => x.id === purId);
        if (existingPur) {
          if (existingPur.operationId && body.operationId && existingPur.operationId === body.operationId) {
            return { action: 'purchase_inward', idempotent: true, duplicate: true, purchase: existingPur };
          }
          throw Object.assign(new Error(`Purchase ID '${purId}' already exists with a different operation identity.`), { status: 409 });
        }
        if (body.createProduct && prodPayload) {
          if (user.level !== 'Administrator') throw Object.assign(new Error('Administrator required to create products.'), { status: 403 });
          if (db.store.products.some(x => x.id === productId || (prodPayload.code && x.code === prodPayload.code))) {
            throw Object.assign(new Error('Product ID or code already exists.'), { status: 409 });
          }
          db.store.products.push({ ...prodPayload, centralStock: 0, shopStocks: {}, currentStock: 0 });
        }
        const prod = db.store.products.find(x => x.id === productId);
        if (!prod) throw Object.assign(new Error(`Product '${productId}' not found.`), { status: 422 });

        const rawTarget = String(pur.targetLocation || 'Central').trim();
        const targetLocation = !rawTarget || /^hq$/i.test(rawTarget) || /^central$/i.test(rawTarget) ? 'Central' : rawTarget;
        if (targetLocation !== 'Central') {
          const shop = db.store.shops.find(s => s.id === targetLocation);
          if (!shop || String(shop.status || 'Active') !== 'Active') {
            throw Object.assign(new Error(`Invalid destination shop '${targetLocation}'.`), { status: 422 });
          }
        }
        const packCount = Number(pur.packCount || 0);
        const unitsPerPack = Number(pur.unitsPerPack || 1);
        if (packCount <= 0 || unitsPerPack <= 0) throw Object.assign(new Error('Positive quantity required.'), { status: 422 });
        const totalUnitsAdded = fromMilli(Math.round(packCount * unitsPerPack * 1000));
        const hasSelCost = pur.costPerSelectedUnit !== undefined && pur.costPerSelectedUnit !== null && pur.costPerSelectedUnit !== '';
        const selectedUnitCost = hasSelCost ? Number(pur.costPerSelectedUnit) : Number(pur.costPerUnit || 0) * unitsPerPack;
        const subtotalAmount = Number((hasSelCost ? packCount * selectedUnitCost : totalUnitsAdded * Number(pur.costPerUnit || 0)).toFixed(2));
        const normalizedBaseCost = totalUnitsAdded > 0 ? Number((subtotalAmount / totalUnitsAdded).toFixed(6)) : 0;
        const taxAmount = Number(Number(pur.taxAmount || 0).toFixed(2));
        const otherCharges = Number(Number(pur.otherCharges || 0).toFixed(2));
        const totalAmount = Number((subtotalAmount + taxAmount + otherCharges).toFixed(2));
        const paidAmount = Number(Number(pur.paidAmount || 0).toFixed(2));
        if (paidAmount < 0 || paidAmount > totalAmount + 0.001) {
          throw Object.assign(new Error(`Paid amount ₹${paidAmount} exceeds total ₹${totalAmount}.`), { status: 422 });
        }
        const dueAmount = Number((totalAmount - paidAmount).toFixed(2));
        const paymentStatus = dueAmount <= 0 ? 'PAID' : (paidAmount > 0 ? 'PARTIAL' : 'CREDIT');

        if (targetLocation === 'Central') {
          prod.centralStock = fromMilli(toMilli(prod.centralStock) + toMilli(totalUnitsAdded));
        } else {
          const prevShop = Number(prod.shopStocks?.[targetLocation] || 0);
          const nextShop = fromMilli(toMilli(prevShop) + toMilli(totalUnitsAdded));
          prod.shopStocks = { ...(prod.shopStocks || {}), [targetLocation]: nextShop };
          db.shopStockBalances[`${targetLocation}:${prod.id}`] = nextShop;
          prod.currentStock = sumShopStocks(prod.shopStocks);
        }
        if (normalizedBaseCost > 0) prod.purchasePrice = Number(normalizedBaseCost.toFixed(2));

        vendor.totalPurchased = Number(((vendor.totalPurchased || 0) + totalAmount).toFixed(2));
        vendor.totalPaid = Number(((vendor.totalPaid || 0) + paidAmount).toFixed(2));
        vendor.balanceDue = Number(((vendor.balanceDue || 0) + dueAmount).toFixed(2));

        const savedPur = {
          ...pur,
          id: purId,
          ...(body.operationId ? { operationId: String(body.operationId) } : {}),
          productId: prod.id,
          productName: prod.name,
          vendorId: vendor.id,
          vendorName: vendor.name,
          totalUnitsAdded,
          costPerUnit: normalizedBaseCost,
          selectedUnitCost,
          subtotalAmount,
          taxAmount,
          otherCharges,
          totalAmount,
          paidAmount,
          paymentStatus,
          targetLocation,
        };
        db.store.purchases.unshift(savedPur);
        let vendorPayment;
        if (paidAmount > 0) {
          vendorPayment = {
            id: `vpay-${purId}`,
            date: savedPur.date || new Date().toISOString().slice(0, 10),
            vendorId: vendor.id,
            vendorName: vendor.name,
            purchaseId: purId,
            amount: paidAmount,
            method: savedPur.paymentMode || 'CASH',
            paymentPhase: 'UPFRONT',
            balanceAfter: vendor.balanceDue,
            note: `Upfront payment against ${savedPur.invoiceNo}`
          };
          db.store.vendorPayments.unshift(vendorPayment);
        }
        if (savedPur.lotNo) {
          db.store.stockBatches = db.store.stockBatches || [];
          db.store.stockBatches.push({
            id: `batch-${Date.now()}`,
            batchNo: savedPur.lotNo,
            productId: prod.id,
            productName: prod.name,
            locationId: targetLocation,
            binCode: targetLocation === 'Central' ? 'HQ-RCV' : `${targetLocation}-RCV`,
            qty: totalUnitsAdded,
            unit: prod.unit,
            unitCost: normalizedBaseCost,
            sourceGrnNo: savedPur.invoiceNo,
            status: 'Active'
          });
        }
        recordMovement(db, 'PURCHASE_INWARD', prod.id, `SUPPLIER:${vendor.id}`, targetLocation === 'Central' ? 'HQ' : targetLocation, totalUnitsAdded, purId, user.username, savedPur.notes || savedPur.invoiceNo);
        const resObj = { action: 'purchase_inward', purchase: savedPur, productBalance: prod, vendorBalance: vendor, ...(vendorPayment ? { vendorPayment } : {}) };
        if (opKey) db.opReceipts[opKey] = resObj;
        return resObj;
      }

      if (action === 'upsert_shop_rates') {
        if (user.level !== 'Administrator') throw Object.assign(new Error('Administrator required.'), { status: 403 });
        const prod = db.store.products.find(x => x.id === body.productId);
        if (!prod) throw Object.assign(new Error('Product not found.'), { status: 404 });
        const oldRates = structuredClone(prod.shopRates || {});
        const merged = structuredClone(prod.shopRates || {});
        for (const [sid, subMap] of Object.entries(body.shopRates || {})) {
          merged[sid] = { ...(merged[sid] || {}) };
          for (const [subId, val] of Object.entries(subMap || {})) {
            const sub = (prod.variants || []).find(v => v.id === subId);
            const floor = sub ? Number(sub.rate || 0) : Number(prod.rate || 0);
            if (Number(val) + 0.001 < floor) {
              throw Object.assign(new Error(`Shop price ${val} cannot be below HQ base price ${floor}.`), { status: 422 });
            }
            merged[sid][subId] = Number(val);
          }
        }
        prod.shopRates = merged;
        if (JSON.stringify(oldRates) !== JSON.stringify(merged)) {
          recordAudit(db, 'product', prod.id, 'PRICE_CHANGE', user.username, `${prod.name}: Shop rate updated`, oldRates, merged);
        }
        return { action: 'upsert_shop_rates' };
      }

      if (action === 'cancel_return_bill') {
        requirePerm(user, 'salesReturnInformation');
        const bill = db.store.bills.find(x => x.id === body.billId);
        if (!bill) throw Object.assign(new Error('Bill not found.'), { status: 404 });
        if (bill.status !== 'Cancelled') {
          bill.status = 'Cancelled';
          for (const pu of body.productUpdates || []) {
            const p = db.store.products.find(x => x.id === pu.id);
            if (!p) continue;
            p.shopStocks = pu.shopStocks || p.shopStocks;
            p.currentStock = sumShopStocks(p.shopStocks);
            for (const [sid, sq] of Object.entries(p.shopStocks || {})) {
              db.shopStockBalances[`${sid}:${p.id}`] = sq;
            }
            recordMovement(db, 'SALES_RETURN', p.id, 'CUSTOMER_BILL', bill.shopId, 1, body.salesReturn?.id || bill.id, user.username, 'Full Sales Return');
          }
        }
        if (body.salesReturn && !db.store.salesReturns.some(r => r.id === body.salesReturn.id)) {
          db.store.salesReturns.unshift(body.salesReturn);
        }
        return { action: 'cancel_return_bill' };
      }

      if (action === 'upsert_customer') {
        if (user.level !== 'Administrator') requirePerm(user, 'addCustomer');
        const c = body.customer;
        if (!c || !c.code || !c.name) throw Object.assign(new Error('Invalid customer payload.'), { status: 400 });
        const cleanCode = String(c.code).trim().toUpperCase();
        if (cleanCode === 'F1') throw Object.assign(new Error('Walk-in customer code F1 cannot be overwritten.'), { status: 422 });
        const normPhone = raw => {
          const d = String(raw || '').replace(/\D+/g, '');
          return d.length > 10 ? d.slice(-10) : d;
        };
        const inNorm = normPhone(c.phone1);
        if (inNorm) {
          const dup = (db.store.customers || []).find(
            x => String(x.code || '').toUpperCase() !== cleanCode && String(x.code || '').toUpperCase() !== 'F1' && normPhone(x.phone1) === inNorm
          );
          if (dup) {
            throw Object.assign(new Error(`Customer "${dup.name}" (${dup.code}) already exists for phone number ${c.phone1}.`), { status: 409 });
          }
        }
        const isAdm = user.level === 'Administrator';
        const custObj = {
          code: cleanCode,
          name: String(c.name).trim(),
          tamilName: c.tamilName || '',
          phone1: String(c.phone1 || '').trim(),
          phone2: c.phone2 || '',
          balance: isAdm ? Number(c.balance || 0) : 0,
          points: isAdm ? Number(c.points || 0) : 0,
          customerType: c.customerType === 'Wholesale' ? 'Wholesale' : 'Retail',
          creditLimit: isAdm ? Number(c.creditLimit || 0) : 0,
          totalOrders: isAdm ? Number(c.totalOrders || 0) : 0,
          totalSpent: isAdm ? Number(c.totalSpent || 0) : 0
        };
        db.store.customers = db.store.customers || [];
        const cIdx = db.store.customers.findIndex(x => String(x.code || '').toUpperCase() === cleanCode);
        if (cIdx >= 0) {
          db.store.customers[cIdx] = {
            ...db.store.customers[cIdx],
            name: custObj.name,
            tamilName: custObj.tamilName,
            phone1: custObj.phone1,
            phone2: custObj.phone2,
            customerType: custObj.customerType,
            ...(isAdm ? { balance: custObj.balance, points: custObj.points, creditLimit: custObj.creditLimit } : {})
          };
        } else {
          db.store.customers.push(custObj);
        }
        return { action: 'upsert_customer', code: cleanCode };
      }

      if (action === 'shop_transfer') {
        if (user.level !== 'Administrator') requirePerm(user, 'stockUpdate', 'salesInformation');
        const tr = body.transfer;
        if (!tr || !tr.id) throw Object.assign(new Error('Invalid transfer payload.'), { status: 400 });
        const op = body.operation || (tr.status === 'Received' ? 'receive' : 'dispatch');
        if (!['dispatch', 'receive', 'direct'].includes(op)) {
          throw Object.assign(new Error('Unsupported shop transfer operation.'), { status: 422 });
        }
        if (op === 'direct' && user.level !== 'Administrator') {
          throw Object.assign(new Error('Only Administrator can execute direct transfers.'), { status: 403 });
        }
        if (user.level !== 'Administrator') {
          if (op === 'dispatch' && tr.fromShopId !== user.shopId) {
            throw Object.assign(new Error('Shop cashier can only dispatch transfers from their own shop.'), { status: 403 });
          }
          if (op === 'receive' && tr.toShopId !== user.shopId) {
            throw Object.assign(new Error('Shop cashier can only receive transfers destined to their own shop.'), { status: 403 });
          }
        }
        if (!tr.fromShopId || !tr.toShopId || tr.fromShopId === tr.toShopId) {
          throw Object.assign(new Error('Source and destination must differ.'), { status: 422 });
        }
        const existingIdx = (db.store.shopTransfers || []).findIndex(x => x.id === tr.id);
        const existingTr = existingIdx >= 0 ? db.store.shopTransfers[existingIdx] : null;
        if (!existingTr && op === 'receive' && user.level !== 'Administrator') {
          throw Object.assign(new Error('Forbidden: transfer must be dispatched before receiving.'), { status: 403 });
        }
        if (existingTr) {
          if ((op === 'receive' || op === 'direct') && existingTr.status === 'Received') {
            return { action: 'shop_transfer', idempotent: true };
          }
          if (op === 'dispatch' && (existingTr.status === 'Dispatched' || existingTr.status === 'Received')) {
            return { action: 'shop_transfer', idempotent: true };
          }
          if (existingTr.fromShopId !== tr.fromShopId || existingTr.toShopId !== tr.toShopId) {
            throw Object.assign(new Error('Transfer source/destination shops do not match dispatched ticket.'), { status: 403 });
          }
        }
        const items = Array.isArray(tr.items) && tr.items.length > 0 ? tr.items : [{ productId: tr.productId, qty: tr.qty }];
        for (const it of items) {
          const p = db.store.products.find(x => x.id === it.productId);
          if (!p) throw Object.assign(new Error(`Product ${it.productId} not found.`), { status: 422 });
          const qMilli = parseSupportedMilli(op === 'receive' ? (it.receivedQty ?? it.qty) : it.qty, 'Transfer quantity', false);
          const q = fromMilli(qMilli);
          if (op === 'dispatch' || op === 'direct') {
            const availMilli = toMilli(p.shopStocks?.[tr.fromShopId] ?? 0);
            if (qMilli > availMilli) throw Object.assign(new Error(`Insufficient stock at ${tr.fromShopId}`), { status: 422 });
            const nextFrom = fromMilli(availMilli - qMilli);
            p.shopStocks = { ...(p.shopStocks || {}), [tr.fromShopId]: nextFrom };
            db.shopStockBalances[`${tr.fromShopId}:${p.id}`] = nextFrom;
          }
          if (op === 'receive' || op === 'direct') {
            const nextTo = fromMilli(toMilli(p.shopStocks?.[tr.toShopId] ?? 0) + qMilli);
            p.shopStocks = { ...(p.shopStocks || {}), [tr.toShopId]: nextTo };
            db.shopStockBalances[`${tr.toShopId}:${p.id}`] = nextTo;
          }
          p.currentStock = sumShopStocks(p.shopStocks);
          recordMovement(db, op === 'direct' ? 'SHOP_TO_SHOP' : op === 'dispatch' ? 'TRANSFER_OUT' : 'TRANSFER_IN', p.id, tr.fromShopId, tr.toShopId, q, tr.id, user.username, tr.reason || tr.transferNo);
        }
        const savedTr = { ...tr, status: (op === 'receive' || op === 'direct') ? 'Received' : 'Dispatched' };
        if (existingIdx >= 0) db.store.shopTransfers[existingIdx] = savedTr;
        else db.store.shopTransfers.unshift(savedTr);
        return { action: 'shop_transfer' };
      }

      if (action === 'record_pos_event') {
        const evtType = String(body.type || body.eventType || '').toLowerCase();
        const evtData = body.data && typeof body.data === 'object' ? body.data : {};
        if ((evtType === 'expense' || evtType === 'add_expense') && (evtData.id || body.expense)) {
          const ex = evtData.id ? evtData : body.expense;
          const sid = String(ex.shopId || user.shopId || '');
          if (user.level !== 'Administrator') {
            requirePerm(user, 'manageShopExpenses', 'voucherInformation', 'salesInformation');
            if (sid !== String(user.shopId || '')) throw Object.assign(new Error('Cannot post expense for another shop.'), { status: 403 });
          }
          db.store.expenses = db.store.expenses || [];
          if (!db.store.expenses.some(x => x.id === ex.id)) db.store.expenses.unshift({ ...ex, status: ex.status || 'Recognized' });
          return { action: 'record_pos_event', id: ex.id };
        }
        if (evtType === 'ADD_ADVANCE' && body.advance) {
          db.store.staffAdvances = db.store.staffAdvances || [];
          if (!db.store.staffAdvances.some(x => x.id === body.advance.id)) db.store.staffAdvances.unshift(body.advance);
          if (body.expense) {
            db.store.expenses = db.store.expenses || [];
            if (!db.store.expenses.some(x => x.id === body.expense.id)) db.store.expenses.unshift({ ...body.expense, status: 'Recognized' });
          }
          return { action: 'record_pos_event', id: body.advance.id };
        }
        if (evtType === 'ATTENDANCE_PUNCH' && body.log) {
          db.store.attendanceLogs = db.store.attendanceLogs || [];
          const i = db.store.attendanceLogs.findIndex(x => x.id === body.log.id);
          if (i >= 0) db.store.attendanceLogs[i] = body.log;
          else db.store.attendanceLogs.unshift(body.log);
          return { action: 'record_pos_event' };
        }
        if (evtType === 'UPSERT_SHIFT' && body.shift) {
          if (user.level !== 'Administrator') requirePerm(user, 'manageShopShifts');
          db.store.shifts = db.store.shifts || [];
          const i = db.store.shifts.findIndex(x => x.id === body.shift.id);
          if (i >= 0) db.store.shifts[i] = body.shift;
          else db.store.shifts.push(body.shift);
          return { action: 'record_pos_event' };
        }
        return { action: 'record_pos_event' };
      }

      if (action === 'upsert_shop_rent_config') {
        if (user.level !== 'Administrator') throw Object.assign(new Error('Only HQ Administrator can configure shop rent.'), { status: 403 });
        const cfg = body.config;
        if (!cfg?.shopId || !String(cfg.landlordName || '').trim()) throw Object.assign(new Error('Shop ID and Landlord name required.'), { status: 422 });
        db.store.shopRentConfigs = db.store.shopRentConfigs || [];
        const id = cfg.id || `rent-cfg-${cfg.shopId}`;
        const saved = { ...cfg, id };
        const idx = db.store.shopRentConfigs.findIndex(x => x.shopId === cfg.shopId || x.id === id);
        if (idx >= 0) db.store.shopRentConfigs[idx] = saved;
        else db.store.shopRentConfigs.push(saved);
        return { action: 'upsert_shop_rent_config', id };
      }

      if (action === 'pay_shop_rent') {
        if (user.level !== 'Administrator') throw Object.assign(new Error('Shop Rent payment approval is restricted to HQ Administrator.'), { status: 403 });
        const pay = body.payment;
        if (!pay?.shopId || !pay?.billingMonth) throw Object.assign(new Error('Shop ID and billing month required.'), { status: 422 });
        db.store.shopRentPayments = db.store.shopRentPayments || [];
        const dup = db.store.shopRentPayments.find(x => x.shopId === pay.shopId && x.billingMonth === pay.billingMonth && x.status === 'Paid');
        if (dup) throw Object.assign(new Error(`Shop Rent for ${pay.billingMonth} is already marked Paid.`), { status: 422 });
        const payId = pay.id || `rent-${pay.shopId}-${pay.billingMonth}`;
        const expId = body.expense?.id || `exp-rent-${payId}`;
        db.store.shopRentPayments.unshift({ ...pay, id: payId, status: 'Paid', expenseId: expId });
        db.store.expenses = db.store.expenses || [];
        db.store.expenses.unshift({
          id: expId,
          date: pay.paidDate || new Date().toISOString().slice(0, 10),
          title: body.expense?.title || `Shop Rent (${pay.billingMonth})`,
          category: 'Shop Rent',
          shopId: pay.shopId,
          amount: Number(pay.paidAmount || 0),
          status: 'Recognized',
          sourceModule: 'SHOP_RENT',
          sourceRefId: payId
        });
        return { action: 'pay_shop_rent', id: payId, expenseId: expId };
      }

      if (action === 'upsert_eb_config') {
        const cfg = body.config;
        if (!cfg?.shopId || !String(cfg.tariffName || '').trim()) throw Object.assign(new Error('Shop ID and Tariff name required.'), { status: 422 });
        if (user.level !== 'Administrator') {
          requirePerm(user, 'manageShopExpenses');
          if (cfg.shopId !== user.shopId) throw Object.assign(new Error('Cannot configure EB tariff for another shop.'), { status: 403 });
        }
        db.store.ebConfigs = db.store.ebConfigs || [];
        const id = cfg.id || `eb-cfg-${cfg.shopId}`;
        const idx = db.store.ebConfigs.findIndex(x => x.shopId === cfg.shopId || x.id === id);
        if (idx >= 0) db.store.ebConfigs[idx] = { ...cfg, id };
        else db.store.ebConfigs.push({ ...cfg, id });
        return { action: 'upsert_eb_config', id };
      }

      if (action === 'record_eb_bill') {
        const eb = body.ebBill;
        if (!eb?.shopId || !eb?.billingMonth) throw Object.assign(new Error('Invalid EB bill payload.'), { status: 422 });
        if (user.level !== 'Administrator') {
          requirePerm(user, 'manageShopExpenses');
          if (eb.shopId !== user.shopId) throw Object.assign(new Error('Cannot record EB bill for another shop.'), { status: 403 });
        }
        db.store.ebBills = db.store.ebBills || [];
        db.store.ebBills.unshift(eb);
        if (eb.paymentStatus === 'Paid' && body.expense) {
          db.store.expenses = db.store.expenses || [];
          db.store.expenses.unshift({ ...body.expense, status: 'Recognized' });
        }
        return { action: 'record_eb_bill', id: eb.id };
      }

      if (action === 'pay_eb_bill') {
        const ebId = String(body.ebBillId || '');
        const idx = (db.store.ebBills || []).findIndex(x => x.id === ebId);
        if (idx < 0) throw Object.assign(new Error('EB bill not found.'), { status: 404 });
        const cur = db.store.ebBills[idx];
        if (user.level !== 'Administrator') {
          requirePerm(user, 'manageShopExpenses');
          if (cur.shopId !== user.shopId) throw Object.assign(new Error('Cannot pay EB bill for another shop.'), { status: 403 });
        }
        if (cur.paymentStatus === 'Paid') return { action: 'pay_eb_bill', id: ebId, idempotent: true };
        const expId = body.expense?.id || `exp-eb-${ebId}`;
        db.store.ebBills[idx] = { ...cur, paymentStatus: 'Paid', paidDate: body.paidDate || new Date().toISOString().slice(0, 10), paymentMethod: body.paymentMethod || 'CASH', expenseId: expId };
        db.store.expenses = db.store.expenses || [];
        db.store.expenses.unshift({
          id: expId,
          date: body.paidDate || new Date().toISOString().slice(0, 10),
          title: body.expense?.title || `EB Bill (${cur.billingMonth})`,
          category: 'Electricity (EB)',
          shopId: cur.shopId,
          amount: Number(cur.totalBillAmount || 0),
          status: 'Recognized',
          sourceModule: 'EB_BILL',
          sourceRefId: ebId
        });
        return { action: 'pay_eb_bill', id: ebId, expenseId: expId };
      }

      if (action === 'reverse_expense') {
        const expId = String(body.expenseId || '');
        const reason = String(body.reason || '').trim();
        if (!reason) throw Object.assign(new Error('Reversal reason is required.'), { status: 422 });
        const idx = (db.store.expenses || []).findIndex(x => x.id === expId);
        if (idx < 0) throw Object.assign(new Error('Expense not found.'), { status: 404 });
        const row = db.store.expenses[idx];
        if (user.level !== 'Administrator') {
          requirePerm(user, 'manageShopExpenses');
          if (row.shopId !== user.shopId) throw Object.assign(new Error('Cannot reverse expense of another shop.'), { status: 403 });
          if (row.sourceModule === 'SHOP_RENT' || row.sourceModule === 'SALARY_SETTLEMENT') {
            throw Object.assign(new Error('Only HQ Administrator can reverse rent or salary settlement expenses.'), { status: 403 });
          }
        }
        db.store.expenses[idx] = { ...row, status: 'Reversed', reversalReason: reason, updatedBy: user.username };
        return { action: 'reverse_expense', id: expId };
      }

      if (action === 'upsert_staff_allocation') {
        const al = body.allocation;
        if (!al?.staffId || !al?.shopId || !al?.shiftId) throw Object.assign(new Error('Staff, shop and shift required.'), { status: 422 });
        if (user.level !== 'Administrator') {
          requirePerm(user, 'manageShopShifts');
          if (al.shopId !== user.shopId) throw Object.assign(new Error('Cannot allocate staff for another shop.'), { status: 403 });
        }
        db.store.staffAllocations = db.store.staffAllocations || [];
        if (body.replaceExistingActive) {
          db.store.staffAllocations = db.store.staffAllocations.map(x =>
            x.staffId === al.staffId && x.status === 'Active' ? { ...x, status: 'Ended' } : x
          );
        }
        const i = db.store.staffAllocations.findIndex(x => x.id === al.id);
        if (i >= 0) db.store.staffAllocations[i] = al;
        else db.store.staffAllocations.unshift(al);
        if (al.allocationType === 'Permanent' && al.status === 'Active') {
          const stIdx = (db.store.staff || []).findIndex(s => s.id === al.staffId);
          if (stIdx >= 0) db.store.staff[stIdx] = { ...db.store.staff[stIdx], shopId: al.shopId, shiftId: al.shiftId };
        }
        return { action: 'upsert_staff_allocation', id: al.id };
      }

      if (action === 'settle_staff_salary') {
        if (user.level !== 'Administrator') throw Object.assign(new Error('Salary settlement approval is restricted to HQ Administrator.'), { status: 403 });
        const stl = body.settlement;
        if (!stl?.staffId || !stl?.billingMonth) throw Object.assign(new Error('Staff ID and billing month required.'), { status: 422 });
        db.store.staffSalarySettlements = db.store.staffSalarySettlements || [];
        const dup = db.store.staffSalarySettlements.find(x => x.staffId === stl.staffId && x.billingMonth === stl.billingMonth && x.status === 'Settled');
        if (dup) throw Object.assign(new Error('Salary already settled for this staff and month.'), { status: 422 });
        db.store.staffSalarySettlements.unshift({ ...stl, status: 'Settled' });
        if (body.expense && Number(stl.expensePostedAmount || 0) > 0) {
          db.store.expenses = db.store.expenses || [];
          db.store.expenses.unshift({ ...body.expense, status: 'Recognized' });
        }
        return { action: 'settle_staff_salary', id: stl.id };
      }

      return { action: action || 'ok' };
    }).then(d => sendJson(res, 200, d));
  }

  return sendJson(res, 404, { error: `Unknown staging endpoint: ${apiName}` });
}

const QA_INJECT_SCRIPT = `
<style>
  #qa-staging-ribbon { position: fixed; bottom: 8px; left: 50%; transform: translateX(-50%); z-index: 99999;
    background: #92400E; color: #FEF3C7; font: 700 11px/1.2 system-ui,sans-serif; padding: 4px 10px;
    border-radius: 999px; border: 1px solid #F59E0B; pointer-events: none; opacity: 0.92; letter-spacing: .04em; }
</style>
<script>
  // Sandbox external WhatsApp/payment redirects in QA staging
  window.__qaBlockedExternalOpens = [];
  window.open = function(url) { window.__qaBlockedExternalOpens.push(String(url || '')); return null; };
  window.addEventListener('DOMContentLoaded', () => {
    const b = document.createElement('div');
    b.id = 'qa-staging-ribbon';
    b.textContent = 'QA / STAGING (ISOLATED — SYNTHETIC FIXTURES)';
    document.body.appendChild(b);
  });
</script>`;

function serveStatic(req, res, urlObj) {
  let reqPath = decodeURIComponent(urlObj.pathname);
  if (reqPath === '/') reqPath = '/index.html';
  let fullPath = path.join(DIST_DIR, reqPath);
  if (!fullPath.startsWith(DIST_DIR) || !fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
    fullPath = path.join(DIST_DIR, 'index.html');
  }
  const ext = path.extname(fullPath);
  const mime = MIME_TYPES[ext] || 'application/octet-stream';
  if (ext === '.html') {
    let html = fs.readFileSync(fullPath, 'utf8');
    html = html.replace('</head>', `${QA_INJECT_SCRIPT}\n</head>`);
    res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'no-store' });
    res.end(html);
    return;
  }
  res.writeHead(200, { 'Content-Type': mime });
  fs.createReadStream(fullPath).pipe(res);
}

const server = http.createServer(async (req, res) => {
  try {
    const urlObj = new URL(req.url || '/', `http://${HOST}:${PORT}`);
    if (urlObj.pathname.startsWith('/api/')) {
      await handleApi(req, res, urlObj);
      return;
    }
    serveStatic(req, res, urlObj);
  } catch (err) {
    const status = err?.status || 500;
    sendJson(res, status, { error: err?.message || 'Staging error' });
  }
});

// Ensure clean DB exists at boot
loadOrInitDb();

server.listen(PORT, HOST, () => {
  console.log(`Barakah Bepaar QA Staging listening at http://${HOST}:${PORT} (isolated local DB: ${DB_PATH})`);
});
