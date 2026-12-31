<?php
declare(strict_types=1);

/**
 * Non-destructive Phase 9A / Release Engineering Hosting Readiness Check.
 * Verifies PHP version, extensions, OpenSSL ECDSA prime256v1 capability, PDO MySQL/MariaDB
 * connectivity & version, required schema tables, and safe api/config.php preservation.
 *
 * Strictly read-only: performs ZERO INSERT/UPDATE/DELETE/DDL statements.
 */

$root = dirname(__DIR__);
$cfgPath = $root . '/api/config.php';
$exitCode = 0;

function check_line(string $status, string $name, string $detail): void {
    echo sprintf("[%s] %-34s %s\n", $status, $name, $detail);
}

$phpOk = version_compare(PHP_VERSION, '8.2.0', '>=');
if (!$phpOk) {
    $exitCode = 1;
}
check_line($phpOk ? 'PASS' : 'FAIL', 'PHP Version', PHP_VERSION . ' (requires >= 8.2, target 8.3)');

foreach (['pdo', 'pdo_mysql', 'mbstring', 'json', 'openssl'] as $ext) {
    $loaded = extension_loaded($ext);
    if (!$loaded) {
        $exitCode = 1;
    }
    check_line($loaded ? 'PASS' : 'FAIL', "PHP Extension: {$ext}", $loaded ? 'loaded' : 'MISSING');
}

// Verify OpenSSL ECDSA prime256v1 + SHA-256 signing in memory without writing anything
$ecOk = false;
$ecDetail = 'unavailable';
if (extension_loaded('openssl') && defined('OPENSSL_KEYTYPE_EC') && defined('OPENSSL_ALGO_SHA256')) {
    $keyArgs = ['curve_name' => 'prime256v1', 'private_key_type' => OPENSSL_KEYTYPE_EC];
    $pkey = @openssl_pkey_new($keyArgs);
    if ($pkey === false) {
        $fallbackCnf = dirname(PHP_BINARY) . DIRECTORY_SEPARATOR . 'extras' . DIRECTORY_SEPARATOR . 'ssl' . DIRECTORY_SEPARATOR . 'openssl.cnf';
        if (is_file($fallbackCnf)) {
            $keyArgs['config'] = $fallbackCnf;
            $pkey = @openssl_pkey_new($keyArgs);
        }
    }
    if ($pkey !== false) {
        $sig = '';
        $probe = 'barakah-ecdsa-preflight-probe';
        if (@openssl_sign($probe, $sig, $pkey, OPENSSL_ALGO_SHA256)) {
            $details = @openssl_pkey_get_details($pkey);
            $pubPem = is_array($details) ? ($details['key'] ?? '') : '';
            if ($pubPem !== '' && @openssl_verify($probe, $sig, $pubPem, OPENSSL_ALGO_SHA256) === 1) {
                $ecOk = true;
                $ecDetail = 'prime256v1 + SHA256 sign/verify OK';
            }
        }
    }
}
if (!$ecOk) {
    $exitCode = 1;
}
check_line($ecOk ? 'PASS' : 'FAIL', 'OpenSSL ECDSA prime256v1', $ecDetail);

// Non-destructive database & schema inspection when api/config.php or DB env vars are supplied
$cfg = null;
if (is_file($cfgPath)) {
    $loadedCfg = require $cfgPath;
    if (is_array($loadedCfg)) {
        $cfg = $loadedCfg;
    }
    check_line('PASS', 'Config Preservation Check', 'api/config.php present outside build archive');
} elseif (getenv('DB_HOST') || getenv('DB_NAME')) {
    $cfg = [
        'db_host' => getenv('DB_HOST') ?: '127.0.0.1',
        'db_port' => (int) (getenv('DB_PORT') ?: 3306),
        'db_name' => getenv('DB_NAME') ?: 'barakah_bepaar_qa',
        'db_user' => getenv('DB_USER') ?: 'root',
        'db_pass' => getenv('DB_PASS') ?: '',
    ];
    check_line('INFO', 'Config Source', 'Using DB_* environment parameters');
} else {
    check_line('SKIP', 'Database Schema Check', 'No api/config.php or DB_* env configured (non-destructive skip)');
}

if (is_array($cfg)) {
    try {
        $host = (string) ($cfg['db_host'] ?? '127.0.0.1');
        $port = (int) ($cfg['db_port'] ?? 3306);
        $name = (string) ($cfg['db_name'] ?? '');
        $user = (string) ($cfg['db_user'] ?? 'root');
        $pass = (string) ($cfg['db_pass'] ?? '');
        $pdo = new PDO(
            "mysql:host={$host};port={$port};dbname={$name};charset=utf8mb4",
            $user,
            $pass,
            [
                PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
                PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
                PDO::ATTR_EMULATE_PREPARES => false,
            ]
        );
        $ver = (string) $pdo->query('SELECT VERSION()')->fetchColumn();
        $sqlMode = (string) $pdo->query('SELECT @@SESSION.sql_mode')->fetchColumn();
        check_line('PASS', 'Database Engine Version', "{$ver} (sql_mode={$sqlMode})");

        $requiredTables = [
            'users',
            'shops',
            'products',
            'shop_stock_balances',
            'bills',
            'bill_items',
            'purchases',
            'stock_movements',
            'sync_operation_receipts',
            'sync_change_log',
            'sync_device_checkpoints',
            'app_settings',
            'shop_rent_configs',
            'shop_rent_payments',
            'shop_eb_configs',
            'shop_eb_bills',
            'staff_allocations',
            'staff_salary_settlements',
        ];
        $stmt = $pdo->prepare(
            'SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = ?'
        );
        $stmt->execute([$name]);
        $present = array_flip(array_map('strtolower', $stmt->fetchAll(PDO::FETCH_COLUMN)));
        $missing = [];
        foreach ($requiredTables as $tbl) {
            if (!isset($present[strtolower($tbl)])) {
                $missing[] = $tbl;
            }
        }
        if (count($missing) > 0) {
            $exitCode = 1;
            check_line('FAIL', 'Required Schema Tables', 'Missing: ' . implode(', ', $missing));
        } else {
            check_line('PASS', 'Required Schema Tables', count($requiredTables) . '/' . count($requiredTables) . ' verified read-only');
        }
    } catch (Throwable $e) {
        $exitCode = 1;
        check_line('FAIL', 'Database Connection/Schema', $e->getMessage());
    }
}

exit($exitCode);

