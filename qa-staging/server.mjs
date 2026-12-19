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
      Object.assign(db, fresh);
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
        const shop = db.store.shops.find(s => s.id === user.shopId);
        return {
          token,
          user: {
            username: user.username,
            role: user.level,
            level: user.level,
            shopId: user.shopId,
            shopCode: shop?.code || 'SH1'
          },
          permissions: user.permissions
        };
      }).then(data => sendJson(res, 200, data));
    }
    if (method === 'GET' && action === 'me') {
      const db = loadOrInitDb();
      const { user } = requireAuth(req, db);
      const shop = db.store.shops.find(s => s.id === user.shopId);
      return sendJson(res, 200, {
        user: {
          username: user.username,
          role: user.level,
          level: user.level,
          shopId: user.shopId,
          shopCode: shop?.code || 'SH1'
        },
        permissions: user.permissions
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

  if (apiName === 'store.php') {
    if (method === 'GET') {
      const db = loadOrInitDb();
      requireAuth(req, db);
      return sendJson(res, 200, { empty: false, store: db.store });
    }
    if (method === 'POST') {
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
      requireAuth(req, db);
      return sendJson(res, 200, {
        serverTime: new Date().toISOString(),
        catalog: {
          shops: db.store.shops,
          categories: db.store.categories,
          taxSlabs: db.store.taxSlabs,
          products: db.store.products,
          customers: db.store.customers,
          vendors: db.store.vendors,
          shopTransfers: db.store.shopTransfers,
          shifts: db.store.shifts,
          staff: db.store.staff,
          attendanceLogs: db.store.attendanceLogs,
          ownerWhatsapp: db.store.ownerWhatsapp,
          company: db.store.company,
          baseUnits: db.store.baseUnits,
          schemes: db.store.schemes
        }
      });
    }
    if (method === 'POST') {
      const body = await readJsonBody(req);
      return withDbTransaction(async db => {
        requireAuth(req, db);
        return { syncedBills: (body.bills || []).length };
      }).then(d => sendJson(res, 200, d));
    }
  }

  if (apiName === 'pos_bill.php' && method === 'POST') {
    const b = await readJsonBody(req);
    return withDbTransaction(async db => {
      const { user } = requireAuth(req, db);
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
        recordMovement(db, 'SALE', p.id, shopId, 'CUSTOMER_BILL', baseQ, b.id, user.username, 'POS Billing');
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
          attendanceLogs: db.store.attendanceLogs,
          salesReturns: db.store.salesReturns,
          expenses: db.store.expenses,
          baseUnits: db.store.baseUnits,
          schemes: db.store.schemes,
          company: db.store.company,
          ownerWhatsapp: db.store.ownerWhatsapp
        }
      });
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
          const finalShopStocks = body.preserveShopStocks ? (oldP.shopStocks || {}) : (p.shopStocks || {});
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
          db.store.products.push({ ...p, currentStock: sumShopStocks(p.shopStocks || {}) });
        }
        return { action: 'upsert_product', id: p.id };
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

      if (action === 'shop_transfer') {
        const tr = body.transfer;
        if (!tr || !tr.id) throw Object.assign(new Error('Invalid transfer payload.'), { status: 400 });
        for (const pu of body.productUpdates || []) {
          const p = db.store.products.find(x => x.id === pu.id);
          if (p) {
            p.shopStocks = pu.shopStocks || p.shopStocks;
            p.currentStock = sumShopStocks(p.shopStocks);
            for (const [sid, sq] of Object.entries(p.shopStocks || {})) {
              db.shopStockBalances[`${sid}:${p.id}`] = sq;
            }
          }
        }
        const idx = db.store.shopTransfers.findIndex(x => x.id === tr.id);
        if (idx >= 0) db.store.shopTransfers[idx] = tr;
        else db.store.shopTransfers.unshift(tr);
        recordMovement(db, tr.status === 'Received' ? 'IST_RECEIVE' : 'IST_DISPATCH', tr.productId, tr.fromShopId, tr.toShopId, tr.qty, tr.id, user.username, tr.reason || tr.transferNo);
        return { action: 'shop_transfer' };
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
