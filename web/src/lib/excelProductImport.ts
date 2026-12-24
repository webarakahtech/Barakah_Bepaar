import * as XLSX from 'xlsx';
import {
  AdminBaseUnit,
  AdminCategory,
  AdminProduct,
  AdminStoreData,
  ProductVariant
} from './shopStore';
import { extractTamilSegment, formatUnifiedProductName } from './tamilKeyboard';
import {
  generateSubMasterBarcode,
  generateUniqueSubMasterCode,
  getUnitFactorToBase,
  roundStock3,
  sumShopStocks
} from './uom';
import { generateDeterministicBarcodeFromCode, roundFactorPrecision } from './masterHelpers';

export type ImportIssueSeverity = 'error' | 'warning';

export interface ImportRowValidation {
  sourceRow: number;
  code: string;
  name: string;
  tamilName: string;
  masterGroup?: string;
  role?: string;
  category: string;
  unit: string;
  boxSize: number;
  hqStock: number;
  purchasePrice: number;
  mrp: number;
  rate: number;
  wholesaleRate: number;
  branchRate: number;
  lowStockThreshold: number;
  taxSlabId: string;
  hsnCode?: string;
  barcode: string;
  subMastersCount: number;
  severity: 'ok' | 'warning' | 'error';
  messages: string[];
  existsInCatalog: boolean;
}

export interface ParsedExcelImportResult {
  formatDetected: 'template' | 'client_draft';
  totalSourceRows: number;
  previewRows: ImportRowValidation[];
  products: AdminProduct[];
  newCategories: string[];
  newBaseUnits: string[];
  errorCount: number;
  warningCount: number;
  okCount: number;
  existingDuplicateCount: number;
}

function normKey(k: string): string {
  return String(k || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '');
}

function normalizeRowKeys(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw || {})) {
    out[normKey(k)] = v;
  }
  return out;
}

function pickStr(row: Record<string, unknown>, ...keys: string[]): string {
  for (const k of keys) {
    const val = row[normKey(k)];
    if (val !== undefined && val !== null && String(val).trim() !== '') {
      return String(val).trim();
    }
  }
  return '';
}

function pickNum(row: Record<string, unknown>, ...keys: string[]): number {
  for (const k of keys) {
    const val = row[normKey(k)];
    if (val !== undefined && val !== null && String(val).trim() !== '') {
      const cleaned = String(val).replace(/[₹,\s]/g, '');
      const n = Number(cleaned);
      if (Number.isFinite(n)) return n;
    }
  }
  return 0;
}

function cleanLeadingZeroEng(raw: string): string {
  return String(raw || '').replace(/^0+(?=[A-Za-z])/, '').trim();
}

function gstPercentToSlabId(pct: number, configuredSlabs?: AdminStoreData['taxSlabs']): string {
  if (!configuredSlabs || configuredSlabs.length === 0) return '';
  const match = configuredSlabs.find(
    t => Math.abs((Number(t.cgst) || 0) + (Number(t.sgst) || 0) + (Number(t.cess) || 0) - pct) < 0.05
  );
  return match ? match.id : '';
}

function inferUnitFromName(name: string, fallback = 'Nos'): string {
  const u = name.toUpperCase();
  if (/\bBAG\b|\bMUTAI\b/.test(u)) return 'Bag';
  if (/\bBOX\b/.test(u)) return 'Box';
  if (/\bSARAM\b/.test(u)) return 'Strip';
  if (/\bCOVER\b/.test(u)) return 'Cover';
  if (/\bPKT\b|\bPACKET\b|\bATTAI\b/.test(u)) return 'Pack';
  if (/\b1L\b|\b500L\b|\bLTR\b|\bLITRE\b/.test(u)) return 'L';
  if (/\bKG\b|\bGM\b|\bGMS\b|\bG\b/.test(u)) return 'Kg';
  return fallback;
}

function inferCategoryFromName(name: string): string {
  const u = name.toUpperCase();
  if (/RICE|ARISI|ATTAA|AATA|MAVU|MAAVU|MAIDA|MAIDHA|RAVAI|RAVA|SEMIYA|NOODLES/.test(u)) {
    return 'Grains & Staples';
  }
  if (/MASALA|PEPPER|SIRAGAM|PUNDU|THOOL|PODI|AJARNA|AJARNAM/.test(u)) {
    return 'Spices & Masala';
  }
  if (/NAI|SUNPURE|OIL/.test(u)) return 'Oils & Ghee';
  if (/3 ROSE|BADAM|GULAB|PAYASAM|SHARBAT|ROSE MILK|BISCUIT|SHAMPOO|ALLOUT|NIAVARAN|MAATHIRAI/.test(u)) {
    return 'FMCG & Packaged';
  }
  return 'Groceries';
}

