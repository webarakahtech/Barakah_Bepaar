import * as XLSX from 'xlsx';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyImportedProductsToStore, parseProductImportWorkbook } from '../excelProductImport';
import { hydrateAdminStoreDefaults, loadAdminStore } from '../shopStore';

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

describe('Excel / CSV Product Bulk Importer', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', createMemoryStorage());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('groups client Draft Products Sub-Masters under Master and flags Purchase=0, Retail<Purchase, duplicates', () => {
    const store = hydrateAdminStoreDefaults(loadAdminStore());
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.json_to_sheet([
      {
        'Product Code': 1068,
        'Product Name': '00PUNDU 4 A 10KG BAG',
        'Tamil Name (fixed)': '4எ 10கிலோ பூண்டு',
        Master: 'PUNDU',
        Role: 'Sub-Master',
        'Proposed Base Unit': 'Kg',
        'Purchase Rate': 1750,
        MRP: 0,
        'Retail Rate': 1850,
        'Wholesale Rate': 1850
      },
      {
        'Product Code': 1069,
        'Product Name': '00PUNDU 4 A LOOSE',
        'Tamil Name (fixed)': '4எ பூண்டு',
        Master: 'PUNDU',
        Role: 'Sub-Master',
        'Proposed Base Unit': 'Kg',
        'Purchase Rate': 168.77,
        MRP: 0,
        'Retail Rate': 200,
        'Wholesale Rate': 200
      },
      {
        'Product Code': 571,
        'Product Name': '00AASHIRVAAD 10KG AATA',
        'Tamil Name (fixed)': '10 ஆசிர்வாதா ஆட்டா',
        Master: 'AASHIRVAAD 10KG AATA',
        Role: 'Master (single)',
        'Proposed Base Unit': 'Bag',
        'Purchase Rate': 0,
        MRP: 540,
        'Retail Rate': 540,
        'Wholesale Rate': 540
      },
      {
        'Product Code': 583,
        'Product Name': 'ABRIYANI MASALA',
        'Tamil Name (fixed)': '12 பிரியாணி மாசலா',
        Master: '',
        Role: 'Standalone',
        'Proposed Base Unit': 'Nos',
        'Purchase Rate': 87.3,
        MRP: 95,
        'Retail Rate': 85,
        'Wholesale Rate': 92
      },
      {
        'Product Code': 583,
        'Product Name': 'DUPLICATE CODE ROW',
        'Tamil Name (fixed)': '',
        Master: '',
        Role: 'Standalone',
        'Proposed Base Unit': 'Nos',
        'Purchase Rate': 10,
        MRP: 20,
        'Retail Rate': 15,
        'Wholesale Rate': 15
      }
    ]);
    XLSX.utils.book_append_sheet(wb, ws, 'Draft Products');
    const buf = XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;

    const parsed = parseProductImportWorkbook(new Uint8Array(buf), store);
    expect(parsed.formatDetected).toBe('client_draft');
    // PUNDU grouped (1) + 571 (1) + 583 (1) = 3 valid Masters; duplicate 583 is error
    expect(parsed.products.length).toBe(3);
    expect(parsed.errorCount).toBe(1);
    expect(parsed.warningCount).toBe(2); // Purchase=0 on 571, Retail<Purchase on 583

    const pundu = parsed.products.find(p => p.code === '1069')!;
    expect(pundu.name).toBe('PUNDU / 4எ பூண்டு');
    expect(pundu.variants?.length).toBe(2);

    const dupRow = parsed.previewRows.find(r => r.severity === 'error')!;
    expect(dupRow.messages.some(m => m.includes('Duplicate Product Code'))).toBe(true);

    const zeroPurchase = parsed.previewRows.find(r => r.code === '571')!;
    expect(zeroPurchase.messages).toContain('Purchase Cost is 0');

    const lossRow = parsed.previewRows.find(r => r.code === '583' && r.severity === 'warning')!;
    expect(lossRow.messages.some(m => m.includes('Loss'))).toBe(true);
  });

  it('parses standard 3-sheet template, auto-creates missing Category/Base Unit, and respects skip vs update', () => {
    const store = hydrateAdminStoreDefaults(loadAdminStore());
    const existingCode = store.products[0].code;

    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(
      wb,
      XLSX.utils.json_to_sheet([
        {
          'Product Code': existingCode,
          'Product Name': 'EXISTING UPDATED / புதுப்பிக்கப்பட்டது',
          Category: 'Organic Foods',
          'Base Unit': 'Tin',
          'Pack Box Size': 15,
          'HQ Stock': 20,
          'Purchase Cost': 100,
          MRP: 150,
          'Retail Rate': 135,
          'GST Percent': 5
        },
        {
          'Product Code': 'NEW-999',
          'Product Name': 'NEW PALM JAGGERY / கருப்பட்டி',
          Category: 'Organic Foods',
          'Base Unit': 'Tin',
          'Pack Box Size': 1,
          'HQ Stock': 12,
          'Purchase Cost': 220,
          MRP: 280,
          'Retail Rate': 260,
          'GST Percent': 0
        }
      ]),
      'Products'
    );
    XLSX.utils.book_append_sheet(
      wb,
      XLSX.utils.json_to_sheet([
        {
          'Parent Product Code': 'NEW-999',
          'SubMaster Code': 'NEW-999-S1',
          'SubMaster Name': '500g Karupatti / 500கி கருப்பட்டி',
          'Pack Size': 0.5,
          'Pack Unit': 'Kg',
          MRP: 145,
          'Retail Rate': 135
        }
      ]),
      'SubMasters'
    );
    const buf = XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;

    const parsed = parseProductImportWorkbook(new Uint8Array(buf), store);
    expect(parsed.formatDetected).toBe('template');
    expect(parsed.newCategories).toContain('Organic Foods');
    expect(parsed.newBaseUnits).toContain('Tin');
    expect(parsed.existingDuplicateCount).toBe(1);

    const skipped = applyImportedProductsToStore(store, parsed, 'skip');
    expect(skipped.addedCount).toBe(1);
    expect(skipped.skippedCount).toBe(1);
    expect(skipped.nextStore.categories?.some(c => c.name === 'Organic Foods')).toBe(true);
    expect(skipped.nextStore.baseUnits?.some(u => u.name === 'Tin')).toBe(true);

    const updated = applyImportedProductsToStore(store, parsed, 'update');
    expect(updated.updatedCount).toBe(1);
    expect(updated.addedCount).toBe(1);
    expect(updated.nextStore.products.find(p => p.code === existingCode)?.rate).toBe(135);
  });
});
