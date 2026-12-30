import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const ipcVal = require('./ipc-validation.cjs');
const hardwareMod = require('./hardware.cjs');
const localStorageMod = require('./local-storage.cjs');
const storeMod = require('./sqlite/store.cjs');
const txMod = require('./sqlite/transactions.cjs');
const recoveryMod = require('./sqlite/recovery.cjs');

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`  PASS  ${name}`);
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'barakah-p8-hw-rec-'));

console.log('Running Barakah Bepaar Phase 8 Hardware, Performance & Crash Recovery tests...\n');

try {
  // 1. Thermal Printer Selection, Formatting (58mm/80mm), XSS sanitization & Failure Handling (Simulated)
  await test('simulated thermal printer enumerates, formats 58mm/80mm receipts, sanitizes HTML, and handles disconnected/failed jobs', async () => {
    const dataDir = path.join(tempRoot, 'hw-sim', 'barakah-data');
    localStorageMod.initializeLocalDataDir(dataDir, { appVersion: '1.21.1' });

    hardwareMod.setSimulationConfig({
      enabled: true,
      disconnectedPrinters: [],
      failNextPrintReason: null,
      failNextDrawerReason: null
    });

    const printers = await hardwareMod.listPrinters(null);
    assert.equal(printers.length, 2);
    assert.equal(printers[0].online, true);

    const formatted58 = hardwareMod.formatEscPosTextReceipt(
      {
        storeTitle: 'BARAKAH SUPERMARKET',
        invoiceNo: 'SI101',
        date: '30/12/2026',
        time: '15:00',
        itemsCount: 1,
        grossAmount: 120,
        netAmount: 120,
        paymentMode: 'CASH',
        paidAmount: 150,
        changeAmount: 30,
        items: [{ name: 'Basmati Rice 1Kg', qty: 1, unit: 'Kg', rate: 120, lineValue: 120 }]
      },
      '58mm'
    );
    assert.equal(formatted58.widthCols, 32);
    assert.match(formatted58.text, /BARAKAH SUPERMARKET/);
    assert.match(formatted58.text, /SI101/);

    const safeHtml = hardwareMod.buildReceiptPrintHtml({
      paperWidth: '80mm',
      receiptHtml: '<div>Receipt</div><script>alert(1)</script><iframe src="x"></iframe>'
    });
    assert.doesNotMatch(safeHtml.html, /<script/i);
    assert.doesNotMatch(safeHtml.html, /<iframe/i);

    const okPrint = await hardwareMod.printThermalReceipt(
      { dataDir },
      {
        printerName: 'Barakah-Thermal-80mm-Sim',
        paperWidth: '80mm',
        receiptData: { invoiceNo: 'SI101', netAmount: 120, items: [] }
      }
    );
    assert.equal(okPrint.ok, true);
    assert.equal(okPrint.simulated, true);

    // Simulate failed print job
    hardwareMod.setSimulationConfig({ failNextPrintReason: 'PAPER_OUT' });
    const failPrint = await hardwareMod.printThermalReceipt(
      { dataDir },
      { printerName: 'Barakah-Thermal-80mm-Sim', paperWidth: '80mm', receiptData: { invoiceNo: 'SI102' } }
    );
    assert.equal(failPrint.ok, false);
    assert.equal(failPrint.code, 'PRINT_JOB_FAILED');
    assert.equal(failPrint.retryable, true);

    // Simulate disconnected printer
    hardwareMod.setSimulationConfig({ disconnectedPrinters: ['Barakah-Thermal-80mm-Sim'] });
    const disconnPrint = await hardwareMod.printThermalReceipt(
      { dataDir },
      { printerName: 'Barakah-Thermal-80mm-Sim', paperWidth: '80mm', receiptData: { invoiceNo: 'SI103' } }
    );
    assert.equal(disconnPrint.ok, false);
    assert.equal(disconnPrint.code, 'PRINTER_DISCONNECTED');

    // Verify hardware event journal recorded the failures cleanly
    const hwLog = fs.readFileSync(path.join(dataDir, 'logs', 'hardware-events.jsonl'), 'utf8');
    assert.match(hwLog, /print_ok/);
    assert.match(hwLog, /print_failed/);
  });

  // 2. Cash Drawer Authorization & Failure Handling (Simulated)
  await test('cash drawer enforces authorized payments, emits ESC/POS kick bytes, and handles disconnected drawer', async () => {
    const dataDir = path.join(tempRoot, 'hw-drawer', 'barakah-data');
    localStorageMod.initializeLocalDataDir(dataDir, { appVersion: '1.21.1' });
    hardwareMod.setSimulationConfig({ enabled: true, disconnectedPrinters: [], failNextDrawerReason: null });

    const blocked = await hardwareMod.openCashDrawer({ dataDir }, { authorized: false, reason: 'UNAUTHORIZED_TEST' });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, 'CASH_DRAWER_UNAUTHORIZED');

    const okKick = await hardwareMod.openCashDrawer(
      { dataDir },
      { authorized: true, printerName: 'Barakah-Thermal-80mm-Sim', reason: 'BILL_SI101_CASH' }
    );
    assert.equal(okKick.ok, true);
    assert.equal(okKick.commandHex, '1b700019fa');

    hardwareMod.setSimulationConfig({ failNextDrawerReason: 'SOLENOID_TIMEOUT' });
    const failKick = await hardwareMod.openCashDrawer(
      { dataDir },
      { authorized: true, printerName: 'Barakah-Thermal-80mm-Sim' }
    );
    assert.equal(failKick.ok, false);
    assert.equal(failKick.code, 'CASH_DRAWER_FAILED');
  });

  // 3. IPC validation for print & cash drawer payloads
  await test('ipc-validation rejects malformed print jobs and cash drawer payloads', () => {
    assert.throws(() => ipcVal.validatePrintReceiptJob({ paperWidth: '99mm' }));
    assert.throws(() => ipcVal.validatePrintReceiptJob({ printerName: 123 }));
    assert.throws(() => ipcVal.validatePrintReceiptJob({ sql: 'SELECT 1' }));
    assert.throws(() => ipcVal.validateCashDrawerRequest({ authorized: 'yes' }));
    assert.doesNotThrow(() => ipcVal.validatePrintReceiptJob({ paperWidth: '80mm', silent: true }));
  });

  // 4. Large Catalogue (10,000 SKUs) SQLite performance & indexes
  await test('SQLite ingests and queries 10,000 SKUs cleanly with performance PRAGMAs and indexes', () => {
    const dataDir = path.join(tempRoot, 'perf-10k', 'barakah-data');
    localStorageMod.initializeLocalDataDir(dataDir, { appVersion: '1.21.1' });
    const store = recoveryMod.initializeSqliteWithRecovery(dataDir, {
      syncMetaFn: localStorageMod.syncSqliteReadinessMeta
    });

    try {
      const products = new Array(10_000);
      for (let i = 0; i < 10_000; i += 1) {
        products[i] = {
          id: `sku-${i}`,
          code: String(10000 + i),
          name: `Catalogue Product ${i}`,
          unit: 'Nos',
          mrp: 50,
          rate: 45,
          wholesaleRate: 40,
          branchRate: 42,
          barcode: `890${String(i).padStart(10, '0')}`,
          centralStock: 100,
          shopStocks: { 'shop-1': 20 }
        };
      }

      const t0 = performance.now();
      storeMod.upsertCatalogSnapshot(store.db, {
        storeRevision: 100,
        products,
        customers: [{ code: 'F1', name: 'Cash', phone1: '', balance: 0, points: 0 }]
      });
      const upsertMs = performance.now() - t0;

      const t1 = performance.now();
      const snap = storeMod.getLocalCatalogSnapshot(store.db, {
        username: 'QASHOP1',
        role: 'User',
        shopId: 'shop-1'
      });
      const queryMs = performance.now() - t1;

      assert.equal(snap.products.length, 10_000);
      assert.ok(upsertMs < 5000, `10k upsert took too long: ${upsertMs}ms`);
      assert.ok(queryMs < 3000, `10k snapshot query took too long: ${queryMs}ms`);

      const indexes = store.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_local_%'")
        .all()
        .map((r) => r.name);
      assert.ok(indexes.includes('idx_local_products_name'));
      assert.ok(indexes.includes('idx_local_outbox_status_shop'));
    } finally {
      store.close();
    }
  });

  // 5. Crash Recovery: interrupted 'syncing' outbox -> 'outcome_unknown' & verified backup restore on DB corruption
  await test('recovery transitions stranded syncing rows to outcome_unknown and restores corrupt DB from verified backup', () => {
    const dataDir = path.join(tempRoot, 'crash-rec', 'barakah-data');
    localStorageMod.initializeLocalDataDir(dataDir, { appVersion: '1.21.1' });

    const scope = { username: 'QASHOP1', role: 'User', shopId: 'shop-1', deviceId: 'TERM-REC' };
    let opId = '';

    {
      const store = recoveryMod.initializeSqliteWithRecovery(dataDir, {
        syncMetaFn: localStorageMod.syncSqliteReadinessMeta
      });
      storeMod.upsertCatalogSnapshot(store.db, {
        storeRevision: 15,
        products: [
          {
            id: 'prod-rec-1',
            code: '5001',
            name: 'Recovery Sugar 1Kg',
            unit: 'Kg',
            mrp: 50,
            rate: 46,
            wholesaleRate: 42,
            branchRate: 44,
            centralStock: 100,
            shopStocks: { 'shop-1': 20 }
          }
        ],
        customers: [{ code: 'F1', name: 'Cash', phone1: '', balance: 0, points: 0 }]
      });

      const billRes = txMod.recordLocalBillTransaction(store.db, scope, {
        id: 'bill-rec-1',
        billNo: 'REC-001',
        shopId: 'shop-1',
        paymentMode: 'CASH',
        items: [{ productId: 'prod-rec-1', code: '5001', name: 'Recovery Sugar 1Kg', unit: 'Kg', qty: 2, rate: 46, total: 92 }]
      });
      opId = billRes.operationId;
      storeMod.transitionOutboxStatus(store.db, scope, opId, 'syncing');

      // Create verified backup while DB is healthy
      const backupRes = recoveryMod.createVerifiedSqliteBackup(store.db, dataDir);
      assert.equal(backupRes.ok, true);
      store.close();
    }

    // Reopen simulating crash recovery: stranded 'syncing' must move to 'outcome_unknown'
    {
      const recovered = recoveryMod.initializeSqliteWithRecovery(dataDir);
      assert.equal(recovered.recoveredInterruptedSyncCount, 1);
      assert.deepEqual(recovered.recoveredInterruptedSyncIds, [opId]);

      const outbox = storeMod.listOutboxForActor(recovered.db, scope);
      assert.equal(outbox.length, 1);
      assert.equal(outbox[0].status, 'outcome_unknown');
      const billRow = recovered.db.prepare('SELECT sync_status FROM local_bills WHERE id = ?').get('bill-rec-1');
      assert.equal(billRow.sync_status, 'outcome_unknown');
      recovered.close();
    }

    // Now corrupt active barakah.sqlite and verify automatic restoration from verified backup
    const dbFile = path.join(dataDir, 'database', 'barakah.sqlite');
    fs.writeFileSync(dbFile, Buffer.from('CORRUPTED_SQLITE_HEADER_BYTES_PHASE8_TEST_0000000000'));

    const restored = recoveryMod.initializeSqliteWithRecovery(dataDir);
    try {
      assert.equal(restored.recoveredFromBackup, true);
      assert.ok(restored.quarantinedCorruptPath && fs.existsSync(restored.quarantinedCorruptPath));
      assert.equal(restored.db.integrityCheck().ok, true);

      // Verify committed bill and stock deduction survived corruption!
      const bal = storeMod.getShopStockBalance(restored.db, 'shop-1', 'prod-rec-1');
      assert.equal(bal.qty, 18);
      const outbox = storeMod.listOutboxForActor(restored.db, scope);
      assert.equal(outbox.length, 1);
      assert.equal(outbox[0].operationId, opId);
    } finally {
      restored.close();
    }
  });
} finally {
  try {
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    // Best-effort Windows temp cleanup
  }
}

console.log(`\nPhase 8 hardware & recovery tests complete: ${passed} passed, 0 failed.`);