export function parseProductImportWorkbook(
  data: ArrayBuffer | Uint8Array,
  existingStore: AdminStoreData
): ParsedExcelImportResult {
  const wb = XLSX.read(data, { type: 'array' });
  const sheetNames = wb.SheetNames || [];
  const mainSheetName =
    sheetNames.find(s => normKey(s) === 'products') ||
    sheetNames.find(s => normKey(s) === 'draftproducts') ||
    sheetNames[0];

  if (!mainSheetName) {
    return {
      formatDetected: 'template',
      totalSourceRows: 0,
      previewRows: [],
      products: [],
      newCategories: [],
      newBaseUnits: [],
      errorCount: 0,
      warningCount: 0,
      okCount: 0,
      existingDuplicateCount: 0
    };
  }

  const mainRaw = XLSX.utils.sheet_to_json<Record<string, unknown>>(wb.Sheets[mainSheetName], { defval: '' });
  const subSheetName = sheetNames.find(s => normKey(s) === 'submasters');
  const shopSheetName = sheetNames.find(s => normKey(s) === 'shopopeningstock');

  const subRaw = subSheetName
    ? XLSX.utils.sheet_to_json<Record<string, unknown>>(wb.Sheets[subSheetName], { defval: '' })
    : [];
  const shopRaw = shopSheetName
    ? XLSX.utils.sheet_to_json<Record<string, unknown>>(wb.Sheets[shopSheetName], { defval: '' })
    : [];

  const normalizedMain = mainRaw.map(normalizeRowKeys);
  const isClientDraft = normalizedMain.some(
    r => pickStr(r, 'role') !== '' || pickStr(r, 'master') !== '' || pickStr(r, 'tamilnamefixed') !== ''
  );

  const existingCodes = new Set(existingStore.products.map(p => p.code.trim().toUpperCase()));
  const existingCatNames = new Set((existingStore.categories || []).map(c => c.name.trim().toLowerCase()));
  const existingUnitNames = new Set((existingStore.baseUnits || []).map(u => u.name.trim().toLowerCase()));
  const seenSheetCodes = new Set<string>();
  const usedBarcodes = new Set<string>(
    existingStore.products.flatMap(p => [
      p.barcode,
      ...(p.variants || []).map(v => v.barcode || '')
    ]).filter(Boolean)
  );
  const newCategoriesSet = new Set<string>();
  const newBaseUnitsSet = new Set<string>();

  // Reserve all Master Product codes in sheet BEFORE assigning Sub-Master codes
  const usedAllCodes = new Set(existingCodes);
  for (const p of existingStore.products) {
    for (const v of p.variants || []) {
      if (v.code) usedAllCodes.add(v.code.trim().toUpperCase());
    }
  }
  for (const r of normalizedMain) {
    const mc = cleanLeadingZeroEng(pickStr(r, 'productcode', 'code'));
    if (mc) usedAllCodes.add(mc.toUpperCase());
  }

  // Parse optional SubMasters sheet
  const subMastersByParentCode = new Map<string, ProductVariant[]>();
  const subMasterWarningsByParent = new Map<string, string[]>();
  for (const rawSub of subRaw.map(normalizeRowKeys)) {
    const parentCode = pickStr(rawSub, 'parentproductcode', 'parentcode');
    const label = pickStr(rawSub, 'submastername', 'name', 'label');
    if (!parentCode || !label) continue;
    const rawSubCode = pickStr(rawSub, 'submastercode', 'code');
    let subCode = rawSubCode;
    if (!subCode || usedAllCodes.has(subCode.toUpperCase())) {
      subCode = generateUniqueSubMasterCode(usedAllCodes, parentCode);
      if (rawSubCode) {
        const listW = subMasterWarningsByParent.get(parentCode.toUpperCase()) || [];
        listW.push(`Sub-Master "${label}" code #${rawSubCode} collided; reassigned to #${subCode}`);
        subMasterWarningsByParent.set(parentCode.toUpperCase(), listW);
      }
    }
    usedAllCodes.add(subCode.toUpperCase());
    const unit = pickStr(rawSub, 'packunit', 'unit') || 'Nos';
    const packSize = Math.max(0.001, pickNum(rawSub, 'packsize', 'size') || 1);
    const rate = pickNum(rawSub, 'retailrate', 'retailsellingrate', 'rate');
    const mrp = pickNum(rawSub, 'mrp') || rate;
    const ws = pickNum(rawSub, 'wholesalerate') || rate;
    const br = pickNum(rawSub, 'branchrate') || ws;
    const bcRaw = pickStr(rawSub, 'barcode');
    const barcode = bcRaw || generateSubMasterBarcode(usedBarcodes, parentCode, subCode);
    usedBarcodes.add(barcode);

    const list = subMastersByParentCode.get(parentCode.toUpperCase()) || [];
    list.push({
      id: `sm-imp-${subCode}-${list.length + 1}`,
      code: subCode,
      label,
      tamilLabel: extractTamilSegment(label),
      barcode,
      unit,
      factorToBase: packSize,
      stockMode: 'master',
      archived: false,
      mrp,
      rate,
      wholesaleRate: ws,
      branchRate: br
    });
    subMastersByParentCode.set(parentCode.toUpperCase(), list);
  }

  // Parse optional ShopOpeningStock sheet (strictly validate Shop Code)
  const shopMapByCode = new Map<
    string,
    { stocks: Record<string, number>; rates: Record<string, number>; shopLabels: Record<string, string>; unknownShops: string[] }
  >();
  const shopsByCode = new Map(existingStore.shops.map(s => [s.code.trim().toUpperCase(), s.id]));
  for (const rawSh of shopRaw.map(normalizeRowKeys)) {
    const prodCode = pickStr(rawSh, 'productcode', 'code').toUpperCase();
    const shopCode = pickStr(rawSh, 'shopcode', 'shop').toUpperCase();
    if (!prodCode || !shopCode) continue;
    const entry = shopMapByCode.get(prodCode) || { stocks: {}, rates: {}, shopLabels: {}, unknownShops: [] };
    const shopId = shopsByCode.get(shopCode);
    if (!shopId) {
      if (!entry.unknownShops.includes(shopCode)) entry.unknownShops.push(shopCode);
      shopMapByCode.set(prodCode, entry);
      continue;
    }
    const qty = Math.max(0, roundStock3(pickNum(rawSh, 'shopstock', 'stock', 'assignedstock')));
    const customRate = pickNum(rawSh, 'shopretailprice', 'shopprice', 'rate');
    entry.stocks[shopId] = qty;
    entry.shopLabels[shopId] = shopCode;
    if (customRate > 0) entry.rates[shopId] = customRate;
    shopMapByCode.set(prodCode, entry);
  }

  const previewRows: ImportRowValidation[] = [];
  const products: AdminProduct[] = [];

  // Group Sub-Masters if Client Draft format
  interface DraftRowItem {
    sourceRow: number;
    code: string;
    eng: string;
    tamil: string;
    unified: string;
    masterName: string;
    role: string;
    method: string;
    baseUnit: string;
    pur: number;
    mrp: number;
    ret: number;
    ws: number;
    br: number;
    cat: string;
    boxSize: number;
    hqStock: number;
    lowThresh: number;
    taxSlabId: string;
    hsnCode: string;
    barcode: string;
  }

  const subGroups = new Map<string, DraftRowItem[]>();
  const standaloneDrafts: DraftRowItem[] = [];

  normalizedMain.forEach((r, idx) => {
    const sourceRow = idx + 2;
    const code = pickStr(r, 'productcode', 'code', 'sku');
    const rawEng = pickStr(r, 'productname', 'englishname', 'name');
    const eng = isClientDraft ? cleanLeadingZeroEng(rawEng) : rawEng;
    const tamil = pickStr(r, 'tamilnamefixed', 'tamilname', 'tamil');
    const unified = formatUnifiedProductName(eng, tamil);
    const masterCol = cleanLeadingZeroEng(pickStr(r, 'master'));
    const role = pickStr(r, 'role');
    const method = pickStr(r, 'clientmethodcole', 'clientmethod', 'method');
    const rawUnit = pickStr(r, 'baseunit', 'proposedbaseunit', 'unit');
    const baseUnit =
      rawUnit || (isClientDraft ? inferUnitFromName(eng, method === 'SARAM' ? 'Strip' : method === 'COVER' ? 'Cover' : 'Nos') : 'Nos');
    const cat = pickStr(r, 'category') || (isClientDraft ? inferCategoryFromName(eng) : 'Groceries');
    const pur = pickNum(r, 'purchasecost', 'purchaserate', 'purchaseprice', 'cost');
    const rawRet = pickNum(r, 'retailrate', 'retailsellingrate', 'rate', 'sellingprice');
    const ws = pickNum(r, 'wholesalerate', 'wholesaleprice') || rawRet;
    const br = pickNum(r, 'branchrate') || ws;
    const effectiveRet = rawRet > 0 ? rawRet : ws;
    const mrp = pickNum(r, 'mrp') || effectiveRet;
    const boxSize = Math.max(1, pickNum(r, 'packboxsize', 'boxsize', 'packsize') || 1);
    const hqStock = Math.max(0, roundStock3(pickNum(r, 'hqstock', 'centralstock', 'openingstock')));
    const lowThresh = Math.max(0, pickNum(r, 'lowstockthreshold', 'lowstock') || 10);
    const hasExplicitGst = ['gstpercent', 'gst', 'taxpercent'].some(
      k => r[k] !== undefined && String(r[k]).trim() !== ''
    );
    const gstPct = pickNum(r, 'gstpercent', 'gst', 'taxpercent');
    const taxSlabId = hasExplicitGst ? gstPercentToSlabId(gstPct, existingStore.taxSlabs) : '';
    const hsnCode = pickStr(r, 'hsncode', 'hsn', 'hsnsac');
    const barcode = pickStr(r, 'barcode') || generateDeterministicBarcodeFromCode(code);

    // Track completely blank trailing rows
    if (!code && !rawEng && !tamil && pur === 0 && rawRet === 0) {
      return;
    }

    const draft: DraftRowItem = {
      sourceRow,
      code,
      eng,
      tamil,
      unified,
      masterName: masterCol || eng,
      role,
      method,
      baseUnit,
      pur,
      mrp,
      ret: rawRet,
      ws,
      br,
      cat,
      boxSize,
      hqStock,
      lowThresh,
      taxSlabId,
      hsnCode,
      barcode
    };

    if (isClientDraft && role.toLowerCase() === 'sub-master' && masterCol) {
      const list = subGroups.get(masterCol) || [];
      list.push(draft);
      subGroups.set(masterCol, list);
    } else {
      standaloneDrafts.push(draft);
    }
  });

  const validateAndEmit = (
    d: DraftRowItem,
    variants: ProductVariant[],
    displayRole?: string,
    masterGroup?: string
  ) => {
    const msgs: string[] = [];
    let hasError = false;
    let hasWarning = false;

    if (!d.code) {
      msgs.push('Missing Product Code');
      hasError = true;
    }
    if (!d.eng && !d.tamil) {
      msgs.push('Missing Product Name');
      hasError = true;
    }
    const codeUpper = d.code.trim().toUpperCase();
    if (d.code && seenSheetCodes.has(codeUpper)) {
      msgs.push(`Duplicate Product Code #${d.code} in sheet`);
      hasError = true;
    } else if (d.code) {
      seenSheetCodes.add(codeUpper);
    }

    if (d.pur < 0 || d.ret < 0 || d.mrp < 0 || d.hqStock < 0) {
      msgs.push('Negative price or stock');
      hasError = true;
    }

    const activeSubRates = variants.filter(v => !v.archived && (v.rate || 0) > 0);
    const derivedSubRet =
      activeSubRates.length > 0
        ? Number(((activeSubRates[0].rate || 0) / Math.max(0.0001, activeSubRates[0].factorToBase || 1)).toFixed(2))
        : 0;
    const derivedSubMrp =
      activeSubRates.length > 0
        ? Number(((activeSubRates[0].mrp || activeSubRates[0].rate || 0) / Math.max(0.0001, activeSubRates[0].factorToBase || 1)).toFixed(2))
        : 0;
    const finalRet = d.ret > 0 ? d.ret : (d.ws > 0 ? d.ws : derivedSubRet);
    const finalMrp = d.mrp > 0 ? d.mrp : (derivedSubMrp > 0 ? derivedSubMrp : finalRet);

    if (d.pur === 0) {
      msgs.push('Purchase Cost is 0');
      hasWarning = true;
    }
    if (d.ret === 0 && activeSubRates.length === 0) {
      msgs.push(finalRet > 0 ? `Retail Rate is 0 (using Wholesale ₹${finalRet})` : 'Retail Rate is 0');
      hasWarning = true;
    }
    if (finalRet > 0 && d.pur > 0 && finalRet < d.pur) {
      msgs.push(`Retail ₹${finalRet} < Purchase ₹${d.pur} (Loss)`);
      hasWarning = true;
    }
    if (d.mrp > 0 && finalRet > d.mrp) {
      msgs.push(`Retail ₹${finalRet} > MRP ₹${d.mrp}`);
      hasWarning = true;
    }

    const existsInCatalog = d.code ? existingCodes.has(codeUpper) : false;
    if (existsInCatalog) {
      msgs.push(`Code #${d.code} already exists in Masters`);
      hasWarning = true;
    }

    const subWarns = d.code ? subMasterWarningsByParent.get(codeUpper) : undefined;
    if (subWarns && subWarns.length > 0) {
      msgs.push(...subWarns);
      hasWarning = true;
    }

    const shopExtraPreview = shopMapByCode.get(codeUpper);
    if (shopExtraPreview) {
      if (shopExtraPreview.unknownShops.length > 0) {
        msgs.push(`Unknown Shop Code(s) in ShopOpeningStock: ${shopExtraPreview.unknownShops.join(', ')} (ignored)`);
        hasWarning = true;
      }
      for (const [sid, rVal] of Object.entries(shopExtraPreview.rates)) {
        if (rVal > 0 && rVal < finalRet) {
          const sLabel = shopExtraPreview.shopLabels[sid] || sid;
          msgs.push(`Shop ${sLabel} Retail ₹${rVal} < HQ Retail ₹${finalRet} (ignored below floor)`);
          hasWarning = true;
        }
      }
    }

    if (d.cat && !existingCatNames.has(d.cat.toLowerCase())) {
      newCategoriesSet.add(d.cat);
    }
    if (d.baseUnit && !existingUnitNames.has(d.baseUnit.toLowerCase())) {
      newBaseUnitsSet.add(d.baseUnit);
    }

    const severity: 'ok' | 'warning' | 'error' = hasError ? 'error' : hasWarning ? 'warning' : 'ok';

    previewRows.push({
      sourceRow: d.sourceRow,
      code: d.code,
      name: d.unified,
      tamilName: d.tamil,
      masterGroup,
      role: displayRole || d.role || 'Master',
      category: d.cat,
      unit: d.baseUnit,
      boxSize: d.boxSize,
      hqStock: d.hqStock,
      purchasePrice: d.pur,
      mrp: finalMrp,
      rate: finalRet,
      wholesaleRate: d.ws || finalRet,
      branchRate: d.br || d.ws || finalRet,
      lowStockThreshold: d.lowThresh,
      taxSlabId: d.taxSlabId,
      hsnCode: d.hsnCode || undefined,
      barcode: d.barcode,
      subMastersCount: variants.length,
      severity,
      messages: msgs,
      existsInCatalog
    });

    if (!hasError) {
      const shopExtra = shopMapByCode.get(codeUpper);
      const shopStocks = shopExtra ? { ...shopExtra.stocks } : { 'shop-1': 0 };
      const normalizedVariants = variants.map(v => ({
        ...v,
        factorToBase: roundFactorPrecision(
          v.factorToBase || getUnitFactorToBase(v.unit, d.baseUnit, d.boxSize, existingStore.baseUnits)
        )
      }));
      const firstActiveSub = normalizedVariants.find(v => !v.archived);
      const shopRates: Record<string, Record<string, number>> = {};
      if (shopExtra) {
        for (const [sid, rVal] of Object.entries(shopExtra.rates)) {
          if (firstActiveSub) {
            if (rVal >= (firstActiveSub.rate || finalRet)) {
              shopRates[sid] = { [firstActiveSub.id]: rVal };
            }
          } else if (rVal >= finalRet) {
            shopRates[sid] = { __base__: rVal };
          }
        }
      }

      products.push({
        id: `prod-imp-${d.code.replace(/[^A-Za-z0-9_-]/g, '') || d.sourceRow}`,
        code: d.code,
        name: d.unified,
        tamilName: d.tamil || extractTamilSegment(d.unified) || d.unified,
        category: d.cat,
        unit: d.baseUnit,
        boxSize: d.boxSize,
        purchasePrice: d.pur,
        mrp: finalMrp,
        rate: finalRet,
        wholesaleRate: d.ws || finalRet,
        branchRate: d.br || d.ws || finalRet,
        extraRates: [
          { id: 'r1', label: 'Retail Rate', rate: finalRet, unitNote: `Per ${d.baseUnit}` },
          { id: 'r2', label: 'Wholesale Rate', rate: d.ws || finalRet, unitNote: 'Wholesale Buyer' },
          { id: 'r3', label: 'Branch / Bulk', rate: d.br || d.ws || finalRet, unitNote: 'Bulk Pack' }
        ],
        currentStock: sumShopStocks(shopStocks),
        lowStockThreshold: d.lowThresh,
        centralStock: d.hqStock,
        shopStocks,
        ...(Object.keys(shopRates).length > 0 ? { shopRates } : {}),
        barcode: d.barcode,
        ...(d.hsnCode ? { hsnCode: d.hsnCode } : {}),
        taxSlabId: d.taxSlabId,
        lastSoldDaysAgo: 0,
        variants: normalizedVariants
      });
    }
  };

  // Emit grouped Sub-Master parents first
  for (const [masterName, children] of subGroups.entries()) {
    const validChildren = children.filter(c => c.code);
    const base =
      [...validChildren].sort((a, b) => (a.ret || a.ws) - (b.ret || b.ws))[0] || children[0];
    const parentUnified = base.tamil ? `${masterName} / ${base.tamil}` : masterName;
    const baseRate = base.ret > 0 ? base.ret : base.ws;

    const variants: ProductVariant[] = children
      .filter(ch => ch.eng || ch.tamil)
      .map((ch, idx) => {
        const chRate = ch.ret > 0 ? ch.ret : ch.ws;
        const chMrp = ch.mrp > 0 ? ch.mrp : chRate;
        const chUnit =
          ch.method === 'SARAM'
            ? 'Strip'
            : ch.method === 'COVER'
              ? 'Cover'
              : ch.baseUnit || inferUnitFromName(ch.eng, base.baseUnit);
        let factor = 1;
        const unitMatch = ch.eng.match(/(\d+(?:\.\d+)?)\s*(kg|g|gm|gms|ml|l|ltr|pcs|nos|pack)/i);
        if (unitMatch) {
          const parsedAmt = parseFloat(unitMatch[1]) || 1;
          const rawUnitTok = unitMatch[2].toLowerCase();
          const normUnit =
            rawUnitTok === 'gm' || rawUnitTok === 'gms'
              ? 'g'
              : rawUnitTok === 'ltr'
                ? 'L'
                : rawUnitTok === 'kg'
                  ? 'Kg'
                  : rawUnitTok === 'ml'
                    ? 'ml'
                    : rawUnitTok === 'l'
                      ? 'L'
                      : rawUnitTok === 'pack'
                        ? 'Pack'
                        : 'Nos';
          factor = roundStock3(parsedAmt * getUnitFactorToBase(normUnit, base.baseUnit, base.boxSize, existingStore.baseUnits));
        } else if (baseRate > 0 && Math.abs(chRate - baseRate) > 0.01) {
          factor = Math.max(0.001, roundStock3(chRate / baseRate));
        }
        const subCode =
          ch.code && ch.code !== base.code
            ? ch.code
            : generateUniqueSubMasterCode(usedAllCodes, base.code || String(base.sourceRow));
        usedAllCodes.add(subCode.toUpperCase());
        const subBc = ch.barcode || generateSubMasterBarcode(usedBarcodes, base.code, subCode);
        usedBarcodes.add(subBc);

        if (chUnit && !existingUnitNames.has(chUnit.toLowerCase())) {
          newBaseUnitsSet.add(chUnit);
        }

        return {
          id: `sm-imp-${subCode}-${idx + 1}`,
          code: subCode,
          label: ch.unified,
          tamilLabel: ch.tamil,
          barcode: subBc,
          unit: chUnit,
          factorToBase: factor,
          stockMode: 'master',
          archived: false,
          mrp: chMrp,
          rate: chRate,
          wholesaleRate: ch.ws || chRate,
          branchRate: ch.br || ch.ws || chRate
        };
      });

    validateAndEmit(
      {
        ...base,
        eng: masterName,
        unified: parentUnified
      },
      variants,
      `Master (${variants.length} sub-masters)`,
      masterName
    );
  }

  // Emit standalone & template rows
  for (const d of standaloneDrafts) {
    const templateVariants = d.code ? subMastersByParentCode.get(d.code.toUpperCase()) || [] : [];
    validateAndEmit(d, templateVariants, d.role || 'Master');
  }

  return {
    formatDetected: isClientDraft ? 'client_draft' : 'template',
    totalSourceRows: normalizedMain.filter(
      r => pickStr(r, 'productcode', 'code', 'sku') !== '' || pickStr(r, 'productname', 'englishname', 'name') !== ''
    ).length,
    previewRows,
    products,
    newCategories: Array.from(newCategoriesSet),
    newBaseUnits: Array.from(newBaseUnitsSet),
    errorCount: previewRows.filter(r => r.severity === 'error').length,
    warningCount: previewRows.filter(r => r.severity === 'warning').length,
    okCount: previewRows.filter(r => r.severity === 'ok').length,
    existingDuplicateCount: previewRows.filter(r => r.existsInCatalog).length
  };
}

