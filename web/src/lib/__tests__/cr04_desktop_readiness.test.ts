import React from 'react';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DesktopDownloadPage } from '../../components/DesktopDownloadPage';
import {
  canSwitchBackendOrAccount,
  clearCatalogSyncReadyForSession,
  evaluateShopActivationReadiness,
  isCatalogSyncReadyForSession,
  markCatalogSyncReadyForSession
} from '../desktopReadiness';
import {
  getSharedProductsForPos,
  hydrateAdminStoreDefaults,
  loadAdminStore,
  recordPosInvoiceToAdminStore,
  resetAdminStore,
  saveAdminStore,
  type AdminProduct,
  type AdminStoreData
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

describe('CR-04 Phase A Desktop Readiness, Activation Gate, Switch Guard & 5-Shop Isolation', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', createMemoryStorage());
    vi.stubGlobal('window', { dispatchEvent: () => true });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('gates Shop Classic POS until initial catalog sync completes or local SQLite/session cache exists', () => {
    // 1. Fresh shop launch without synced catalog -> MUST gate Classic POS
    const syncingGate = evaluateShopActivationReadiness({
      role: 'User',
      storeRevision: null,
      catalogSynced: false,
      initialSyncStatus: 'syncing',
      isDevFallbackAllowed: false,
      isElectron: true,
      hasApiIdentity: true
    });
    expect(syncingGate.ready).toBe(false);
    expect(syncingGate.reason).toBe('SYNC_IN_PROGRESS');

    // 2. Network/server timeout on initial shop sync -> actionable error gate (still blocks billing against mock seed data)
    const errorGate = evaluateShopActivationReadiness({
      role: 'User',
      storeRevision: null,
      catalogSynced: false,
      initialSyncStatus: 'error',
      initialSyncError: 'Backend API timeout during initial sync.',
      isDevFallbackAllowed: false,
      isElectron: true,
      hasApiIdentity: true
    });
    expect(errorGate.ready).toBe(false);
    expect(errorGate.reason).toBe('INITIAL_SYNC_FAILED');
    expect(errorGate.message).toContain('timeout');

    // 3. Successful initial sync marks exact user+shop session ready and unlocks Classic POS
    markCatalogSyncReadyForSession('SHOP4', 'shop-4');
    expect(isCatalogSyncReadyForSession('SHOP4', 'shop-4')).toBe(true);
    expect(isCatalogSyncReadyForSession('SHOP5', 'shop-5')).toBe(false);

    const syncedGate = evaluateShopActivationReadiness({
      role: 'User',
      storeRevision: 12,
      catalogSynced: isCatalogSyncReadyForSession('SHOP4', 'shop-4'),
      initialSyncStatus: 'ready',
      isDevFallbackAllowed: false,
      isElectron: true,
      hasApiIdentity: true
    });
    expect(syncedGate.ready).toBe(true);
    expect(syncedGate.reason).toBe('SYNCED');

    // Clearing readiness gate blocks uninitialized re-entry until synced again
    clearCatalogSyncReadyForSession();
    expect(isCatalogSyncReadyForSession('SHOP4', 'shop-4')).toBe(false);

    // 4. HQ Administrator enters Admin Dashboard directly (AdminLayout handles sync banner)
    expect(
      evaluateShopActivationReadiness({
        role: 'Administrator',
        storeRevision: null,
        catalogSynced: false,
        initialSyncStatus: 'idle',
        isDevFallbackAllowed: false,
        isElectron: true,
        hasApiIdentity: true
      })
    ).toEqual({ ready: true, reason: 'ADMIN_EXEMPT' });
  });

  it('blocks switching backend origin or switching shop accounts while unresolved offline transactions exist', () => {
    const cleanSwitch = canSwitchBackendOrAccount({
      currentOrigin: 'https://bepaar.barakahtechnologies.com',
      nextOrigin: 'https://staging.example.com',
      pendingOutbox: 0,
      rejectedOutbox: 0,
      outcomeUnknown: 0,
      pendingAdminSync: false
    });
    expect(cleanSwitch.allowed).toBe(true);

    const blockedBackend = canSwitchBackendOrAccount({
      currentOrigin: 'https://bepaar.barakahtechnologies.com',
      nextOrigin: 'https://staging.example.com',
      pendingOutbox: 2,
      rejectedOutbox: 0,
      outcomeUnknown: 1,
      pendingAdminSync: false
    });
    expect(blockedBackend.allowed).toBe(false);
    expect(blockedBackend.unresolvedCount).toBe(3);
    expect(blockedBackend.reason).toContain('Cannot change backend server');

    const blockedAccount = canSwitchBackendOrAccount({
      currentUsername: 'SHOP1',
      nextUsername: 'SHOP4',
      pendingOutbox: 1,
      rejectedOutbox: 0,
      outcomeUnknown: 0
    });
    expect(blockedAccount.allowed).toBe(false);
    expect(blockedAccount.reason).toContain('Cannot switch account');

    const sameAccountAllowed = canSwitchBackendOrAccount({
      currentUsername: 'SHOP1',
      nextUsername: 'SHOP1',
      pendingOutbox: 1,
      rejectedOutbox: 0,
      outcomeUnknown: 0
    });
    expect(sameAccountAllowed.allowed).toBe(true);
  });

  it('isolates 5 independent shops (SH1-SH5) with zero cross-shop stock leakage or purchase cost exposure', () => {
    const seeded = hydrateAdminStoreDefaults(resetAdminStore());
    const fiveShops = [
      seeded.shops[0],
      seeded.shops[1] || { id: 'shop-2', code: 'SH2', name: 'Shop 2', location: 'Branch 2', phone: '', gstin: '', cashierUsername: 'SHOP2', status: 'Active' as const, createdAt: '2027-01-01' },
      seeded.shops[2] || { id: 'shop-3', code: 'SH3', name: 'Shop 3', location: 'Branch 3', phone: '', gstin: '', cashierUsername: 'SHOP3', status: 'Active' as const, createdAt: '2027-01-01' },
      { id: 'shop-4', code: 'SH4', name: 'Shop 4 Branch', location: 'Zone 4', phone: '', gstin: '', cashierUsername: 'SHOP4', status: 'Active' as const, createdAt: '2027-01-01' },
      { id: 'shop-5', code: 'SH5', name: 'Shop 5 Branch', location: 'Zone 5', phone: '', gstin: '', cashierUsername: 'SHOP5', status: 'Active' as const, createdAt: '2027-01-01' }
    ];

    const vimbar5Shop: AdminProduct = {
      id: 'prod-5shop-vimbar',
      code: '6185',
      name: 'VIM BAR 5-SHOP',
      tamilName: 'விம் பார்',
      category: 'Personal Care',
      unit: 'Pcs',
      boxSize: 60,
      purchasePrice: 16.67,
      mrp: 30,
      rate: 20,
      wholesaleRate: 18,
      branchRate: 19,
      extraRates: [],
      currentStock: 160,
      lowStockThreshold: 10,
      centralStock: 240,
      shopStocks: {
        'shop-1': 50,
        'shop-2': 20,
        'shop-3': 15,
        'shop-4': 30,
        'shop-5': 45
      },
      shopRates: {
        'shop-4': { 'v-5s-pcs': 22 }
      },
      barcode: '890618500001',
      taxSlabId: 'TAX-0',
      variants: [
        {
          id: 'v-5s-pcs',
          code: '6185-S1',
          label: 'VIM BAR PCS',
          unit: 'Pcs',
          factorToBase: 1,
          stockMode: 'master',
          archived: false,
          mrp: 30,
          rate: 20,
          wholesaleRate: 18,
          branchRate: 19
        }
      ],
      lastSoldDaysAgo: 0
    };

    const nextStore: AdminStoreData = {
      ...seeded,
      shops: fiveShops,
      products: [vimbar5Shop]
    };
    saveAdminStore(nextStore);

    const shop4Catalog = getSharedProductsForPos('shop-4');
    const shop5Catalog = getSharedProductsForPos('shop-5');
    expect(shop4Catalog[0].currentStock).toBe(30);
    expect(shop4Catalog[0].rate).toBe(22);
    expect(shop5Catalog[0].currentStock).toBe(45);
    expect(shop5Catalog[0].rate).toBe(20);
    expect('purchasePrice' in shop4Catalog[0]).toBe(false);
    expect('purchasePrice' in shop5Catalog[0]).toBe(false);

    // Billing 5 Pcs in Shop 4 must deduct ONLY shop-4 (30 -> 25) and leave SH1, SH2, SH3, SH5, HQ intact
    recordPosInvoiceToAdminStore(
      {
        id: 'bill-5shop-sh4-1',
        invoiceNo: 'SI-SH4-1',
        date: '02/01/2027',
        time: '11:00 AM',
        customer: { code: 'F1', name: 'Walk-in Cash', phone1: '', balance: 0, points: 0 },
        rateType: '1 RRate',
        items: [
          {
            serialNo: 1,
            product: shop4Catalog[0],
            rate: 22,
            quantity: 5,
            unit: 'Pcs',
            factorToBase: 1,
            baseQtyDeducted: 5,
            lineValue: 110,
            mrp: 30,
            taxPercent: 0,
            taxAmount: 0,
            cgstAmount: 0,
            sgstAmount: 0,
            cessAmount: 0,
            additionalCess: 0
          }
        ],
        itemsCount: 1,
        grossAmount: 110,
        pointsRedeemed: 0,
        taxAmount: 0,
        cessAmount: 0,
        additionalCess: 0,
        discountAmount: 0,
        deliveryCharge: 0,
        miscAmount: 0,
        isGstBill: false,
        roundOff: 0,
        netAmount: 110,
        payment: { mode: 'CASH', amount: 110, paidAmount: 110, changeAmount: 0 },
        isEstimate: false,
        createdAt: '2027-01-02T11:00:00Z'
      },
      'SHOP4',
      'shop-4'
    );

    const after = loadAdminStore().products.find((p) => p.id === 'prod-5shop-vimbar')!;
    expect(after.centralStock).toBe(240);
    expect(after.shopStocks['shop-1']).toBe(50);
    expect(after.shopStocks['shop-2']).toBe(20);
    expect(after.shopStocks['shop-3']).toBe(15);
    expect(after.shopStocks['shop-4']).toBe(25);
    expect(after.shopStocks['shop-5']).toBe(45);
  });

  it('renders Official Desktop /download page honestly disclosing unsigned status & SmartScreen instructions', () => {
    const html = renderToString(React.createElement(DesktopDownloadPage, { onBack: () => {} }));
    expect(html).toContain('Download Barakah Bepaar for Windows');
    expect(html).toContain('Unsigned NSIS Installer');
    expect(html).toContain('More info');
    expect(html).toContain('Run anyway');
    expect(html).toContain('One offline billing terminal per shop');
    expect(html).toContain('https://bepaar.barakahtechnologies.com');
  });
});
