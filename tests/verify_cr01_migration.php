<?php
declare(strict_types=1);

/**
 * CR01-MIG-01 Isolated Populated Migration Verification Script.
 *
 * 1. Creates an isolated disposable database `barakah_bepaar_mig_qa` with the pre-CR-01
 *    (v1.20.6) schema and populated legacy purchases, vendor_payments, and stock_movements.
 * 2. Runs database/migrations/v1_20_7_cr01_stock_workflow.sql.
 * 3. Verifies 6-decimal cost precision widening, required columns and indexes, and exact
 *    preservation of legacy historical records (zero silent cost/payment/movement rewrites).
 * 4. Simulates interrupted partial migration recovery and verifies idempotent re-execution.
 * 5. Scans api/*.php statically to confirm zero runtime DDL inside beginTransaction() blocks.
 */

$root = dirname(__DIR__);
$cfgPath = $root . '/api/config.php';
$cfg = is_file($cfgPath)
    ? require $cfgPath
    : [
        'db_host' => getenv('DB_HOST') ?: '127.0.0.1',
        'db_user' => getenv('DB_USER') ?: 'root',
        'db_pass' => getenv('DB_PASS') ?: 'qa_root_password_local',
        'db_charset' => 'utf8mb4',
    ];

$host = $cfg['db_host'] ?? '127.0.0.1';
$port = $cfg['db_port'] ?? 3306;
$user = $cfg['db_user'] ?? 'root';
$pass = $cfg['db_pass'] ?? '';
$migDb = 'barakah_bepaar_mig_qa';

$pdo = new PDO(
    "mysql:host={$host};port={$port};charset=utf8mb4",
    $user,
    $pass,
    [
        PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
        PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
        PDO::ATTR_EMULATE_PREPARES => false,
    ]
);

function mig_assert(bool $cond, string $msg): void
{
    if (!$cond) {
        fwrite(STDERR, "FAIL: {$msg}\n");
        exit(1);
    }
}

function split_sql_statements(string $sql): array
{
    $lines = preg_split('/\R/', $sql) ?: [];
    $cleanLines = [];
    foreach ($lines as $line) {
        if (preg_match('/^\s*--/', $line)) {
            continue;
        }
        $cleanLines[] = $line;
    }
    $clean = implode("\n", $cleanLines);
    $stmts = [];
    foreach (explode(';', $clean) as $part) {
        $trim = trim($part);
        if ($trim !== '') {
            $stmts[] = $trim;
        }
    }
    return $stmts;
}