export function applyImportedProductsToStore(
  store: AdminStoreData,
  parsed: ParsedExcelImportResult,
  duplicateMode: 'skip' | 'update'
): {
  nextStore: AdminStoreData;
  addedCount: number;
  updatedCount: number;
  skippedCount: number;
} {
  const existingByCode = new Map(
    store.products.map(p => [p.code.trim().toUpperCase(), p])
  );

  let nextProducts = [...store.products];
  let addedCount = 0;
  let updatedCount = 0;
  let skippedCount = 0;

  for (const imp of parsed.products) {
    const codeKey = imp.code.trim().toUpperCase();
    const existing = existingByCode.get(codeKey);
    if (existing) {
      if (duplicateMode === 'skip') {
        skippedCount += 1;
        continue;
      }
      nextProducts = nextProducts.map(p => {
        if (p.id !== existing.id) return p;
        const mergedVariants = imp.variants && imp.variants.length > 0 ? imp.variants : p.variants;
        const nextShopRates: Record<string, Record<string, number>> = {};
        for (const [sid, subMap] of Object.entries(p.shopRates || {})) {
          const cleaned: Record<string, number> = {};
          for (const [subKey, overridePrice] of Object.entries(subMap || {})) {
            const minFloor =
              subKey === '__base__'
                ? imp.rate
                : (mergedVariants?.find(v => v.id === subKey)?.rate ?? imp.rate);
            if (overridePrice > 0) {
              cleaned[subKey] = Math.max(minFloor, overridePrice);
            }
          }
          if (Object.keys(cleaned).length > 0) nextShopRates[sid] = cleaned;
        }
        return {
          ...p,
          name: imp.name,
          tamilName: imp.tamilName,
          category: imp.category,
          unit: imp.unit,
          boxSize: imp.boxSize,
          purchasePrice: imp.purchasePrice,
          mrp: imp.mrp,
          rate: imp.rate,
          wholesaleRate: imp.wholesaleRate,
          branchRate: imp.branchRate,
          taxSlabId: imp.taxSlabId,
          ...(imp.hsnCode ? { hsnCode: imp.hsnCode } : {}),
          shopRates: nextShopRates,
          extraRates: [
            { id: 'r1', label: 'Retail Rate', rate: imp.rate, unitNote: `Per ${imp.unit}` },
            { id: 'r2', label: 'Wholesale Rate', rate: imp.wholesaleRate, unitNote: 'Wholesale Buyer' },
            { id: 'r3', label: 'Branch / Bulk', rate: imp.branchRate, unitNote: 'Bulk Pack' },
            ...(p.extraRates || []).filter(r => !['r1', 'r2', 'r3'].includes(r.id))
          ],
          variants: mergedVariants
        };
      });
      updatedCount += 1;
    } else {
      nextProducts.push(imp);
      existingByCode.set(codeKey, imp);
      addedCount += 1;
    }
  }

  // Auto-create missing Categories
  const nextCategories: AdminCategory[] = [...(store.categories || [])];
  for (const catName of parsed.newCategories) {
    if (!nextCategories.some(c => c.name.trim().toLowerCase() === catName.trim().toLowerCase())) {
      nextCategories.push({
        id: `cat-imp-${Date.now()}-${nextCategories.length + 1}`,
        code: `CAT-${String(nextCategories.length + 1).padStart(2, '0')}`,
        name: catName,
        tamilName: catName,
        description: 'Auto-created via Excel import'
      });
    }
  }

  // Auto-create missing Base Units
  const nextBaseUnits: AdminBaseUnit[] = [...(store.baseUnits || [])];
  for (const unitName of parsed.newBaseUnits) {
    if (!nextBaseUnits.some(u => u.name.trim().toLowerCase() === unitName.trim().toLowerCase())) {
      nextBaseUnits.push({
        id: `unit-imp-${Date.now()}-${nextBaseUnits.length + 1}`,
        code: `U-${String(nextBaseUnits.length + 1).padStart(2, '0')}`,
        name: unitName,
        description: 'Auto-created via Excel import'
      });
    }
  }

  return {
    nextStore: {
      ...store,
      products: nextProducts,
      categories: nextCategories,
      baseUnits: nextBaseUnits
    },
    addedCount,
    updatedCount,
    skippedCount
  };
}

