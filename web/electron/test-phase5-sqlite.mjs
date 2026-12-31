import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const ipcVal = require('./ipc-validation.cjs');
const localStorageMod = require('./local-storage.cjs');
const driverMod = require('./sqlite/driver.cjs');
const migrationsMod = require('./sqlite/migrations.cjs');
const schemaMod = require('./sqlite/schema.cjs');
const storeMod = require('./sqlite/store.cjs');
const txMod = require('./sqlite/transactions.cjs');
const browserMigMod = require('./sqlite/migration-browser.cjs');

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`  PASS  ${name}`);
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'barakah-p5-sqlite-'));

function makeSampleCatalog() {
  return {
    storeRevision: 12,
    taxSlabs: [
      { id: 'GST-5', name: 'GST 5%', cgst: 2.5, sgst: 2.5, cess: 0, taxClassification: 'TAXABLE' },
      { id: 'EXEMPT-0', name: 'Exempt 0%', cgst: 0, sgst: 0, cess: 0, taxClassification: 'EXEMPT' }
    ],
    baseUnits: [
      { id: 'U-01', code: 'U-01', name: 'Kg', semanticType: 'weight', canonicalCode: 'KG' },
      { id: 'U-02', code: 'U-02', name: 'g', semanticType: 'weight', canonicalCode: 'G' },
      { id: 'U-05', code: 'U-05', name: 'Nos', semanticType: 'count', canonicalCode: 'NOS', isDefaultCount: true },
      { id: 'U-06', code: 'U-06', name: 'Box', semanticType: 'pack', canonicalCode: 'BOX' }
    ],
    products: [
      {
        id: 'prod-rice',
        code: '1001',
        name: 'Basmati Rice',
        unit: 'Kg',
        baseUnitId: 'U-01',
        boxSize: 25,
        purchasePrice: 80,
        mrp: 130,
        rate: 120,
        wholesaleRate: 105,
        branchRate: 110,
        taxSlabId: 'GST-5',
        hsnCode: '1006',
        barcode: '8901001',
        centralStock: 100,
        shopStocks: { 'shop-1': 20, 'shop-2': 15 }
      },
      {
        id: 'prod-biscuit',
        code: '1002',
        name: 'Butter Biscuit',
        unit: 'Nos',
        baseUnitId: 'U-05',
        boxSize: 10,
        purchasePrice: 15,
        mrp: 25,
        rate: 20,
        wholesaleRate: 18,
        branchRate: 19,
        taxSlabId: 'GST-5',
        hsnCode: '1905',
        barcode: '8901002',
        centralStock: 50,
        shopStocks: { 'shop-1': 12, 'shop-2': 8 },
        variants: [
          {
            id: 'var-biscuit-box',
            code: '1002-BOX',
            label: 'Box of 10',
            unit: 'Box',
            factorToBase: 10,
            stockMode: 'master',
            mrp: 250,
            rate: 195,
            wholesaleRate: 175,
            branchRate: 185,
            taxSlabId: 'GST-5'
          }
        ]
      }
    ],
    customers: [
      {
        code: 'F1',
        name: 'Cash',
        phone1: '',
        balance: 0,
        points: 0
      },
      {
        code: 'CUST-101',
        name: 'Amina Traders',
        phone1: '9876543210',
        balance: 100,
        points: 50
      }
    ]
  };
}

console.log('Running Barakah Bepaar Phase 5 Local SQLite & Atomic Transactions tests...\n');