try {
    $pdo->exec("DROP DATABASE IF EXISTS `{$migDb}`");
    $pdo->exec("CREATE DATABASE `{$migDb}` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci");
    $pdo->exec("USE `{$migDb}`");

    // Step 1: Build exact pre-CR-01 (v1.20.6) legacy schema
    $pdo->exec("
        CREATE TABLE purchases (
            id VARCHAR(64) PRIMARY KEY,
            invoice_no VARCHAR(64) NOT NULL DEFAULT '',
            date VARCHAR(32) NOT NULL DEFAULT '',
            vendor_id VARCHAR(64) NOT NULL DEFAULT '',
            vendor_name VARCHAR(255) NOT NULL DEFAULT '',
            product_id VARCHAR(64) NOT NULL DEFAULT '',
            product_name VARCHAR(255) NOT NULL DEFAULT '',
            pack_type VARCHAR(32) NOT NULL DEFAULT 'Box',
            pack_count DECIMAL(12,3) NOT NULL DEFAULT 0.000,
            units_per_pack DECIMAL(12,3) NOT NULL DEFAULT 1.000,
            total_units_added DECIMAL(12,3) NOT NULL DEFAULT 0.000,
            cost_per_unit DECIMAL(12,2) NOT NULL DEFAULT 0.00,
            total_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
            paid_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
            target_location VARCHAR(64) NOT NULL DEFAULT 'Central'
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    ");

    $pdo->exec("
        CREATE TABLE vendor_payments (
            id VARCHAR(64) PRIMARY KEY,
            date VARCHAR(32) NOT NULL DEFAULT '',
            vendor_id VARCHAR(64) NOT NULL DEFAULT '',
            vendor_name VARCHAR(255) NOT NULL DEFAULT '',
            amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
            method VARCHAR(32) NOT NULL DEFAULT 'CASH',
            balance_after DECIMAL(12,2) NOT NULL DEFAULT 0.00,
            note VARCHAR(255) NOT NULL DEFAULT ''
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    ");

    $pdo->exec("
        CREATE TABLE stock_movements (
            id VARCHAR(64) PRIMARY KEY,
            movement_type VARCHAR(32) NOT NULL,
            product_id VARCHAR(64) NOT NULL,
            from_location VARCHAR(64) NOT NULL,
            to_location VARCHAR(64) NOT NULL,
            qty DECIMAL(12,3) NOT NULL DEFAULT 0.000,
            reference_id VARCHAR(64) NULL,
            actor VARCHAR(64) NOT NULL DEFAULT 'SYSTEM',
            note VARCHAR(255) NOT NULL DEFAULT '',
            created_at VARCHAR(40) NOT NULL,
            INDEX idx_sm_product (product_id),
            INDEX idx_sm_type (movement_type),
            INDEX idx_sm_ref (reference_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    ");

    // Step 2: Populate legacy pre-CR-01 rows
    $pdo->exec("
        INSERT INTO purchases (id, invoice_no, date, vendor_id, vendor_name, product_id, product_name, pack_type, pack_count, units_per_pack, total_units_added, cost_per_unit, total_amount, paid_amount, target_location)
        VALUES
        ('pur-hist-1', 'PINV-001', '2026-12-01', 'ven-1', 'Legacy Vendor', 'prod-legacy-1', 'LEGACY RICE', 'Bag', 10.000, 25.000, 250.000, 48.75, 12187.50, 5000.00, 'Central'),
        ('pur-hist-2', 'PINV-002', '2026-12-05', 'ven-1', 'Legacy Vendor', 'prod-legacy-2', 'LEGACY OIL', 'Box', 5.000, 12.000, 60.000, 132.20, 7932.00, 7932.00, 'shop-1')
    ");
    $pdo->exec("
        INSERT INTO vendor_payments (id, date, vendor_id, vendor_name, amount, method, balance_after, note)
        VALUES ('vpay-hist-1', '2026-12-02', 'ven-1', 'Legacy Vendor', 5000.00, 'CASH', 7187.50, 'Legacy AP settlement')
    ");
    $pdo->exec("
        INSERT INTO stock_movements (id, movement_type, product_id, from_location, to_location, qty, reference_id, actor, note, created_at)
        VALUES ('mv-hist-1', 'PURCHASE_INWARD', 'prod-legacy-1', 'SUPPLIER:ven-1', 'HQ', 250.000, 'pur-hist-1', 'ADMIN', 'Historical inward', '2026-12-01T10:00:00Z')
    ");

    // Step 3: Run v1_20_7_cr01_stock_workflow.sql
    $sqlPath = $root . '/database/migrations/v1_20_7_cr01_stock_workflow.sql';
    mig_assert(is_file($sqlPath), 'Missing CR-01 migration SQL file');
    $stmts = split_sql_statements((string) file_get_contents($sqlPath));
    mig_assert(count($stmts) >= 4, 'Expected 4 migration statements in v1_20_7_cr01_stock_workflow.sql');
    foreach ($stmts as $stmt) {
        $pdo->exec($stmt);
    }

    // Step 4: Verify widened precision, new columns, indexes & preserved legacy records
    $purCols = [];
    foreach ($pdo->query("SHOW COLUMNS FROM purchases")->fetchAll() as $c) {
        $purCols[$c['Field']] = strtolower((string) $c['Type']);
    }
    mig_assert(($purCols['cost_per_unit'] ?? '') === 'decimal(16,6)', 'purchases.cost_per_unit must be decimal(16,6)');
    mig_assert(($purCols['selected_unit_cost'] ?? '') === 'decimal(16,6)', 'purchases.selected_unit_cost must be decimal(16,6)');
    mig_assert(isset($purCols['selected_unit'], $purCols['subtotal_amount'], $purCols['tax_amount'], $purCols['other_charges'], $purCols['payment_mode'], $purCols['payment_status'], $purCols['lot_no'], $purCols['notes'], $purCols['created_by'], $purCols['source_screen'], $purCols['operation_id']), 'All CR-01 purchases columns must exist');

    $purIdx = array_column($pdo->query("SHOW INDEX FROM purchases")->fetchAll(), 'Key_name');
    mig_assert(in_array('ix_purchases_target_date', $purIdx, true), 'ix_purchases_target_date index missing');
    mig_assert(in_array('ix_purchases_product_date', $purIdx, true), 'ix_purchases_product_date index missing');
    mig_assert(in_array('ix_purchases_op', $purIdx, true), 'ix_purchases_op index missing');

    $vpCols = array_column($pdo->query("SHOW COLUMNS FROM vendor_payments")->fetchAll(), 'Field');
    mig_assert(in_array('purchase_id', $vpCols, true) && in_array('payment_phase', $vpCols, true) && in_array('created_by', $vpCols, true) && in_array('operation_id', $vpCols, true), 'All CR-01 vendor_payments columns must exist');
    $vpIdx = array_column($pdo->query("SHOW INDEX FROM vendor_payments")->fetchAll(), 'Key_name');
    mig_assert(in_array('ix_vpay_purchase', $vpIdx, true) && in_array('ix_vpay_op', $vpIdx, true), 'vendor_payments CR-01 indexes missing');

    $smCols = array_column($pdo->query("SHOW COLUMNS FROM stock_movements")->fetchAll(), 'Field');
    mig_assert(in_array('lot_no', $smCols, true) && in_array('movement_date', $smCols, true), 'stock_movements lot_no & movement_date columns missing');
    $smIdx = array_column($pdo->query("SHOW INDEX FROM stock_movements")->fetchAll(), 'Key_name');
    mig_assert(in_array('ix_sm_prod_date', $smIdx, true), 'ix_sm_prod_date index missing');

    // Verify historical rows preserved untouched
    $hist1 = $pdo->query("SELECT cost_per_unit, total_amount, paid_amount, target_location, payment_status FROM purchases WHERE id = 'pur-hist-1'")->fetch();
    mig_assert($hist1 !== false, 'Historical pur-hist-1 preserved');
    mig_assert((string) $hist1['cost_per_unit'] === '48.750000', 'Legacy cost_per_unit 48.75 losslessly preserved as 48.750000');
    mig_assert((float) $hist1['total_amount'] === 12187.50 && (float) $hist1['paid_amount'] === 5000.00, 'Legacy purchase totals untouched');

    $vpay1 = $pdo->query("SELECT amount, payment_phase, purchase_id FROM vendor_payments WHERE id = 'vpay-hist-1'")->fetch();
    mig_assert($vpay1 !== false && $vpay1['payment_phase'] === null && $vpay1['purchase_id'] === null, 'Legacy vendor_payments row retains NULL payment_phase');

    $mv1 = $pdo->query("SELECT qty, lot_no, movement_date FROM stock_movements WHERE id = 'mv-hist-1'")->fetch();
    mig_assert($mv1 !== false && (float) $mv1['qty'] === 250.0 && $mv1['lot_no'] === null, 'Legacy stock_movements row untouched');

    // Step 5: Verify 6-decimal normalized unit cost write & exact readback
    $pdo->exec("
        INSERT INTO purchases (id, invoice_no, date, vendor_id, vendor_name, product_id, product_name, pack_type, selected_unit, pack_count, units_per_pack, total_units_added, cost_per_unit, selected_unit_cost, subtotal_amount, total_amount, paid_amount, target_location, lot_no, source_screen, operation_id)
        VALUES ('pur-dec6-1', 'PINV-003', '2026-12-25', 'ven-1', 'Legacy Vendor', 'prod-legacy-1', 'LEGACY RICE', 'Box', 'Box', 3.000, 14.000, 42.000, 12.345678, 172.839492, 518.52, 518.52, 518.52, 'shop-1', 'LOT-DEC6', 'Masters', 'op-pur-dec6-1')
    ");
    $dec6 = $pdo->query("SELECT cost_per_unit, selected_unit_cost FROM purchases WHERE id = 'pur-dec6-1'")->fetch();
    mig_assert((string) $dec6['cost_per_unit'] === '12.345678', '6-decimal base cost_per_unit preserved exactly');
    mig_assert((string) $dec6['selected_unit_cost'] === '172.839492', '6-decimal selected_unit_cost preserved exactly');

    // Step 6: Simulate interrupted mid-migration (drop an index/column from stmt 2 & re-run entire migration)
    $pdo->exec("ALTER TABLE vendor_payments DROP INDEX ix_vpay_op");
    foreach ($stmts as $stmt) {
        $pdo->exec($stmt);
    }
    $vpIdxAfter = array_column($pdo->query("SHOW INDEX FROM vendor_payments")->fetchAll(), 'Key_name');
    mig_assert(in_array('ix_vpay_op', $vpIdxAfter, true), 'Interrupted migration safely recovered on full rerun');

    // Step 7: Static audit confirming zero runtime DDL inside transactions across api/*.php
    $apiFiles = glob($root . '/api/*.php') ?: [];
    mig_assert(count($apiFiles) >= 5, 'Expected api/*.php files for transaction DDL check');
    foreach ($apiFiles as $file) {
        $src = (string) file_get_contents($file);
        if (preg_match_all('/beginTransaction\(\)(.*?)commit\(\)/s', $src, $blocks)) {
            foreach ($blocks[1] as $txBlock) {
                mig_assert(!preg_match('/\b(CREATE|ALTER|DROP|TRUNCATE)\s+(TABLE|INDEX|DATABASE)\b/i', $txBlock), "Runtime DDL detected inside beginTransaction() block in " . basename($file));
            }
        }
    }

    echo json_encode([
        'ok' => true,
        'migrationDb' => $migDb,
        'statementsExecuted' => count($stmts),
        'historicalPreserved' => true,
        'decimal6Verified' => '12.345678',
        'interruptedRerunVerified' => true,
        'zeroDdlInTransaction' => true,
    ], JSON_UNESCAPED_SLASHES) . "\n";
} finally {
    try {
        $pdo->exec("DROP DATABASE IF EXISTS `{$migDb}`");
    } catch (Throwable $e) {
        // ignore cleanup errors
    }
}
