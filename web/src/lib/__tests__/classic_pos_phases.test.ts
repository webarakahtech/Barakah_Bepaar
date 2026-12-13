import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_LEDGER_GROUPS,
  deleteCategoryInStore,
  deleteLedgerAccountInStore,
  deleteLedgerGroupInStore,
  deleteProductInStore,
  deleteTaxSlabInStore,
  deleteVendorInStore,
  loadAdminStore,
  upsertCategoryInStore,
  upsertLedgerAccountInStore,
  upsertLedgerGroupInStore,
  upsertProductInStore,
  upsertTaxSlabInStore,
  upsertVendorInStore
} from '../shopStore';

function createMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
    setItem: (k: string, v: string) => {
      map.set(k, String(v));
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
    clear: () => map.clear()
  };
}

describe('v1.14.0 Classic POS Masters DB Persistence & Accounting Store Operations', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', createMemoryStorage());
    vi.stubGlobal('window', { dispatchEvent: () => true });
    vi.stubGlobal('navigator', { onLine: false });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('persists Category pointsPer100 on upsert and cleanly removes on delete', () => {
    upsertCategoryInStore({
      id: 'cat-oil',
      code: 'OIL1',
      name: 'COLD PRESSED OIL',
      tamilName: 'எண்ணெய்',
      description: 'Edible Oils',
      pointsPer100: 5
    });

    const afterUpsert = loadAdminStore();
    expect(afterUpsert.categories?.some(c => c.code === 'OIL1')).toBe(true);
    expect(afterUpsert.categoryPoints?.['OIL1']).toBe(5);

    deleteCategoryInStore('OIL1');
    const afterDelete = loadAdminStore();
    expect(afterDelete.categories?.some(c => c.code === 'OIL1')).toBe(false);
  });

  it('persists Tax Slabs, Ledger Groups, and Ledger Accounts across reloads', () => {
    const initial = loadAdminStore();
    expect(initial.ledgerGroups?.length).toBeGreaterThanOrEqual(DEFAULT_LEDGER_GROUPS.length);

    upsertTaxSlabInStore({
      id: 'TAX-9',
      name: 'GST 3% Gold/Spices',
      cgst: 1.5,
      sgst: 1.5,
      cess: 0
    });
    expect(loadAdminStore().taxSlabs?.some(t => t.id === 'TAX-9' && t.cgst === 1.5)).toBe(true);

    deleteTaxSlabInStore('TAX-9');
    expect(loadAdminStore().taxSlabs?.some(t => t.id === 'TAX-9')).toBe(false);

    upsertLedgerGroupInStore({
      id: 'grp-custom',
      code: 'G99',
      name: 'LOANS & ADVANCES',
      nature: 'Assets'
    });
    expect(loadAdminStore().ledgerGroups?.some(g => g.code === 'G99')).toBe(true);

    upsertLedgerAccountInStore({
      id: 'ldg-10',
      code: 'L10',
      name: 'INDIAN BANK OD',
      groupName: 'BANK ACCOUNTS',
      openingValue: 25000,
      type: 'Credit'
    });
    expect(loadAdminStore().ledgers?.some(l => l.code === 'L10' && l.openingValue === 25000)).toBe(true);

    deleteLedgerAccountInStore('L10');
    expect(loadAdminStore().ledgers?.some(l => l.code === 'L10')).toBe(false);

    deleteLedgerGroupInStore('G99');
    expect(loadAdminStore().ledgerGroups?.some(g => g.code === 'G99')).toBe(false);
  });

  it('deletes vendors and products cleanly via store helpers', () => {
    const store = loadAdminStore();
    const baseProd = store.products[0];
    upsertProductInStore({ ...baseProd, id: 'prod-temp-x', code: 'TMP99', name: 'TEMP ITEM / சோதனை' });
    expect(loadAdminStore().products.some(p => p.code === 'TMP99')).toBe(true);

    deleteProductInStore('TMP99');
    expect(loadAdminStore().products.some(p => p.code === 'TMP99')).toBe(false);

    upsertVendorInStore({
      id: 'ven-temp',
      code: 'VTMP',
      name: 'TEMP SUPPLIER',
      phone: '9999988888',
      category: 'Spices',
      totalPurchased: 0,
      totalPaid: 0,
      balanceDue: 0
    });
    expect(loadAdminStore().vendors.some(v => v.code === 'VTMP')).toBe(true);

    deleteVendorInStore('VTMP');
    expect(loadAdminStore().vendors.some(v => v.code === 'VTMP')).toBe(false);
  });
});
