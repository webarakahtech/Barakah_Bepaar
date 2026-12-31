'use strict';

const crypto = require('node:crypto');
const { CONTRACT_VERSION, SQLITE_SCHEMA_VERSION } = require('./schema.cjs');

const MAX_SCHEMA_STOCK_QTY = 999999999.999;
const MAX_SCHEMA_STOCK_MILLI = 999999999999;

const VOLATILE_FINGERPRINT_KEYS = new Set([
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
  'baseRevision'
]);

const VALID_OP_TYPES = new Set([
  'pos_bill',
  'purchase_inward',
  'allocate_stock',
  'return_to_hq',
  'shop_transfer',
  'collect_udhar',
  'cancel_return_bill',
  'vendor_payment',
  'record_pos_event',
  'upsert_customer',
  'upsert_product',
  'upsert_shop_rates',
  'stock_adjust',
  'upsert_staff_allocation',
  'upsert_eb_config',
  'record_eb_bill',
  'pay_eb_bill'
]);

const DEVICE_ID_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const OP_ID_RE = /^[A-Za-z0-9._:-]{1,64}$/;

function createTypedError(code, message, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function round2(n) {
  if (!Number.isFinite(n)) return 0;
  return Math.sign(n) * Math.round(Math.abs(n) * 100 + 1e-9) / 100;
}

function roundRate6(n) {
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n * 1000000 + 1e-9) / 1000000;
}

function toMilliUnits(qty) {
  const n = Number(qty);
  if (!Number.isFinite(n)) return 0;
  return Math.round((n + Number.EPSILON) * 1000);
}

function fromMilliUnits(milli) {
  return Number((Number(milli || 0) / 1000).toFixed(3));
}

function toPaise(amount) {
  if (typeof amount === 'string') {
    const trimmed = amount.trim();
    const m = trimmed.match(/^(-?)(\d+)(?:\.(\d+))?$/);
    if (m) {
      const sign = m[1] === '-' ? -1 : 1;
      const whole = parseInt(m[2], 10);
      const frac = m[3] || '';
      const two = frac.slice(0, 2).padEnd(2, '0');
      const third = frac.length >= 3 ? parseInt(frac[2], 10) : 0;
      return sign * (whole * 100 + parseInt(two, 10) + (third >= 5 ? 1 : 0));
    }
  }
  const n = Number(amount);
  if (!Number.isFinite(n)) return 0;
  return Math.sign(n) * Math.round(Math.abs(n) * 100 + 1e-9);
}

function fromPaise(paise) {
  return Number((Number(paise || 0) / 100).toFixed(2));
}

function canonicalizeValue(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    return Object.is(value, -0) ? 0 : value;
  }
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : canonicalizeValue(item)));
  }
  const out = {};
  const keys = Object.keys(value).sort();
  for (const key of keys) {
    if (VOLATILE_FINGERPRINT_KEYS.has(key)) continue;
    const v = value[key];
    if (v === undefined) continue;
    out[key] = canonicalizeValue(v);
  }
  return out;
}

function computeOperationFingerprint(opType, payload) {
  const cleanOpType = String(opType || '').trim();
  if (!cleanOpType) {
    throw createTypedError('ERR_INVALID_OP_TYPE', 'opType is required to compute operation fingerprint.');
  }
  const canonical = {
    opType: cleanOpType,
    payload: canonicalizeValue(payload && typeof payload === 'object' ? payload : {})
  };
  return crypto.createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex');
}

function generateOperationId(prefix = 'bill') {
  const cleanPrefix = String(prefix || 'op').replace(/[^A-Za-z0-9._:-]/g, '').slice(0, 16) || 'op';
  const rand = crypto.randomUUID().replace(/-/g, '').slice(0, 16);
  return `${cleanPrefix}-${Date.now()}-${rand}`.slice(0, 64);
}

function validateOperationId(rawOpId) {
  if (typeof rawOpId !== 'string') {
    throw createTypedError('ERR_INVALID_OPERATION_ID', 'operationId must be a string.');
  }
  const trimmed = rawOpId.trim();
  if (!trimmed || trimmed.length > 64 || !OP_ID_RE.test(trimmed)) {
    throw createTypedError(
      'ERR_INVALID_OPERATION_ID',
      'operationId must be 1..64 characters matching [A-Za-z0-9._:-]+.'
    );
  }
  return trimmed;
}

function validateDeviceId(rawDeviceId) {
  if (typeof rawDeviceId !== 'string') {
    throw createTypedError('ERR_INVALID_DEVICE_ID', 'deviceId must be a string.');
  }
  const trimmed = rawDeviceId.trim();
  if (!DEVICE_ID_RE.test(trimmed)) {
    throw createTypedError(
      'ERR_INVALID_DEVICE_ID',
      'deviceId must be 1..64 characters matching [A-Za-z0-9._:-]+.'
    );
  }
  return trimmed;
}