export function downloadProductImportTemplate(): void {
  const wb = XLSX.utils.book_new();
  const productsSheet = XLSX.utils.json_to_sheet([
    {
      'Product Code': '612',
      Barcode: '8901000000612',
      'HSN Code': '3401',
      'Product Name': 'BATH SOAP / குளியல் சோப்பு',
      Category: 'Personal Care',
      'Base Unit': 'Nos',
      'Pack Box Size': 24,
      'HQ Stock': 240,
      'Purchase Cost': 18,
      'Low Stock Threshold': 24,
      'GST Percent': 18
    },
    {
      'Product Code': '101',
      Barcode: '8901000000101',
      'HSN Code': '0910',
      'Product Name': 'MANJAL / மஞ்சள்',
      Category: 'Spices & Masala',
      'Base Unit': 'Kg',
      'Pack Box Size': 50,
      'HQ Stock': 75,
      'Purchase Cost': 140.4,
      'Low Stock Threshold': 10,
      'GST Percent': 5
    }
  ]);
  const subMastersSheet = XLSX.utils.json_to_sheet([
    {
      'Parent Product Code': '612',
      'SubMaster Code': '612-S1',
      'SubMaster Name': 'SOAP BOX (24 Nos)',
      'Pack Size': 24,
      'Pack Unit': 'Nos',
      MRP: 600,
      'Retail Rate': 560,
      'Branch Rate': 540,
      'Wholesale Rate': 520,
      Barcode: '8901000006121'
    },
    {
      'Parent Product Code': '612',
      'SubMaster Code': '612-S2',
      'SubMaster Name': 'SOAP PIECE (1 Nos)',
      'Pack Size': 1,
      'Pack Unit': 'Nos',
      MRP: 25,
      'Retail Rate': 24,
      'Branch Rate': 23,
      'Wholesale Rate': 22,
      Barcode: '8901000006122'
    },
    {
      'Parent Product Code': '101',
      'SubMaster Code': '101-S1',
      'SubMaster Name': '250g Manjal / 250கி மஞ்சள்',
      'Pack Size': 0.25,
      'Pack Unit': 'Kg',
      MRP: 52,
      'Retail Rate': 48,
      'Branch Rate': 46,
      'Wholesale Rate': 45,
      Barcode: '8901000001011'
    }
  ]);
  const shopOpeningSheet = XLSX.utils.json_to_sheet([
    {
      'Product Code': '612',
      'Shop Code': 'SH1',
      'Shop Stock': 48,
      'Shop Retail Price': 0
    },
    {
      'Product Code': '101',
      'Shop Code': 'SH1',
      'Shop Stock': 10.5,
      'Shop Retail Price': 185
    }
  ]);

  XLSX.utils.book_append_sheet(wb, productsSheet, 'Products');
  XLSX.utils.book_append_sheet(wb, subMastersSheet, 'SubMasters');
  XLSX.utils.book_append_sheet(wb, shopOpeningSheet, 'ShopOpeningStock');
  XLSX.writeFile(wb, 'Barakah_Product_Import_Template.xlsx');
}
