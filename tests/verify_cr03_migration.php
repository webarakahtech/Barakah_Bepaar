<?php
declare(strict_types=1);

/**
 * CR-03 Isolated Populated Migration Verification Script.
 *
 * 1. Creates an isolated disposable database `barakah_bepaar_cr03_mig_qa` with the v1.21.3
 *    pre-CR-03 schema and populated legacy `expenses`, `shifts`, and `staff_advances`.
 * 2. Executes `database/migrations/v1_22_0_cr03_client_customizations.sql`.
 * 3. Verifies additive columns, 6 new CR-03 tables, and exact preservation of historical rows.
 * 4. Simulates interrupted partial migration recovery and verifies idempotent re-execution.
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
$migDb = 'barakah_bepaar_cr03_mig_qa';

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

function cr03_mig_assert(bool $cond, string $msg): void
{
    if (!$cond) {
        fwrite(STDERR, "FAIL: {$msg}\n");
        exit(1);
    }
}

function cr03_split_sql_statements(string $sql): array
{
    $lines = preg_split('/\R/', $sql) ?: [];
    $cleanLines = [];
    foreach ($lines as $line) {
        if (preg_match('/^\s*--/', $line)) {
            continue;
        }
        $cleanLines[] = $line;
    }
    $stmts = [];
    foreach (explode(';', implode("\n", $cleanLines)) as $part) {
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

    // Pre-CR-03 baseline tables
    $pdo->exec("
        CREATE TABLE expenses (
            id VARCHAR(64) PRIMARY KEY,
            date VARCHAR(32) NOT NULL,
            title VARCHAR(200) NOT NULL,
            category VARCHAR(64) NOT NULL,
            shop_id VARCHAR(64) NOT NULL DEFAULT '',
            amount DECIMAL(12,2) NOT NULL DEFAULT 0.00
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    ");
    $pdo->exec("
        CREATE TABLE shifts (
            id VARCHAR(64) PRIMARY KEY,
            name VARCHAR(120) NOT NULL,
            start_time VARCHAR(16) NOT NULL,
            end_time VARCHAR(16) NOT NULL,
            grace_minutes INT NOT NULL DEFAULT 15,
            half_day_minutes INT NOT NULL DEFAULT 240,
            overtime_multiplier DECIMAL(5,2) NOT NULL DEFAULT 1.50
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    ");
    $pdo->exec("
        CREATE TABLE staff_advances (
            id VARCHAR(64) PRIMARY KEY,
            date VARCHAR(32) NOT NULL,
            staff_id VARCHAR(64) NOT NULL,
            staff_name VARCHAR(160) NOT NULL,
            amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
            method VARCHAR(24) NOT NULL DEFAULT 'CASH',
            note VARCHAR(255) NOT NULL DEFAULT ''
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    ");

    // Populate legacy rows
    $pdo->exec("INSERT INTO expenses (id, date, title, category, shop_id, amount) VALUES ('exp-hist-1', '2026-12-10', 'Legacy Shop Tea', 'Misc', 'shop-1', 145.50)");
    $pdo->exec("INSERT INTO shifts (id, name, start_time, end_time) VALUES ('shf-hist-1', '1st Shift', '09:00', '17:00')");
    $pdo->exec("INSERT INTO staff_advances (id, date, staff_id, staff_name, amount, method, note) VALUES ('adv-hist-1', '2026-12-12', 'stf-1', 'Karthik', 2000.00, 'CASH', 'Legacy Advance')");

    $sqlPath = $root . '/database/migrations/v1_22_0_cr03_client_customizations.sql';
    cr03_mig_assert(is_file($sqlPath), 'Missing v1_22_0_cr03_client_customizations.sql');
    $stmts = cr03_split_sql_statements((string) file_get_contents($sqlPath));
    cr03_mig_assert(count($stmts) >= 9, 'Expected at least 9 statements in CR-03 migration SQL');

    foreach ($stmts as $stmt) {
        $pdo->exec($stmt);
    }

    // Verify extended columns
    $expCols = array_column($pdo->query("SHOW COLUMNS FROM expenses")->fetchAll(), 'Field');
    cr03_mig_assert(in_array('status', $expCols, true) && in_array('source_module', $expCols, true) && in_array('reversal_reason', $expCols, true), 'expenses CR-03 columns missing');
    $shfCols = array_column($pdo->query("SHOW COLUMNS FROM shifts")->fetchAll(), 'Field');
    cr03_mig_assert(in_array('shop_id', $shfCols, true), 'shifts.shop_id column missing');
    $advCols = array_column($pdo->query("SHOW COLUMNS FROM staff_advances")->fetchAll(), 'Field');
    cr03_mig_assert(in_array('expense_id', $advCols, true) && in_array('expense_posted', $advCols, true), 'staff_advances CR-03 columns missing');

    // Verify 6 new tables
    $tables = $pdo->query("SHOW TABLES")->fetchAll(PDO::FETCH_COLUMN);
    foreach (['shop_rent_configs', 'shop_rent_payments', 'shop_eb_configs', 'shop_eb_bills', 'staff_allocations', 'staff_salary_settlements'] as $tbl) {
        cr03_mig_assert(in_array($tbl, $tables, true), "Missing CR-03 table {$tbl}");
    }

    // Historical row preservation
    $histExp = $pdo->query("SELECT amount, status, shop_id FROM expenses WHERE id = 'exp-hist-1'")->fetch();
    cr03_mig_assert($histExp !== false && (float) $histExp['amount'] === 145.50 && $histExp['status'] === 'Recognized', 'Historical expense must default safely to Recognized with amount intact');
    $histAdv = $pdo->query("SELECT amount, expense_posted FROM staff_advances WHERE id = 'adv-hist-1'")->fetch();
    cr03_mig_assert($histAdv !== false && (float) $histAdv['amount'] === 2000.00 && (int) $histAdv['expense_posted'] === 0, 'Historical advance must preserve amount & expense_posted=0');

    // Simulate interrupted rerun recovery (drop table and re-run entire migration)
    $pdo->exec("DROP TABLE shop_eb_bills");
    foreach ($stmts as $stmt) {
        $pdo->exec($stmt);
    }
    $tablesAfter = $pdo->query("SHOW TABLES")->fetchAll(PDO::FETCH_COLUMN);
    cr03_mig_assert(in_array('shop_eb_bills', $tablesAfter, true), 'CR-03 migration must recover idempotently after partial interruption');

    echo json_encode([
        'ok' => true,
        'migrationDb' => $migDb,
        'statementsExecuted' => count($stmts),
        'historicalPreserved' => true,
        'interruptedRerunVerified' => true,
    ], JSON_UNESCAPED_SLASHES) . "\n";
} finally {
    try {
        $pdo->exec("DROP DATABASE IF EXISTS `{$migDb}`");
    } catch (Throwable $e) {
        // ignore cleanup errors
    }
}
