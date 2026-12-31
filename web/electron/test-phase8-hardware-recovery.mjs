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

    hardwareMod.configureHardwareEnvironment({ isPackaged: false, dataDir });
    hardwareMod.clearDrawerDedupForTests();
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

  // 2. Cash Drawer Authorization (committed SQLite invoice + dedup) & Production Sim Lockout
  await test('cash drawer validates committed SQLite cash invoice, blocks duplicates, and production locks out simulation', async () => {
    const dataDir = path.join(tempRoot, 'hw-drawer', 'barakah-data');
    localStorageMod.initializeLocalDataDir(dataDir, { appVersion: '1.21.1' });
    const store = recoveryMod.initializeSqliteWithRecovery(dataDir);

    try {
      storeMod.upsertCatalogSnapshot(store.db, {
        storeRevision: 10,
        products: [
          {
            id: 'prod-hw-1',
            code: '6001',
            name: 'Drawer Test Rice',
            unit: 'Kg',
            mrp: 60,
            rate: 55,
            wholesaleRate: 50,
            branchRate: 52,
            centralStock: 100,
            shopStocks: { 'shop-1': 20 }
          }
        ],
        customers: [{ code: 'F1', name: 'Cash', phone1: '', balance: 0, points: 0 }]
      });

      const scope = { username: 'QASHOP1', role: 'User', shopId: 'shop-1', deviceId: 'HW-TERM' };
      const cashBill = txMod.recordLocalBillTransaction(store.db, scope, {
        id: 'bill-hw-cash-1',
        billNo: 'HW-C1',
        shopId: 'shop-1',
        paymentMode: 'CASH',
        paidAmount: 55,
        items: [{ productId: 'prod-hw-1', code: '6001', name: 'Drawer Test Rice', unit: 'Kg', qty: 1, rate: 55, total: 55 }]
      });
      const upiBill = txMod.recordLocalBillTransaction(store.db, scope, {
        id: 'bill-hw-upi-1',
        billNo: 'HW-U1',
        shopId: 'shop-1',
        paymentMode: 'UPI',
        paidAmount: 55,
        items: [{ productId: 'prod-hw-1', code: '6001', name: 'Drawer Test Rice', unit: 'Kg', qty: 1, rate: 55, total: 55 }]
      });

      hardwareMod.configureHardwareEnvironment({ isPackaged: false, dataDir });
      hardwareMod.clearDrawerDedupForTests();
      hardwareMod.setSimulationConfig({ enabled: true, disconnectedPrinters: [], failNextDrawerReason: null });

      // Uncommitted / fabricated billId blocked even if caller attempts spoofed flags
      const fakeBill = await hardwareMod.openCashDrawer(
        { dataDir, sqliteDb: store.db },
        { authorized: true, billId: 'non-existent-bill', billNo: 'FAKE', paymentMode: 'CASH', cashAmount: 55 }
      );
      assert.equal(fakeBill.ok, false);
      assert.equal(fakeBill.code, 'CASH_DRAWER_INVOICE_NOT_COMMITTED');

      // ADMIN_SETTINGS_TEST cannot be spoofed when unauthenticated or logged in as non-Administrator
      hardwareMod.setDesktopAuthSession({ authenticated: false });
      const unauthDiag = await hardwareMod.openCashDrawer(
        { dataDir, sqliteDb: store.db },
        { authorized: true, triggerType: 'ADMIN_SETTINGS_TEST', reason: 'SETTINGS_AUTHORIZED_TEST' }
      );
      assert.equal(unauthDiag.ok, false);
      assert.equal(unauthDiag.code, 'CASH_DRAWER_UNAUTHORIZED');

      hardwareMod.setDesktopAuthSession({ authenticated: true, username: 'QASHOP1', role: 'User', shopId: 'shop-1' });
      const userDiag = await hardwareMod.openCashDrawer(
        { dataDir, sqliteDb: store.db },
        { authorized: true, triggerType: 'ADMIN_SETTINGS_TEST', reason: 'SETTINGS_AUTHORIZED_TEST' }
      );
      assert.equal(userDiag.ok, false);
      assert.equal(userDiag.code, 'CASH_DRAWER_UNAUTHORIZED');

      hardwareMod.setDesktopAuthSession({ authenticated: true, username: 'QAADMIN', role: 'Administrator', shopId: 'shop-1' });
      const adminDiag = await hardwareMod.openCashDrawer(
        { dataDir, sqliteDb: store.db },
        { authorized: true, triggerType: 'ADMIN_SETTINGS_TEST', reason: 'SETTINGS_AUTHORIZED_TEST' }
      );
      assert.equal(adminDiag.ok, true);

      // Authoritative main-process API commit registry permits online CASH invoice once without SQLite row
      hardwareMod.registerCommittedCashInvoice({
        id: 'api-bill-cash-1',
        billNo: 'API-C1',
        operationId: 'op-api-cash-1',
        paymentMode: 'CASH',
        paidAmount: 99
      });
      const apiKick = await hardwareMod.openCashDrawer(
        { dataDir, sqliteDb: store.db },
        { authorized: true, billId: 'api-bill-cash-1', billNo: 'API-C1', paymentMode: 'CASH', cashAmount: 99 }
      );
      assert.equal(apiKick.ok, true);

      // Duplicate attempt on same API invoice via alternate billNo/operationId key is blocked
      const apiDupByOp = await hardwareMod.openCashDrawer(
        { dataDir, sqliteDb: store.db },
        { authorized: true, operationId: 'op-api-cash-1', paymentMode: 'CASH', cashAmount: 99 }
      );
      assert.equal(apiDupByOp.ok, false);
      assert.equal(apiDupByOp.code, 'CASH_DRAWER_DUPLICATE_BLOCKED');

      // UPI bill in SQLite blocked even if caller claims CASH
      const upiSpoof = await hardwareMod.openCashDrawer(
        { dataDir, sqliteDb: store.db },
        { authorized: true, billId: upiBill.billId, billNo: 'HW-U1', paymentMode: 'CASH', cashAmount: 55 }
      );
      assert.equal(upiSpoof.ok, false);
      assert.equal(upiSpoof.code, 'CASH_DRAWER_UNAUTHORIZED');

      // Valid committed SQLite CASH bill succeeds once
      const okKick = await hardwareMod.openCashDrawer(
        { dataDir, sqliteDb: store.db },
        {
          authorized: true,
          billId: cashBill.billId,
          billNo: 'HW-C1',
          operationId: cashBill.operationId,
          paymentMode: 'CASH',
          cashAmount: 55,
          printerName: 'Barakah-Thermal-80mm-Sim',
          reason: 'BILL_HW-C1_CASH'
        }
      );
      assert.equal(okKick.ok, true);
      assert.equal(okKick.commandHex, '1b700019fa');

      // Duplicate trigger for same bill (even via billNo alone) blocked
      const dupKick = await hardwareMod.openCashDrawer(
        { dataDir, sqliteDb: store.db },
        {
          authorized: true,
          billNo: 'HW-C1',
          paymentMode: 'CASH',
          cashAmount: 55,
          printerName: 'Barakah-Thermal-80mm-Sim'
        }
      );
      assert.equal(dupKick.ok, false);
      assert.equal(dupKick.code, 'CASH_DRAWER_DUPLICATE_BLOCKED');

      // Simulate full Electron application restart: close SQLite, clear all in-memory sets/maps, reopen SQLite
      store.close();
      hardwareMod.clearDrawerDedupForTests({ memoryOnly: true });
      const reopened = recoveryMod.initializeSqliteWithRecovery(dataDir);
      try {
        const restartDupSqlite = await hardwareMod.openCashDrawer(
          { dataDir, sqliteDb: reopened.db },
          {
            authorized: true,
            billId: cashBill.billId,
            paymentMode: 'CASH',
            cashAmount: 55,
            printerName: 'Barakah-Thermal-80mm-Sim'
          }
        );
        assert.equal(restartDupSqlite.ok, false);
        assert.equal(restartDupSqlite.code, 'CASH_DRAWER_DUPLICATE_BLOCKED');

        const restartDupByBillNo = await hardwareMod.openCashDrawer(
          { dataDir, sqliteDb: reopened.db },
          {
            authorized: true,
            billNo: 'HW-C1',
            paymentMode: 'CASH',
            cashAmount: 55,
            printerName: 'Barakah-Thermal-80mm-Sim'
          }
        );
        assert.equal(restartDupByBillNo.ok, false);
        assert.equal(restartDupByBillNo.code, 'CASH_DRAWER_DUPLICATE_BLOCKED');

        const restartDupApi = await hardwareMod.openCashDrawer(
          { dataDir, sqliteDb: reopened.db },
          {
            authorized: true,
            billId: 'api-bill-cash-1',
            paymentMode: 'CASH',
            cashAmount: 99,
            printerName: 'Barakah-Thermal-80mm-Sim'
          }
        );
        assert.equal(restartDupApi.ok, false);
        assert.equal(restartDupApi.code, 'CASH_DRAWER_DUPLICATE_BLOCKED');
      } finally {
        reopened.close();
      }

      // Production lockout check: even when ALL simulation & harness env flags are set,
      // isPackaged=true MUST lock out simulation unconditionally!
      const prevSim = process.env.BARAKAH_HARDWARE_SIMULATION;
      const prevAllow = process.env.BARAKAH_ALLOW_HW_SIM;
      const prevHeadless = process.env.BARAKAH_HEADLESS_TEST;
      const prevUd = process.env.BARAKAH_USER_DATA_DIR;
      process.env.BARAKAH_HARDWARE_SIMULATION = '1';
      process.env.BARAKAH_ALLOW_HW_SIM = '1';
      process.env.BARAKAH_HEADLESS_TEST = '1';
      process.env.BARAKAH_USER_DATA_DIR = dataDir;
      try {
        assert.equal(hardwareMod.canEnableSimulation({ isPackaged: true }), false);
        const prodEnv = hardwareMod.configureHardwareEnvironment({ isPackaged: true, dataDir });
        assert.equal(prodEnv.simulationAllowed, false);
        assert.equal(prodEnv.enabled, false);
        assert.equal(hardwareMod.getSimulationConfig().lockedOutInProduction, true);
        assert.throws(
          () => hardwareMod.setSimulationConfig({ enabled: true }),
          (err) => err && err.code === 'ERR_HW_SIMULATION_FORBIDDEN_IN_PRODUCTION'
        );
      } finally {
        if (prevSim === undefined) delete process.env.BARAKAH_HARDWARE_SIMULATION;
        else process.env.BARAKAH_HARDWARE_SIMULATION = prevSim;
        if (prevAllow === undefined) delete process.env.BARAKAH_ALLOW_HW_SIM;
        else process.env.BARAKAH_ALLOW_HW_SIM = prevAllow;
        if (prevHeadless === undefined) delete process.env.BARAKAH_HEADLESS_TEST;
        else process.env.BARAKAH_HEADLESS_TEST = prevHeadless;
        if (prevUd === undefined) delete process.env.BARAKAH_USER_DATA_DIR;
        else process.env.BARAKAH_USER_DATA_DIR = prevUd;
        hardwareMod.configureHardwareEnvironment({ isPackaged: false, dataDir });
      }
    } finally {
      store.close();
    }
  });

  // 3. IPC validation for print & cash drawer payloads (including rejecting committedServerOrStore spoof field)
  await test('ipc-validation rejects malformed print jobs and spoofable cash drawer fields', () => {
    assert.throws(() => ipcVal.validatePrintReceiptJob({ paperWidth: '99mm' }));
    assert.throws(() => ipcVal.validatePrintReceiptJob({ printerName: 123 }));
    assert.throws(() => ipcVal.validatePrintReceiptJob({ sql: 'SELECT 1' }));
    assert.throws(() => ipcVal.validateCashDrawerRequest({ authorized: 'yes' }));
    assert.throws(() => ipcVal.validateCashDrawerRequest({ authorized: true, committedServerOrStore: true }));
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

  // 5. Crash Recovery: interrupted 'syncing' outbox, stale backup rejection & safe verified restore
  await test('recovery transitions stranded syncing rows, blocks stale backups that lose newer tx, and restores current backups', () => {
    const dataDir = path.join(tempRoot, 'crash-rec', 'barakah-data');
    localStorageMod.initializeLocalDataDir(dataDir, { appVersion: '1.21.1' });

    const scope = { username: 'QASHOP1', role: 'User', shopId: 'shop-1', deviceId: 'TERM-REC' };
    let opId1 = '';
    let opId2 = '';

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

      const billRes1 = txMod.recordLocalBillTransaction(store.db, scope, {
        id: 'bill-rec-1',
        billNo: 'REC-001',
        shopId: 'shop-1',
        paymentMode: 'CASH',
        items: [{ productId: 'prod-rec-1', code: '5001', name: 'Recovery Sugar 1Kg', unit: 'Kg', qty: 2, rate: 46, total: 92 }]
      });
      opId1 = billRes1.operationId;
      storeMod.transitionOutboxStatus(store.db, scope, opId1, 'syncing');

      // Create verified backup B1 (contains ONLY bill 1)
      const backupRes1 = recoveryMod.createVerifiedSqliteBackup(store.db, dataDir);
      assert.equal(backupRes1.ok, true);

      // Record newer pending Bill #2 AFTER backup B1 (auto-updates recovery-watermark via _onCommitWatermark)
      const billRes2 = txMod.recordLocalBillTransaction(store.db, scope, {
        id: 'bill-rec-2',
        billNo: 'REC-002',
        shopId: 'shop-1',
        paymentMode: 'CASH',
        items: [{ productId: 'prod-rec-1', code: '5001', name: 'Recovery Sugar 1Kg', unit: 'Kg', qty: 1, rate: 46, total: 46 }]
      });
      opId2 = billRes2.operationId;
      store.close();
    }

    // Reopen simulating crash recovery: stranded 'syncing' must move to 'outcome_unknown'
    {
      const recovered = recoveryMod.initializeSqliteWithRecovery(dataDir);
      assert.equal(recovered.recoveredInterruptedSyncCount, 1);
      assert.deepEqual(recovered.recoveredInterruptedSyncIds, [opId1]);

      const outbox = storeMod.listOutboxForActor(recovered.db, scope);
      assert.equal(outbox.length, 2);
      assert.equal(outbox.find((o) => o.operationId === opId1).status, 'outcome_unknown');
      const billRow = recovered.db.prepare('SELECT sync_status FROM local_bills WHERE id = ?').get('bill-rec-1');
      assert.equal(billRow.sync_status, 'outcome_unknown');
      recovered.close();
    }

    // Corrupt active barakah.sqlite when ONLY stale backup B1 exists -> MUST FAIL SAFELY (ERR_INCOMPLETE_RECOVERY_UNSAFE)
    const dbFile = path.join(dataDir, 'database', 'barakah.sqlite');
    const savedValidBytes = fs.readFileSync(dbFile);
    fs.writeFileSync(dbFile, Buffer.from('CORRUPTED_SQLITE_HEADER_BYTES_PHASE8_TEST_0000000000'));

    assert.throws(
      () => recoveryMod.initializeSqliteWithRecovery(dataDir),
      (err) => err && err.code === 'ERR_INCOMPLETE_RECOVERY_UNSAFE'
    );
    // Corrupt file must NOT have been silently overwritten with stale backup B1
    assert.match(fs.readFileSync(dbFile, 'utf8'), /CORRUPTED_SQLITE_HEADER_BYTES/);

    // Restore valid DB, create backup B2 covering BOTH bills, then commit receipt AFTER B2 -> B2 is ALSO stale now!
    fs.writeFileSync(dbFile, savedValidBytes);
    {
      const healthy = recoveryMod.initializeSqliteWithRecovery(dataDir);
      const b2 = recoveryMod.createVerifiedSqliteBackup(healthy.db, dataDir);
      assert.equal(b2.ok, true);
      storeMod.recordServerReceipt(healthy.db, scope, {
        operationId: opId2,
        operationType: 'pos_bill',
        entityId: 'bill-rec-2',
        storeRevision: 20,
        committedAt: new Date().toISOString()
      });
      healthy.close();
    }

    // Even if only B2 exists, B2 is missing the server receipt committed after B2 -> MUST FAIL SAFELY!
    const savedWithReceipt = fs.readFileSync(dbFile);
    fs.writeFileSync(dbFile, Buffer.from('CORRUPTED_AFTER_RECEIPT_00000000000000000000000000'));
    assert.throws(
      () => recoveryMod.initializeSqliteWithRecovery(dataDir),
      (err) => err && err.code === 'ERR_INCOMPLETE_RECOVERY_UNSAFE'
    );

    // Restore healthy DB, take current backup B3 (with committed receipt), corrupt -> restores cleanly!
    fs.writeFileSync(dbFile, savedWithReceipt);
    {
      const healthy2 = recoveryMod.initializeSqliteWithRecovery(dataDir);
      const b3 = recoveryMod.createVerifiedSqliteBackup(healthy2.db, dataDir);
      assert.equal(b3.ok, true);
      healthy2.close();
    }

    fs.writeFileSync(dbFile, Buffer.from('CORRUPTED_AFTER_B3_BYTES_000000000000000000000000000'));
    const restored = recoveryMod.initializeSqliteWithRecovery(dataDir);
    try {
      assert.equal(restored.recoveredFromBackup, true);
      assert.ok(restored.quarantinedCorruptPath && fs.existsSync(restored.quarantinedCorruptPath));
      assert.equal(restored.db.integrityCheck().ok, true);

      // Verify BOTH committed bills (2 + 1 = 3 Kg deducted -> 17 Kg left) & outbox rows + receipt survived!
      const bal = storeMod.getShopStockBalance(restored.db, 'shop-1', 'prod-rec-1');
      assert.equal(bal.qty, 17);
      const outbox = storeMod.listOutboxForActor(restored.db, scope, { includeCommitted: true });
      assert.equal(outbox.length, 2);
      assert.ok(outbox.some((o) => o.operationId === opId1));
      assert.ok(outbox.some((o) => o.operationId === opId2 && o.status === 'committed'));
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