function getOrCreateDeviceId(db) {
  const existing = db
    .prepare("SELECT setting_value_json FROM local_app_settings WHERE setting_key = 'device_id'")
    .get();
  if (existing && typeof existing.setting_value_json === 'string') {
    try {
      const parsed = JSON.parse(existing.setting_value_json);
      if (typeof parsed === 'string' && DEVICE_ID_RE.test(parsed)) {
        return parsed;
      }
    } catch {
      // Regenerate below
    }
  }
  const generated = `dev-${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const nowIso = new Date().toISOString();
  db.prepare(
    `INSERT INTO local_app_settings (setting_key, setting_value_json, updated_at)
     VALUES ('device_id', ?, ?)
     ON CONFLICT(setting_key) DO UPDATE SET setting_value_json = excluded.setting_value_json, updated_at = excluded.updated_at`
  ).run(JSON.stringify(generated), nowIso);
  return generated;
}

function normalizeAuthScope(authScope) {
  if (!authScope || typeof authScope !== 'object') {
    throw createTypedError('ERR_UNAUTHORIZED_SCOPE', 'Authenticated scope is required.');
  }
  const username = typeof authScope.username === 'string' ? authScope.username.trim().toUpperCase() : '';
  const role = authScope.role || authScope.level;
  const shopId = typeof authScope.shopId === 'string' ? authScope.shopId.trim() : '';

  if (!username) {
    throw createTypedError('ERR_UNAUTHORIZED_SCOPE', 'Authenticated username is required.');
  }
  if (role !== 'Administrator' && role !== 'User') {
    throw createTypedError('ERR_UNAUTHORIZED_SCOPE', `Invalid authenticated role: ${String(role)}`);
  }
  if (role === 'User' && (!shopId || shopId === '__hq__' || shopId.toLowerCase() === 'central')) {
    throw createTypedError('ERR_UNAUTHORIZED_SCOPE', 'Branch User scope requires an assigned shopId.');
  }
  const resolvedShopId = shopId || (role === 'Administrator' ? 'Central' : '');
  const deviceId = authScope.deviceId ? validateDeviceId(authScope.deviceId) : undefined;
  return {
    username,
    role,
    shopId: resolvedShopId,
    viewShopProfit: role === 'Administrator' || Boolean(authScope.viewShopProfit),
    ...(deviceId ? { deviceId } : {})
  };
}

// --- UOM & Quantity Helpers (aligned with web/src/lib/uom.ts & api/stock_rules.php) ---

const PACK_CONTAINER_TOKENS = new Set([
  'box', 'boxes', 'bag', 'bags', 'pack', 'packs', 'pkt', 'dozen', 'doz',
  'tin', 'tins', 'can', 'cans', 'carton', 'cartons', 'ctn', 'crate', 'crates',
  'jar', 'jars', 'bottle', 'bottles', 'tray', 'trays', 'sack', 'sacks', 'bundle', 'bundles'
]);

function inferUomMetadata(unitName, code) {
  const u = String(unitName || '').trim().toLowerCase();
  const c = String(code || '').trim().toUpperCase();
  if (c === 'U-01' || ['kg', 'kgs', 'kilo', 'kilogram', 'kilograms'].includes(u)) {
    return { semanticType: 'weight', canonicalCode: 'KG' };
  }
  if (c === 'U-02' || ['g', 'gm', 'gms', 'gram', 'grams'].includes(u)) {
    return { semanticType: 'weight', canonicalCode: 'G' };
  }
  if (c === 'U-03' || ['l', 'lt', 'ltr', 'ltrs', 'litre', 'liter', 'litres', 'liters'].includes(u)) {
    return { semanticType: 'volume', canonicalCode: 'L' };
  }
  if (c === 'U-04' || ['ml', 'millilitre', 'milliliter'].includes(u)) {
    return { semanticType: 'volume', canonicalCode: 'ML' };
  }
  if (c === 'U-05' || ['nos', 'no', 'pcs', 'pc', 'piece', 'pieces'].includes(u)) {
    return { semanticType: 'count', canonicalCode: 'NOS', isDefaultCount: true };
  }
  if (c === 'U-06' || ['box', 'boxes'].includes(u)) {
    return { semanticType: 'pack', canonicalCode: 'BOX' };
  }
  if (c === 'U-07' || ['bag', 'bags', 'sack', 'sacks'].includes(u)) {
    return { semanticType: 'pack', canonicalCode: 'BAG' };
  }
  if (c === 'U-08' || ['pack', 'packs', 'pkt'].includes(u)) {
    return { semanticType: 'pack', canonicalCode: 'PACK' };
  }
  if (c === 'U-09' || ['dozen', 'doz'].includes(u)) {
    return { semanticType: 'pack', canonicalCode: 'DOZEN' };
  }
  if (PACK_CONTAINER_TOKENS.has(u)) {
    return { semanticType: 'pack', canonicalCode: u.replace(/s$/, '').toUpperCase() };
  }
  return { semanticType: 'count' };
}

function resolveUomDefinition(unit, baseUnits, baseUnitId, productBaseUnit) {
  const norm = String(unit || '').trim().toLowerCase();
  const normProdBase = String(productBaseUnit || '').trim().toLowerCase();
  const effectiveBaseUnitId =
    baseUnitId && (!normProdBase || !norm || norm === normProdBase)
      ? baseUnitId
      : undefined;

  if (Array.isArray(baseUnits) && baseUnits.length > 0) {
    const byId = effectiveBaseUnitId ? baseUnits.find((b) => b.id && b.id === effectiveBaseUnitId) : undefined;
    const byName = !byId && norm ? baseUnits.find((b) => String(b.name || '').trim().toLowerCase() === norm) : undefined;
    const found = byId || byName;
    if (found) {
      const inferred = inferUomMetadata(found.name, found.code);
      return {
        semanticType: found.semanticType || found.semantic_type || inferred.semanticType,
        canonicalCode: found.canonicalCode || found.canonical_code || inferred.canonicalCode,
        name: found.name
      };
    }
  }
  const inferred = inferUomMetadata(unit);
  return { ...inferred, name: String(unit || '').trim() || 'Nos' };
}

function getCanonicalUnitToken(unit, baseUnits, baseUnitId, productBaseUnit) {
  const def = resolveUomDefinition(unit, baseUnits, baseUnitId, productBaseUnit);
  if (def.canonicalCode) return String(def.canonicalCode).toLowerCase();
  return String(unit || '').trim().toLowerCase();
}

function getUomFamily(unit, baseUnits, baseUnitId, productBaseUnit) {
  const def = resolveUomDefinition(unit, baseUnits, baseUnitId, productBaseUnit);
  if (def.semanticType === 'weight') return 'weight';
  if (def.semanticType === 'volume') return 'volume';
  return 'count';
}

function isDiscreteSellingUnit(unit, baseUnits, baseUnitId, productBaseUnit) {
  return getUomFamily(unit, baseUnits, baseUnitId, productBaseUnit) === 'count';
}

function getUnitFactorRatio(selectedUnit, baseUnit, boxSize = 1, baseUnits = [], baseUnitId = undefined, packContentUnit = undefined) {
  const selDef = resolveUomDefinition(selectedUnit, baseUnits, baseUnitId, baseUnit);
  const baseDef = resolveUomDefinition(baseUnit, baseUnits, baseUnitId, baseUnit);
  const sel = getCanonicalUnitToken(selectedUnit, baseUnits, baseUnitId, baseUnit);
  const base = getCanonicalUnitToken(baseUnit, baseUnits, baseUnitId, baseUnit);
  const pack = Math.max(1, Number(boxSize) || 1);
  const baseIsPack = baseDef.semanticType
    ? baseDef.semanticType === 'pack'
    : PACK_CONTAINER_TOKENS.has(base);
  const selIsPack = selDef.semanticType
    ? selDef.semanticType === 'pack'
    : PACK_CONTAINER_TOKENS.has(sel);
  const contentCanon = packContentUnit && String(packContentUnit).trim()
    ? getCanonicalUnitToken(packContentUnit, baseUnits)
    : '';

  if (sel === base || sel === '') return { num: 1, den: 1, factor: 1 };

  const isSingleCountSel = sel === 'nos' || sel === 'pack' || selDef.semanticType === 'count';

  if (selIsPack) {
    if (sel === 'pack') {
      if (baseIsPack) {
        return { num: 1, den: pack, factor: Number((1 / pack).toFixed(8)) };
      }
      return { num: 1, den: 1, factor: 1 };
    }
    if (sel === 'dozen') {
      if (baseIsPack) {
        return { num: 12, den: pack, factor: Number((12 / pack).toFixed(8)) };
      }
      return { num: 12, den: 1, factor: 12 };
    }
    if (baseIsPack) {
      return { num: 1, den: 1, factor: 1 };
    }
    return { num: pack, den: 1, factor: pack };
  }

  if (
    (base === 'kg' || (baseDef.semanticType === 'weight' && !['g', 'gram', 'grams'].includes(base) && !baseIsPack)) &&
    ['g', 'gram', 'grams'].includes(sel)
  ) {
    return { num: 1, den: 1000, factor: 0.001 };
  }
  if (['g', 'gram', 'grams'].includes(base) && sel === 'kg') {
    return { num: 1000, den: 1, factor: 1000 };
  }

  if (
    (base === 'l' || ['ltr', 'litre', 'liter'].includes(base) || (baseDef.semanticType === 'volume' && base !== 'ml' && !baseIsPack)) &&
    sel === 'ml'
  ) {
    return { num: 1, den: 1000, factor: 0.001 };
  }
  if (base === 'ml' && ['l', 'ltr', 'litre', 'liter'].includes(sel)) {
    return { num: 1000, den: 1, factor: 1000 };
  }

  if (base === 'dozen' && isSingleCountSel) {
    return { num: 1, den: 12, factor: Number((1 / 12).toFixed(8)) };
  }
  if (baseIsPack) {
    if (contentCanon === 'g' && sel === 'kg') {
      return { num: 1000, den: pack, factor: Number((1000 / pack).toFixed(8)) };
    }
    if (contentCanon === 'ml' && sel === 'l') {
      return { num: 1000, den: pack, factor: Number((1000 / pack).toFixed(8)) };
    }
    if (sel === 'kg' || sel === 'l' || isSingleCountSel || (contentCanon && sel === contentCanon)) {
      return { num: 1, den: pack, factor: Number((1 / pack).toFixed(8)) };
    }
    if (sel === 'g' || sel === 'ml') {
      if (contentCanon === 'g' || contentCanon === 'ml') {
        return { num: 1, den: pack, factor: Number((1 / pack).toFixed(8)) };
      }
      const den = pack * 1000;
      return { num: 1, den, factor: Number((1 / den).toFixed(8)) };
    }
  }

  return { num: 1, den: 1, factor: 1 };
}

function isRateBelowFloor(rate, floor) {
  if (!Number.isFinite(floor) || floor <= 0) return false;
  if (!Number.isFinite(rate) || rate < 0) return true;
  const tolerance = floor < 1 ? Math.min(1e-5, floor * 0.001) : 0.009;
  return rate + tolerance < floor;
}

function computeInvoiceRoundOffPaise(rawPaise) {
  const safeRaw = Math.max(0, Math.round(Number(rawPaise) || 0));
  if (safeRaw === 0) return { netPaise: 0, roundOffPaise: 0 };
  if (safeRaw < 100) return { netPaise: safeRaw, roundOffPaise: 0 };
  const rem = safeRaw % 100;
  const roundedRupees = Math.floor(safeRaw / 100) + (rem >= 50 ? 1 : 0);
  const netPaise = roundedRupees * 100;
  return {
    netPaise,
    roundOffPaise: netPaise - safeRaw
  };
}

function computeCardSurchargePaise(preSurchargeRawPaise, surchargePercent) {
  const preRound = computeInvoiceRoundOffPaise(preSurchargeRawPaise);
  const pct = Number.isFinite(surchargePercent) && surchargePercent > 0 ? surchargePercent : 0;
  if (pct <= 0 || preRound.netPaise <= 0) {
    return {
      preSurchargeNetPaise: preRound.netPaise,
      surchargePaise: 0,
      netPaise: preRound.netPaise,
      roundOffPaise: preRound.roundOffPaise
    };
  }
  const surchargePaise = Math.round((preRound.netPaise * pct) / 100);
  const finalRound = computeInvoiceRoundOffPaise(preSurchargeRawPaise + surchargePaise);
  return {
    preSurchargeNetPaise: preRound.netPaise,
    surchargePaise,
    netPaise: finalRound.netPaise,
    roundOffPaise: finalRound.roundOffPaise
  };
}

function resolveProductFloorRate(productRow, variantRow, ratio, shopId) {
  const pickMinPositive = (candidates) => {
    const pos = candidates.filter((v) => typeof v === 'number' && Number.isFinite(v) && v > 0);
    return pos.length > 0 ? Math.min(...pos) : 0;
  };

  let shopFloorOverride = 0;
  if (shopId && productRow.shop_rates_json) {
    try {
      const shopRates = JSON.parse(productRow.shop_rates_json);
      const subKey = variantRow ? variantRow.id : '__base__';
      const val = Number(shopRates?.[shopId]?.[subKey] || 0);
      if (Number.isFinite(val) && val > 0) {
        shopFloorOverride = val;
      }
    } catch {
      // Ignore invalid JSON
    }
  }

  if (variantRow) {
    const vMin = pickMinPositive([
      Number(variantRow.rate_precision || fromPaise(variantRow.rate_paise)),
      Number(variantRow.branch_rate_precision || fromPaise(variantRow.branch_rate_paise)),
      Number(variantRow.wholesale_rate_precision || fromPaise(variantRow.wholesale_rate_paise))
    ]);
    const baseFloor = vMin > 0 ? vMin : Number(variantRow.rate_precision || fromPaise(variantRow.rate_paise));
    return roundRate6(Math.max(0, shopFloorOverride > 0 ? Math.min(baseFloor, shopFloorOverride) : baseFloor));
  }

  const pMin = pickMinPositive([
    Number(productRow.rate_precision || fromPaise(productRow.rate_paise)),
    Number(productRow.branch_rate_precision || fromPaise(productRow.branch_rate_paise)),
    Number(productRow.wholesale_rate_precision || fromPaise(productRow.wholesale_rate_paise))
  ]);
  const scaled = (pMin * ratio.num) / ratio.den;
  return roundRate6(Math.max(0, shopFloorOverride > 0 && ratio.num === ratio.den ? Math.min(scaled, shopFloorOverride) : scaled));
}

function resolveLineTax(lineTotalPaise, taxSlabId, taxSlabsById, isGstBill, itemInput) {
  if (!isGstBill) {
    return {
      taxSlabId: String(taxSlabId || '').trim(),
      taxPercent: 0,
      cessPercent: 0,
      cgstRate: 0,
      sgstRate: 0,
      cessRate: 0,
      taxClassification: 'NON_GST',
      cgstPaise: 0,
      sgstPaise: 0,
      cessPaise: 0
    };
  }

  const cleanSlabId = String(taxSlabId || '').trim();
  if (taxSlabsById.size > 0) {
    if (!cleanSlabId) {
      throw createTypedError(
        'ERR_MISSING_TAX_SLAB',
        'Missing GST tax slab configuration on product for GST billing.'
      );
    }
    const slab = taxSlabsById.get(cleanSlabId.toUpperCase());
    if (!slab) {
      throw createTypedError(
        'ERR_UNKNOWN_TAX_SLAB',
        `Unknown or deleted GST tax slab '${cleanSlabId}' cannot be billed on a GST invoice.`
      );
    }
    const cgstRate = Math.max(0, Number(slab.cgst || 0));
    const sgstRate = Math.max(0, Number(slab.sgst || 0));
    const cessRate = Math.max(0, Number(slab.cess || 0));
    const totalPct = Number((cgstRate + sgstRate + cessRate).toFixed(4));
    let cls = String(slab.tax_classification || '').trim().toUpperCase();
    if (totalPct > 0.0001) {
      cls = 'TAXABLE';
    } else if (!['EXEMPT', 'NIL_RATED', 'ZERO_RATED', 'NON_GST'].includes(cls)) {
      throw createTypedError(
        'ERR_INVALID_TAX_CLASSIFICATION',
        `Zero-rate GST tax slab '${slab.id}' requires explicit taxClassification.`
      );
    }
    if (lineTotalPaise <= 0 || totalPct <= 0) {
      return {
        taxSlabId: slab.id,
        taxPercent: Number((cgstRate + sgstRate).toFixed(4)),
        cessPercent: Number(cessRate.toFixed(4)),
        cgstRate,
        sgstRate,
        cessRate,
        taxClassification: cls,
        cgstPaise: 0,
        sgstPaise: 0,
        cessPaise: 0
      };
    }
    const taxable = lineTotalPaise / (1 + totalPct / 100);
    return {
      taxSlabId: slab.id,
      taxPercent: Number((cgstRate + sgstRate).toFixed(4)),
      cessPercent: Number(cessRate.toFixed(4)),
      cgstRate,
      sgstRate,
      cessRate,
      taxClassification: cls,
      cgstPaise: Math.round(taxable * (cgstRate / 100)),
      sgstPaise: Math.round(taxable * (sgstRate / 100)),
      cessPaise: Math.round(taxable * (cessRate / 100))
    };
  }

  // Fallback when tax slabs catalog has not been populated yet in local cache
  const cgstRate = Number(itemInput.cgstRate ?? (Number(itemInput.taxPercent || 0) / 2)) || 0;
  const sgstRate = Number(itemInput.sgstRate ?? (Number(itemInput.taxPercent || 0) / 2)) || 0;
  const cessRate = Number(itemInput.cessRate ?? itemInput.cessPercent ?? 0) || 0;
  const totalPct = Number((cgstRate + sgstRate + cessRate).toFixed(4));
  const cls = String(itemInput.taxClassification || (totalPct > 0 ? 'TAXABLE' : 'EXEMPT')).toUpperCase();
  if (
    typeof itemInput.cgstAmount === 'number' ||
    typeof itemInput.sgstAmount === 'number' ||
    typeof itemInput.cessAmount === 'number'
  ) {
    return {
      taxSlabId: cleanSlabId,
      taxPercent: Number((cgstRate + sgstRate).toFixed(4)),
      cessPercent: Number(cessRate.toFixed(4)),
      cgstRate,
      sgstRate,
      cessRate,
      taxClassification: cls,
      cgstPaise: toPaise(itemInput.cgstAmount || 0),
      sgstPaise: toPaise(itemInput.sgstAmount || 0),
      cessPaise: toPaise(itemInput.cessAmount || 0)
    };
  }
  if (lineTotalPaise <= 0 || totalPct <= 0) {
    return {
      taxSlabId: cleanSlabId,
      taxPercent: Number((cgstRate + sgstRate).toFixed(4)),
      cessPercent: Number(cessRate.toFixed(4)),
      cgstRate,
      sgstRate,
      cessRate,
      taxClassification: cls,
      cgstPaise: 0,
      sgstPaise: 0,
      cessPaise: 0
    };
  }
  const taxable = lineTotalPaise / (1 + totalPct / 100);
  return {
    taxSlabId: cleanSlabId,
    taxPercent: Number((cgstRate + sgstRate).toFixed(4)),
    cessPercent: Number(cessRate.toFixed(4)),
    cgstRate,
    sgstRate,
    cessRate,
    taxClassification: cls,
    cgstPaise: Math.round(taxable * (cgstRate / 100)),
    sgstPaise: Math.round(taxable * (sgstRate / 100)),
    cessPaise: Math.round(taxable * (cessRate / 100))
  };
}

function recordLocalBillTransaction(db, authScope, billPayload, hooks = {}) {
  if (!db) {
    throw createTypedError('ERR_DB_REQUIRED', 'SQLite database handle is required.');
  }
  const scope = normalizeAuthScope(authScope);
  if (!billPayload || typeof billPayload !== 'object' || Array.isArray(billPayload)) {
    throw createTypedError('ERR_INVALID_BILL_PAYLOAD', 'Bill payload must be an object.');
  }

  const billId = typeof billPayload.id === 'string' ? billPayload.id.trim() : '';
  const billNo = typeof billPayload.billNo === 'string' ? billPayload.billNo.trim() : '';
  if (!billId || !billNo) {
    throw createTypedError('ERR_INVALID_BILL_PAYLOAD', 'Bill payload requires non-empty id and billNo.');
  }

  const reqShopId = typeof billPayload.shopId === 'string' ? billPayload.shopId.trim() : '';
  if (scope.role === 'User' && reqShopId && reqShopId !== scope.shopId) {
    throw createTypedError(
      'ERR_SHOP_SCOPE_VIOLATION',
      `Cashier '${scope.username}' in '${scope.shopId}' cannot record a bill for '${reqShopId}'.`
    );
  }
  const resolvedShopId = scope.role === 'Administrator' && reqShopId ? reqShopId : scope.shopId;
  if (!resolvedShopId || resolvedShopId === 'Central' || resolvedShopId === '__hq__') {
    throw createTypedError('ERR_INVALID_SHOP_ID', 'POS bill requires a concrete branch shopId.');
  }

  const rawItems = Array.isArray(billPayload.items) ? billPayload.items : [];
  if (rawItems.length === 0) {
    throw createTypedError('ERR_EMPTY_CART', 'Bill must contain at least one line item.');
  }

  const operationId = billPayload.operationId
    ? validateOperationId(billPayload.operationId)
    : generateOperationId('bill');

  const result = db.runInTransaction(() => {
    const dupOutbox = db
      .prepare('SELECT operation_id FROM local_outbox WHERE operation_id = ? LIMIT 1')
      .get(operationId);
    const dupBillOp = db
      .prepare('SELECT id FROM local_bills WHERE operation_id = ? LIMIT 1')
      .get(operationId);
    const dupReceipt = db
      .prepare('SELECT operation_id FROM local_sync_receipts WHERE operation_id = ? LIMIT 1')
      .get(operationId);

    if (dupOutbox || dupBillOp || dupReceipt) {
      throw createTypedError(
        'ERR_DUPLICATE_OPERATION_ID',
        `Operation ID '${operationId}' has already been recorded.`
      );
    }

    const dupBillId = db.prepare('SELECT id FROM local_bills WHERE id = ? LIMIT 1').get(billId);
    if (dupBillId) {
      throw createTypedError('ERR_DUPLICATE_BILL_ID', `Bill ID '${billId}' already exists locally.`);
    }

    const deviceId = billPayload.deviceId
      ? validateDeviceId(billPayload.deviceId)
      : (scope.deviceId || getOrCreateDeviceId(db));

    const baseUnits = db.prepare('SELECT * FROM local_base_units').all();
    const taxSlabRows = db.prepare('SELECT * FROM local_tax_slabs').all();
    const taxSlabsById = new Map(taxSlabRows.map((s) => [String(s.id).trim().toUpperCase(), s]));

    let baseRevision = null;
    if (billPayload.baseRevision !== undefined && billPayload.baseRevision !== null) {
      const nRev = Number(billPayload.baseRevision);
      if (Number.isFinite(nRev) && nRev >= 0) baseRevision = Math.floor(nRev);
    } else {
      const revRow = db
        .prepare("SELECT setting_value_json FROM local_app_settings WHERE setting_key = 'store_revision'")
        .get();
      if (revRow) {
        try {
          const parsedRev = Number(JSON.parse(revRow.setting_value_json));
          if (Number.isFinite(parsedRev) && parsedRev >= 0) baseRevision = Math.floor(parsedRev);
        } catch {
          // ignore
        }
      }
    }

    const isGstBill = billPayload.isGstBill !== false;
    const nowIso = new Date().toISOString();
    const billDate = typeof billPayload.date === 'string' && billPayload.date.trim()
      ? billPayload.date.trim()
      : nowIso.slice(0, 10);
    const billTime = typeof billPayload.time === 'string' ? billPayload.time.trim() : '';

    const normalizedItems = [];
    const requiredByMasterId = new Map();
    let grossPaise = 0;
    let costTotalPaise = 0;
    let totalSoldQtyMilli = 0;

    for (let idx = 0; idx < rawItems.length; idx += 1) {
      const raw = rawItems[idx];
      if (!raw || typeof raw !== 'object') {
        throw createTypedError('ERR_INVALID_LINE_ITEM', `Line item at index ${idx} must be an object.`);
      }

      const candidateMasterId = String(raw.baseProductId || raw.productId || '').trim();
      const candidateVariantId = String(raw.variantId || '').trim();

      let productRow = candidateMasterId
        ? db.prepare('SELECT * FROM local_products WHERE id = ? LIMIT 1').get(candidateMasterId)
        : undefined;
      let variantRow = candidateVariantId
        ? db.prepare('SELECT * FROM local_product_variants WHERE id = ? LIMIT 1').get(candidateVariantId)
        : undefined;

      if (!productRow && variantRow) {
        productRow = db
          .prepare('SELECT * FROM local_products WHERE id = ? LIMIT 1')
          .get(variantRow.product_id);
      }
      if (!productRow && raw.productId) {
        const fallbackVar = db
          .prepare('SELECT * FROM local_product_variants WHERE id = ? LIMIT 1')
          .get(String(raw.productId).trim());
        if (fallbackVar) {
          variantRow = fallbackVar;
          productRow = db
            .prepare('SELECT * FROM local_products WHERE id = ? LIMIT 1')
            .get(fallbackVar.product_id);
        }
      }
      if (!productRow) {
        throw createTypedError(
          'ERR_PRODUCT_NOT_FOUND',
          `Product '${candidateMasterId || raw.productId || ''}' not found in local catalog.`
        );
      }
      if (variantRow && variantRow.product_id !== productRow.id) {
        throw createTypedError(
          'ERR_VARIANT_PRODUCT_MISMATCH',
          `Variant '${variantRow.id}' does not belong to product '${productRow.id}'.`
        );
      }

      const soldQty = Number(raw.qty ?? raw.quantity);
      if (!Number.isFinite(soldQty) || soldQty <= 0 || soldQty > MAX_SCHEMA_STOCK_QTY) {
        throw createTypedError('ERR_INVALID_QTY', `Line ${idx + 1} quantity must be positive and within bounds.`);
      }

      const baseUnit = String(productRow.unit || 'Nos').trim() || 'Nos';
      const sellingUnit = String(raw.unit || variantRow?.unit || baseUnit).trim() || baseUnit;
      const boxSize = Math.max(1, Number(productRow.box_size || 1));

      const matchedSellingDef = baseUnits.find(
        (u) => String(u.name || '').trim().toLowerCase() === sellingUnit.toLowerCase()
      );
      const effectiveSellingUnitId = matchedSellingDef
        ? matchedSellingDef.id
        : (sellingUnit.toLowerCase() === baseUnit.toLowerCase() ? (productRow.base_unit_id || undefined) : undefined);

      if (
        isDiscreteSellingUnit(sellingUnit, baseUnits, effectiveSellingUnitId, baseUnit) &&
        Math.abs(soldQty - Math.round(soldQty)) >= 1e-6
      ) {
        throw createTypedError(
          'ERR_INVALID_DISCRETE_QTY',
          `Discrete unit '${sellingUnit}' requires whole number quantity (got ${soldQty}).`
        );
      }

      const ratio = getUnitFactorRatio(
        sellingUnit,
        baseUnit,
        boxSize,
        baseUnits,
        productRow.base_unit_id || undefined,
        productRow.pack_content_unit || undefined
      );
      const useVariantFactor = Boolean(variantRow && Number(variantRow.factor_to_base) > 0);
      const effectiveFactor = useVariantFactor ? Number(variantRow.factor_to_base) : ratio.factor;
      const rawBaseQty = useVariantFactor
        ? soldQty * effectiveFactor
        : (soldQty * ratio.num) / ratio.den;

      if (!Number.isFinite(rawBaseQty) || rawBaseQty < 0.001 - 1e-9 || rawBaseQty > MAX_SCHEMA_STOCK_QTY) {
        throw createTypedError(
          'ERR_INVALID_QTY_PRECISION',
          `Quantity ${soldQty} ${sellingUnit} resolves outside valid 3-decimal inventory range.`
        );
      }
      const scaledBase = rawBaseQty * 1000;
      const roundedBaseMilli = Math.round(scaledBase);
      if (Math.abs(scaledBase - roundedBaseMilli) > 1e-4) {
        throw createTypedError(
          'ERR_INVALID_QTY_PRECISION',
          `Quantity ${soldQty} ${sellingUnit} cannot be represented in 3-decimal ${baseUnit} inventory precision.`
        );
      }
      if (roundedBaseMilli <= 0 || roundedBaseMilli > MAX_SCHEMA_STOCK_MILLI) {
        throw createTypedError('ERR_INVALID_QTY_PRECISION', 'Base stock deduction milli must be positive.');
      }

      if (raw.baseQtyDeducted !== undefined && raw.baseQtyDeducted !== null && raw.baseQtyDeducted !== '') {
        const clientMilli = toMilliUnits(Number(raw.baseQtyDeducted));
        if (Math.abs(clientMilli - roundedBaseMilli) > 1) {
          throw createTypedError(
            'ERR_BASE_QTY_MISMATCH',
            `Submitted baseQtyDeducted (${raw.baseQtyDeducted}) does not match unit conversion (${fromMilliUnits(roundedBaseMilli)}).`
          );
        }
      }

      const soldQtyMilli = toMilliUnits(soldQty);
      if (soldQtyMilli <= 0) {
        throw createTypedError('ERR_INVALID_QTY_PRECISION', 'Sold quantity supports at most 3 decimal places.');
      }

      const soldRate = Number(raw.rate);
      if (!Number.isFinite(soldRate) || soldRate < 0) {
        throw createTypedError('ERR_INVALID_RATE', `Line ${idx + 1} rate must be a non-negative number.`);
      }

      const floorRate = resolveProductFloorRate(productRow, variantRow, ratio, resolvedShopId);
      if (isRateBelowFloor(soldRate, floorRate)) {
        throw createTypedError(
          'ERR_RATE_BELOW_FLOOR',
          `Selling rate ${soldRate} for '${productRow.name}' (${sellingUnit}) is below authorized floor ${floorRate}.`
        );
      }

      // Historical cost preservation
      const productCostPrecision = Number(productRow.purchase_price_precision || fromPaise(productRow.purchase_price_paise));
      const defaultUnitCost = roundRate6(productCostPrecision * effectiveFactor);
      const itemCost = raw.cost !== undefined && raw.cost !== null && Number.isFinite(Number(raw.cost)) && Number(raw.cost) >= 0
        ? roundRate6(Number(raw.cost))
        : defaultUnitCost;

      const computedLinePaise = Math.round(soldQty * soldRate * 100);
      const submittedLinePaise = raw.total !== undefined && raw.total !== null ? toPaise(raw.total) : computedLinePaise;
      if (!raw.promoNote && Math.abs(submittedLinePaise - computedLinePaise) > 1) {
        throw createTypedError(
          'ERR_LINE_TOTAL_MISMATCH',
          `Line ${idx + 1} total (${fromPaise(submittedLinePaise)}) does not match qty * rate (${fromPaise(computedLinePaise)}).`
        );
      }
      if (submittedLinePaise < 0) {
        throw createTypedError('ERR_INVALID_LINE_TOTAL', 'Line total cannot be negative.');
      }

      const lineCostPaise = Math.round(soldQty * itemCost * 100);
      costTotalPaise += lineCostPaise;
      grossPaise += submittedLinePaise;
      totalSoldQtyMilli += soldQtyMilli;

      const effectiveSlabId = String(raw.taxSlabId || variantRow?.tax_slab_id || productRow.tax_slab_id || '').trim();
      const taxInfo = resolveLineTax(submittedLinePaise, effectiveSlabId, taxSlabsById, isGstBill, raw);

      requiredByMasterId.set(
        productRow.id,
        (requiredByMasterId.get(productRow.id) || 0) + roundedBaseMilli
      );

      normalizedItems.push({
        lineIndex: idx + 1,
        productId: productRow.id,
        baseProductId: productRow.id,
        variantId: variantRow ? variantRow.id : '',
        code: String(raw.code || variantRow?.code || productRow.code),
        name: String(raw.name || productRow.name),
        unit: sellingUnit,
        qty: Number((soldQtyMilli / 1000).toFixed(3)),
        qtyMilli: soldQtyMilli,
        factorToBase: effectiveFactor,
        baseQtyDeducted: fromMilliUnits(roundedBaseMilli),
        baseQtyDeductedMilli: roundedBaseMilli,
        rate: soldRate,
        ratePaise: toPaise(soldRate),
        hqBaseRate: floorRate,
        cost: itemCost,
        costPaise: toPaise(itemCost),
        lineTotalPaise: submittedLinePaise,
        total: fromPaise(submittedLinePaise),
        hsnCode: String(raw.hsnCode || productRow.hsn_code || ''),
        promoNote: String(raw.promoNote || ''),
        ...taxInfo
      });
    }

    if (billPayload.grossAmount !== undefined && billPayload.grossAmount !== null) {
      const submittedGrossPaise = toPaise(billPayload.grossAmount);
      if (Math.abs(submittedGrossPaise - grossPaise) > 1) {
        throw createTypedError(
          'ERR_GROSS_TOTAL_MISMATCH',
          `Submitted grossAmount (${billPayload.grossAmount}) does not match line totals (${fromPaise(grossPaise)}).`
        );
      }
    }

    // Discount / Points / Charges / Surcharge / Round-off
    const discountPaise = toPaise(billPayload.discountAmount || 0);
    const pointsRedeemedPaise = toPaise(billPayload.pointsRedeemed || 0);
    const deliveryChargePaise = toPaise(billPayload.deliveryCharge || 0);
    const miscAmountPaise = toPaise(billPayload.miscAmount || 0);
    const cardSurchargePercent = Math.max(0, Number(billPayload.cardSurchargePercent || 0));

    if (discountPaise < 0 || pointsRedeemedPaise < 0 || deliveryChargePaise < 0 || miscAmountPaise < 0) {
      throw createTypedError('ERR_NEGATIVE_FINANCIAL_INPUT', 'Discounts, points, and charges cannot be negative.');
    }
    if (discountPaise + pointsRedeemedPaise > grossPaise) {
      throw createTypedError(
        'ERR_DISCOUNT_EXCEEDS_GROSS',
        'Discount and redeemed loyalty points cannot exceed gross total.'
      );
    }

    // Apportion bill discount/points across taxable line taxes cleanly
    const discAndPointsPaise = discountPaise + pointsRedeemedPaise;
    const taxRatio = grossPaise > 0 ? Math.max(0, (grossPaise - discAndPointsPaise) / grossPaise) : 1;
    let totalTaxPaise = 0;
    let totalCessPaise = 0;
    const billTaxClasses = new Set();

    for (const item of normalizedItems) {
      billTaxClasses.add(item.taxClassification);
      if (discAndPointsPaise > 0 && isGstBill && item.taxRate + item.cgstRate + item.sgstRate + item.cessRate > 0) {
        const netLinePaise = Math.round(item.lineTotalPaise * taxRatio);
        const totalPct = item.cgstRate + item.sgstRate + item.cessRate;
        if (netLinePaise > 0 && totalPct > 0) {
          const taxable = netLinePaise / (1 + totalPct / 100);
          item.cgstPaise = Math.round(taxable * (item.cgstRate / 100));
          item.sgstPaise = Math.round(taxable * (item.sgstRate / 100));
          item.cessPaise = Math.round(taxable * (item.cessRate / 100));
        } else {
          item.cgstPaise = 0;
          item.sgstPaise = 0;
          item.cessPaise = 0;
        }
      }
      totalTaxPaise += item.cgstPaise + item.sgstPaise + item.cessPaise;
      totalCessPaise += item.cessPaise;
    }

    const billTaxClassification = !isGstBill
      ? 'NON_GST'
      : billTaxClasses.size > 1
        ? 'MIXED'
        : billTaxClasses.size === 1
          ? Array.from(billTaxClasses)[0]
          : 'UNRESOLVED';

    const preSurchargeRawPaise = grossPaise - discountPaise - pointsRedeemedPaise + deliveryChargePaise + miscAmountPaise;
    const surchargeResult = computeCardSurchargePaise(preSurchargeRawPaise, cardSurchargePercent);
    const netAmountPaise = surchargeResult.netPaise;
    const roundOffPaise = surchargeResult.roundOffPaise;
    const cardSurchargeAmountPaise = surchargeResult.surchargePaise;

    if (billPayload.netAmount !== undefined && billPayload.netAmount !== null) {
      const submittedNetPaise = toPaise(billPayload.netAmount);
      if (Math.abs(submittedNetPaise - netAmountPaise) > 1) {
        throw createTypedError(
          'ERR_NET_TOTAL_MISMATCH',
          `Submitted netAmount (${billPayload.netAmount}) does not match computed net total (${fromPaise(netAmountPaise)}).`
        );
      }
    }

    const paymentMode = String(billPayload.paymentMode || 'CASH').trim().toUpperCase() || 'CASH';
    const paidAmountPaise = billPayload.paidAmount !== undefined && billPayload.paidAmount !== null
      ? toPaise(billPayload.paidAmount)
      : (paymentMode === 'CREDIT' ? 0 : netAmountPaise);
    const pendingAmountPaise = billPayload.pendingAmount !== undefined && billPayload.pendingAmount !== null
      ? toPaise(billPayload.pendingAmount)
      : Math.max(0, netAmountPaise - paidAmountPaise);

    if (paidAmountPaise < 0 || pendingAmountPaise < 0) {
      throw createTypedError('ERR_INVALID_PAYMENT', 'Paid and pending amounts cannot be negative.');
    }

    // Negative stock prevention against local_shop_stock_balances
    const stockDeductions = [];
    for (const [productId, reqMilli] of requiredByMasterId.entries()) {
      const bal = db
        .prepare(
          'SELECT shop_id, product_id, qty_milli, central_stock_milli FROM local_shop_stock_balances WHERE shop_id = ? AND product_id = ? LIMIT 1'
        )
        .get(resolvedShopId, productId);
      const currentMilli = bal ? Number(bal.qty_milli) : 0;
      if (!bal || currentMilli < reqMilli) {
        throw createTypedError(
          'ERR_INSUFFICIENT_STOCK',
          `Insufficient shop stock in '${resolvedShopId}' for product '${productId}': available ${fromMilliUnits(currentMilli)}, requested ${fromMilliUnits(reqMilli)}.`
        );
      }
      const nextMilli = currentMilli - reqMilli;
      stockDeductions.push({
        productId,
        previousMilli: currentMilli,
        deductedMilli: reqMilli,
        nextMilli
      });
    }

    // Customer validation & points/balance delta
    const customerCode = String(billPayload.customerCode || 'F1').trim().toUpperCase() || 'F1';
    const customerName = String(billPayload.customerName || 'Cash').trim() || 'Cash';
    const customerRow = db
      .prepare('SELECT * FROM local_customers WHERE UPPER(code) = ? LIMIT 1')
      .get(customerCode);

    const pointsRedeemedCenti = Math.round((fromPaise(pointsRedeemedPaise) * 100));
    if (pointsRedeemedPaise > 0) {
      if (customerCode === 'F1') {
        throw createTypedError('ERR_INVALID_POINTS_REDEMPTION', 'Walk-In customer (F1) cannot redeem loyalty points.');
      }
      if (!customerRow) {
        throw createTypedError('ERR_CUSTOMER_NOT_FOUND', `Customer '${customerCode}' not found for loyalty redemption.`);
      }
      if (Number(customerRow.points_centi || 0) < pointsRedeemedCenti) {
        throw createTypedError(
          'ERR_INSUFFICIENT_POINTS',
          `Insufficient loyalty points for '${customerCode}'.`
        );
      }
    }

    if (typeof hooks.onAfterValidation === 'function') {
      hooks.onAfterValidation({ billId, operationId, stockDeductions });
    }

    const finalCostTotalPaise = billPayload.costTotal !== undefined && billPayload.costTotal !== null
      ? toPaise(billPayload.costTotal)
      : costTotalPaise;

    const canonicalBillPayload = {
      ...billPayload,
      id: billId,
      billNo,
      shopId: resolvedShopId,
      date: billDate,
      time: billTime,
      customerCode,
      customerName,
      cashier: String(billPayload.cashier || scope.username),
      itemsCount: normalizedItems.length,
      totalQty: fromMilliUnits(totalSoldQtyMilli),
      grossAmount: fromPaise(grossPaise),
      discountAmount: fromPaise(discountPaise),
      deliveryCharge: fromPaise(deliveryChargePaise),
      miscAmount: fromPaise(miscAmountPaise),
      cardSurchargePercent,
      cardSurchargeAmount: fromPaise(cardSurchargeAmountPaise),
      taxAmount: fromPaise(totalTaxPaise),
      cessAmount: fromPaise(totalCessPaise),
      pointsRedeemed: fromPaise(pointsRedeemedPaise),
      isGstBill,
      taxClassification: billTaxClassification,
      costTotal: fromPaise(finalCostTotalPaise),
      roundOff: fromPaise(roundOffPaise),
      netAmount: fromPaise(netAmountPaise),
      paidAmount: fromPaise(paidAmountPaise),
      pendingAmount: fromPaise(pendingAmountPaise),
      paymentMode,
      status: String(billPayload.status || (pendingAmountPaise > 0 ? 'Credit Pending' : 'Completed')),
      saleType: String(billPayload.saleType || 'Retail'),
      items: normalizedItems.map((it) => ({
        productId: it.productId,
        baseProductId: it.baseProductId,
        ...(it.variantId ? { variantId: it.variantId } : {}),
        code: it.code,
        name: it.name,
        unit: it.unit,
        qty: it.qty,
        factorToBase: it.factorToBase,
        baseQtyDeducted: it.baseQtyDeducted,
        rate: it.rate,
        hqBaseRate: it.hqBaseRate,
        cost: it.cost,
        total: it.total,
        taxSlabId: it.taxSlabId,
        taxPercent: it.taxPercent,
        cgstRate: it.cgstRate,
        sgstRate: it.sgstRate,
        cessRate: it.cessRate,
        taxClassification: it.taxClassification,
        cgstAmount: fromPaise(it.cgstPaise),
        sgstAmount: fromPaise(it.sgstPaise),
        cessAmount: fromPaise(it.cessPaise),
        ...(it.hsnCode ? { hsnCode: it.hsnCode } : {}),
        ...(it.promoNote ? { promoNote: it.promoNote } : {})
      }))
    };

    const fingerprint = computeOperationFingerprint('pos_bill', canonicalBillPayload);
    const payloadJson = JSON.stringify(canonicalBillPayload);

    // 1. Insert local_bills (local_pending)
    db.prepare(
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
        ?, ?, ?, 'local_pending',
        ?, ?, ?, ?,
        ?, ?, ?
      )`
    ).run(
      billId,
      billNo,
      resolvedShopId,
      String(billPayload.shopName || ''),
      billDate,
      billTime,
      customerCode,
      customerName,
      String(billPayload.customerPhone || ''),
      canonicalBillPayload.cashier,
      normalizedItems.length,
      totalSoldQtyMilli,
      String(billPayload.categorySummary || ''),
      grossPaise,
      discountPaise,
      deliveryChargePaise,
      miscAmountPaise,
      cardSurchargePercent,
      cardSurchargeAmountPaise,
      totalTaxPaise,
      totalCessPaise,
      pointsRedeemedPaise,
      isGstBill ? 1 : 0,
      billTaxClassification,
      finalCostTotalPaise,
      roundOffPaise,
      netAmountPaise,
      paidAmountPaise,
      pendingAmountPaise,
      paymentMode,
      canonicalBillPayload.status,
      canonicalBillPayload.saleType,
      operationId,
      scope.username,
      scope.role,
      scope.shopId,
      payloadJson,
      nowIso,
      nowIso
    );

    if (typeof hooks.onAfterBillInsert === 'function') {
      hooks.onAfterBillInsert({ billId, operationId });
    }

    // 2. Insert local_bill_items
    const insertItemStmt = db.prepare(
      `INSERT INTO local_bill_items (
        bill_id, line_index, product_id, base_product_id, variant_id,
        code, name, unit, qty_milli, factor_to_base, base_qty_deducted_milli,
        rate_paise, rate_precision, hq_base_rate_precision,
        cost_paise, cost_precision, line_total_paise,
        tax_slab_id, tax_percent, cgst_rate, sgst_rate, cess_rate, tax_classification,
        cgst_amount_paise, sgst_amount_paise, cess_amount_paise, hsn_code, promo_note
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );

    for (const item of normalizedItems) {
      insertItemStmt.run(
        billId,
        item.lineIndex,
        item.productId,
        item.baseProductId,
        item.variantId,
        item.code,
        item.name,
        item.unit,
        item.qtyMilli,
        item.factorToBase,
        item.baseQtyDeductedMilli,
        item.ratePaise,
        item.rate,
        item.hqBaseRate,
        item.costPaise,
        item.cost,
        item.lineTotalPaise,
        item.taxSlabId,
        item.taxPercent,
        item.cgstRate,
        item.sgstRate,
        item.cessRate,
        item.taxClassification,
        item.cgstPaise,
        item.sgstPaise,
        item.cessPaise,
        item.hsnCode,
        item.promoNote
      );
    }

    // 3. Insert local_payments
    db.prepare(
      `INSERT INTO local_payments (
        bill_id, shop_id, customer_code, payment_mode, amount_paise,
        upi_slot, upi_label, breakdown_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      billId,
      resolvedShopId,
      customerCode,
      paymentMode,
      paidAmountPaise,
      String(billPayload.upiSlot || ''),
      String(billPayload.upiLabel || ''),
      JSON.stringify(billPayload.paymentBreakdown || {}),
      nowIso
    );

    // 4. Update local_shop_stock_balances & insert local_stock_movements
    const updateStockStmt = db.prepare(
      `UPDATE local_shop_stock_balances
       SET qty_milli = ?, qty = ?, updated_at = ?
       WHERE shop_id = ? AND product_id = ? AND qty_milli >= ?`
    );
    const insertMoveStmt = db.prepare(
      `INSERT INTO local_stock_movements (
        id, movement_type, shop_id, product_id, from_location, to_location,
        qty_milli, reference_id, operation_id, actor, note, created_at
      ) VALUES (?, 'POS_SALE', ?, ?, ?, 'CUSTOMER', ?, ?, ?, ?, ?, ?)`
    );

    for (const d of stockDeductions) {
      const res = updateStockStmt.run(
        d.nextMilli,
        fromMilliUnits(d.nextMilli),
        nowIso,
        resolvedShopId,
        d.productId,
        d.deductedMilli
      );
      if (res.changes !== 1) {
        throw createTypedError(
          'ERR_INSUFFICIENT_STOCK',
          `Concurrent stock check failed for product '${d.productId}' in '${resolvedShopId}'.`
        );
      }
      insertMoveStmt.run(
        `mov-${operationId}-${d.productId}`.slice(0, 96),
        resolvedShopId,
        d.productId,
        resolvedShopId,
        -d.deductedMilli,
        billNo || billId,
        operationId,
        scope.username,
        `Bill ${billNo}`,
        nowIso
      );
    }

    if (typeof hooks.onAfterStockUpdate === 'function') {
      hooks.onAfterStockUpdate({ billId, operationId, stockDeductions });
    }

    // 5. Update customer balance / loyalty points when applicable
    if (customerRow) {
      const nextBalancePaise = Number(customerRow.balance_paise || 0) + pendingAmountPaise;
      const nextPointsCenti = Math.max(0, Number(customerRow.points_centi || 0) - pointsRedeemedCenti);
      const nextOrders = Number(customerRow.total_orders || 0) + 1;
      const nextSpentPaise = Number(customerRow.total_spent_paise || 0) + netAmountPaise;
      db.prepare(
        `UPDATE local_customers
         SET balance_paise = ?, points_centi = ?, total_orders = ?, total_spent_paise = ?, updated_at = ?
         WHERE code = ?`
      ).run(nextBalancePaise, nextPointsCenti, nextOrders, nextSpentPaise, nowIso, customerRow.code);
    }

    if (typeof hooks.onBeforeOutboxInsert === 'function') {
      hooks.onBeforeOutboxInsert({ billId, operationId });
    }

    // 6. Insert local_outbox row
    const outboxRes = db.prepare(
      `INSERT INTO local_outbox (
        operation_id, op_type, actor_username, actor_role, shop_id, device_id,
        payload_json, fingerprint_sha256, contract_version, schema_version,
        status, base_revision, server_revision, retry_count,
        last_http_status, last_error, created_at, updated_at
      ) VALUES (?, 'pos_bill', ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, NULL, 0, NULL, NULL, ?, ?)`
    ).run(
      operationId,
      scope.username,
      scope.role,
      resolvedShopId,
      deviceId,
      payloadJson,
      fingerprint,
      CONTRACT_VERSION,
      SQLITE_SCHEMA_VERSION,
      baseRevision,
      nowIso,
      nowIso
    );

    if (typeof hooks.onBeforeCommit === 'function') {
      hooks.onBeforeCommit({ billId, operationId, localSeq: outboxRes.lastInsertRowid });
    }

    return {
      ok: true,
      billId,
      billNo,
      shopId: resolvedShopId,
      operationId,
      localSeq: outboxRes.lastInsertRowid,
      deviceId,
      fingerprint,
      syncStatus: 'local_pending',
      outboxStatus: 'pending',
      netAmount: fromPaise(netAmountPaise),
      roundOff: fromPaise(roundOffPaise),
      taxAmount: fromPaise(totalTaxPaise),
      cessAmount: fromPaise(totalCessPaise),
      costTotal: fromPaise(finalCostTotalPaise),
      baseRevision,
      createdAt: nowIso
    };
  }, 'IMMEDIATE');
  if (typeof db._onCommitWatermark === 'function') {
    db._onCommitWatermark();
  }
  return result;
}

module.exports = {
  MAX_SCHEMA_STOCK_QTY,
  MAX_SCHEMA_STOCK_MILLI,
  VOLATILE_FINGERPRINT_KEYS,
  VALID_OP_TYPES,
  createTypedError,
  round2,
  roundRate6,
  toMilliUnits,
  fromMilliUnits,
  toPaise,
  fromPaise,
  computeOperationFingerprint,
  generateOperationId,
  validateOperationId,
  validateDeviceId,
  getOrCreateDeviceId,
  normalizeAuthScope,
  isDiscreteSellingUnit,
  getUnitFactorRatio,
  isRateBelowFloor,
  computeInvoiceRoundOffPaise,
  computeCardSurchargePaise,
  recordLocalBillTransaction
};
