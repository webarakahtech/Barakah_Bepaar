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

function encode_product_meta(array $p): string
{
    $extraRates = is_array($p['extraRates'] ?? null) ? $p['extraRates'] : [];
    $variants = is_array($p['variants'] ?? null) ? $p['variants'] : [];
    if (!empty($variants)) {
        return json_encode(['extraRates' => $extraRates, 'variants' => $variants], JSON_UNESCAPED_UNICODE);
    }
    return json_encode($extraRates, JSON_UNESCAPED_UNICODE);
}

function decode_product_meta(?string $raw): array
{
    if (!is_string($raw) || $raw === '') {
        return ['extraRates' => [], 'variants' => []];
    }
    $decoded = json_decode($raw, true);
    if (!is_array($decoded)) {
        return ['extraRates' => [], 'variants' => []];
    }
    if (array_key_exists('extraRates', $decoded) || array_key_exists('variants', $decoded)) {
        return [
            'extraRates' => is_array($decoded['extraRates'] ?? null) ? $decoded['extraRates'] : [],
            'variants' => is_array($decoded['variants'] ?? null) ? $decoded['variants'] : [],
        ];
    }
    return ['extraRates' => $decoded, 'variants' => []];
}

function apply_bill_item_stock_deduction(PDO $pdo, array $it, string $shopId): void
{
    $prodId = (string) ($it['productId'] ?? '');
    if ($prodId === '') {
        return;
    }

    $selProd = $pdo->prepare('SELECT current_stock, shop_stocks_json, extra_rates_json FROM products WHERE id = ? FOR UPDATE');
    $selProd->execute([$prodId]);
    $prodRow = $selProd->fetch();
    if (!$prodRow) {
        return;
    }

    $stockMode = (string) ($it['stockMode'] ?? 'master');
    $variantId = (string) ($it['variantId'] ?? '');
    $soldQty = (float) ($it['qty'] ?? 0);

    if ($stockMode === 'independent' && $variantId !== '') {
        $meta = decode_product_meta($prodRow['extra_rates_json'] ?? null);
        $updated = false;
        foreach ($meta['variants'] as &$v) {
            if (($v['id'] ?? '') === $variantId) {
                $vShops = is_array($v['shopStocks'] ?? null) ? $v['shopStocks'] : [];
                $prevVarStock = isset($vShops[$shopId]) ? (float) $vShops[$shopId] : (float) ($v['centralStock'] ?? 0);
                $vShops[$shopId] = max(0.0, round($prevVarStock - $soldQty, 3));
                $v['shopStocks'] = $vShops;
                $updated = true;
                break;
            }
        }
        unset($v);

        if ($updated) {
            $updMeta = $pdo->prepare('UPDATE products SET extra_rates_json = ?, last_sold_days_ago = 0 WHERE id = ?');
            $updMeta->execute([json_encode($meta, JSON_UNESCAPED_UNICODE), $prodId]);
        }
        return;
    }

    $deductQty = isset($it['baseQtyDeducted']) ? (float) $it['baseQtyDeducted'] : $soldQty;
    if ($deductQty <= 0) {
        return;
    }

    $newStock = max(0.0, round((float) $prodRow['current_stock'] - $deductQty, 3));
    $shopStocks = json_decode((string) $prodRow['shop_stocks_json'], true);
    if (!is_array($shopStocks)) {
        $shopStocks = [];
    }
    $prevShop = isset($shopStocks[$shopId]) ? (float) $shopStocks[$shopId] : (float) $prodRow['current_stock'];
    $shopStocks[$shopId] = max(0.0, round($prevShop - $deductQty, 3));

    $updProd = $pdo->prepare(
        'UPDATE products SET current_stock = ?, shop_stocks_json = ?, last_sold_days_ago = 0 WHERE id = ?'
    );
    $updProd->execute([$newStock, json_encode($shopStocks, JSON_UNESCAPED_UNICODE), $prodId]);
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
