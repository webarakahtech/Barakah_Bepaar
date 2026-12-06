<?php
declare(strict_types=1);

/**
 * Shared PDO database, JSON response, and Bearer auth helpers.
 */

header('Content-Type: application/json; charset=utf-8');
header('X-Content-Type-Options: nosniff');

if ($_SERVER['REQUEST_METHOD'] === 'OPTIONS') {
    http_response_code(204);
    exit;
}

function json_ok(array $data = [], int $status = 200): never
{
    http_response_code($status);
    echo json_encode(array_merge(['ok' => true], $data), JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    exit;
}

function json_error(string $message, int $status = 400, array $extra = []): never
{
    http_response_code($status);
    echo json_encode(array_merge(['ok' => false, 'error' => $message], $extra), JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    exit;
}

function read_json_body(): array
{
    $raw = file_get_contents('php://input');
    if ($raw === false || trim($raw) === '') {
        return [];
    }
    $decoded = json_decode($raw, true);
    if (!is_array($decoded)) {
        json_error('Invalid JSON request body', 400);
    }
    return $decoded;
}

function load_app_config(): array
{
    $configPath = __DIR__ . '/config.php';
    if (!is_file($configPath)) {
        json_error('Database configuration missing. Create api/config.php from api/config.example.php.', 503, ['code' => 'CONFIG_MISSING']);
    }
    $cfg = require $configPath;
    if (!is_array($cfg)) {
        json_error('Invalid api/config.php structure.', 500);
    }
    return $cfg;
}

function get_pdo(): PDO
{
    static $pdo = null;
    if ($pdo instanceof PDO) {
        return $pdo;
    }

    $cfg = load_app_config();
    $host = $cfg['db_host'] ?? 'localhost';
    $name = $cfg['db_name'] ?? '';
    $user = $cfg['db_user'] ?? '';
    $pass = $cfg['db_pass'] ?? '';
    $charset = $cfg['db_charset'] ?? 'utf8mb4';

    $dsn = "mysql:host={$host};dbname={$name};charset={$charset}";
    try {
        $pdo = new PDO($dsn, $user, $pass, [
            PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
            PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
            PDO::ATTR_EMULATE_PREPARES => false,
        ]);
    } catch (PDOException $e) {
        json_error('Database connection failed: ' . $e->getMessage(), 503, ['code' => 'DB_CONNECT_FAILED']);
    }
    return $pdo;
}

function default_permission_map(bool $allEnabled): array
{
    $keys = [
        'taxInformation', 'addProductCategory', 'addProduct', 'addCustomer',
        'addSupplier', 'addLedger', 'barcodeGenerator', 'editProduct',
        'salesInformation', 'salesReturnInformation', 'purchaseInformation',
        'purchaseReturnInformation', 'receiptInformation', 'paymentInformation',
        'voucherInformation', 'stockConvertor', 'stockUpdate', 'redemption',
        'supplierReport', 'purchaseReport', 'purchaseReturnReport', 'stockDetails',
        'customerReport', 'salesReport', 'salesReturnReport', 'accountsReports',
    ];
    $map = [];
    foreach ($keys as $k) {
        $map[$k] = $allEnabled;
    }
    if (!$allEnabled) {
        $map['addCustomer'] = true;
        $map['salesInformation'] = true;
        $map['salesReturnInformation'] = true;
    }
    return $map;
}

function ensure_default_users_seeded(PDO $pdo): void
{
    $count = (int) $pdo->query('SELECT COUNT(*) FROM users')->fetchColumn();
    if ($count > 0) {
        return;
    }

    $defaults = [
        ['ADMIN', 'admin', 'Administrator', null],
        ['SHOP1', 'shop1', 'User', 'shop-1'],
        ['USER', 'user', 'User', 'shop-1'],
    ];

    $stmtUser = $pdo->prepare('INSERT INTO users (username, password_hash, level, shop_id) VALUES (?, ?, ?, ?)');
    $stmtPerm = $pdo->prepare('INSERT INTO user_permissions (username, permissions_json) VALUES (?, ?)');

    foreach ($defaults as [$uname, $plainPass, $level, $shopId]) {
        $stmtUser->execute([$uname, password_hash($plainPass, PASSWORD_BCRYPT), $level, $shopId]);
        $perms = default_permission_map($level === 'Administrator');
        $stmtPerm->execute([$uname, json_encode($perms)]);
    }
}

function get_user_permissions(PDO $pdo, string $username, string $level): array
{
    $upper = strtoupper(trim($username));
    $stmt = $pdo->prepare('SELECT permissions_json FROM user_permissions WHERE username = ? LIMIT 1');
    $stmt->execute([$upper]);
    $raw = $stmt->fetchColumn();
    if (is_string($raw) && $raw !== '') {
        $decoded = json_decode($raw, true);
        if (is_array($decoded)) {
            return array_merge(default_permission_map(false), $decoded);
        }
    }
    return default_permission_map($level === 'Administrator' || $upper === 'ADMIN');
}

function extract_bearer_token(): ?string
{
    $header = $_SERVER['HTTP_AUTHORIZATION'] ?? $_SERVER['REDIRECT_HTTP_AUTHORIZATION'] ?? '';
    if ($header === '' && function_exists('apache_request_headers')) {
        $headers = apache_request_headers();
        foreach ($headers as $k => $v) {
            if (strtolower((string) $k) === 'authorization') {
                $header = (string) $v;
                break;
            }
        }
    }
    if (preg_match('/Bearer\s+([A-Fa-f0-9]{32,128})/i', $header, $m)) {
        return $m[1];
    }
    return null;
}

function require_auth(PDO $pdo, bool $adminOnly = false): array
{
    $token = extract_bearer_token();
    if ($token === null) {
        json_error('Authentication required', 401);
    }

    $stmt = $pdo->prepare(
        'SELECT s.username, s.level, u.shop_id, u.is_active
         FROM user_sessions s
         JOIN users u ON u.username = s.username
         WHERE s.token = ? AND s.expires_at > NOW()
         LIMIT 1'
    );
    $stmt->execute([$token]);
    $row = $stmt->fetch();

    if (!$row || (int) $row['is_active'] !== 1) {
        json_error('Session expired or invalid', 401);
    }

    if ($adminOnly && $row['level'] !== 'Administrator') {
        json_error('Administrator permission required', 403);
    }

    return [
        'token' => $token,
        'username' => $row['username'],
        'level' => $row['level'],
        'shopId' => $row['shop_id'] ?: 'shop-1',
    ];
}