try {
  // 1. Driver resolution, PRAGMAs, and fail-closed SQLITE_DRIVER_UNAVAILABLE
  await test('driver opens <userData>/barakah-data/database/barakah.sqlite with WAL/FULL/FK/busy_timeout and fails closed if missing', () => {
    assert.throws(
      () =>
        driverMod.loadSqliteBackend({
          _require: () => {
            throw new Error('module not found');
          }
        }),
      (err) => err && err.code === 'SQLITE_DRIVER_UNAVAILABLE'
    );

    const dataDir = path.join(tempRoot, 'ud-driver', 'barakah-data');
    localStorageMod.initializeLocalDataDir(dataDir, { appVersion: '1.21.0' });
    const store = storeMod.initializeSqliteStore(dataDir, {
      syncMetaFn: localStorageMod.syncSqliteReadinessMeta
    });
    try {
      const expectedPath = path.resolve(dataDir, 'database', 'barakah.sqlite');
      assert.equal(store.dbPath, expectedPath);
      assert.equal(fs.existsSync(expectedPath), true);
      assert.equal(store.driverName, 'node:sqlite');

      const pragmas = store.db.getPragmaSnapshot();
      assert.equal(String(pragmas.journalMode).toLowerCase(), 'wal');
      assert.equal(pragmas.synchronous, 2); // FULL
      assert.equal(pragmas.foreignKeys, 1); // ON
      assert.equal(pragmas.busyTimeout, 5000);
      assert.equal(store.db.integrityCheck().ok, true);
    } finally {
      store.close();
    }
  });

  // 2. Migration idempotency, checksum verification, and local-storage readiness sync
  await test('migrations are idempotent, detect checksum tampering, and synchronize local-storage getDatabaseReadiness()', () => {
    const dataDir = path.join(tempRoot, 'ud-mig', 'barakah-data');
    localStorageMod.initializeLocalDataDir(dataDir, { appVersion: '1.21.0' });

    const before = localStorageMod.getDatabaseReadiness(dataDir);
    assert.equal(before.schemaVersion, 1);
    assert.equal(before.offlineBillingImplemented, false);
    assert.ok(before.pendingMigrations.some((m) => m.id === '002_phase5_sqlite_core_tables'));

    const store1 = storeMod.initializeSqliteStore(dataDir, {
      syncMetaFn: localStorageMod.syncSqliteReadinessMeta
    });
    try {
      const status = storeMod.getSqliteSchemaStatus(store1.db);
      assert.equal(status.schemaVersion, 3);
      assert.deepEqual(status.missingTables, []);
      assert.deepEqual(status.pendingMigrations, []);
      assert.equal(status.appliedMigrations.length, 3);
      assert.equal(status.appliedMigrations[1].id, '002_phase5_sqlite_core_tables');
      assert.equal(status.appliedMigrations[2].id, '003_cr03_client_customizations');

      // Second migration run is a clean no-op
      const rerun = migrationsMod.runSqliteMigrations(store1.db, {
        dataDir,
        syncMetaFn: localStorageMod.syncSqliteReadinessMeta
      });
      assert.deepEqual(rerun.newlyApplied, []);

      const after = localStorageMod.getDatabaseReadiness(dataDir);
      assert.equal(after.schemaVersion, 3);
      assert.equal(after.sqliteReady, true);
      assert.equal(after.offlineBillingImplemented, true);
      assert.deepEqual(after.pendingMigrations, []);
      assert.ok(after.appliedMigrations.includes('002_phase5_sqlite_core_tables'));
      assert.ok(after.appliedMigrations.includes('003_cr03_client_customizations'));

      // Tampering with schema_migrations checksum must fail closed
      store1.db.prepare('UPDATE schema_migrations SET checksum = ? WHERE version = 2').run('bad-checksum');
      assert.throws(
        () => migrationsMod.runSqliteMigrations(store1.db),
        (err) => err && err.code === 'ERR_MIGRATION_CHECKSUM_MISMATCH'
      );
    } finally {
      store1.close();
    }
  });

  // 3. Atomic local billing persistence, reopen/restart durability, cost preservation & canonical fingerprint
  await test('recordLocalBillTransaction atomically commits bill, items, payment, stock, customer & outbox and survives reopen', () => {
    const dataDir = path.join(tempRoot, 'ud-billing', 'barakah-data');
    localStorageMod.initializeLocalDataDir(dataDir, { appVersion: '1.21.0' });
    const store = storeMod.initializeSqliteStore(dataDir, {
      syncMetaFn: localStorageMod.syncSqliteReadinessMeta
    });

    const scope = { username: 'qashop1', role: 'User', shopId: 'shop-1', deviceId: 'TERM-01' };
    let createdOpId = '';
    let expectedFp = '';

    try {
      storeMod.upsertCatalogSnapshot(store.db, makeSampleCatalog());

      const res = txMod.recordLocalBillTransaction(store.db, scope, {
        id: 'bill-p5-001',
        billNo: 'SH1-001',
        shopId: 'shop-1',
        date: '2026-12-29',
        time: '11:45 AM',
        customerCode: 'CUST-101',
        customerName: 'Amina Traders',
        paymentMode: 'SPLIT',
        paidAmount: 20,
        pendingAmount: 10,
        pointsRedeemed: 5,
        discountAmount: 0,
        isGstBill: true,
        items: [
          {
            productId: 'prod-rice',
            code: '1001',
            name: 'Basmati Rice',
            unit: 'g',
            qty: 250, // 250g = 0.250 Kg
            rate: 0.14, // 250 * 0.14 = 35.00 (>= 0.105/g floor)
            cost: 0.08, // 250 * 0.08 = 20.00 historical cost
            total: 35
          }
        ]
      });

      assert.equal(res.ok, true);
      assert.equal(res.syncStatus, 'local_pending');
      assert.equal(res.outboxStatus, 'pending');
      assert.equal(res.netAmount, 30); // 35 - 5 points redeemed
      assert.equal(res.roundOff, 0);
      assert.equal(res.costTotal, 20);
      assert.equal(res.baseRevision, 12);
      assert.match(res.fingerprint, /^[0-9a-f]{64}$/);
      createdOpId = res.operationId;
      expectedFp = res.fingerprint;

      // Verify contract fingerprint matches canonical { opType, payload } without volatile transport keys
      const outboxRows = storeMod.listOutboxForActor(store.db, scope);
      assert.equal(outboxRows.length, 1);
      const ob = outboxRows[0];
      assert.equal(ob.operationId, createdOpId);
      assert.equal(ob.localSeq, 1);
      assert.equal(ob.contractVersion, '1.0');
      assert.equal(ob.schemaVersion, 3);
      assert.equal(ob.ownerUsername, 'QASHOP1');
      assert.equal(ob.ownerLevel, 'User');
      assert.equal(ob.ownerShopId, 'shop-1');
      assert.equal(ob.deviceId, 'TERM-01');
      assert.equal(ob.status, 'pending');
      assert.equal(
        txMod.computeOperationFingerprint('pos_bill', {
          ...ob.payload,
          operationId: 'volatile-ignored',
          deviceId: 'other',
          localSeq: 999
        }),
        expectedFp
      );
    } finally {
      store.close();
    }

    // Reopen database cleanly and verify all relational rows persisted
    const reopened = storeMod.initializeSqliteStore(dataDir);
    try {
      const bal = storeMod.getShopStockBalance(reopened.db, 'shop-1', 'prod-rice');
      assert.equal(bal.qtyMilli, 19750); // 20.000 - 0.250 Kg
      assert.equal(bal.qty, 19.75);

      const cust = reopened.db.prepare('SELECT * FROM local_customers WHERE code = ?').get('CUST-101');
      assert.equal(cust.balance_paise, 11000); // 100 + 10 pending
      assert.equal(cust.points_centi, 4500); // 50 - 5 redeemed
      assert.equal(cust.total_orders, 1);

      const fullBill = storeMod.getLocalBillById(reopened.db, scope, 'bill-p5-001');
      assert.equal(fullBill.bill.sync_status, 'local_pending');
      assert.equal(fullBill.bill.cost_total_paise, 2000);
      assert.equal(fullBill.items.length, 1);
      assert.equal(fullBill.items[0].base_qty_deducted_milli, 250);
      assert.equal(fullBill.items[0].cost_precision, 0.08);
      assert.equal(fullBill.payments.length, 1);

      const moves = reopened.db
        .prepare('SELECT * FROM local_stock_movements WHERE operation_id = ?')
        .all(createdOpId);
      assert.equal(moves.length, 1);
      assert.equal(moves[0].qty_milli, -250);
    } finally {
      reopened.close();
    }
  });

  // 4. Mid-transaction injected failure rolls back cleanly with zero partial rows
  await test('injected mid-transaction failure rolls back bill, items, stock, customer, movements & outbox completely', () => {
    const dataDir = path.join(tempRoot, 'ud-rollback', 'barakah-data');
    localStorageMod.initializeLocalDataDir(dataDir, { appVersion: '1.21.0' });
    const store = storeMod.initializeSqliteStore(dataDir);
    const scope = { username: 'QASHOP1', role: 'User', shopId: 'shop-1' };

    try {
      storeMod.upsertCatalogSnapshot(store.db, makeSampleCatalog());

      assert.throws(
        () =>
          txMod.recordLocalBillTransaction(
            store.db,
            scope,
            {
              id: 'bill-rollback-1',
              billNo: 'SH1-RB-1',
              shopId: 'shop-1',
              customerCode: 'CUST-101',
              paymentMode: 'CREDIT',
              paidAmount: 0,
              pendingAmount: 120,
              items: [
                {
                  productId: 'prod-rice',
                  code: '1001',
                  name: 'Basmati Rice',
                  unit: 'Kg',
                  qty: 1,
                  rate: 120,
                  total: 120
                }
              ]
            },
            {
              onBeforeOutboxInsert: () => {
                throw new Error('SIMULATED_POWER_LOSS_BEFORE_OUTBOX');
              }
            }
          ),
        /SIMULATED_POWER_LOSS_BEFORE_OUTBOX/
      );

      // Assert zero partial rows in EVERY domain & outbox table
      assert.equal(store.db.prepare('SELECT COUNT(*) AS c FROM local_bills').get().c, 0);
      assert.equal(store.db.prepare('SELECT COUNT(*) AS c FROM local_bill_items').get().c, 0);
      assert.equal(store.db.prepare('SELECT COUNT(*) AS c FROM local_payments').get().c, 0);
      assert.equal(store.db.prepare('SELECT COUNT(*) AS c FROM local_stock_movements').get().c, 0);
      assert.equal(store.db.prepare('SELECT COUNT(*) AS c FROM local_outbox').get().c, 0);

      // Stock and customer balances are 100% untouched
      assert.equal(storeMod.getShopStockBalance(store.db, 'shop-1', 'prod-rice').qtyMilli, 20000);
      const cust = store.db.prepare('SELECT * FROM local_customers WHERE code = ?').get('CUST-101');
      assert.equal(cust.balance_paise, 10000);
      assert.equal(cust.total_orders, 0);
    } finally {
      store.close();
    }
  });

  // 5. Abrupt SIGKILL child-process termination test
  await test('abrupt SIGKILL leaves committed WAL data intact, rolls back uncommitted tx, and recovers pending outbox', async () => {
    const dataDir = path.join(tempRoot, 'ud-sigkill', 'barakah-data');
    localStorageMod.initializeLocalDataDir(dataDir, { appVersion: '1.21.0' });

    // Seed initial catalog via parent then close before spawning child
    {
      const initStore = storeMod.initializeSqliteStore(dataDir);
      storeMod.upsertCatalogSnapshot(initStore.db, makeSampleCatalog());
      initStore.close();
    }

    const workerScript = path.join(tempRoot, 'sigkill-worker.cjs');
    const sqliteDir = path.join(__dirname, 'sqlite');
    fs.writeFileSync(
      workerScript,
      `
      const storeMod = require(${JSON.stringify(path.join(sqliteDir, 'store.cjs'))});
      const txMod = require(${JSON.stringify(path.join(sqliteDir, 'transactions.cjs'))});
      const dataDir = process.argv[2];
      const store = storeMod.initializeSqliteStore(dataDir);
      const scope = { username: 'QASHOP1', role: 'User', shopId: 'shop-1', deviceId: 'KILL-DEV' };

      // Commit Bill 1 cleanly
      txMod.recordLocalBillTransaction(store.db, scope, {
        id: 'bill-sigkill-committed',
        billNo: 'SK-001',
        operationId: 'op-sigkill-committed',
        shopId: 'shop-1',
        paymentMode: 'CASH',
        items: [{ productId: 'prod-rice', code: '1001', name: 'Basmati Rice', unit: 'Kg', qty: 2, rate: 120, total: 240 }]
      });

      // Start an uncommitted transaction (Bill 2) and wait for SIGKILL before COMMIT!
      store.db.exec('BEGIN IMMEDIATE;');
      store.db.prepare(
        "INSERT INTO local_outbox (operation_id, op_type, actor_username, actor_role, shop_id, device_id, payload_json, fingerprint_sha256, status, created_at, updated_at) VALUES ('op-sigkill-uncommitted', 'pos_bill', 'QASHOP1', 'User', 'shop-1', 'KILL-DEV', '{}', 'abc', 'pending', '2026-12-29T00:00:00Z', '2026-12-29T00:00:00Z')"
      ).run();
      store.db.prepare(
        "UPDATE local_shop_stock_balances SET qty_milli = 0, qty = 0 WHERE shop_id = 'shop-1' AND product_id = 'prod-rice'"
      ).run();

      process.stdout.write('READY_FOR_SIGKILL\\n');
      setInterval(() => {}, 1000);
      `,
      'utf8'
    );

    const child = spawn(process.execPath, [workerScript, dataDir], {
      stdio: ['ignore', 'pipe', 'pipe']
    });

    await new Promise((resolve, reject) => {
      let out = '';
      let err = '';
      const timer = setTimeout(() => reject(new Error(`SIGKILL worker timed out. out=${out} err=${err}`)), 10000);
      child.stdout.on('data', (chunk) => {
        out += chunk.toString();
        if (out.includes('READY_FOR_SIGKILL')) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.stderr.on('data', (chunk) => {
        err += chunk.toString();
      });
      child.on('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`SIGKILL worker exited early (${code}). out=${out} err=${err}`));
      });
    });

    child.kill('SIGKILL');
    await new Promise((resolve) => child.on('exit', resolve));

    // Reopen after abrupt SIGKILL
    const recovered = storeMod.initializeSqliteStore(dataDir);
    try {
      const check = recovered.db.integrityCheck();
      assert.equal(check.ok, true);

      const outbox = storeMod.listOutboxForActor(recovered.db, {
        username: 'QASHOP1',
        role: 'User',
        shopId: 'shop-1'
      });
      assert.equal(outbox.length, 1);
      assert.equal(outbox[0].operationId, 'op-sigkill-committed');
      assert.equal(outbox[0].status, 'pending');

      // Stock must reflect ONLY committed Bill 1 (20 - 2 = 18 Kg), NOT uncommitted qty=0!
      const bal = storeMod.getShopStockBalance(recovered.db, 'shop-1', 'prod-rice');
      assert.equal(bal.qtyMilli, 18000);
      assert.equal(bal.qty, 18);
    } finally {
      recovered.close();
    }
  });

  // 6. Duplicate operationId rejection, weighted vs discrete qty, floor rate, insufficient stock & cumulative cart check
  await test('enforces duplicate operationId, discrete/weighted UOM, floor pricing, and cumulative stock rollback', () => {
    const dataDir = path.join(tempRoot, 'ud-rules', 'barakah-data');
    localStorageMod.initializeLocalDataDir(dataDir, { appVersion: '1.21.0' });
    const store = storeMod.initializeSqliteStore(dataDir);
    const scope = { username: 'QASHOP1', role: 'User', shopId: 'shop-1' };

    try {
      storeMod.upsertCatalogSnapshot(store.db, makeSampleCatalog());

      // Weighted 0.25 Kg succeeds (= 250 milli deduction)
      const weightedRes = txMod.recordLocalBillTransaction(store.db, scope, {
        id: 'bill-w-1',
        billNo: 'W-001',
        operationId: 'op-dup-check-1',
        shopId: 'shop-1',
        paymentMode: 'CASH',
        items: [{ productId: 'prod-rice', code: '1001', name: 'Basmati Rice', unit: 'Kg', qty: 0.25, rate: 120, total: 30 }]
      });
      assert.equal(weightedRes.ok, true);
      assert.equal(storeMod.getShopStockBalance(store.db, 'shop-1', 'prod-rice').qtyMilli, 19750);

      // Duplicate operationId rejected cleanly without double mutation
      assert.throws(
        () =>
          txMod.recordLocalBillTransaction(store.db, scope, {
            id: 'bill-w-2',
            billNo: 'W-002',
            operationId: 'op-dup-check-1',
            shopId: 'shop-1',
            paymentMode: 'CASH',
            items: [{ productId: 'prod-rice', code: '1001', name: 'Basmati Rice', unit: 'Kg', qty: 1, rate: 120, total: 120 }]
          }),
        (err) => err && err.code === 'ERR_DUPLICATE_OPERATION_ID'
      );
      assert.equal(storeMod.getShopStockBalance(store.db, 'shop-1', 'prod-rice').qtyMilli, 19750);

      // Discrete fractional quantity (1.5 Nos) rejected
      assert.throws(
        () =>
          txMod.recordLocalBillTransaction(store.db, scope, {
            id: 'bill-disc-err',
            billNo: 'D-001',
            shopId: 'shop-1',
            paymentMode: 'CASH',
            items: [{ productId: 'prod-biscuit', code: '1002', name: 'Butter Biscuit', unit: 'Nos', qty: 1.5, rate: 20, total: 30 }]
          }),
        (err) => err && err.code === 'ERR_INVALID_DISCRETE_QTY'
      );

      // Floor rate violation (prod-rice min wholesale floor is 105/Kg, selling at 90/Kg rejected)
      assert.throws(
        () =>
          txMod.recordLocalBillTransaction(store.db, scope, {
            id: 'bill-floor-err',
            billNo: 'F-001',
            shopId: 'shop-1',
            paymentMode: 'CASH',
            items: [{ productId: 'prod-rice', code: '1001', name: 'Basmati Rice', unit: 'Kg', qty: 1, rate: 90, total: 90 }]
          }),
        (err) => err && err.code === 'ERR_RATE_BELOW_FLOOR'
      );

      // Cumulative stock check across variant + base (1 Box = 10 Nos + 5 Nos = 15 Nos > 12 Nos available!)
      assert.throws(
        () =>
          txMod.recordLocalBillTransaction(store.db, scope, {
            id: 'bill-cumul-err',
            billNo: 'C-001',
            shopId: 'shop-1',
            paymentMode: 'CASH',
            items: [
              {
                productId: 'prod-biscuit',
                baseProductId: 'prod-biscuit',
                variantId: 'var-biscuit-box',
                code: '1002-BOX',
                name: 'Butter Biscuit',
                unit: 'Box',
                qty: 1,
                rate: 195,
                total: 195
              },
              {
                productId: 'prod-biscuit',
                code: '1002',
                name: 'Butter Biscuit',
                unit: 'Nos',
                qty: 5,
                rate: 20,
                total: 100
              }
            ]
          }),
        (err) => err && err.code === 'ERR_INSUFFICIENT_STOCK'
      );
      assert.equal(storeMod.getShopStockBalance(store.db, 'shop-1', 'prod-biscuit').qtyMilli, 12000);
    } finally {
      store.close();
    }
  });

  // 7. Cross-user & cross-shop outbox isolation + contract state machine transitions
  await test('enforces strict user/shop isolation on outbox, receipts, checkpoints, and state transitions', () => {
    const dataDir = path.join(tempRoot, 'ud-iso', 'barakah-data');
    localStorageMod.initializeLocalDataDir(dataDir, { appVersion: '1.21.0' });
    const store = storeMod.initializeSqliteStore(dataDir);

    const shop1UserA = { username: 'CASHIER_A', role: 'User', shopId: 'shop-1', deviceId: 'DEV-1' };
    const shop1UserB = { username: 'CASHIER_B', role: 'User', shopId: 'shop-1', deviceId: 'DEV-1B' };
    const shop2User = { username: 'CASHIER_S2', role: 'User', shopId: 'shop-2', deviceId: 'DEV-2' };
    const hqAdmin = { username: 'ADMIN', role: 'Administrator', shopId: 'Central', deviceId: 'HQ-1' };

    try {
      storeMod.upsertCatalogSnapshot(store.db, makeSampleCatalog());

      const r1 = txMod.recordLocalBillTransaction(store.db, shop1UserA, {
        id: 'iso-b1',
        billNo: 'ISO-1',
        operationId: 'op-iso-s1-a',
        shopId: 'shop-1',
        paymentMode: 'CASH',
        items: [{ productId: 'prod-rice', code: '1001', name: 'Basmati Rice', unit: 'Kg', qty: 1, rate: 120, total: 120 }]
      });
      txMod.recordLocalBillTransaction(store.db, shop2User, {
        id: 'iso-b2',
        billNo: 'ISO-2',
        operationId: 'op-iso-s2',
        shopId: 'shop-2',
        paymentMode: 'CASH',
        items: [{ productId: 'prod-rice', code: '1001', name: 'Basmati Rice', unit: 'Kg', qty: 1, rate: 120, total: 120 }]
      });

      // Cross-shop bill creation blocked for shop-1 User
      assert.throws(
        () =>
          txMod.recordLocalBillTransaction(store.db, shop1UserA, {
            id: 'iso-forged',
            billNo: 'FORGED-2',
            shopId: 'shop-2',
            paymentMode: 'CASH',
            items: [{ productId: 'prod-rice', code: '1001', name: 'Basmati Rice', unit: 'Kg', qty: 1, rate: 120, total: 120 }]
          }),
        (err) => err && err.code === 'ERR_SHOP_SCOPE_VIOLATION'
      );

      // Same-shop different user (CASHIER_B) sees 0 ops belonging to CASHIER_A
      assert.equal(storeMod.listOutboxForActor(store.db, shop1UserB).length, 0);
      assert.equal(storeMod.listOutboxForActor(store.db, shop1UserA).length, 1);
      assert.throws(
        () => storeMod.listOutboxForActor(store.db, shop1UserA, { shopId: 'shop-2' }),
        (err) => err && err.code === 'ERR_OUTBOX_SCOPE_FORBIDDEN'
      );
      assert.throws(
        () => storeMod.transitionOutboxStatus(store.db, shop1UserB, 'op-iso-s1-a', 'syncing'),
        (err) => err && err.code === 'ERR_OUTBOX_SCOPE_FORBIDDEN'
      );
      assert.throws(
        () => storeMod.transitionOutboxStatus(store.db, shop2User, 'op-iso-s1-a', 'syncing'),
        (err) => err && err.code === 'ERR_OUTBOX_SCOPE_FORBIDDEN'
      );
      assert.throws(
        () =>
          storeMod.recordServerReceipt(store.db, shop2User, {
            operationId: 'op-iso-s1-a',
            storeRevision: 20,
            entityId: 'iso-b1'
          }),
        (err) => err && err.code === 'ERR_OUTBOX_SCOPE_FORBIDDEN'
      );
      assert.throws(
        () =>
          storeMod.updateSyncCheckpoint(store.db, shop1UserA, {
            shopId: 'shop-2',
            lastLocalSeq: 1,
            lastAckedRevision: 10
          }),
        (err) => err && err.code === 'ERR_OUTBOX_SCOPE_FORBIDDEN'
      );

      // HQ Admin can inspect across shops
      assert.equal(storeMod.listOutboxForActor(store.db, hqAdmin).length, 2);

      // Contract state transitions: pending -> syncing -> outcome_unknown -> pending (requires verifiedNotCommitted) -> syncing -> committed
      assert.throws(
        () => storeMod.transitionOutboxStatus(store.db, shop1UserA, 'op-iso-s1-a', 'committed'),
        (err) => err && err.code === 'ERR_INVALID_OUTBOX_TRANSITION'
      );
      storeMod.transitionOutboxStatus(store.db, shop1UserA, 'op-iso-s1-a', 'syncing');
      // 401 auth expired preserves pending
      storeMod.transitionOutboxStatus(store.db, shop1UserA, 'op-iso-s1-a', 'pending', {
        lastHttpStatus: 401,
        lastError: 'Session expired'
      });
      storeMod.transitionOutboxStatus(store.db, shop1UserA, 'op-iso-s1-a', 'syncing');
      storeMod.transitionOutboxStatus(store.db, shop1UserA, 'op-iso-s1-a', 'outcome_unknown', {
        incrementRetry: true,
        lastError: 'Network timeout'
      });
      assert.throws(
        () => storeMod.transitionOutboxStatus(store.db, shop1UserA, 'op-iso-s1-a', 'pending'),
        (err) => err && err.code === 'ERR_INVALID_OUTBOX_TRANSITION'
      );
      storeMod.transitionOutboxStatus(store.db, shop1UserA, 'op-iso-s1-a', 'pending', {
        verifiedNotCommitted: true
      });
      storeMod.transitionOutboxStatus(store.db, shop1UserA, 'op-iso-s1-a', 'syncing');

      storeMod.recordServerReceipt(store.db, shop1UserA, {
        operationId: 'op-iso-s1-a',
        operationType: 'pos_bill',
        fingerprint: r1.fingerprint,
        entityId: 'iso-b1',
        storeRevision: 25,
        committedAt: '2026-12-29T12:00:00Z'
      });

      // Terminal committed cannot transition further
      assert.throws(
        () => storeMod.transitionOutboxStatus(store.db, shop1UserA, 'op-iso-s1-a', 'pending'),
        (err) => err && err.code === 'ERR_INVALID_OUTBOX_TRANSITION'
      );

      const cps = storeMod.getSyncCheckpointsForActor(store.db, shop1UserA);
      assert.equal(cps.length, 1);
      assert.equal(cps[0].lastAckedRevision, 25);
      assert.equal(cps[0].lastLocalSeq, 1);
    } finally {
      store.close();
    }
  });

  // 8. Browser outbox migration + backup preservation + idempotency
  await test('browser outbox migration writes backup to backups/, imports idempotently, and blocks auto-clearing', () => {
    const dataDir = path.join(tempRoot, 'ud-browser-mig', 'barakah-data');
    localStorageMod.initializeLocalDataDir(dataDir, { appVersion: '1.21.0' });
    const store = storeMod.initializeSqliteStore(dataDir);

    try {
      const browserSnapshot = {
        sourceOrigin: 'http://127.0.0.1:41731',
        catalog: makeSampleCatalog(),
        outbox: {
          _rev: 5,
          bills: [
            {
              id: 'leg-b1',
              billNo: 'LEG-001',
              shopId: 'shop-1',
              date: '2026-12-28',
              time: '09:00 AM',
              customerCode: 'F1',
              customerName: 'Cash',
              cashier: 'QASHOP1',
              grossAmount: 120,
              netAmount: 120,
              paidAmount: 120,
              pendingAmount: 0,
              paymentMode: 'CASH',
              operationId: 'op-leg-bill-1',
              payloadHash: 'abcd1234:120',
              ownerUsername: 'QASHOP1',
              ownerLevel: 'User',
              ownerShopId: 'shop-1',
              items: [{ productId: 'prod-rice', code: '1001', name: 'Basmati Rice', unit: 'Kg', qty: 1, rate: 120, total: 120 }]
            }
          ],
          rejectedBills: [
            {
              bill: {
                id: 'leg-b2',
                billNo: 'LEG-002',
                shopId: 'shop-1',
                netAmount: 40,
                items: []
              },
              operationId: 'op-leg-rej-1',
              payloadHash: 'rej999:40',
              error: 'Insufficient stock on server',
              status: 422,
              rejectedAt: '2026-12-28T10:00:00Z',
              opStatus: 'rejected',
              ownerUsername: 'QASHOP1',
              ownerLevel: 'User',
              ownerShopId: 'shop-1'
            }
          ],
          deltaOps: [
            {
              operationId: 'op-leg-delta-1',
              payloadHash: 'dlt555:80',
              action: 'collect_udhar',
              data: { customerCode: 'CUST-101', amount: 50 },
              status: 'outcome_unknown',
              attempts: 2,
              lastError: 'Gateway timeout',
              lastHttpStatus: 504,
              createdAt: '2026-12-28T10:05:00Z',
              ownerUsername: 'QASHOP1',
              ownerLevel: 'User',
              ownerShopId: 'shop-1'
            },
            {
              operationId: 'op-leg-delta-done',
              action: 'upsert_customer',
              data: { code: 'CUST-101' },
              status: 'resolved'
            }
          ]
        }
      };

      const preCutover = storeMod.getBrowserMigrationCutoverStatus(store.db);
      assert.equal(preCutover.cutoverActive, false);
      assert.equal(preCutover.activeSyncEngine, 'legacy');
      assert.deepEqual(preCutover.migratedOperationIds, []);
      assert.equal(preCutover.clearBrowserOutboxAllowed, false);

      const preCheck = storeMod.isLegacyOperationMigrated(store.db, 'op-leg-bill-1');
      assert.equal(preCheck.migrated, false);
      assert.equal(preCheck.legacyReplayAllowed, true);
      assert.equal(preCheck.clearBrowserOutboxAllowed, false);

      const plan = browserMigMod.planBrowserOutboxMigration(store.db, dataDir, browserSnapshot);
      assert.equal(plan.toMigrateCount, 3);
      assert.equal(plan.alreadyImportedCount, 0);
      assert.equal(plan.cutoverActive, false);
      assert.equal(plan.clearBrowserOutboxAllowed, false);

      const exec1 = browserMigMod.migrateBrowserOutboxToSqlite(store.db, dataDir, browserSnapshot);
      assert.equal(exec1.ok, true);
      assert.equal(exec1.activeSyncEngine, 'sqlite');
      assert.equal(exec1.migratedCount, 3);
      assert.equal(exec1.migratedBills, 1);
      assert.equal(exec1.migratedRejectedBills, 1);
      assert.equal(exec1.migratedDeltaOps, 1);
      assert.equal(exec1.skippedDuplicates, 0);
      assert.equal(exec1.clearBrowserOutboxAllowed, false);
      assert.ok(exec1.backupPath.startsWith(path.resolve(dataDir, 'backups')));
      assert.equal(fs.existsSync(exec1.backupPath), true);

      // Verify explicit cutover ledger in local_app_settings['browser_outbox_cutover']
      const ledgerRow = store.db
        .prepare("SELECT setting_value_json FROM local_app_settings WHERE setting_key = 'browser_outbox_cutover'")
        .get();
      assert.ok(ledgerRow);
      const ledger = JSON.parse(ledgerRow.setting_value_json);
      assert.equal(ledger.activeSyncEngine, 'sqlite');
      assert.deepEqual(ledger.migratedOperationIds.slice().sort(), ['op-leg-bill-1', 'op-leg-delta-1', 'op-leg-rej-1']);
      assert.ok(typeof ledger.migratedAt === 'string' && ledger.migratedAt.length > 0);
      assert.equal(ledger.backupPath, exec1.backupPath);
      assert.equal(ledger.clearBrowserOutboxAllowed, false);

      // Dual-replay guard locks migrated operationIds out of legacy engine while preserving backup
      const postCutover = storeMod.getBrowserMigrationCutoverStatus(store.db);
      assert.equal(postCutover.cutoverActive, true);
      assert.equal(postCutover.activeSyncEngine, 'sqlite');
      assert.equal(postCutover.migratedCount, 3);
      assert.equal(postCutover.backupPath, exec1.backupPath);
      assert.equal(postCutover.clearBrowserOutboxAllowed, false);
      assert.equal(postCutover.legacyReplayBlocked, true);

      for (const opId of ['op-leg-bill-1', 'op-leg-rej-1', 'op-leg-delta-1']) {
        const status = storeMod.isLegacyOperationMigrated(store.db, opId);
        assert.equal(status.migrated, true);
        assert.equal(status.inCutoverLedger, true);
        assert.equal(status.inSqlite, true);
        assert.equal(status.cutoverActive, true);
        assert.equal(status.activeSyncEngine, 'sqlite');
        assert.equal(status.legacyReplayAllowed, false);
        assert.equal(status.clearBrowserOutboxAllowed, false);
      }

      // Backup file preserves full original browser outbox for audit/non-destructive safety
      const backupContent = JSON.parse(fs.readFileSync(exec1.backupPath, 'utf8'));
      assert.equal(backupContent.snapshot.outbox.bills.length, 1);
      assert.equal(backupContent.snapshot.outbox.rejectedBills.length, 1);
      assert.equal(backupContent.snapshot.outbox.deltaOps.length, 2);

      // Re-running migration is 100% idempotent and preserves cutover ledger
      const exec2 = browserMigMod.migrateBrowserOutboxToSqlite(store.db, dataDir, browserSnapshot);
      assert.equal(exec2.migratedCount, 0);
      assert.equal(exec2.skippedDuplicates, 3);
      assert.equal(exec2.clearBrowserOutboxAllowed, false);

      // Incremental migration merges new operationId without losing previously migrated IDs
      const exec3 = browserMigMod.migrateBrowserOutboxToSqlite(store.db, dataDir, {
        outbox: {
          bills: [],
          rejectedBills: [],
          deltaOps: [
            {
              operationId: 'op-leg-delta-2',
              action: 'upsert_customer',
              data: { code: 'CUST-102', name: 'Madurai Stores' },
              status: 'pending',
              ownerUsername: 'QASHOP1',
              ownerLevel: 'User',
              ownerShopId: 'shop-1'
            }
          ]
        }
      });
      assert.equal(exec3.migratedCount, 1);
      assert.equal(exec3.totalMigratedOperationIds, 4);
      assert.equal(storeMod.isLegacyOperationMigrated(store.db, 'op-leg-bill-1').migrated, true);
      assert.equal(storeMod.isLegacyOperationMigrated(store.db, 'op-leg-delta-2').migrated, true);
      assert.equal(storeMod.isLegacyOperationMigrated(store.db, 'op-leg-delta-2').legacyReplayAllowed, false);
      assert.equal(fs.existsSync(exec1.backupPath), true);
      assert.equal(fs.existsSync(exec3.backupPath), true);

      const rows = storeMod.listOutboxForActor(store.db, {
        username: 'QASHOP1',
        role: 'User',
        shopId: 'shop-1'
      });
      assert.equal(rows.length, 4);
      const byId = new Map(rows.map((r) => [r.operationId, r]));
      assert.equal(byId.get('op-leg-bill-1').status, 'pending');
      assert.equal(byId.get('op-leg-bill-1').payload.legacyPayloadHash, 'abcd1234:120');
      assert.equal(byId.get('op-leg-rej-1').status, 'rejected');
      assert.equal(byId.get('op-leg-rej-1').lastHttpStatus, 422);
      assert.equal(byId.get('op-leg-delta-1').status, 'outcome_unknown');
      assert.equal(byId.get('op-leg-delta-1').retryCount, 2);
    } finally {
      store.close();
    }
  });

  // 9. IPC validation blocking raw SQL, arbitrary tables, paths, and prototype pollution
  await test('IPC validation blocks raw SQL strings, arbitrary table names, paths, and untrusted inputs', () => {
    assert.throws(() => ipcVal.validateAuthScope({ username: 'admin', role: 'Superuser', shopId: 'shop-1' }));
    assert.throws(() => ipcVal.validateAuthScope({ username: 'admin', role: 'User', shopId: '../etc' }));
    assert.throws(() => ipcVal.validateOutboxListFilters({ sql: 'SELECT * FROM local_outbox' }));
    assert.throws(() => ipcVal.validateOutboxListFilters({ tableName: 'local_bills' }));
    assert.throws(() => ipcVal.validateCatalogSnapshotPayload({ dbPath: 'C:\\evil.sqlite' }));
    assert.throws(() =>
      ipcVal.validateRecordLocalBillArgs(
        { username: 'QASHOP1', role: 'User', shopId: 'shop-1' },
        { id: 'b1', billNo: 'B1', query: 'DROP TABLE local_bills', items: [{ productId: 'p1', qty: 1, rate: 10 }] }
      )
    );
    assert.throws(() =>
      ipcVal.validateBrowserMigrationArgs({ outbox: {}, filePath: '/etc/passwd' })
    );
    assert.equal(ipcVal.validateOperationIdArg(' op-leg-bill-1 '), 'op-leg-bill-1');
    assert.throws(() => ipcVal.validateOperationIdArg(''));
    assert.throws(() => ipcVal.validateOperationIdArg('../evil'));
    assert.throws(() => ipcVal.validateOperationIdArg('SELECT * FROM local_outbox'));
    assert.throws(() => ipcVal.validateOperationIdArg(null));

    const preloadSrc = fs.readFileSync(path.join(__dirname, 'preload.cjs'), 'utf8');
    assert.match(preloadSrc, /contextBridge\.exposeInMainWorld\('barakahDb'/);
    assert.match(preloadSrc, /getBrowserMigrationCutoverStatus:/);
    assert.match(preloadSrc, /isLegacyOperationMigrated:/);
    assert.doesNotMatch(preloadSrc, /executeSql|runSql|rawQuery/i);
  });

  // 10. Fingerprint parity across all 17 opTypes, nested objects, {} vs [], Tamil Unicode, 6-decimal precision & historical cost
  await test('computes deterministic fingerprints across all 17 opTypes and preserves 6-decimal precision & Tamil Unicode', () => {
    const ALL_17_OP_TYPES = [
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
    ];
    assert.equal(txMod.VALID_OP_TYPES.size, 17);
    for (const opType of ALL_17_OP_TYPES) {
      assert.equal(txMod.VALID_OP_TYPES.has(opType), true, `Missing opType in VALID_OP_TYPES: ${opType}`);
    }

    const referenceCanonical = (val) => {
      if (val === null || val === undefined) return null;
      if (typeof val === 'number') return !Number.isFinite(val) ? null : (Object.is(val, -0) ? 0 : val);
      if (typeof val !== 'object') return val;
      if (Array.isArray(val)) return val.map((item) => (item === undefined ? null : referenceCanonical(item)));
      const out = {};
      for (const k of Object.keys(val).sort()) {
        if (txMod.VOLATILE_FINGERPRINT_KEYS.has(k) || val[k] === undefined) continue;
        out[k] = referenceCanonical(val[k]);
      }
      return out;
    };

    for (const opType of ALL_17_OP_TYPES) {
      const payloadA = {
        operationId: 'op-a-volatile',
        baseRevision: 10,
        deviceId: 'DEV-A',
        tamilLabel: 'பாஸ்மதி அரிசி - மளிகை',
        adjustment: -2.375,
        rate6: 0.145678,
        zeroNeg: -0,
        emptyObj: {},
        emptyArr: [],
        nested: {
          z: 1,
          a: { second: 'ஆ', first: 12.345678, payloadHash: 'ignored-nested-volatile' },
          arr: [{ b: 2, a: 1, syncGeneration: 9 }, {}, []]
        }
      };
      const payloadB = {
        nested: {
          arr: [{ syncGeneration: 99, a: 1, b: 2 }, {}, []],
          a: { first: 12.345678, payloadHash: 'different-ignored', second: 'ஆ' },
          z: 1
        },
        emptyArr: [],
        emptyObj: {},
        zeroNeg: 0,
        rate6: 0.145678,
        adjustment: -2.375,
        tamilLabel: 'பாஸ்மதி அரிசி - மளிகை',
        operationId: 'op-b-volatile',
        baseRevision: 999,
        deviceId: 'DEV-B'
      };

      const fpA = txMod.computeOperationFingerprint(opType, payloadA);
      const fpB = txMod.computeOperationFingerprint(opType, payloadB);
      const expectedSha = crypto
        .createHash('sha256')
        .update(JSON.stringify({ opType, payload: referenceCanonical(payloadA) }), 'utf8')
        .digest('hex');

      assert.equal(fpA, fpB, `Key order / volatile invariance failed for ${opType}`);
      assert.equal(fpA, expectedSha, `Canonical reference mismatch for ${opType}`);
    }

    // Empty object {} vs empty array [] must produce distinct fingerprints
    const fpEmptyObj = txMod.computeOperationFingerprint('upsert_product', { meta: {} });
    const fpEmptyArr = txMod.computeOperationFingerprint('upsert_product', { meta: [] });
    assert.notEqual(fpEmptyObj, fpEmptyArr);

    // Weighted pricing, Tamil Unicode, and 6-decimal rate_precision / cost_precision preservation
    const dataDir = path.join(tempRoot, 'ud-precision', 'barakah-data');
    localStorageMod.initializeLocalDataDir(dataDir, { appVersion: '1.21.0' });
    const store = storeMod.initializeSqliteStore(dataDir);
    const scope = { username: 'QASHOP1', role: 'User', shopId: 'shop-1' };
    try {
      const cat = makeSampleCatalog();
      cat.products[0].tamilName = 'பாஸ்மதி அரிசி';
      cat.products[0].purchasePrice = 81.234567;
      cat.products[0].rate = 120.123456;
      cat.customers[1].tamilName = 'அமினா டிரேடர்ஸ்';
      storeMod.upsertCatalogSnapshot(store.db, cat);

      const prodRow = store.db.prepare('SELECT * FROM local_products WHERE id = ?').get('prod-rice');
      assert.equal(prodRow.tamil_name, 'பாஸ்மதி அரிசி');
      assert.equal(prodRow.rate_paise, 12012);
      assert.equal(prodRow.rate_precision, 120.123456);
      assert.equal(prodRow.purchase_price_paise, 8123);
      assert.equal(prodRow.purchase_price_precision, 81.234567);

      const billRes = txMod.recordLocalBillTransaction(store.db, scope, {
        id: 'bill-p5-prec-1',
        billNo: 'SH1-PREC-1',
        shopId: 'shop-1',
        customerCode: 'CUST-101',
        customerName: 'அமினா டிரேடர்ஸ்',
        paymentMode: 'CASH',
        items: [
          {
            productId: 'prod-rice',
            code: '1001',
            name: 'பாஸ்மதி அரிசி',
            unit: 'g',
            qty: 375, // 0.375 Kg
            rate: 0.145678, // 375 * 0.145678 = 54.62925 -> 5463 paise
            cost: 0.081234, // 375 * 0.081234 = 30.46275 -> 3046 paise
            total: 54.63
          }
        ]
      });
      assert.equal(billRes.ok, true);
      assert.equal(billRes.netAmount, 55); // roundOff 54.63 -> 55.00
      assert.equal(billRes.roundOff, 0.37);
      assert.equal(billRes.costTotal, 30.46);

      const stored = storeMod.getLocalBillById(store.db, scope, 'bill-p5-prec-1');
      assert.equal(stored.bill.customer_name, 'அமினா டிரேடர்ஸ்');
      assert.equal(stored.items[0].name, 'பாஸ்மதி அரிசி');
      assert.equal(stored.items[0].base_qty_deducted_milli, 375);
      assert.equal(stored.items[0].rate_paise, 15); // paise settlement does NOT truncate precision column
      assert.equal(stored.items[0].rate_precision, 0.145678);
      assert.equal(stored.items[0].cost_paise, 8);
      assert.equal(stored.items[0].cost_precision, 0.081234);

      // 11. Scoped catalog hydration, delta op enqueue, and pending-stock-safe incremental pull
      const snapShop1 = storeMod.getLocalCatalogSnapshot(store.db, scope);
      assert.equal(snapShop1.products.length, 2);
      const riceProd = snapShop1.products.find((p) => p.id === 'prod-rice');
      assert.ok(riceProd);
      assert.equal(riceProd.purchasePrice, 0); // User role never receives purchase cost
      assert.equal(riceProd.shopStocks['shop-1'], 19.625); // 20.000 - 0.375 pending deduction
      assert.equal(snapShop1.bills.length, 1);
      assert.equal(snapShop1.bills[0].syncStatus, 'pending');

      const deltaRes = storeMod.enqueueDeltaOperation(store.db, scope, {
        operationId: 'op-cust-p56-1',
        opType: 'upsert_customer',
        payload: { customer: { code: 'CUST-102', name: 'Raja', phone1: '9888877777' } }
      });
      assert.equal(deltaRes.ok, true);
      assert.equal(deltaRes.entry.opType, 'upsert_customer');

      // Pull changes trying to overwrite shop-1 prod-rice with stale server qty 50 must preserve 19.625 because bill-p5-prec-1 is pending!
      const pullRes = storeMod.applyCatalogPullChanges(store.db, scope, {
        storeRevision: 15,
        deviceId: 'TERM-01',
        changes: {
          shopStockBalances: [{ shopId: 'shop-1', productId: 'prod-rice', qty: 50 }],
          customers: [{ code: 'CUST-NEW', name: 'Walkin New', phone1: '9000011111', balance: 0, points: 5 }]
        }
      });
      assert.equal(pullRes.ok, true);
      assert.ok(pullRes.skippedPendingStockPairs.includes('shop-1:prod-rice'));
      assert.equal(storeMod.getShopStockBalance(store.db, 'shop-1', 'prod-rice').qty, 19.625);

      // 12. CR-03 Universal UOM packContentUnit + Manager viewShopProfit cost scoping in SQLite v3
      storeMod.upsertCatalogSnapshot(store.db, {
        products: [
          {
            id: 'prod-can-oil',
            code: 'CAN01',
            name: 'Groundnut Oil Can',
            unit: 'Can',
            boxSize: 5,
            packContentQty: 5,
            packContentUnit: 'L',
            purchasePrice: 500,
            mrp: 800,
            rate: 750,
            wholesaleRate: 720,
            branchRate: 700,
            taxSlabId: 'GST-5',
            shopStocks: { 'shop-1': 10 }
          }
        ],
        expenses: [
          { id: 'exp-1', date: '2026-12-29', title: 'Shop 1 EB', shopId: 'shop-1', category: 'Electricity (EB)', amount: 1200, status: 'Recognized', sourceModule: 'EB_BILL' },
          { id: 'exp-2', date: '2026-12-29', title: 'Shop 2 Rent', shopId: 'shop-2', category: 'Shop Rent', amount: 5000, status: 'Recognized', sourceModule: 'SHOP_RENT' }
        ],
        ebBills: [
          { id: 'eb-1', shopId: 'shop-1', billingMonth: '2026-12', readingDate: '2026-12-29', previousReading: 100, currentReading: 300, unitsConsumed: 200, energyCharges: 1100, fixedCharges: 100, dutyAmount: 0, additionalSurcharge: 0, totalBillAmount: 1200, paymentStatus: 'Paid', createdAt: '2026-12-29T10:00:00Z' },
          { id: 'eb-2', shopId: 'shop-2', billingMonth: '2026-12', readingDate: '2026-12-29', previousReading: 50, currentReading: 150, unitsConsumed: 100, energyCharges: 500, fixedCharges: 50, dutyAmount: 0, additionalSurcharge: 0, totalBillAmount: 550, paymentStatus: 'Pending', createdAt: '2026-12-29T10:00:00Z' }
        ]
      });
      const canBill = txMod.recordLocalBillTransaction(store.db, { username: 'QASHOP1', role: 'User', shopId: 'shop-1', viewShopProfit: true }, {
        id: 'bill-cr03-can-1',
        billNo: 'SH1-CR03-1',
        shopId: 'shop-1',
        date: '2026-12-29',
        customerCode: 'F1',
        customerName: 'Cash',
        paymentMode: 'CASH',
        paidAmount: 75,
        isGstBill: true,
        items: [{ productId: 'prod-can-oil', code: 'CAN01', name: 'Groundnut Oil Can', unit: 'ml', qty: 500, rate: 0.15, cost: 0.1, total: 75 }]
      });
      assert.equal(canBill.ok, true);
      assert.equal(storeMod.getShopStockBalance(store.db, 'shop-1', 'prod-can-oil').qty, 9.9);

      const managerSnap = storeMod.getLocalCatalogSnapshot(store.db, { username: 'QASHOP1', role: 'User', shopId: 'shop-1', viewShopProfit: true });
      assert.equal(managerSnap.expenses.length, 1);
      assert.equal(managerSnap.expenses[0].shopId, 'shop-1');
      assert.equal(managerSnap.ebBills.length, 1);
      const canBillRow = managerSnap.bills.find((b) => b.id === 'bill-cr03-can-1');
      assert.equal(canBillRow.costTotal, 50);

      const cashierSnap = storeMod.getLocalCatalogSnapshot(store.db, { username: 'QACASH1', role: 'User', shopId: 'shop-1', viewShopProfit: false });
      const redactedCanBill = cashierSnap.bills.find((b) => b.id === 'bill-cr03-can-1');
      assert.equal(redactedCanBill.costTotal, 0);
    } finally {
      store.close();
    }
  });

  // 11. Populated SQLite v2-to-v3 upgrade preserves existing stock, historical bills & pending outbox ops
  await test('populated SQLite v2 database upgrades cleanly to v3 preserving products, bills, balances, and pending outbox ops', () => {
    const dataDir = path.join(tempRoot, 'ud-v2-to-v3', 'barakah-data');
    localStorageMod.initializeLocalDataDir(dataDir, { appVersion: '1.21.3' });
    const dbPath = driverMod.getSqliteDatabasePath(dataDir);
    const v2Db = driverMod.openSqliteDatabase(dbPath);
    try {
      v2Db.runInTransaction(() => {
        v2Db.exec(`
          CREATE TABLE IF NOT EXISTS schema_migrations (
            version INTEGER PRIMARY KEY,
            id TEXT NOT NULL UNIQUE,
            checksum TEXT NOT NULL,
            applied_at TEXT NOT NULL
          );
        `);
        const m1 = schemaMod.SQLITE_MIGRATIONS.find((m) => m.version === 1);
        const m2 = schemaMod.SQLITE_MIGRATIONS.find((m) => m.version === 2);
        v2Db.exec(m1.sql);
        v2Db.prepare('INSERT INTO schema_migrations (version, id, checksum, applied_at) VALUES (?, ?, ?, ?)').run(m1.version, m1.id, m1.checksum, '2026-12-30T10:00:00Z');
        v2Db.exec(m2.sql);
        v2Db.prepare('INSERT INTO schema_migrations (version, id, checksum, applied_at) VALUES (?, ?, ?, ?)').run(m2.version, m2.id, m2.checksum, '2026-12-30T10:00:01Z');

        v2Db.prepare(
          'INSERT INTO local_products (id, code, name, unit, box_size, mrp_paise, rate_paise, wholesale_rate_paise, branch_rate_paise, purchase_price_paise, central_stock_milli, low_stock_threshold_milli, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        ).run('prod-v2-rice', 'V201', 'Legacy V2 Rice Bag', 'Bag', 25, 160000, 150000, 145000, 148000, 130000, 12000, 2000, '2026-12-30T10:00:00Z');
        v2Db.prepare(
          'INSERT INTO local_shop_stock_balances (shop_id, product_id, qty, qty_milli, central_stock_milli, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
        ).run('shop-1', 'prod-v2-rice', 8, 8000, 12000, '2026-12-30T10:00:00Z');
        v2Db.prepare(
          'INSERT INTO local_customers (code, name, phone1, balance_paise, points_centi, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
        ).run('V2C1', 'Legacy V2 Customer', '9876500001', 25000, 1500, '2026-12-30T10:00:00Z');
        v2Db.prepare(
          'INSERT INTO local_bills (id, bill_no, shop_id, bill_date, customer_code, customer_name, cashier, payment_mode, net_amount_paise, paid_amount_paise, pending_amount_paise, cost_total_paise, sync_status, operation_id, owner_username, owner_role, owner_shop_id, payload_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        ).run('bill-v2-pending', 'SH1-V2-01', 'shop-1', '2026-12-30', 'V2C1', 'Legacy V2 Customer', 'QASHOP1', 'CASH', 150000, 150000, 0, 130000, 'local_pending', 'op-v2-pending-001', 'QASHOP1', 'User', 'shop-1', '{"id":"bill-v2-pending","billNo":"SH1-V2-01"}', '2026-12-30T10:00:00Z', '2026-12-30T10:00:00Z');
        v2Db.prepare(
          'INSERT INTO local_outbox (local_seq, operation_id, op_type, actor_username, actor_role, shop_id, device_id, payload_json, fingerprint_sha256, contract_version, schema_version, status, base_revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        ).run(1, 'op-v2-pending-001', 'pos_bill', 'QASHOP1', 'User', 'shop-1', 'TERM-V2', '{"id":"bill-v2-pending","billNo":"SH1-V2-01"}', 'a'.repeat(64), '1.0', 2, 'pending', 10, '2026-12-30T10:00:00Z', '2026-12-30T10:00:00Z');
      }, 'IMMEDIATE');
    } finally {
      v2Db.close();
    }

    const upgradedStore = storeMod.initializeSqliteStore(dataDir, {
      syncMetaFn: localStorageMod.syncSqliteReadinessMeta
    });
    try {
      const status = storeMod.getSqliteSchemaStatus(upgradedStore.db);
      assert.equal(status.schemaVersion, 3);
      assert.deepEqual(status.missingTables, []);
      assert.ok(status.appliedMigrations.some((m) => m.id === '003_cr03_client_customizations'));

      const prodRow = upgradedStore.db.prepare('SELECT id, code, unit, box_size, pack_content_unit, uom_config_status FROM local_products WHERE id = ?').get('prod-v2-rice');
      assert.equal(prodRow.code, 'V201');
      assert.equal(prodRow.uom_config_status, 'resolved');
      assert.equal(storeMod.getShopStockBalance(upgradedStore.db, 'shop-1', 'prod-v2-rice').qty, 8);

      const outboxRows = storeMod.listOutboxForActor(upgradedStore.db, { username: 'QASHOP1', role: 'User', shopId: 'shop-1' });
      assert.equal(outboxRows.length, 1);
      assert.equal(outboxRows[0].operationId, 'op-v2-pending-001');
      assert.equal(outboxRows[0].status, 'pending');

      const billRow = upgradedStore.db.prepare('SELECT id, bill_no, net_amount_paise, cost_total_paise FROM local_bills WHERE id = ?').get('bill-v2-pending');
      assert.equal(billRow.bill_no, 'SH1-V2-01');
      assert.equal(billRow.net_amount_paise, 150000);
      assert.equal(billRow.cost_total_paise, 130000);
    } finally {
      upgradedStore.close();
    }
  });
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
}

console.log(`\nPhase 5 SQLite verification complete: ${passed} passed, 0 failed.`);
