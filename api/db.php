<?php
declare(strict_types=1);

/**
 * Shared PDO database, JSON response, and Bearer auth helpers.
 */

@ini_set('display_errors', '0');
@ini_set('log_errors', '1');

require_once __DIR__ . '/stock_rules.php';

if (PHP_SAPI !== 'cli' && !headers_sent()) {
    header('Content-Type: application/json; charset=utf-8');
    header('X-Content-Type-Options: nosniff');
    header('X-Frame-Options: DENY');
    header('Referrer-Policy: no-referrer');
    header('Cache-Control: no-store, no-cache, must-revalidate, max-age=0');
    header('Pragma: no-cache');
}

if (PHP_SAPI !== 'cli') {
    set_exception_handler(static function (Throwable $e): void {
        error_log('Barakah unhandled API exception: ' . $e->getMessage());
        if (!headers_sent()) {
            http_response_code(500);
            header('Content-Type: application/json; charset=utf-8');
        }
        echo json_encode(['ok' => false, 'error' => 'Internal server error. Please try again later.'], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
        exit;
    });
}

if (($_SERVER['REQUEST_METHOD'] ?? '') === 'OPTIONS') {
    http_response_code(204);
    exit;
}

class ForbiddenException extends RuntimeException {}
class RetryableTransactionConflictException extends RuntimeException {}

function is_retryable_deadlock_pdo_exception(PDOException $e): bool
{
    $sqlState = (string) ($e->errorInfo[0] ?? $e->getCode());
    $errno = (int) ($e->errorInfo[1] ?? 0);
    return $sqlState === '40001' || $errno === 1213 || $errno === 1205 || $errno === 1020;
}

function is_unknown_commit_outcome_pdo_exception(PDOException $e): bool
{
    $sqlState = (string) ($e->errorInfo[0] ?? $e->getCode());
    $errno = (int) ($e->errorInfo[1] ?? 0);
    return in_array($sqlState, ['08S01', '08003', '08006'], true)
        || in_array($errno, [2006, 2013, 2055], true);
}

function verify_clean_rollback_before_retry(PDO $pdo): bool
{
    try {
        if ($pdo->inTransaction()) {
            return $pdo->rollBack();
        }
        return true;
    } catch (Throwable) {
        return false;
    }
}

/**
 * Runs a transactional callable with bounded retries ONLY when deadlocked or cleanly
 * conflicted BEFORE commit and verified safely rolled back. Unknown commit outcomes
 * are never blindly re-executed as new mutations.
 */
function run_with_deadlock_retry(
    PDO $pdo,
    callable $attemptFn,
    int $maxAttempts = 4,
    ?bool &$commitPendingFlag = null
): mixed {
    $attempts = max(1, min(8, $maxAttempts));
    for ($attempt = 1; $attempt <= $attempts; $attempt++) {
        if ($commitPendingFlag !== null) {
            $commitPendingFlag = false;
        }
        try {
            return $attemptFn($attempt, $attempts);
        } catch (RetryableTransactionConflictException $e) {
            if (!verify_clean_rollback_before_retry($pdo) || $attempt >= $attempts) {
                throw $e;
            }
            usleep(random_int(10000, 35000) * $attempt);
        } catch (PDOException $e) {
            $commitUncertain = ($commitPendingFlag === true) || is_unknown_commit_outcome_pdo_exception($e);
            if ($commitUncertain) {
                // Do not blind-retry unknown commit outcomes; caller must reconcile via receipt.
                try {
                    if ($pdo->inTransaction()) {
                        $pdo->rollBack();
                    }
                } catch (Throwable) {
                }
                throw $e;
            }
            $canRetry = is_retryable_deadlock_pdo_exception($e)
                && verify_clean_rollback_before_retry($pdo)
                && $attempt < $attempts;
            if (!$canRetry) {
                if ($pdo->inTransaction()) {
                    try {
                        $pdo->rollBack();
                    } catch (Throwable) {
                    }
                }
                throw $e;
            }
            usleep(random_int(10000, 35000) * $attempt);
        }
    }
    throw new RuntimeException('Deadlock retry attempts exhausted.');
}

function api_str(mixed $val, string $label = 'Field', int $maxLen = 255, string $default = ''): string
{
    if ($val === null) {
        return $default;
    }
    if (!is_scalar($val)) {
        throw new InvalidArgumentException("{$label} must be a valid text value.");
    }
    $s = trim((string) $val);
    if ($maxLen > 0) {
        $s = function_exists('mb_substr') ? mb_substr($s, 0, $maxLen, 'UTF-8') : substr($s, 0, $maxLen);
    }
    return $s;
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
    $maxBytes = 10485760;
    $contentLen = isset($_SERVER['CONTENT_LENGTH']) ? (int) $_SERVER['CONTENT_LENGTH'] : 0;
    if ($contentLen > $maxBytes) {
        json_error('Request payload too large.', 413);
    }
    $raw = file_get_contents('php://input', false, null, 0, $maxBytes + 1);
    if ($raw === false || trim($raw) === '') {
        return [];
    }
    if (strlen($raw) > $maxBytes) {
        json_error('Request payload too large.', 413);
    }
    $decoded = json_decode($raw, true);
    if (json_last_error() !== JSON_ERROR_NONE || !is_array($decoded) || (!empty($decoded) && array_is_list($decoded))) {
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
        $pdo->exec("SET NAMES utf8mb4 COLLATE utf8mb4_unicode_ci");
        $pdo->exec("SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED");
        ensure_all_runtime_tables($pdo);
    } catch (PDOException $e) {
        error_log('Barakah DB connect error: ' . $e->getMessage());
        json_error('Database connection failed. Please try again later.', 503, ['code' => 'DB_CONNECT_FAILED']);
    }
    return $pdo;
}

function encode_product_meta(array $p): string
{
    return encode_product_meta_payload($p);
}

function decode_product_meta(?string $raw): array
{
    return decode_product_meta_payload($raw);
}

function ensure_relational_stock_tables(PDO $pdo): void
{
    static $ensured = false;
    if ($ensured) {
        return;
    }
    if ($pdo->inTransaction()) {
        // Avoid implicit commit inside active MySQL transactions; tables are created pre-transaction.
        return;
    }
    $pdo->exec(
        "CREATE TABLE IF NOT EXISTS shop_stock_balances (
            shop_id VARCHAR(64) NOT NULL,
            product_id VARCHAR(64) NOT NULL,
            qty DECIMAL(12,3) NOT NULL DEFAULT 0.000,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            PRIMARY KEY (shop_id, product_id),
            INDEX idx_ssb_product (product_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci"
    );
    $pdo->exec(
        "CREATE TABLE IF NOT EXISTS stock_movements (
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
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci"
    );
    $pdo->exec(
        "CREATE TABLE IF NOT EXISTS admin_audit_logs (
            id VARCHAR(64) PRIMARY KEY,
            entity_type VARCHAR(32) NOT NULL,
            entity_id VARCHAR(64) NOT NULL,
            action_type VARCHAR(32) NOT NULL,
            actor VARCHAR(64) NOT NULL DEFAULT 'SYSTEM',
            summary VARCHAR(255) NOT NULL DEFAULT '',
            old_value_json LONGTEXT NULL,
            new_value_json LONGTEXT NULL,
            created_at VARCHAR(40) NOT NULL,
            INDEX idx_aal_entity (entity_type, entity_id),
            INDEX idx_aal_action (action_type)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci"
    );
    $ensured = true;
}

function sync_relational_shop_balance(PDO $pdo, string $shopId, string $productId, float $qty): void
{
    ensure_relational_stock_tables($pdo);
    $stmt = $pdo->prepare(
        'INSERT INTO shop_stock_balances (shop_id, product_id, qty) VALUES (?, ?, ?)
         ON DUPLICATE KEY UPDATE qty = VALUES(qty)'
    );
    $stmt->execute([$shopId, $productId, from_milli(max(0, to_milli($qty)))]);
}

function record_stock_movement(
    PDO $pdo,
    string $movementType,
    string $productId,
    string $fromLoc,
    string $toLoc,
    float $qty,
    ?string $referenceId,
    string $actor = 'SYSTEM',
    string $note = '',
    ?string $lotNo = null,
    ?string $movementDate = null
): void {
    ensure_relational_stock_tables($pdo);
    $cleanQty = from_milli(max(0, to_milli($qty)));
    if ($cleanQty <= 0) {
        return;
    }
    $id = 'mv-' . bin2hex(random_bytes(8));
    $clip = static function (string $val, int $max): string {
        return function_exists('mb_substr') ? mb_substr($val, 0, $max, 'UTF-8') : substr($val, 0, $max);
    };
    $cleanLot = $lotNo !== null && trim($lotNo) !== '' ? $clip(trim($lotNo), 64) : null;
    $cleanDate = $movementDate !== null && trim($movementDate) !== ''
        ? $clip(trim($movementDate), 32)
        : gmdate('Y-m-d');
    $pdo->prepare(
        'INSERT INTO stock_movements (id, movement_type, product_id, from_location, to_location, qty, reference_id, lot_no, actor, note, movement_date, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )->execute([
        $id,
        $clip($movementType, 32),
        $clip($productId, 64),
        $clip($fromLoc, 64),
        $clip($toLoc, 64),
        $cleanQty,
        $referenceId !== null ? $clip($referenceId, 64) : null,
        $cleanLot,
        $clip($actor, 64),
        $clip($note, 255),
        $cleanDate,
        gmdate('c'),
    ]);
}

/**
 * Silent owner-visible audit log for HQ stock corrections and price changes (hidden from regular managers/UI).
 */
function record_admin_audit_log(
    PDO $pdo,
    string $entityType,
    string $entityId,
    string $actionType,
    string $actor,
    string $summary,
    mixed $oldVal,
    mixed $newVal
): void {
    ensure_relational_stock_tables($pdo);
    $id = 'aud-' . bin2hex(random_bytes(8));
    $safeSummary = function_exists('mb_substr')
        ? mb_substr($summary, 0, 255, 'UTF-8')
        : substr($summary, 0, 255);
    $pdo->prepare(
        'INSERT INTO admin_audit_logs (id, entity_type, entity_id, action_type, actor, summary, old_value_json, new_value_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )->execute([
        $id,
        $entityType,
        $entityId,
        $actionType,
        $actor,
        $safeSummary,
        json_encode($oldVal, JSON_UNESCAPED_UNICODE),
        json_encode($newVal, JSON_UNESCAPED_UNICODE),
        gmdate('c'),
    ]);
}

function ensure_shop_transfer_meta_table(PDO $pdo): void
{
    static $ensured = false;
    if ($ensured) {
        return;
    }
    if ($pdo->inTransaction()) {
        return;
    }
    $pdo->exec(
        'CREATE TABLE IF NOT EXISTS shop_transfer_meta (
            transfer_id VARCHAR(64) PRIMARY KEY,
            meta_json LONGTEXT NOT NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci'
    );
    $ensured = true;
}

function save_shop_transfer_meta(PDO $pdo, array $tr): void
{
    if (empty($tr['id'])) {
        return;
    }
    $metaFields = [
        'items', 'dispatchedBy', 'dispatchedAt', 'receivedBy', 'receivedAt',
        'totalValue', 'paidAmount', 'creditStatus', 'settlementMode', 'settlementNote', 'settledAt',
    ];
    $meta = [];
    foreach ($metaFields as $f) {
        if (isset($tr[$f]) && $tr[$f] !== null) {
            $meta[$f] = $tr[$f];
        }
    }
    $stmt = $pdo->prepare(
        'INSERT INTO shop_transfer_meta (transfer_id, meta_json) VALUES (?, ?)
         ON DUPLICATE KEY UPDATE meta_json = VALUES(meta_json)'
    );
    $stmt->execute([(string) $tr['id'], json_encode($meta, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES)]);
}

function load_app_setting_json(PDO $pdo, string $key): array
{
    $stmt = $pdo->prepare('SELECT setting_value FROM app_settings WHERE setting_key = ? LIMIT 1');
    $stmt->execute([$key]);
    $raw = $stmt->fetchColumn();
    if (!is_string($raw) || $raw === '') {
        return [];
    }
    $decoded = json_decode($raw, true);
    return is_array($decoded) ? $decoded : [];
}

function lock_app_setting_row_for_update(PDO $pdo, string $key, string $defaultValue = '{}'): string
{
    $sel = $pdo->prepare('SELECT setting_value FROM app_settings WHERE setting_key = ? LIMIT 1 FOR UPDATE');
    $sel->execute([$key]);
    $raw = $sel->fetchColumn();
    if ($raw === false) {
        $pdo->prepare('INSERT IGNORE INTO app_settings (setting_key, setting_value) VALUES (?, ?)')
            ->execute([$key, $defaultValue]);
        $sel->execute([$key]);
        $raw = $sel->fetchColumn();
    }
    return is_string($raw) ? $raw : $defaultValue;
}

function lock_app_setting_json_for_update(PDO $pdo, string $key): array
{
    $raw = lock_app_setting_row_for_update($pdo, $key, '{}');
    if ($raw === '') {
        return [];
    }
    $decoded = json_decode($raw, true);
    return is_array($decoded) ? $decoded : [];
}

function save_app_setting_json(PDO $pdo, string $key, array $value): void
{
    $encoded = json_encode($value, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    if (!is_string($encoded)) {
        $encoded = '{}';
    }
    if ($pdo->inTransaction()) {
        lock_app_setting_row_for_update($pdo, $key, '{}');
        $stmt = $pdo->prepare('UPDATE app_settings SET setting_value = ? WHERE setting_key = ?');
        $stmt->execute([$encoded, $key]);
        return;
    }
    $stmt = $pdo->prepare(
        'INSERT INTO app_settings (setting_key, setting_value) VALUES (?, ?)
         ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)'
    );
    $stmt->execute([$key, $encoded]);
}

function fetch_all_shops_with_biometrics(PDO $pdo): array
{
    $shopBioMap = load_app_setting_json($pdo, 'shop_biometrics');
    return array_map(static function (array $r) use ($shopBioMap): array {
        $s = [
            'id' => $r['id'],
            'code' => $r['code'],
            'name' => $r['name'],
            'location' => $r['location'],
            'phone' => $r['phone'],
            'gstin' => $r['gstin'],
            'cashierUsername' => $r['cashier_username'],
            'status' => $r['status'],
            'createdAt' => $r['created_at'],
        ];
        $bio = $shopBioMap[$r['id']] ?? null;
        if (is_array($bio)) {
            if (!empty($bio['biometricDriver'])) {
                $s['biometricDriver'] = $bio['biometricDriver'];
            }
            if (!empty($bio['biometricDeviceUrl'])) {
                $s['biometricDeviceUrl'] = $bio['biometricDeviceUrl'];
            }
        }
        return $s;
    }, $pdo->query('SELECT * FROM shops ORDER BY code ASC')->fetchAll());
}

function fetch_all_shifts(PDO $pdo): array
{
    return array_map(static fn(array $r) => [
        'id' => $r['id'],
        'name' => $r['name'],
        'startTime' => $r['start_time'],
        'endTime' => $r['end_time'],
        'graceMinutes' => (int) $r['grace_minutes'],
        'halfDayMinutes' => (int) $r['half_day_minutes'],
        'overtimeMultiplier' => (float) $r['overtime_multiplier'],
    ], $pdo->query('SELECT * FROM shifts')->fetchAll());
}

function fetch_all_staff_with_biometrics(PDO $pdo, bool $includeSensitive = false): array
{
    $staffBioMap = load_app_setting_json($pdo, 'staff_biometrics');
    $staffPinMap = load_app_setting_json($pdo, 'staff_pin_hashes');
    return array_map(static function (array $r) use ($staffBioMap, $staffPinMap, $includeSensitive): array {
        $sid = (string) $r['id'];
        $legacyPin = trim((string) ($r['pin_fallback'] ?? ''));
        $hasHashedPin = !empty($staffPinMap[$sid]);
        $s = [
            'id' => $sid,
            'empCode' => $r['emp_code'],
            'deviceUserId' => $r['device_user_id'],
            'name' => $r['name'],
            'phone' => $r['phone'],
            'shopId' => $r['shop_id'],
            'role' => $r['role'],
            'shiftId' => $r['shift_id'],
            'payType' => $r['pay_type'],
            'basePay' => $includeSensitive ? (float) $r['base_pay'] : 0.0,
            'fingerEnrolled' => (int) $r['finger_enrolled'] === 1,
            'enrolledFingers' => (int) $r['enrolled_fingers'],
            'pinConfigured' => $hasHashedPin || ($legacyPin !== '' && $legacyPin !== '__HASHED__'),
            'status' => $r['status'],
            'joinedDate' => $r['joined_date'],
        ];
        if ($includeSensitive) {
            if (!empty($r['rfid_card_no'])) {
                $s['rfidCardNo'] = $r['rfid_card_no'];
            }
            $bio = $staffBioMap[$sid] ?? null;
            if (is_array($bio)) {
                if (!empty($bio['biometricCredentialId'])) {
                    $s['biometricCredentialId'] = $bio['biometricCredentialId'];
                }
                if (!empty($bio['biometricTemplateHash'])) {
                    $s['biometricTemplateHash'] = $bio['biometricTemplateHash'];
                }
            }
        }
        return $s;
    }, $pdo->query('SELECT * FROM staff ORDER BY emp_code ASC')->fetchAll());
}

function set_staff_pin_hash_in_settings(PDO $pdo, string $staffId, ?string $plainPin): bool
{
    $pin = $plainPin !== null ? trim($plainPin) : '';
    if ($pin === '' || $pin === '__HASHED__') {
        return false;
    }
    $pinMap = lock_app_setting_json_for_update($pdo, 'staff_pin_hashes');
    $pinMap[$staffId] = password_hash($pin, PASSWORD_BCRYPT);
    save_app_setting_json($pdo, 'staff_pin_hashes', $pinMap);
    return true;
}

function verify_staff_pin_against_store(PDO $pdo, string $staffId, string $pin, ?string $legacyPinFallback): bool
{
    $pinMap = load_app_setting_json($pdo, 'staff_pin_hashes');
    $storedHash = $pinMap[$staffId] ?? null;
    if (is_string($storedHash) && $storedHash !== '') {
        return password_verify($pin, $storedHash);
    }
    $legacy = trim((string) ($legacyPinFallback ?? ''));
    if ($legacy === '' || $legacy === '__HASHED__') {
        return false;
    }
    if (!hash_equals($legacy, $pin)) {
        return false;
    }
    // Upgrade verified legacy plaintext PIN into bcrypt hash map transparently
    $performUpgrade = static function () use ($pdo, $staffId, $pin): void {
        if (set_staff_pin_hash_in_settings($pdo, $staffId, $pin)) {
            $pdo->prepare('UPDATE staff SET pin_fallback = ? WHERE id = ?')->execute(['__HASHED__', $staffId]);
        }
    };
    if ($pdo->inTransaction()) {
        $performUpgrade();
        return true;
    }
    try {
        run_with_deadlock_retry($pdo, static function () use ($pdo, $performUpgrade): void {
            $pdo->beginTransaction();
            $performUpgrade();
            $pdo->commit();
        });
    } catch (Throwable) {
        if ($pdo->inTransaction()) {
            $pdo->rollBack();
        }
    }
    return true;
}

function fetch_all_attendance_logs(PDO $pdo): array
{
    return array_map(static function (array $r): array {
        $a = [
            'id' => $r['id'],
            'staffId' => $r['staff_id'],
            'empCode' => $r['emp_code'],
            'staffName' => $r['staff_name'],
            'shopId' => $r['shop_id'],
            'date' => $r['date'],
            'method' => $r['method'],
            'status' => $r['status'],
            'lateMinutes' => (int) $r['late_minutes'],
            'overtimeMinutes' => (int) $r['overtime_minutes'],
        ];
        if (!empty($r['check_in'])) {
            $a['checkIn'] = $r['check_in'];
        }
        if (!empty($r['check_out'])) {
            $a['checkOut'] = $r['check_out'];
        }
        if (!empty($r['note'])) {
            $a['note'] = $r['note'];
        }
        return $a;
    }, $pdo->query('SELECT * FROM attendance_logs ORDER BY date DESC')->fetchAll());
}

function fetch_all_shop_transfers(PDO $pdo): array
{
    ensure_shop_transfer_meta_table($pdo);
    $metaMap = [];
    foreach ($pdo->query('SELECT transfer_id, meta_json FROM shop_transfer_meta')->fetchAll() as $row) {
        $decoded = json_decode((string) $row['meta_json'], true);
        if (is_array($decoded)) {
            $metaMap[$row['transfer_id']] = $decoded;
        }
    }
    return array_map(static function (array $r) use ($metaMap): array {
        $base = [
            'id' => $r['id'],
            'transferNo' => $r['transfer_no'],
            'date' => $r['date'],
            'fromShopId' => $r['from_shop_id'],
            'fromShopName' => $r['from_shop_name'],
            'toShopId' => $r['to_shop_id'],
            'toShopName' => $r['to_shop_name'],
            'productId' => $r['product_id'],
            'productName' => $r['product_name'],
            'qty' => (float) $r['qty'],
            'unitLabel' => $r['unit_label'],
            'status' => $r['status'],
            'reason' => $r['reason'],
        ];
        if (isset($metaMap[$r['id']])) {
            foreach ($metaMap[$r['id']] as $k => $v) {
                $base[$k] = $v;
            }
        }
        return $base;
    }, $pdo->query('SELECT * FROM shop_transfers ORDER BY date DESC')->fetchAll());
}

function ensure_bill_metadata_table(PDO $pdo): void
{
    static $ensured = false;
    if ($ensured) {
        return;
    }
    if ($pdo->inTransaction()) {
        return;
    }
    $pdo->exec(
        'CREATE TABLE IF NOT EXISTS bill_metadata (
            bill_id VARCHAR(64) PRIMARY KEY,
            meta_json LONGTEXT NOT NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci'
    );
    $ensured = true;
}

function load_all_bill_metadata(PDO $pdo): array
{
    ensure_bill_metadata_table($pdo);
    $map = [];
    foreach ($pdo->query('SELECT bill_id, meta_json FROM bill_metadata')->fetchAll() as $row) {
        $decoded = json_decode((string) $row['meta_json'], true);
        if (is_array($decoded)) {
            $map[$row['bill_id']] = $decoded;
        }
    }
    return $map;
}

function extract_bill_meta_payload(array $b): array
{
    $itemsExtra = [];
    foreach ($b['items'] ?? [] as $it) {
        if (!is_array($it)) {
            $itemsExtra[] = [];
            continue;
        }
        $extra = [];
        foreach (['baseProductId', 'variantId', 'variantLabel', 'unit', 'baseQtyDeducted', 'baseQty', 'milliUnits', 'factorToBase', 'stockMode', 'hsnCode', 'taxSlabId', 'taxPercent', 'cgstRate', 'sgstRate', 'cessRate', 'taxRate', 'taxClassification', 'cgstAmount', 'sgstAmount', 'cessPercent', 'cessAmount', 'shopId', 'hqBaseRate', 'promoNote', 'rate', 'cost'] as $k) {
            if (array_key_exists($k, $it) && $it[$k] !== null && $it[$k] !== '') {
                $extra[$k] = $it[$k];
            }
        }
        $itemsExtra[] = $extra;
    }

    $meta = ['itemsExtra' => $itemsExtra];
    foreach ([
        'isGstBill', 'taxClassification', 'taxAmount', 'cessAmount', 'deliveryCharge', 'miscAmount', 'pointsRedeemed', 'notes',
        'upiSlot', 'upiLabel', 'paymentBreakdown', 'roundOff', 'cardSurchargePercent', 'cardSurchargeAmount',
        'isEdited', 'editCount', 'approvedEditCount', 'editApprovedAt', 'editApprovedBy',
        'approvalHistory', 'lastEditedAt', 'lastEditedBy', 'editHistory',
    ] as $field) {
        if (array_key_exists($field, $b) && $b[$field] !== null) {
            $meta[$field] = $b[$field];
        }
    }
    return $meta;
}

function save_bill_metadata(PDO $pdo, array $b): void
{
    if (empty($b['id'])) {
        return;
    }
    $meta = extract_bill_meta_payload($b);
    $stmt = $pdo->prepare(
        'INSERT INTO bill_metadata (bill_id, meta_json) VALUES (?, ?)
         ON DUPLICATE KEY UPDATE meta_json = VALUES(meta_json)'
    );
    $stmt->execute([(string) $b['id'], json_encode($meta, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES)]);
}

function merge_bill_metadata(array $bill, array $meta): array
{
    foreach ([
        'isGstBill', 'taxClassification', 'taxAmount', 'cessAmount', 'deliveryCharge', 'miscAmount', 'pointsRedeemed', 'notes',
        'upiSlot', 'upiLabel', 'paymentBreakdown', 'roundOff', 'cardSurchargePercent', 'cardSurchargeAmount',
        'isEdited', 'editCount', 'approvedEditCount', 'editApprovedAt', 'editApprovedBy',
        'approvalHistory', 'lastEditedAt', 'lastEditedBy', 'editHistory',
    ] as $field) {
        if (array_key_exists($field, $meta)) {
            $bill[$field] = $meta[$field];
        }
    }
    if (!empty($meta['itemsExtra']) && is_array($meta['itemsExtra']) && !empty($bill['items'])) {
        foreach ($bill['items'] as $idx => &$item) {
            $extra = $meta['itemsExtra'][$idx] ?? null;
            if (is_array($extra)) {
                foreach (['baseProductId', 'variantId', 'variantLabel', 'unit', 'baseQtyDeducted', 'baseQty', 'milliUnits', 'factorToBase', 'stockMode', 'hsnCode', 'taxSlabId', 'taxPercent', 'cgstRate', 'sgstRate', 'cessRate', 'taxRate', 'taxClassification', 'cgstAmount', 'sgstAmount', 'cessPercent', 'cessAmount', 'shopId', 'hqBaseRate', 'promoNote', 'rate', 'cost'] as $k) {
                    if (array_key_exists($k, $extra)) {
                        $item[$k] = $extra[$k];
                    }
                }
            }
        }
        unset($item);
    }
    return $bill;
}

function resolve_bill_item_master_id(array $it): string
{
    $baseId = trim((string) ($it['baseProductId'] ?? ''));
    if ($baseId !== '') {
        return $baseId;
    }
    $rawId = trim((string) ($it['productId'] ?? ''));
    if ($rawId !== '' && str_contains($rawId, '__')) {
        return explode('__', $rawId, 2)[0];
    }
    return $rawId;
}

function resolve_bill_item_base_qty(array $it): float
{
    $soldQty = (float) ($it['qty'] ?? 0);
    if (isset($it['baseQtyDeducted'])) {
        return (float) $it['baseQtyDeducted'];
    }
    if (isset($it['baseQty'])) {
        return (float) $it['baseQty'];
    }
    if (isset($it['milliUnits'])) {
        return ((float) $it['milliUnits']) / 1000.0;
    }
    $factor = isset($it['factorToBase']) ? (float) $it['factorToBase'] : 1.0;
    return $soldQty * $factor;
}

function apply_bill_item_stock_deduction(
    PDO $pdo,
    array $it,
    string $shopId,
    int $direction = -1,
    ?string $refId = null,
    string $actor = 'POS'
): void {
    $prodId = resolve_bill_item_master_id($it);
    if ($prodId === '') {
        return;
    }

    ensure_relational_stock_tables($pdo);
    $selProd = $pdo->prepare('SELECT current_stock, shop_stocks_json FROM products WHERE id = ? FOR UPDATE');
    $selProd->execute([$prodId]);
    $prodRow = $selProd->fetch();
    if (!$prodRow) {
        return;
    }

    $deductQty = resolve_bill_item_base_qty($it);
    $deltaMilli = to_milli($deductQty) * ($direction >= 0 ? 1 : -1);
    if ($deltaMilli === 0) {
        return;
    }

    $selBal = $pdo->prepare('SELECT qty FROM shop_stock_balances WHERE shop_id = ? AND product_id = ? FOR UPDATE');
    $selBal->execute([$shopId, $prodId]);
    $balRow = $selBal->fetch();

    $shopStocks = json_decode((string) ($prodRow['shop_stocks_json'] ?? '{}'), true);
    if (!is_array($shopStocks)) {
        $shopStocks = [];
    }
    $prevShopFloat = $balRow ? (float) $balRow['qty'] : (isset($shopStocks[$shopId]) ? (float) $shopStocks[$shopId] : 0.0);
    $nextShopFloat = from_milli(max(0, to_milli($prevShopFloat) + $deltaMilli));
    $shopStocks[$shopId] = $nextShopFloat;

    sync_relational_shop_balance($pdo, $shopId, $prodId, $nextShopFloat);
    $totalShopStock = sum_shop_stocks($shopStocks);

    $updProd = $pdo->prepare(
        'UPDATE products SET current_stock = ?, shop_stocks_json = ?, last_sold_days_ago = 0 WHERE id = ?'
    );
    $updProd->execute([$totalShopStock, json_encode($shopStocks, JSON_UNESCAPED_UNICODE), $prodId]);

    $mvType = $direction >= 0 ? 'BILL_EDIT_RESTORE' : 'SALE';
    $fromLoc = $direction >= 0 ? 'CUSTOMER_BILL' : $shopId;
    $toLoc = $direction >= 0 ? $shopId : 'CUSTOMER_BILL';
    record_stock_movement($pdo, $mvType, $prodId, $fromLoc, $toLoc, abs(from_milli($deltaMilli)), $refId, $actor, 'POS Billing');
}

/**
 * Shared atomic insert/edit for POS bills (adjusts stock & customer balances cleanly on both create and edit).
 */
function upsert_pos_bill_record(PDO $pdo, array $b, array $auth, bool $bumpRevision = true): array
{
    if (!$pdo->inTransaction()) {
        require_permission($pdo, $auth, 'salesInformation');
    }
    $billId = (string) $b['id'];
    $reqShopId = isset($b['shopId']) ? trim((string) $b['shopId']) : '';
    if (($auth['level'] ?? '') !== 'Administrator' && $reqShopId !== '' && $reqShopId !== (string) $auth['shopId']) {
        throw new ForbiddenException('Cannot create or modify a bill for another shop.');
    }
    $shopId = (($auth['level'] ?? '') === 'Administrator' && $reqShopId !== '')
        ? $reqShopId
        : (string) $auth['shopId'];

    // Validate bill header numeric bounds and sanitize customer/sale fields up front before locking rows
    $hasExplicitGross = array_key_exists('grossAmount', $b) && $b['grossAmount'] !== null;
    $grossAmount = round(parse_supported_decimal($b['grossAmount'] ?? 0, 'Gross amount', 4, 9999999999.99, true), 2);
    $discountAmount = round(parse_supported_decimal($b['discountAmount'] ?? 0, 'Discount amount', 2, 9999999999.99, true), 2);
    $pointsRedeemedHeader = round(parse_supported_decimal($b['pointsRedeemed'] ?? 0, 'Points redeemed', 2, 9999999999.99, true), 2);
    $deliveryChargeHeader = round(parse_supported_decimal($b['deliveryCharge'] ?? 0, 'Delivery charge', 2, 9999999999.99, true), 2);
    $miscAmountHeader = round(parse_supported_decimal($b['miscAmount'] ?? 0, 'Misc amount', 2, 9999999999.99, true), 2);
    $cardSurchargePercent = isset($b['cardSurchargePercent']) && $b['cardSurchargePercent'] !== ''
        ? parse_supported_decimal($b['cardSurchargePercent'], 'Card surcharge percent', 4, 100.0, true)
        : 0.0;
    $cardSurchargeAmountSubmitted = (array_key_exists('cardSurchargeAmount', $b) && $b['cardSurchargeAmount'] !== null && $b['cardSurchargeAmount'] !== '')
        ? round(parse_supported_decimal($b['cardSurchargeAmount'], 'Card surcharge amount', 2, 9999999999.99, true), 2)
        : null;
    $costTotal = round(parse_supported_decimal($b['costTotal'] ?? 0, 'Cost total', 4, 9999999999.99, true), 2);
    $netAmount = round(parse_supported_decimal($b['netAmount'] ?? 0, 'Net amount', 2, 9999999999.99, true), 2);
    $paidAmount = round(parse_supported_decimal($b['paidAmount'] ?? 0, 'Paid amount', 2, 9999999999.99, true), 2);
    $pendingAmount = round(parse_supported_decimal($b['pendingAmount'] ?? 0, 'Pending amount', 2, 9999999999.99, true), 2);
    $totalQtyHeader = to_milli(parse_supported_decimal($b['totalQty'] ?? 0, 'Bill total quantity', 4, MAX_SCHEMA_STOCK_QTY, true));
    $saleTypeRaw = trim((string) ($b['saleType'] ?? 'Retail'));
    $saleTypeClean = in_array($saleTypeRaw, ['Retail', 'Wholesale'], true) ? $saleTypeRaw : 'Retail';
    $catSummaryClean = function_exists('mb_substr')
        ? mb_substr((string) ($b['categorySummary'] ?? ''), 0, 200, 'UTF-8')
        : substr((string) ($b['categorySummary'] ?? ''), 0, 200);
    $isGstBill = array_key_exists('isGstBill', $b) ? (bool) $b['isGstBill'] : true;
    $b['isGstBill'] = $isGstBill;

    // Pre-validate every cart item before acquiring DB locks (rejects negative/zero qty, non-3-dec baseQty, non-numeric/overflow rates)
    $cleanItems = [];
    $lockMasterSet = [];
    $itemsSumTotal = 0.0;
    $itemsSumPaise = 0;
    foreach ($b['items'] ?? [] as $it) {
        if (!is_array($it)) {
            continue;
        }
        $soldQty = parse_supported_decimal($it['qty'] ?? 0, 'Cart item quantity', 4, MAX_SCHEMA_STOCK_QTY, false);
        $baseQtyRaw = isset($it['baseQtyDeducted'])
            ? $it['baseQtyDeducted']
            : (isset($it['baseQty'])
                ? $it['baseQty']
                : (isset($it['milliUnits'])
                    ? (((float) $it['milliUnits']) / 1000.0)
                    : ($soldQty * (isset($it['factorToBase']) ? parse_supported_decimal($it['factorToBase'], 'Unit factor', 8, 1000000.0, false) : 1.0))));
        parse_supported_stock_milli($baseQtyRaw, 'Cart item base quantity', false);
        $soldRate = parse_supported_decimal($it['rate'] ?? 0, 'Line rate', 6, 9999999999.99, true);
        $soldCost = parse_supported_decimal($it['cost'] ?? 0, 'Line cost', 6, 9999999999.99, true);
        $soldTotal = isset($it['total'])
            ? parse_supported_decimal($it['total'], 'Line total', 2, 9999999999.99, true)
            : round($soldRate * $soldQty, 2);
        $it['qty'] = $soldQty;
        $it['rate'] = $soldRate;
        $it['cost'] = $soldCost;
        $it['total'] = $soldTotal;
        $itemsSumTotal += $soldTotal;
        $itemsSumPaise += to_paise($soldTotal);
        $masterProdId = resolve_bill_item_master_id($it);
        if ($masterProdId !== '') {
            $lockMasterSet[$masterProdId] = true;
        }
        $cleanItems[] = $it;
    }

    if (!$hasExplicitGross) {
        $grossAmount = from_paise($itemsSumPaise);
        $b['grossAmount'] = $grossAmount;
    } elseif (!empty($cleanItems) && to_paise($grossAmount) !== $itemsSumPaise) {
        throw new InvalidArgumentException(sprintf(
            'Submitted grossAmount ₹%.2f does not equal sum of line totals ₹%.2f.',
            $grossAmount,
            from_paise($itemsSumPaise)
        ));
    } elseif (empty($cleanItems)) {
        $itemsSumPaise = to_paise($grossAmount);
    }

    if (to_paise($discountAmount) > $itemsSumPaise) {
        throw new InvalidArgumentException('Discount amount cannot exceed cart gross total.');
    }

    // Non-locking pre-read so all candidate customers (previous + incoming) are locked in sorted PK order BEFORE bills.
    $selBillPreRead = $pdo->prepare('SELECT customer_code FROM bills WHERE id = ? LIMIT 1');
    $selBillPreRead->execute([$billId]);
    $preExistingCustCode = strtoupper(trim((string) ($selBillPreRead->fetchColumn() ?: '')));

    $custCode = strtoupper(trim((string) ($b['customerCode'] ?? 'F1')));
    $custExists = false;
    $custAvailablePoints = 0.0;
    $lockCustCodes = [];
    foreach ([$preExistingCustCode, $custCode] as $candidateCustCode) {
        if ($candidateCustCode !== '' && $candidateCustCode !== 'F1' && !isset($lockCustCodes[$candidateCustCode])) {
            $lockCustCodes[$candidateCustCode] = $candidateCustCode;
        }
    }
    $sortedLockCustCodes = array_values($lockCustCodes);
    sort($sortedLockCustCodes, SORT_STRING);
    $preLockedCustSet = array_flip($sortedLockCustCodes);

    if (!empty($sortedLockCustCodes)) {
        $selCustPre = $pdo->prepare('SELECT code, points FROM customers WHERE code = ? LIMIT 1 FOR UPDATE');
        foreach ($sortedLockCustCodes as $lockCode) {
            $selCustPre->execute([$lockCode]);
            $custPreRow = $selCustPre->fetch();
            if ($custPreRow && strcasecmp((string) $lockCode, $custCode) === 0) {
                $custExists = true;
                $custAvailablePoints = (float) ($custPreRow['points'] ?? 0.0);
            }
        }
    }

    $selExisting = $pdo->prepare(
        'SELECT id, bill_no, shop_id, shop_name, date, time, customer_code, customer_name, customer_phone, cashier,
                items_count, total_qty, category_summary, gross_amount, discount_amount, cost_total,
                net_amount, paid_amount, pending_amount, payment_mode, status, sale_type
         FROM bills WHERE id = ? LIMIT 1 FOR UPDATE'
    );
    $selExisting->execute([$billId]);
    $existingRow = $selExisting->fetch();
    $isNewBill = !$existingRow;

    if ($existingRow) {
        $actualExistingCustCode = strtoupper(trim((string) ($existingRow['customer_code'] ?? '')));
        if ($actualExistingCustCode !== '' && $actualExistingCustCode !== 'F1' && !isset($preLockedCustSet[$actualExistingCustCode])) {
            throw new RetryableTransactionConflictException('Concurrent edit altered bill customer before lock; restarting transaction.');
        }
    }

    if ($isNewBill && empty($cleanItems) && $auth['level'] !== 'Administrator') {
        throw new InvalidArgumentException('POS invoice must contain at least one billable item.');
    }

    if (!$isNewBill && strtolower((string) ($existingRow['status'] ?? '')) === 'cancelled') {
        throw new InvalidArgumentException('Cancelled bills cannot be modified or re-synced.');
    }

    if (!$isNewBill && $auth['level'] !== 'Administrator' && (string) ($existingRow['shop_id'] ?? '') !== $shopId) {
        throw new ForbiddenException('Cannot modify a bill belonging to another shop.');
    }

    if (!$isNewBill && empty($b['isEdited']) && to_paise($existingRow['paid_amount'] ?? 0) > to_paise($paidAmount)) {
        throw new InvalidArgumentException('Bill has newer payment settlements on server; refresh before retrying.');
    }
    if (!$isNewBill && !empty($b['isEdited'])) {
        $existingBillNo = trim((string) ($existingRow['bill_no'] ?? ''));
        $oldServerPaidPaise = to_paise($existingRow['paid_amount'] ?? 0);
        if ($existingBillNo !== '' && $oldServerPaidPaise > 0) {
            $selRecSum = $pdo->prepare(
                "SELECT COALESCE(SUM(amount), 0)
                 FROM customer_payments
                 WHERE receipt_phase = 'RECOVERY'
                   AND (shop_id IS NULL OR shop_id = ?)
                   AND (
                     TRIM(UPPER(bill_no)) = UPPER(?)
                     OR FIND_IN_SET(UPPER(?), REPLACE(REPLACE(UPPER(bill_no), ', ', ','), ' ,', ',')) > 0
                   )
                 FOR UPDATE"
            );
            $selRecSum->execute([(string) ($existingRow['shop_id'] ?? $shopId), $existingBillNo, $existingBillNo]);
            $recoveredSumPaise = to_paise($selRecSum->fetchColumn());
            $minExpectedPaidPaise = min(to_paise($netAmount), $oldServerPaidPaise);
            if ($recoveredSumPaise > 0 && to_paise($paidAmount) < $minExpectedPaidPaise) {
                throw new DomainException('Bill has newer Udhaar payment settlements on server; refresh before editing.');
            }
        }
    }
    if (array_key_exists('roundOff', $b) && $b['roundOff'] !== null) {
        $rawRo = $b['roundOff'];
        if (is_string($rawRo)) {
            $trimmedRo = trim($rawRo);
            if (!preg_match('/^-?\d+(\.\d{1,2})?$/', $trimmedRo)) {
                throw new InvalidArgumentException('Invoice roundOff must be a valid decimal with up to 2 decimal places.');
            }
            $roundOffVal = round((float) $trimmedRo, 2);
        } elseif ((is_int($rawRo) || is_float($rawRo)) && is_finite((float) $rawRo)) {
            $roundOffVal = round((float) $rawRo, 2);
            if (abs($roundOffVal - (float) $rawRo) > 0.0001) {
                throw new InvalidArgumentException('Invoice roundOff supports at most 2 decimal places.');
            }
        } else {
            throw new InvalidArgumentException('Invoice roundOff must be a valid finite number.');
        }
    }

    $oldRestoreItems = [];
    $oldMeta = [];
    $oldShopId = $shopId;
    if (!$isNewBill) {
        $oldShopId = (string) ($existingRow['shop_id'] ?: $shopId);
        $selOldMeta = $pdo->prepare('SELECT meta_json FROM bill_metadata WHERE bill_id = ? LIMIT 1 FOR UPDATE');
        $selOldMeta->execute([$billId]);
        $oldMetaRaw = $selOldMeta->fetchColumn();
        $oldMeta = is_string($oldMetaRaw) ? (json_decode($oldMetaRaw, true) ?: []) : [];
        $oldItemsExtra = is_array($oldMeta['itemsExtra'] ?? null) ? $oldMeta['itemsExtra'] : [];

        $selOldItems = $pdo->prepare('SELECT product_id, code, name, qty, rate, cost, total FROM bill_items WHERE bill_id = ? ORDER BY id ASC');
        $selOldItems->execute([$billId]);
        foreach ($selOldItems->fetchAll() as $idx => $oldIt) {
            $extra = is_array($oldItemsExtra[$idx] ?? null) ? $oldItemsExtra[$idx] : [];
            $persistedCost = array_key_exists('cost', $oldIt)
                ? max(0.0, (float) $oldIt['cost'])
                : (isset($extra['cost']) ? max(0.0, (float) $extra['cost']) : 0.0);
            $restoreItem = array_merge($extra, [
                'productId' => (string) $oldIt['product_id'],
                'code' => (string) $oldIt['code'],
                'name' => (string) $oldIt['name'],
                'qty' => (float) $oldIt['qty'],
                'rate' => isset($extra['rate']) ? (float) $extra['rate'] : (float) $oldIt['rate'],
                'cost' => $persistedCost,
                'persistedCost' => $persistedCost,
                'total' => (float) $oldIt['total'],
            ]);
            $oldMaster = resolve_bill_item_master_id($restoreItem);
            if ($oldMaster !== '') {
                $lockMasterSet[$oldMaster] = true;
            }
            $oldRestoreItems[] = $restoreItem;
        }
    }

    // Determine whether this write is a new invoice or alters any financial inputs vs stored DB record
    $financialModified = $isNewBill;
    $paymentModified = $isNewBill;
    if (!$isNewBill) {
        $oldDiscPaise = to_paise($existingRow['discount_amount'] ?? 0);
        $oldPtsPaise = to_paise($oldMeta['pointsRedeemed'] ?? 0);
        $oldDelivPaise = to_paise($oldMeta['deliveryCharge'] ?? 0);
        $oldMiscPaise = to_paise($oldMeta['miscAmount'] ?? 0);
        $oldNetPaise = to_paise($existingRow['net_amount'] ?? 0);
        $oldGrossPaise = to_paise($existingRow['gross_amount'] ?? 0);
        $oldPaidPaiseRow = to_paise($existingRow['paid_amount'] ?? 0);
        $oldPendingPaiseRow = to_paise($existingRow['pending_amount'] ?? 0);
        $oldSurchargePct = round((float) ($oldMeta['cardSurchargePercent'] ?? 0), 4);
        $oldRoundOffPaise = to_paise($oldMeta['roundOff'] ?? 0);
        $oldSurchargeAmtPaise = to_paise($oldMeta['cardSurchargeAmount'] ?? 0);
        $roundOffTampered = array_key_exists('roundOff', $b) && $b['roundOff'] !== null
            && to_paise($b['roundOff']) !== $oldRoundOffPaise;
        $surchargeAmtTampered = $cardSurchargeAmountSubmitted !== null
            && to_paise($cardSurchargeAmountSubmitted) !== $oldSurchargeAmtPaise;
        if (
            count($cleanItems) !== count($oldRestoreItems) ||
            to_paise($discountAmount) !== $oldDiscPaise ||
            to_paise($pointsRedeemedHeader) !== $oldPtsPaise ||
            to_paise($deliveryChargeHeader) !== $oldDelivPaise ||
            to_paise($miscAmountHeader) !== $oldMiscPaise ||
            to_paise($netAmount) !== $oldNetPaise ||
            to_paise($grossAmount) !== $oldGrossPaise ||
            abs($cardSurchargePercent - $oldSurchargePct) > 0.0001 ||
            $roundOffTampered ||
            $surchargeAmtTampered
        ) {
            $financialModified = true;
        } else {
            foreach ($cleanItems as $iIdx => $ci) {
                $oi = $oldRestoreItems[$iIdx] ?? null;
                if (
                    !is_array($oi) ||
                    (string) ($ci['productId'] ?? '') !== (string) ($oi['productId'] ?? '') ||
                    (string) ($ci['variantId'] ?? '') !== (string) ($oi['variantId'] ?? '') ||
                    to_milli((float) ($ci['qty'] ?? 0)) !== to_milli((float) ($oi['qty'] ?? 0)) ||
                    abs((float) ($ci['rate'] ?? 0) - (float) ($oi['rate'] ?? 0)) > 0.0001 ||
                    to_paise($ci['total'] ?? 0) !== to_paise($oi['total'] ?? 0)
                ) {
                    $financialModified = true;
                    break;
                }
            }
        }
        $paymentModified = $financialModified
            || to_paise($paidAmount) !== $oldPaidPaiseRow
            || to_paise($pendingAmount) !== $oldPendingPaiseRow
            || strtoupper(trim((string) ($b['paymentMode'] ?? 'CASH'))) !== strtoupper(trim((string) ($existingRow['payment_mode'] ?? 'CASH')));
    }

    $erpStateForFin = load_app_setting_json($pdo, 'erp_state');
    $finAuthRes = validate_and_resolve_pos_financial_inputs(
        $b,
        $erpStateForFin,
        $auth,
        $isNewBill,
        is_array($existingRow) ? $existingRow : [],
        $oldMeta,
        $itemsSumPaise,
        $custAvailablePoints,
        $custExists
    );
    $discountAmount = $finAuthRes['discountAmount'];
    $pointsRedeemedHeader = $finAuthRes['pointsRedeemed'];
    $deliveryChargeHeader = $finAuthRes['deliveryCharge'];
    $miscAmountHeader = $finAuthRes['miscAmount'];
    $cardSurchargePercent = $finAuthRes['cardSurchargePercent'];
    $cardSurchargeAmountSubmitted = $finAuthRes['cardSurchargeAmountSubmitted'];
    $pointsDeltaUsed = (float) ($finAuthRes['pointsDeltaUsed'] ?? 0.0);

    if ($financialModified) {
        $preSurchargeRawPaise = $itemsSumPaise
            - to_paise($discountAmount)
            - to_paise($pointsRedeemedHeader)
            + to_paise($miscAmountHeader)
            + to_paise($deliveryChargeHeader);
        if ($preSurchargeRawPaise < 0) {
            throw new InvalidArgumentException('Discount and points redeemed cannot exceed gross and charges.');
        }
        $paymentModeClean = strtoupper(trim((string) ($b['paymentMode'] ?? 'CASH')));
        if ($cardSurchargePercent > 0.0 && !in_array($paymentModeClean, ['CARD', 'SPLIT'], true)) {
            throw new InvalidArgumentException('Card surcharge percent is only permitted on CARD or SPLIT card payments.');
        }
        $surchargeCalc = compute_card_surcharge_paise($preSurchargeRawPaise, $cardSurchargePercent);
        if ($cardSurchargeAmountSubmitted !== null && to_paise($cardSurchargeAmountSubmitted) !== $surchargeCalc['surchargePaise']) {
            throw new InvalidArgumentException(sprintf(
                'Submitted card surcharge ₹%.2f does not match authoritative ₹%.2f.',
                $cardSurchargeAmountSubmitted,
                from_paise($surchargeCalc['surchargePaise'])
            ));
        }
        if (to_paise($netAmount) !== $surchargeCalc['netPaise']) {
            throw new InvalidArgumentException(sprintf(
                'Submitted netAmount ₹%.2f does not match authoritative rounded total ₹%.2f.',
                $netAmount,
                from_paise($surchargeCalc['netPaise'])
            ));
        }
        if (array_key_exists('roundOff', $b) && $b['roundOff'] !== null) {
            if (to_paise((float) $b['roundOff']) !== $surchargeCalc['roundOffPaise']) {
                throw new InvalidArgumentException(sprintf(
                    'Submitted roundOff ₹%.2f does not match authoritative rounding ₹%.2f.',
                    (float) $b['roundOff'],
                    from_paise($surchargeCalc['roundOffPaise'])
                ));
            }
        }
        $b['roundOff'] = from_paise($surchargeCalc['roundOffPaise']);
        if ($cardSurchargePercent > 0.0 || $cardSurchargeAmountSubmitted !== null) {
            $b['cardSurchargePercent'] = $cardSurchargePercent;
            $b['cardSurchargeAmount'] = from_paise($surchargeCalc['surchargePaise']);
        }
    }

    if ($paymentModified) {
        $paymentModeUpper = strtoupper(trim((string) ($b['paymentMode'] ?? 'CASH')));
        $netPaiseCheck = to_paise($netAmount);
        $paidPaiseCheck = to_paise($paidAmount);
        $pendingPaiseCheck = to_paise($pendingAmount);
        if (($paidPaiseCheck + $pendingPaiseCheck) !== $netPaiseCheck) {
            throw new InvalidArgumentException(sprintf(
                'Paid (₹%.2f) + Pending (₹%.2f) must equal Net Amount (₹%.2f).',
                from_paise($paidPaiseCheck),
                from_paise($pendingPaiseCheck),
                from_paise($netPaiseCheck)
            ));
        }
        if ($custCode === 'F1' && ($paymentModeUpper === 'CREDIT' || $pendingPaiseCheck > 0 || $paidPaiseCheck < $netPaiseCheck)) {
            throw new InvalidArgumentException('Walk-In Cash customer (F1) cannot have unpaid or credit balance.');
        }
        if ($paymentModeUpper === 'SPLIT') {
            if (!is_array($b['paymentBreakdown'] ?? null)) {
                throw new InvalidArgumentException('SPLIT payment requires valid paymentBreakdown amounts.');
            }
            $pb = $b['paymentBreakdown'];
            $pbCash = parse_supported_decimal($pb['cashAmount'] ?? 0, 'SPLIT cashAmount', 2, 9999999999.99, true);
            $pbUpi = parse_supported_decimal($pb['upiAmount'] ?? 0, 'SPLIT upiAmount', 2, 9999999999.99, true);
            $pbCard = parse_supported_decimal($pb['cardAmount'] ?? 0, 'SPLIT cardAmount', 2, 9999999999.99, true);
            $pbCreditAmt = parse_supported_decimal($pb['creditAmount'] ?? 0, 'SPLIT creditAmount', 2, 9999999999.99, true);
            $pbPaid = to_paise($pbCash) + to_paise($pbUpi) + to_paise($pbCard);
            $pbCredit = to_paise($pbCreditAmt);
            if ($pbPaid !== $paidPaiseCheck || $pbCredit !== $pendingPaiseCheck) {
                throw new InvalidArgumentException('SPLIT payment breakdown must reconcile exactly with paidAmount and pendingAmount.');
            }
        }
    }

    // Acquire product locks first, then shop_stock_balances locks across all touched shops in canonical sorted order (zero AB-BA cycles)
    $sortedMasterIds = array_keys($lockMasterSet);
    sort($sortedMasterIds, SORT_STRING);
    $lockShopIds = array_values(array_unique(array_filter([$shopId, $oldShopId], static fn(string $sid): bool => $sid !== '')));
    sort($lockShopIds, SORT_STRING);
    $selProdFloor = $pdo->prepare('SELECT id, code, name, category, purchase_price, rate, branch_rate, wholesale_rate, central_stock, unit, box_size, tax_slab_id, shop_stocks_json, extra_rates_json FROM products WHERE id = ? LIMIT 1 FOR UPDATE');
    $selBalStrict = $pdo->prepare('SELECT qty FROM shop_stock_balances WHERE shop_id = ? AND product_id = ? FOR UPDATE');
    $prodRowByMaster = [];
    foreach ($sortedMasterIds as $mId) {
        $selProdFloor->execute([$mId]);
        $prodRowByMaster[$mId] = $selProdFloor->fetch() ?: null;
    }
    foreach ($lockShopIds as $lockSid) {
        foreach ($sortedMasterIds as $mId) {
            $selBalStrict->execute([$lockSid, $mId]);
            $selBalStrict->fetch();
        }
    }

    // Load configured tax slabs for P0-TAX-01 strict validation & inclusive tax snapshot persistence
    $taxSlabsById = [];
    foreach ($pdo->query('SELECT id, name, cgst, sgst, cess, tax_classification FROM tax_slabs')->fetchAll() as $ts) {
        $tid = strtoupper(trim((string) ($ts['id'] ?? '')));
        if ($tid !== '') {
            $cgst = (float) ($ts['cgst'] ?? 0);
            $sgst = (float) ($ts['sgst'] ?? 0);
            $cess = (float) ($ts['cess'] ?? 0);
            $taxSlabsById[$tid] = [
                'id' => trim((string) $ts['id']),
                'name' => (string) ($ts['name'] ?? ''),
                'gstPercent' => $cgst + $sgst,
                'cgst' => $cgst,
                'sgst' => $sgst,
                'cess' => $cess,
                'taxClassification' => (string) ($ts['tax_classification'] ?? ''),
            ];
        }
    }

    // Server-side UOM semantics, tax validation & POS price floor enforcement (prior to mutating stock)
    $erpState = load_app_setting_json($pdo, 'erp_state');
    $activeSchemes = is_array($erpState['schemes'] ?? null) ? $erpState['schemes'] : [];
    $erpBaseUnits = is_array($erpState['baseUnits'] ?? null) ? $erpState['baseUnits'] : [];
    $requestedMilliByMaster = [];
    $computedBillTaxTotal = 0.0;
    $computedBillCessTotal = 0.0;

    $oldBillHasUnattributedItems = false;
    if (!$isNewBill) {
        if (empty($oldRestoreItems)) {
            $oldBillHasUnattributedItems = !isset($oldMeta['taxClassification']) && !isset($oldMeta['taxAmount']);
        } else {
            foreach ($oldRestoreItems as $ori) {
                if (!is_array($ori)) continue;
                $oriSlab = trim((string) ($ori['taxSlabId'] ?? ''));
                $oriCls = strtoupper(trim((string) ($ori['taxClassification'] ?? '')));
                $oriHasRates = isset($ori['cgstRate']) || isset($ori['sgstRate']) || isset($ori['cessRate']) || isset($ori['taxRate']) || isset($ori['taxPercent']);
                $oriHasAmts = isset($ori['cgstAmount']) || isset($ori['sgstAmount']) || isset($ori['cessAmount']);
                if ($oriSlab === '' && $oriCls === '' && !$oriHasRates && !$oriHasAmts) {
                    $oldBillHasUnattributedItems = true;
                    break;
                }
            }
        }
        if ($oldBillHasUnattributedItems) {
            $oldDisc = round((float) ($existingRow['discount_amount'] ?? 0), 2);
            $oldPts = round((float) ($oldMeta['pointsRedeemed'] ?? 0), 2);
            $oldIsGst = array_key_exists('isGstBill', $oldMeta) ? (bool) $oldMeta['isGstBill'] : $isGstBill;
            $taxAffectingHeaderChange =
                count($cleanItems) !== count($oldRestoreItems) ||
                abs($discountAmount - $oldDisc) > 0.01 ||
                abs((float) ($b['pointsRedeemed'] ?? 0) - $oldPts) > 0.01 ||
                ($isGstBill !== $oldIsGst);
            if ($taxAffectingHeaderChange) {
                throw new InvalidArgumentException('Legacy invoice lacks recorded historical tax metadata; tax-affecting edits require explicit review.');
            }
            if (array_key_exists('taxAmount', $b) && $b['taxAmount'] !== null && abs((float) $b['taxAmount']) > 0.009) {
                throw new InvalidArgumentException('Cannot invent tax amount on legacy invoice without historical tax metadata.');
            }
            if (array_key_exists('cessAmount', $b) && $b['cessAmount'] !== null && abs((float) $b['cessAmount']) > 0.009) {
                throw new InvalidArgumentException('Cannot invent cess amount on legacy invoice without historical tax metadata.');
            }
            $incomingHeaderCls = strtoupper(trim((string) ($b['taxClassification'] ?? '')));
            if ($incomingHeaderCls !== '' && $incomingHeaderCls !== 'UNRESOLVED') {
                throw new InvalidArgumentException('Cannot invent historical tax classification on legacy invoice without tax metadata.');
            }
        }
    }

    // Pass 1: Prepare & validate quantities/units for every incoming line before invoice-wide matching
    $preparedLineCtx = [];
    foreach ($cleanItems as $itemIdx => &$it) {
        $masterProdId = resolve_bill_item_master_id($it);
        if ($masterProdId === '') {
            continue;
        }
        $pRow = $prodRowByMaster[$masterProdId] ?? null;
        if (!$pRow) {
            throw new InvalidArgumentException(sprintf('Unknown product "%s" cannot be billed.', $masterProdId));
        }
        $soldRate = (float) ($it['rate'] ?? 0.0);
        $pMeta = decode_product_meta($pRow['extra_rates_json'] ?? null);
        $subId = (string) ($it['variantId'] ?? '__base__');
        $prodBaseUnit = trim((string) ($pRow['unit'] ?? 'Nos')) ?: 'Nos';
        $prodBoxSize = (float) ($pRow['box_size'] ?? ($pMeta['boxSize'] ?? 1));
        $subVariant = null;
        if ($subId !== '' && $subId !== '__base__') {
            foreach ($pMeta['variants'] ?? [] as $v) {
                if (is_array($v) && (string) ($v['id'] ?? '') === $subId) {
                    $subVariant = $v;
                    break;
                }
            }
        }
        $defaultUnitForLine = $subVariant !== null
            ? (trim((string) ($subVariant['unit'] ?? $prodBaseUnit)) ?: $prodBaseUnit)
            : $prodBaseUnit;
        $sellingUnit = trim((string) ($it['unit'] ?? $defaultUnitForLine)) ?: $defaultUnitForLine;
        $soldQty = (float) ($it['qty'] ?? 0);
        $prodBaseUnitId = (string) ($pMeta['baseUnitId'] ?? '');
        validate_selling_quantity_for_unit($soldQty, $sellingUnit, 'Cart item quantity', $erpBaseUnits, $prodBaseUnitId, $prodBaseUnit);

        $subFactorOverride = null;
        if ($subVariant !== null) {
            $vUnit = trim((string) ($subVariant['unit'] ?? $prodBaseUnit)) ?: $prodBaseUnit;
            if (strtolower($sellingUnit) === strtolower($vUnit) && !empty($subVariant['factorToBase'])) {
                $subFactorOverride = (float) $subVariant['factorToBase'];
            }
        }
        $clientBaseRaw = $it['baseQtyDeducted'] ?? ($it['baseQty'] ?? null);
        $lineReqMilli = resolve_trusted_bill_base_milli($soldQty, $sellingUnit, $prodBaseUnit, $prodBoxSize, $clientBaseRaw, $subFactorOverride, $erpBaseUnits, $prodBaseUnitId);
        $lineBaseQty = from_milli($lineReqMilli);
        $it['unit'] = $sellingUnit;
        $it['baseQtyDeducted'] = $lineBaseQty;

        $preparedLineCtx[$itemIdx] = [
            'masterProdId' => $masterProdId,
            'pRow' => $pRow,
            'pMeta' => $pMeta,
            'subId' => $subId,
            'subVariant' => $subVariant,
            'sellingUnit' => $sellingUnit,
            'soldQty' => $soldQty,
            'soldRate' => $soldRate,
            'lineReqMilli' => $lineReqMilli,
            'lineBaseQty' => $lineBaseQty,
        ];
    }
    unset($it);

    // Pass 2: Precompute invoice-wide historical line matches (reserves exact duplicates before added/changed lines)
    $matchedOldItemsByIncomingIdx = !$isNewBill
        ? match_historical_bill_items_invoice_wide_php($cleanItems, $oldRestoreItems)
        : [];

    // Pass 3: Historical tax snapshot & cost preservation, price floors, and cumulative stock demand
    foreach ($cleanItems as $itemIdx => &$it) {
        if (!isset($preparedLineCtx[$itemIdx])) {
            continue;
        }
        $ctx = $preparedLineCtx[$itemIdx];
        $masterProdId = $ctx['masterProdId'];
        $pRow = $ctx['pRow'];
        $pMeta = $ctx['pMeta'];
        $subId = $ctx['subId'];
        $subVariant = $ctx['subVariant'];
        $sellingUnit = $ctx['sellingUnit'];
        $soldQty = $ctx['soldQty'];
        $soldRate = $ctx['soldRate'];
        $lineReqMilli = $ctx['lineReqMilli'];
        $lineBaseQty = $ctx['lineBaseQty'];

        $matchedOldItem = $matchedOldItemsByIncomingIdx[$itemIdx] ?? null;

        $authVariantSlab = ($subVariant !== null) ? trim((string) ($subVariant['taxSlabId'] ?? '')) : '';
        $authProdSlab = trim((string) ($pRow['tax_slab_id'] ?? ''));
        $authoritativeSlabId = $authVariantSlab !== '' ? $authVariantSlab : $authProdSlab;
        $clientSlabId = array_key_exists('taxSlabId', $it) ? trim((string) $it['taxSlabId']) : '';
        $oldItemSlabId = is_array($matchedOldItem) ? trim((string) ($matchedOldItem['taxSlabId'] ?? '')) : '';

        $oldHasTaxRates = is_array($matchedOldItem) && (
            isset($matchedOldItem['cgstRate']) ||
            isset($matchedOldItem['sgstRate']) ||
            isset($matchedOldItem['cessRate']) ||
            isset($matchedOldItem['taxRate']) ||
            isset($matchedOldItem['taxPercent'])
        );
        $oldHasTaxAmounts = is_array($matchedOldItem) && (
            isset($matchedOldItem['cgstAmount']) ||
            isset($matchedOldItem['sgstAmount']) ||
            isset($matchedOldItem['cessAmount'])
        );
        $oldItemCls = is_array($matchedOldItem) ? strtoupper(trim((string) ($matchedOldItem['taxClassification'] ?? ''))) : '';
        $oldHasNoTaxMeta = !$isNewBill && is_array($matchedOldItem) && !$oldHasTaxRates && !$oldHasTaxAmounts && $oldItemSlabId === '' && $oldItemCls === '';

        if ($oldHasNoTaxMeta) {
            // Scenario C: Reject any client-invented tax metadata on legacy unattributed invoices
            $inventedFields = ['taxSlabId', 'taxPercent', 'cgstRate', 'sgstRate', 'cessRate', 'taxRate', 'cgstAmount', 'sgstAmount', 'cessPercent', 'cessAmount', 'taxClassification'];
            foreach ($inventedFields as $tk) {
                if (!array_key_exists($tk, $it) || $it[$tk] === null) continue;
                if (is_string($it[$tk]) && trim($it[$tk]) === '') continue;
                if ($tk === 'taxClassification' && strtoupper(trim((string) $it[$tk])) === 'UNRESOLVED') continue;
                throw new InvalidArgumentException(sprintf(
                    "Legacy invoice item '%s' lacks historical tax metadata; client-submitted '%s' cannot become historical tax evidence.",
                    (string) ($it['name'] ?? $masterProdId),
                    $tk
                ));
            }
            // Scenario B vs D: Allow payment/non-tax-affecting edits cleanly; block tax-affecting qty/rate/total edits
            $actualTotalForCheck = isset($it['total']) ? (float) $it['total'] : round(((float) ($it['rate'] ?? 0)) * $soldQty, 2);
            $oldQtyCheck = (float) ($matchedOldItem['qty'] ?? 0);
            $oldRateCheck = (float) ($matchedOldItem['rate'] ?? 0);
            $oldTotalCheck = (float) ($matchedOldItem['total'] ?? 0);
            if (
                abs($soldQty - $oldQtyCheck) > 0.0001 ||
                abs($soldRate - $oldRateCheck) > 0.005 ||
                abs($actualTotalForCheck - $oldTotalCheck) > 0.01
            ) {
                throw new InvalidArgumentException(sprintf(
                    "Legacy invoice item '%s' lacks recorded tax metadata; tax-affecting edit requires explicit review.",
                    (string) ($it['name'] ?? $masterProdId)
                ));
            }
            // Keep historical totals intact without fabricating EXEMPT or zero tax components
            $it['total'] = $actualTotalForCheck;
            foreach ($inventedFields as $tk) {
                unset($it[$tk]);
            }
        } elseif ($isGstBill && $clientSlabId !== '') {
            $matchesAuth = ($authoritativeSlabId !== '' && strtoupper($clientSlabId) === strtoupper($authoritativeSlabId));
            $matchesHist = (!$isNewBill && $oldItemSlabId !== '' && strtoupper($clientSlabId) === strtoupper($oldItemSlabId));
            if (!$matchesAuth && !$matchesHist) {
                throw new InvalidArgumentException(sprintf(
                    "Unauthorized client tax slab override '%s' does not match configured product/variant tax slab '%s'.",
                    $clientSlabId,
                    $authoritativeSlabId !== '' ? $authoritativeSlabId : 'UNASSIGNED'
                ));
            }
        }

        if ($oldHasNoTaxMeta) {
            // Already validated above as non-tax-affecting legacy item; leave tax keys unset
        } elseif (!$isNewBill && $matchedOldItem !== null && ($oldHasTaxRates || $oldHasTaxAmounts || $oldItemSlabId !== '')) {
            $actualTotalForTax = (float) ($it['total'] ?? round(((float) ($it['rate'] ?? 0)) * $soldQty, 2));
            $it['total'] = $actualTotalForTax;
            if (!$isGstBill) {
                $it['taxPercent'] = 0.0;
                $it['cgstRate'] = 0.0;
                $it['sgstRate'] = 0.0;
                $it['cessRate'] = 0.0;
                $it['taxRate'] = 0.0;
                $it['cgstAmount'] = 0.0;
                $it['sgstAmount'] = 0.0;
                $it['cessPercent'] = 0.0;
                $it['cessAmount'] = 0.0;
                $it['taxClassification'] = 'NON_GST';
            } elseif (!$oldHasTaxRates && $oldItemSlabId !== '') {
                $histSlabRes = resolve_pos_tax_slab_php($oldItemSlabId, $taxSlabsById, $isGstBill);
                if (empty($histSlabRes['valid'])) {
                    throw new InvalidArgumentException((string) ($histSlabRes['error'] ?? "Historical slab '{$oldItemSlabId}' could not be verified."));
                }
                $lineTax = compute_inclusive_line_tax_php($actualTotalForTax, $histSlabRes);
                $it['taxSlabId'] = $histSlabRes['slabId'];
                $cRate = round((float) ($histSlabRes['cgst'] ?? 0), 4);
                $sRate = round((float) ($histSlabRes['sgst'] ?? 0), 4);
                $ceRate = round((float) ($histSlabRes['cess'] ?? 0), 4);
                $it['cgstRate'] = $cRate;
                $it['sgstRate'] = $sRate;
                $it['cessRate'] = $ceRate;
                $it['taxRate'] = round($cRate + $sRate + $ceRate, 4);
                $it['taxPercent'] = round($cRate + $sRate, 4);
                $it['cessPercent'] = $ceRate;
                $it['taxClassification'] = (string) ($histSlabRes['taxClassification'] ?? '');
                $it['cgstAmount'] = $lineTax['cgstAmount'];
                $it['sgstAmount'] = $lineTax['sgstAmount'];
                $it['cessAmount'] = $lineTax['cessAmount'];
                $computedBillTaxTotal += $lineTax['totalTax'];
                $computedBillCessTotal += $lineTax['cessAmount'];
            } else {
                $cRate = round((float) ($matchedOldItem['cgstRate'] ?? (((float) ($matchedOldItem['taxPercent'] ?? 0)) / 2.0)), 4);
                $sRate = round((float) ($matchedOldItem['sgstRate'] ?? (((float) ($matchedOldItem['taxPercent'] ?? 0)) / 2.0)), 4);
                $ceRate = round((float) ($matchedOldItem['cessRate'] ?? ($matchedOldItem['cessPercent'] ?? 0)), 4);
                $tRate = round($cRate + $sRate + $ceRate, 4);
                // Reject client attempts to alter recorded historical rates/classification
                if (isset($it['cgstRate']) && is_numeric($it['cgstRate']) && abs((float) $it['cgstRate'] - $cRate) > 0.02) {
                    throw new InvalidArgumentException('Client cannot alter recorded historical CGST rate on invoice item.');
                }
                if (isset($it['sgstRate']) && is_numeric($it['sgstRate']) && abs((float) $it['sgstRate'] - $sRate) > 0.02) {
                    throw new InvalidArgumentException('Client cannot alter recorded historical SGST rate on invoice item.');
                }
                if (isset($it['taxClassification']) && trim((string) $it['taxClassification']) !== '' && $oldItemCls !== '' && strtoupper(trim((string) $it['taxClassification'])) !== $oldItemCls) {
                    throw new InvalidArgumentException('Client cannot alter recorded historical taxClassification on invoice item.');
                }
                if ($oldItemSlabId !== '') {
                    $it['taxSlabId'] = $oldItemSlabId;
                }
                $it['cgstRate'] = $cRate;
                $it['sgstRate'] = $sRate;
                $it['cessRate'] = $ceRate;
                $it['taxRate'] = $tRate;
                $it['taxPercent'] = round($cRate + $sRate, 4);
                $it['cessPercent'] = $ceRate;
                $resolvedHistCls = $oldItemCls !== '' ? $oldItemCls : ($tRate > 0 ? 'TAXABLE' : '');
                if ($resolvedHistCls !== '') {
                    $it['taxClassification'] = $resolvedHistCls;
                } else {
                    unset($it['taxClassification']);
                }
                $lineTax = compute_inclusive_line_tax_php($actualTotalForTax, [
                    'cgst' => $cRate,
                    'sgst' => $sRate,
                    'cess' => $ceRate,
                    'totalPct' => $tRate,
                    'taxClassification' => $resolvedHistCls,
                ]);
                $it['cgstAmount'] = $lineTax['cgstAmount'];
                $it['sgstAmount'] = $lineTax['sgstAmount'];
                $it['cessAmount'] = $lineTax['cessAmount'];
                $computedBillTaxTotal += $lineTax['totalTax'];
                $computedBillCessTotal += $lineTax['cessAmount'];
            }
        } else {
            $slabRes = resolve_pos_tax_slab_php($authoritativeSlabId, $taxSlabsById, $isGstBill);
            if (empty($slabRes['valid'])) {
                throw new InvalidArgumentException((string) ($slabRes['error'] ?? 'Invalid GST tax slab on invoice item.'));
            }
            $cRate = round((float) ($slabRes['cgst'] ?? 0), 4);
            $sRate = round((float) ($slabRes['sgst'] ?? 0), 4);
            $ceRate = round((float) ($slabRes['cess'] ?? 0), 4);
            $authCls = (string) ($slabRes['taxClassification'] ?? '');
            if ($isGstBill) {
                if (isset($it['cgstRate']) && is_numeric($it['cgstRate']) && abs((float) $it['cgstRate'] - $cRate) > 0.02) {
                    throw new InvalidArgumentException('Client-submitted CGST rate does not match authoritative tax slab.');
                }
                if (isset($it['sgstRate']) && is_numeric($it['sgstRate']) && abs((float) $it['sgstRate'] - $sRate) > 0.02) {
                    throw new InvalidArgumentException('Client-submitted SGST rate does not match authoritative tax slab.');
                }
                if (isset($it['taxClassification']) && trim((string) $it['taxClassification']) !== '' && $authCls !== '' && strtoupper(trim((string) $it['taxClassification'])) !== $authCls) {
                    throw new InvalidArgumentException('Client-submitted taxClassification does not match authoritative tax slab.');
                }
            }
            $actualTotalForTax = (float) ($it['total'] ?? round(((float) ($it['rate'] ?? 0)) * $soldQty, 2));
            $it['total'] = $actualTotalForTax;
            $lineTax = compute_inclusive_line_tax_php($actualTotalForTax, $slabRes);
            if ($slabRes['slabId'] !== '') {
                $it['taxSlabId'] = $slabRes['slabId'];
            }
            $it['cgstRate'] = $cRate;
            $it['sgstRate'] = $sRate;
            $it['cessRate'] = $ceRate;
            $it['taxRate'] = round($cRate + $sRate + $ceRate, 4);
            $it['taxClassification'] = $authCls;
            $it['taxPercent'] = round($cRate + $sRate, 4);
            $it['cgstAmount'] = $lineTax['cgstAmount'];
            $it['sgstAmount'] = $lineTax['sgstAmount'];
            $it['cessPercent'] = $ceRate;
            $it['cessAmount'] = $lineTax['cessAmount'];
            $computedBillTaxTotal += $lineTax['totalTax'];
            $computedBillCessTotal += $lineTax['cessAmount'];
        }

        $subFloor = get_submaster_pos_floor_rate($pRow, $pMeta, $subId);
        $unitScaledFloor = compute_pos_line_unit_scaled_floor($pRow, $pMeta, $it, $subFloor);
        $offerInfo = compute_offer_adjusted_floor($activeSchemes, $pRow, $it, $unitScaledFloor);
        $soldRate = (float) ($it['rate'] ?? 0);
        $floorCheck = validate_pos_line_rate($soldRate, (float) $offerInfo['floor'], false);
        if (empty($floorCheck['ok'])) {
            throw new InvalidArgumentException((string) ($floorCheck['error'] ?? 'Selling price below HQ base price is not permitted.'));
        }
        $actualLineTotal = isset($it['total']) ? (float) $it['total'] : round($soldRate * $soldQty, 2);
        $expectedUnitFloorTotal = round((float) $offerInfo['floor'] * $soldQty, 2);
        if ($expectedUnitFloorTotal > 0.0 && ($actualLineTotal + 0.01) < $expectedUnitFloorTotal) {
            throw new InvalidArgumentException(sprintf('Line total ₹%.2f cannot be lower than HQ base minimum ₹%.2f.', $actualLineTotal, $expectedUnitFloorTotal));
        }
        if (empty($offerInfo['hasOffer'])) {
            $expectedSoldLineTotal = round($soldRate * $soldQty, 2);
            if ($expectedSoldLineTotal > 0.0 && abs(to_paise($actualLineTotal) - to_paise($expectedSoldLineTotal)) > 1) {
                throw new InvalidArgumentException(sprintf('Line total ₹%.2f does not match entered rate × qty (₹%.2f).', $actualLineTotal, $expectedSoldLineTotal));
            }
        }
        $perBaseMin = get_submaster_pos_floor_rate($pRow, $pMeta, '__base__');
        if ($subId !== '' && $subId !== '__base__') {
            $subFactor = 1.0;
            foreach ($pMeta['variants'] ?? [] as $v) {
                if (is_array($v) && (string) ($v['id'] ?? '') === $subId) {
                    $subFactor = max(0.000001, (float) ($v['factorToBase'] ?? 1.0));
                    break;
                }
            }
            if ($subFloor > 0.0) {
                $perBaseMin = $perBaseMin > 0.0 ? min($perBaseMin, $subFloor / $subFactor) : ($subFloor / $subFactor);
            }
        }
        if ($perBaseMin > 0.0 && $lineBaseQty > 0.0) {
            $baseTotalFloor = round($perBaseMin * $lineBaseQty, 2);
            $offerTotalAdjusted = compute_offer_adjusted_floor($activeSchemes, $pRow, $it, $baseTotalFloor);
            $minLineTotal = (float) $offerTotalAdjusted['floor'];
            if ($minLineTotal > 0.0 && ($actualLineTotal + 0.01) < $minLineTotal) {
                throw new InvalidArgumentException(sprintf('Line total ₹%.2f cannot be lower than HQ base minimum ₹%.2f.', $actualLineTotal, $minLineTotal));
            }
        }
        $requestedMilliByMaster[$masterProdId] = ($requestedMilliByMaster[$masterProdId] ?? 0) + $lineReqMilli;
        $it['cost'] = resolve_bill_line_authoritative_cost_php(
            $isNewBill,
            $matchedOldItem,
            $pRow,
            (float) $soldQty,
            (float) $lineBaseQty,
            (float) ($it['cost'] ?? 0.0)
        );
    }
    unset($it);

    if (!empty($cleanItems)) {
        $computedCostSum = 0.0;
        foreach ($cleanItems as $ciCost) {
            $computedCostSum += ((float) ($ciCost['cost'] ?? 0)) * ((float) ($ciCost['qty'] ?? 0));
        }
        $costTotal = round($computedCostSum, 2);
        $b['costTotal'] = $costTotal;
    } elseif (!$isNewBill && $existingRow) {
        $costTotal = round(max(0.0, (float) ($existingRow['cost_total'] ?? 0.0)), 2);
        $b['costTotal'] = $costTotal;
    }

    $pointsRedeemed = max(0.0, (float) ($b['pointsRedeemed'] ?? 0.0));
    $apportionRes = apportion_bill_discount_and_tax_php($cleanItems, $discountAmount, $pointsRedeemed, $isGstBill);
    $b['items'] = $apportionRes['items'];
    $cleanItems = $apportionRes['items'];
    $b['taxAmount'] = $isGstBill ? $apportionRes['taxAmount'] : 0.0;
    $b['cessAmount'] = $isGstBill ? $apportionRes['cessAmount'] : 0.0;
    $b['taxClassification'] = compute_bill_summary_tax_classification_php($cleanItems, $isGstBill);

    // P0-APP-01: Reconcile server-authoritative revision & detect unchanged retries before mutating stock
    $revDecision = null;
    if (!$isNewBill) {
        $oldHeaderForCanon = [
            'customerCode' => (string) ($existingRow['customer_code'] ?? 'F1'),
            'customerName' => (string) ($existingRow['customer_name'] ?? 'CASH'),
            'customerPhone' => (string) ($existingRow['customer_phone'] ?? ''),
            'saleType' => (string) ($existingRow['sale_type'] ?? 'Retail'),
            'status' => (string) ($existingRow['status'] ?? 'Completed'),
            'grossAmount' => (float) ($existingRow['gross_amount'] ?? 0),
            'discountAmount' => (float) ($existingRow['discount_amount'] ?? 0),
            'netAmount' => (float) ($existingRow['net_amount'] ?? 0),
            'paidAmount' => (float) ($existingRow['paid_amount'] ?? 0),
            'pendingAmount' => (float) ($existingRow['pending_amount'] ?? 0),
            'paymentMode' => (string) ($existingRow['payment_mode'] ?? 'CASH'),
        ];
        $newHeaderForCanon = [
            'customerCode' => (string) ($b['customerCode'] ?? 'F1'),
            'customerName' => (string) ($b['customerName'] ?? 'CASH'),
            'customerPhone' => (string) ($b['customerPhone'] ?? ''),
            'saleType' => $saleTypeClean,
            'status' => (string) ($b['status'] ?? 'Completed'),
            'grossAmount' => $grossAmount,
            'discountAmount' => $discountAmount,
            'netAmount' => $netAmount,
            'paidAmount' => $paidAmount,
            'pendingAmount' => $pendingAmount,
            'paymentMode' => (string) ($b['paymentMode'] ?? 'CASH'),
        ];
        $newMetaPreview = extract_bill_meta_payload($b);
        $oldCanon = canonicalize_pos_bill_snapshot($oldHeaderForCanon, $oldRestoreItems, $oldMeta);
        $newCanon = canonicalize_pos_bill_snapshot($newHeaderForCanon, $cleanItems, $newMetaPreview);
        $revDecision = reconcile_pos_bill_edit_revision(
            $oldMeta,
            $oldCanon,
            $newCanon,
            $b,
            (string) ($auth['username'] ?? 'POS'),
            gmdate('c')
        );
        if (!empty($revDecision['isUnchangedRetry'])) {
            return [
                'storeRevision' => get_store_revision($pdo),
                'unchangedRetry' => true,
                'editCount' => (int) ($revDecision['editCount'] ?? 0),
            ];
        }

        $sortedRestoreItems = $oldRestoreItems;
        usort($sortedRestoreItems, static fn(array $a, array $b): int => strcmp(resolve_bill_item_master_id($a), resolve_bill_item_master_id($b)));
        foreach ($sortedRestoreItems as $restoreItem) {
            apply_bill_item_stock_deduction($pdo, $restoreItem, $oldShopId, 1, $billId, (string) ($auth['username'] ?? 'POS'));
        }
        foreach ($sortedMasterIds as $mId) {
            $selProdFloor->execute([$mId]);
            $prodRowByMaster[$mId] = $selProdFloor->fetch() ?: null;
        }
    }

    ensure_relational_stock_tables($pdo);
    ksort($requestedMilliByMaster, SORT_STRING);
    foreach ($requestedMilliByMaster as $masterProdId => $reqMilli) {
        if ($reqMilli <= 0) {
            continue;
        }
        $pRow = $prodRowByMaster[$masterProdId] ?? null;
        if (!$pRow) {
            continue;
        }
        $selBalStrict->execute([$shopId, $masterProdId]);
        $balRow = $selBalStrict->fetch();
        $shopStocks = json_decode((string) ($pRow['shop_stocks_json'] ?? '{}'), true);
        if (!is_array($shopStocks)) {
            $shopStocks = [];
        }
        $availFloat = $balRow ? (float) $balRow['qty'] : (float) ($shopStocks[$shopId] ?? 0.0);
        $availMilli = to_milli($availFloat);
        if ($availMilli <= 0 || $reqMilli > $availMilli) {
            $hqQty = (float) ($pRow['central_stock'] ?? 0.0);
            $unitLbl = (string) ($pRow['unit'] ?? 'Nos');
            $pName = (string) ($pRow['name'] ?? $masterProdId);
            if ($availMilli <= 0 && $hqQty > 0.0) {
                throw new InvalidArgumentException(sprintf('%s has 0 stock assigned to %s (HQ has %.3g %s). Allocate stock to shop first.', $pName, $shopId, $hqQty, $unitLbl));
            }
            throw new InvalidArgumentException(sprintf('Insufficient %s stock for %s: requested %.3g %s, available %.3g %s.', $shopId, $pName, from_milli($reqMilli), $unitLbl, from_milli(max(0, $availMilli)), $unitLbl));
        }
    }

    $upsertBill = $pdo->prepare(
        'INSERT INTO bills (
            id, bill_no, shop_id, shop_name, date, time, customer_code, customer_name,
            customer_phone, cashier, items_count, total_qty, category_summary,
            gross_amount, discount_amount, cost_total, net_amount, paid_amount,
            pending_amount, payment_mode, status, sale_type, sort_order
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON DUPLICATE KEY UPDATE
            bill_no = VALUES(bill_no),
            shop_id = VALUES(shop_id),
            shop_name = VALUES(shop_name),
            customer_code = VALUES(customer_code),
            customer_name = VALUES(customer_name),
            customer_phone = VALUES(customer_phone),
            items_count = VALUES(items_count),
            total_qty = VALUES(total_qty),
            category_summary = VALUES(category_summary),
            gross_amount = VALUES(gross_amount),
            discount_amount = VALUES(discount_amount),
            cost_total = VALUES(cost_total),
            net_amount = VALUES(net_amount),
            paid_amount = VALUES(paid_amount),
            pending_amount = VALUES(pending_amount),
            payment_mode = VALUES(payment_mode),
            status = VALUES(status),
            sale_type = VALUES(sale_type)'
    );
    $upsertBill->execute([
        $billId,
        (string) $b['billNo'],
        $shopId,
        (string) ($b['shopName'] ?? 'Barakah Main Store'),
        (string) ($b['date'] ?? date('Y-m-d')),
        (string) ($b['time'] ?? date('h:i A')),
        (string) ($b['customerCode'] ?? 'F1'),
        (string) ($b['customerName'] ?? 'CASH'),
        $b['customerPhone'] ?? null,
        (string) ($b['cashier'] ?? $auth['username']),
        (int) ($b['itemsCount'] ?? count($cleanItems)),
        from_milli($totalQtyHeader),
        $catSummaryClean,
        $grossAmount,
        $discountAmount,
        $costTotal,
        $netAmount,
        $paidAmount,
        $pendingAmount,
        (string) ($b['paymentMode'] ?? 'CASH'),
        (string) ($b['status'] ?? 'Completed'),
        $saleTypeClean,
        -(int) time(),
    ]);

    $pdo->prepare('DELETE FROM bill_items WHERE bill_id = ?')->execute([$billId]);
    $insertItem = $pdo->prepare(
        'INSERT INTO bill_items (bill_id, product_id, code, name, qty, rate, cost, total) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    );
    foreach ($cleanItems as $it) {
        $insertItem->execute([
            $billId,
            (string) ($it['productId'] ?? ''),
            (string) ($it['code'] ?? ''),
            (string) ($it['name'] ?? ''),
            (float) ($it['qty'] ?? 0),
            (float) ($it['rate'] ?? 0),
            (float) ($it['cost'] ?? 0),
            (float) ($it['total'] ?? 0),
        ]);
    }
    $sortedDeductItems = $cleanItems;
    usort($sortedDeductItems, static fn(array $a, array $b): int => strcmp(resolve_bill_item_master_id($a), resolve_bill_item_master_id($b)));
    foreach ($sortedDeductItems as $it) {
        apply_bill_item_stock_deduction($pdo, $it, $shopId, -1, $billId, (string) ($auth['username'] ?? 'POS'));
    }

    unset($b['approvedEditCount'], $b['editApprovedAt'], $b['editApprovedBy'], $b['approvalHistory']);
    if ($isNewBill) {
        $b['isEdited'] = false;
        $b['editCount'] = 0;
        $b['editHistory'] = [];
        unset($b['lastEditedAt'], $b['lastEditedBy']);
    } else {
        if (isset($oldMeta['approvedEditCount'])) {
            $b['approvedEditCount'] = $oldMeta['approvedEditCount'];
        }
        if (isset($oldMeta['editApprovedAt'])) {
            $b['editApprovedAt'] = $oldMeta['editApprovedAt'];
        }
        if (isset($oldMeta['editApprovedBy'])) {
            $b['editApprovedBy'] = $oldMeta['editApprovedBy'];
        }
        if (is_array($oldMeta['approvalHistory'] ?? null)) {
            $b['approvalHistory'] = $oldMeta['approvalHistory'];
        }
        $b['isEdited'] = !empty($revDecision['isEdited']);
        $b['editCount'] = (int) ($revDecision['editCount'] ?? 0);
        $b['editHistory'] = is_array($revDecision['editHistory'] ?? null) ? $revDecision['editHistory'] : [];
        if (!empty($revDecision['lastEditedAt'])) {
            $b['lastEditedAt'] = $revDecision['lastEditedAt'];
        }
        if (!empty($revDecision['lastEditedBy'])) {
            $b['lastEditedBy'] = $revDecision['lastEditedBy'];
        }
    }
    save_bill_metadata($pdo, $b);

    $newPending = $pendingAmount;
    $newNet = $netAmount;
    $oldCustCode = $existingRow ? strtoupper(trim((string) ($existingRow['customer_code'] ?? ''))) : '';
    $oldPending = $existingRow ? (float) $existingRow['pending_amount'] : 0.0;
    $oldNet = $existingRow ? (float) $existingRow['net_amount'] : 0.0;
    $customerSwapped = !$isNewBill && $oldCustCode !== '' && $oldCustCode !== $custCode;

    if ($customerSwapped && $oldCustCode !== 'F1') {
        $pdo->prepare(
            'UPDATE customers
             SET balance = GREATEST(0, balance - ?),
                 total_orders = GREATEST(0, total_orders - 1),
                 total_spent = GREATEST(0, total_spent - ?)
             WHERE code = ?
             LIMIT 1'
        )->execute([$oldPending, $oldNet, $oldCustCode]);
    }

    if ($custCode !== '' && $custCode !== 'F1') {
        $pendingDelta = $customerSwapped ? $newPending : round($newPending - $oldPending, 2);
        $spentDelta = $customerSwapped ? $newNet : round($newNet - $oldNet, 2);
        $orderInc = ($isNewBill || $customerSwapped) ? 1 : 0;

        $earnRate = (float) ($erpState['loyaltyEarnPer100'] ?? 1);
        $ptsEarned = ($isNewBill && (string) ($b['paymentMode'] ?? '') !== 'CREDIT' && $earnRate > 0 && $newNet > 0)
            ? (int) floor(($newNet / 100.0) * $earnRate)
            : 0;
        $ptsRedeemedDelta = $pointsDeltaUsed;

        if (!$custExists) {
            $canAddCust = (($auth['level'] ?? '') === 'Administrator')
                || !empty(get_user_permissions($pdo, (string) ($auth['username'] ?? ''), (string) ($auth['level'] ?? 'User'))['addCustomer']);
            if (!$canAddCust) {
                throw new ForbiddenException('Permission denied: Add Customer permission is required to register a new customer.');
            }
            $insCust = $pdo->prepare(
                'INSERT INTO customers (code, name, phone1, balance, previous_purchase, points, customer_type, credit_limit, total_orders, total_spent)
                 VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
                 ON DUPLICATE KEY UPDATE
                     balance = GREATEST(0, balance + VALUES(balance)),
                     total_orders = total_orders + VALUES(total_orders),
                     total_spent = GREATEST(0, total_spent + VALUES(total_spent)),
                     points = GREATEST(0, points - ? + ?),
                     previous_purchase = VALUES(previous_purchase)'
            );
            $insCust->execute([
                $custCode,
                (string) ($b['customerName'] ?? $custCode),
                (string) ($b['customerPhone'] ?? ''),
                max(0.0, $newPending),
                (string) ($b['date'] ?? date('Y-m-d')),
                max(0.0, (float) $ptsEarned - max(0.0, $ptsRedeemedDelta)),
                $saleTypeClean,
                $orderInc,
                max(0.0, $newNet),
                $ptsRedeemedDelta,
                (float) $ptsEarned,
            ]);
        } elseif ($orderInc > 0 || abs($pendingDelta) > 0.001 || abs($spentDelta) > 0.001 || $ptsEarned > 0 || abs($ptsRedeemedDelta) > 0.001) {
            $updCust = $pdo->prepare(
                'UPDATE customers
                 SET balance = GREATEST(0, balance + ?),
                     total_orders = total_orders + ?,
                     total_spent = GREATEST(0, total_spent + ?),
                     points = GREATEST(0, points - ? + ?),
                     previous_purchase = ?
                 WHERE code = ?
                 LIMIT 1'
            );
            $updCust->execute([
                $pendingDelta,
                $orderInc,
                $spentDelta,
                $ptsRedeemedDelta,
                (float) $ptsEarned,
                (string) ($b['date'] ?? date('Y-m-d')),
                $custCode,
            ]);
        }
    }

    $newStoreRev = $bumpRevision ? bump_store_revision($pdo) : get_store_revision($pdo);

    return [
        'storeRevision' => $newStoreRev,
        'unchangedRetry' => false,
        'editCount' => (int) ($b['editCount'] ?? 0),
    ];
}

/**
 * Atomic POS bill transaction wrapper with consistent operation mutex, bounded deadlock
 * retry (preserving original operationId & request fingerprint after verified rollback),
 * and authoritative receipt reconciliation for unknown commit outcomes.
 */
function pos_bill_transaction(PDO $pdo, array $auth, array $rawBillInput, ?callable $onCheckpoint = null): array
{
    $reqShopId = isset($rawBillInput['shopId']) ? trim((string) $rawBillInput['shopId']) : '';
    if (($auth['level'] ?? '') !== 'Administrator' && $reqShopId !== '' && $reqShopId !== (string) ($auth['shopId'] ?? '')) {
        throw new ForbiddenException('Cannot create or modify a bill for another shop.');
    }
    $resolvedShopId = (($auth['level'] ?? '') === 'Administrator' && $reqShopId !== '')
        ? $reqShopId
        : (string) ($auth['shopId'] ?? '');

    ensure_bill_metadata_table($pdo);
    ensure_relational_stock_tables($pdo);
    ensure_sync_operation_receipts_table($pdo);

    $operationId = extract_operation_id($rawBillInput);
    $opStoreKey = resolve_authenticated_store_scope($auth);
    $fpBody = $rawBillInput;
    unset($fpBody['operationId'], $fpBody['opId'], $fpBody['ownerUsername'], $fpBody['ownerLevel'], $fpBody['ownerShopId']);
    $fingerprint = compute_request_fingerprint('pos_bill', $fpBody);

    $opMutex = $operationId !== '' ? acquire_operation_mutex($pdo, "pos_bill:{$opStoreKey}:{$operationId}") : '';
    $commitPending = false;
    $txResult = null;
    try {
        try {
            run_with_deadlock_retry($pdo, static function (int $attempt) use (
                $pdo,
                $auth,
                $rawBillInput,
                $operationId,
                $opStoreKey,
                $fingerprint,
                $resolvedShopId,
                $onCheckpoint,
                &$commitPending,
                &$txResult
            ): void {
                $b = $rawBillInput;
                $pdo->beginTransaction();
                if ($operationId !== '') {
                    $replayed = check_sync_operation_receipt($pdo, $opStoreKey, $operationId, 'pos_bill', $fingerprint);
                    if ($replayed !== null) {
                        $curRev = get_store_revision($pdo);
                        $pdo->commit();
                        $canViewCosts = can_view_financial_costs_for_auth($pdo, $auth);
                        $replayData = is_array($replayed['result'] ?? null)
                            ? redact_financial_costs_recursive($replayed['result'], $canViewCosts)
                            : ['billNo' => (string) ($b['billNo'] ?? ''), 'shopId' => $resolvedShopId];
                        $replayData['idempotent'] = true;
                        $replayData['storeRevision'] = (int) ($replayData['storeRevision'] ?? $curRev);
                        $txResult = $replayData;
                        return;
                    }
                }

                $billWriteRes = upsert_pos_bill_record($pdo, $b, $auth, true);
                $responsePayload = [
                    'billNo' => (string) $b['billNo'],
                    'shopId' => $resolvedShopId,
                    'storeRevision' => (int) ($billWriteRes['storeRevision'] ?? 1),
                    'unchangedRetry' => !empty($billWriteRes['unchangedRetry']),
                    'editCount' => (int) ($billWriteRes['editCount'] ?? 0),
                ];
                if ($operationId !== '') {
                    record_sync_operation_receipt($pdo, $opStoreKey, $operationId, 'pos_bill', $fingerprint, (string) $b['id'], $responsePayload);
                }
                if ($onCheckpoint !== null) {
                    $onCheckpoint('before_commit', $attempt);
                }
                $commitPending = true;
                $pdo->commit();
                if ($onCheckpoint !== null) {
                    $onCheckpoint('after_commit', $attempt);
                }
                $commitPending = false;
                $txResult = $responsePayload;
            }, 4, $commitPending);
        } catch (PDOException $e) {
            if ($operationId !== '' && ($commitPending || is_unknown_commit_outcome_pdo_exception($e) || (int) ($e->errorInfo[1] ?? 0) === 1062)) {
                $lookupPdo = $pdo;
                if (is_unknown_commit_outcome_pdo_exception($e)) {
                    try {
                        $lookupPdo = get_pdo();
                    } catch (Throwable) {
                        $lookupPdo = $pdo;
                    }
                }
                $existingReceipt = read_sync_operation_receipt_readonly($lookupPdo, $opStoreKey, $operationId, 'pos_bill', $fingerprint);
                if ($existingReceipt !== null) {
                    $canViewCosts = can_view_financial_costs_for_auth($lookupPdo, $auth);
                    $replayData = is_array($existingReceipt['result'] ?? null)
                        ? redact_financial_costs_recursive($existingReceipt['result'], $canViewCosts)
                        : ['billNo' => (string) ($rawBillInput['billNo'] ?? ''), 'shopId' => $resolvedShopId];
                    $replayData['idempotent'] = true;
                    return $replayData;
                }
            }
            throw $e;
        }
    } finally {
        release_operation_mutex($pdo, $opMutex);
    }

    return is_array($txResult) ? $txResult : [
        'billNo' => (string) ($rawBillInput['billNo'] ?? ''),
        'shopId' => $resolvedShopId,
        'storeRevision' => get_store_revision($pdo),
        'unchangedRetry' => false,
        'editCount' => 0,
    ];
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
    return $map;
}

function ensure_default_users_seeded(PDO $pdo): void
{
    $cfg = load_app_config();
    if (($cfg['allow_default_user_seed'] ?? false) !== true) {
        return;
    }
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

function get_user_permissions(PDO $pdo, string $username, string $level = 'User'): array
{
    static $counterPermsUpgraded = false;
    if (!$counterPermsUpgraded) {
        $counterPermsUpgraded = true;
        try {
            $flag = $pdo->query("SELECT setting_value FROM app_settings WHERE setting_key = 'counter_perms_v2_migrated' LIMIT 1")->fetchColumn();
            if ($flag !== '1') {
                $fullMapJson = json_encode(default_permission_map(false));
                $rows = $pdo->query("SELECT up.username, up.permissions_json FROM user_permissions up INNER JOIN users u ON UPPER(u.username) = UPPER(up.username) WHERE u.level <> 'Administrator'")->fetchAll();
                $upd = $pdo->prepare('UPDATE user_permissions SET permissions_json = ? WHERE username = ?');
                foreach ($rows as $row) {
                    $dec = json_decode((string) $row['permissions_json'], true);
                    if (
                        is_array($dec) &&
                        !empty($dec['addCustomer']) &&
                        !empty($dec['salesInformation']) &&
                        empty($dec['salesReport']) &&
                        empty($dec['purchaseInformation']) &&
                        empty($dec['stockDetails'])
                    ) {
                        $upd->execute([$fullMapJson, $row['username']]);
                    }
                }
                $pdo->prepare("INSERT INTO app_settings (setting_key, setting_value) VALUES ('counter_perms_v2_migrated', '1') ON DUPLICATE KEY UPDATE setting_value = '1'")->execute();
            }
        } catch (Throwable $e) {
            error_log('Barakah counter perm upgrade skipped: ' . $e->getMessage());
        }
    }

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

function hash_session_token(string $token): string
{
    return hash('sha256', $token);
}

function base64url_encode_bytes(string $raw): string
{
    return rtrim(strtr(base64_encode($raw), '+/', '-_'), '=');
}

function canonicalize_grant_value(mixed $value): mixed
{
    if (!is_array($value)) {
        return $value;
    }
    $isAssoc = array_keys($value) !== range(0, count($value) - 1);
    if ($isAssoc) {
        ksort($value, SORT_STRING);
    }
    $out = [];
    foreach ($value as $k => $v) {
        $out[$k] = canonicalize_grant_value($v);
    }
    return $out;
}

/**
 * Converts OpenSSL ASN.1 DER ECDSA P-256 signature to 64-byte IEEE P1363 (r || s)
 * expected by WebCrypto SubtleCrypto verify().
 */
function der_ecdsa_p256_to_p1363(string $der): ?string
{
    $len = strlen($der);
    if ($len < 8 || ord($der[0]) !== 0x30) {
        return null;
    }
    $offset = 1;
    $seqLen = ord($der[$offset++]);
    if (($seqLen & 0x80) !== 0) {
        $lenBytes = $seqLen & 0x7f;
        $offset += $lenBytes;
    }
    if ($offset >= $len || ord($der[$offset++]) !== 0x02) {
        return null;
    }
    $rLen = ord($der[$offset++]);
    if ($offset + $rLen > $len) {
        return null;
    }
    $r = substr($der, $offset, $rLen);
    $offset += $rLen;
    if ($offset >= $len || ord($der[$offset++]) !== 0x02) {
        return null;
    }
    $sLen = ord($der[$offset++]);
    if ($offset + $sLen > $len) {
        return null;
    }
    $s = substr($der, $offset, $sLen);
    $pad32 = static function (string $coord): string {
        $coord = ltrim($coord, "\x00");
        if (strlen($coord) > 32) {
            $coord = substr($coord, -32);
        }
        return str_pad($coord, 32, "\x00", STR_PAD_LEFT);
    };
    return $pad32($r) . $pad32($s);
}

/**
 * Ensures persistent server-side offline authorization grant signing keys in app_settings.
 * Private keys stay strictly on the backend; only the ECDSA public JWK is ever shared.
 */
function get_offline_grant_signing_material(PDO $pdo): array
{
    $existing = load_app_setting_json($pdo, 'offline_grant_signing');
    if (
        !empty($existing['hmacKeyHex']) &&
        is_string($existing['hmacKeyHex']) &&
        !empty($existing['ecPrivatePem']) &&
        is_string($existing['ecPrivatePem']) &&
        !empty($existing['ecPublicJwk']) &&
        is_array($existing['ecPublicJwk'])
    ) {
        return $existing;
    }

    $generateMaterial = static function () use ($pdo): array {
        $cfgMap = lock_app_setting_json_for_update($pdo, 'offline_grant_signing');
        $dirty = false;
        if (empty($cfgMap['hmacKeyHex']) || !is_string($cfgMap['hmacKeyHex'])) {
            $cfgMap['hmacKeyHex'] = bin2hex(random_bytes(32));
            $dirty = true;
        }
        if (
            (empty($cfgMap['ecPrivatePem']) || empty($cfgMap['ecPublicJwk'])) &&
            function_exists('openssl_pkey_new') &&
            defined('OPENSSL_KEYTYPE_EC')
        ) {
            try {
                $winOpenSslCnf = dirname(PHP_BINARY) . '/extras/ssl/openssl.cnf';
                $pkey = @openssl_pkey_new([
                    'curve_name' => 'prime256v1',
                    'private_key_type' => OPENSSL_KEYTYPE_EC,
                ]);
                if ($pkey === false && is_file($winOpenSslCnf)) {
                    $pkey = @openssl_pkey_new([
                        'curve_name' => 'prime256v1',
                        'private_key_type' => OPENSSL_KEYTYPE_EC,
                        'config' => $winOpenSslCnf,
                    ]);
                }
                if ($pkey !== false) {
                    $privPem = '';
                    $details = @openssl_pkey_get_details($pkey);
                    $exported = @openssl_pkey_export($pkey, $privPem);
                    if (!$exported && is_file($winOpenSslCnf)) {
                        $exported = @openssl_pkey_export($pkey, $privPem, null, ['config' => $winOpenSslCnf]);
                    }
                    if ($exported && is_array($details['ec'] ?? null)) {
                        $x = str_pad((string) ($details['ec']['x'] ?? ''), 32, "\x00", STR_PAD_LEFT);
                        $y = str_pad((string) ($details['ec']['y'] ?? ''), 32, "\x00", STR_PAD_LEFT);
                        if (strlen($x) === 32 && strlen($y) === 32) {
                            $cfgMap['ecPrivatePem'] = $privPem;
                            $cfgMap['ecPublicJwk'] = [
                                'kty' => 'EC',
                                'crv' => 'P-256',
                                'x' => base64url_encode_bytes($x),
                                'y' => base64url_encode_bytes($y),
                                'ext' => true,
                                'key_ops' => ['verify'],
                            ];
                            $dirty = true;
                        }
                    }
                }
            } catch (Throwable) {
                // Fail closed in build_signed_offline_grant_payload() when ECDSA key generation fails.
            }
        }
        if ($dirty) {
            save_app_setting_json($pdo, 'offline_grant_signing', $cfgMap);
        }
        return $cfgMap;
    };

    if ($pdo->inTransaction()) {
        return $generateMaterial();
    }

    return run_with_deadlock_retry($pdo, static function () use ($pdo, $generateMaterial): array {
        $pdo->beginTransaction();
        try {
            $result = $generateMaterial();
            $pdo->commit();
            return $result;
        } catch (Throwable $e) {
            if ($pdo->inTransaction()) {
                $pdo->rollBack();
            }
            throw $e;
        }
    });
}

/**
 * Builds a bounded, scoped offline authorization grant signed with OpenSSL ECDSA P-256.
 * Fails closed (offlineGrantAvailable => false) if OpenSSL ECDSA signing is unavailable.
 */
function build_signed_offline_grant_payload(
    PDO $pdo,
    string $username,
    string $role,
    string $shopId,
    array $perms,
    bool $canViewCosts
): array {
    if (!function_exists('openssl_sign') || !defined('OPENSSL_ALGO_SHA256')) {
        return [
            'offlineGrantAvailable' => false,
            'offlineGrantError' => 'OPENSSL_ECDSA_UNAVAILABLE',
        ];
    }

    $signing = get_offline_grant_signing_material($pdo);
    if (
        empty($signing['ecPrivatePem']) ||
        !is_string($signing['ecPrivatePem']) ||
        empty($signing['ecPublicJwk']) ||
        !is_array($signing['ecPublicJwk'])
    ) {
        return [
            'offlineGrantAvailable' => false,
            'offlineGrantError' => 'OPENSSL_ECDSA_UNAVAILABLE',
        ];
    }

    $cfg = load_app_config();
    $defaultTtlHours = ($role === 'Administrator') ? 24 : 72;
    $maxTtlHours = ($role === 'Administrator') ? 24 : 72;
    $configuredHours = (int) ($cfg['offline_grant_ttl_hours'] ?? $defaultTtlHours);
    $ttlHours = max(1, min($maxTtlHours, $configuredHours));

    $issuedAtTs = time();
    $expiresAtTs = $issuedAtTs + ($ttlHours * 3600);
    $normalizedPerms = array_merge(default_permission_map(false), $perms);
    $grant = [
        'v' => 2,
        'grantId' => bin2hex(random_bytes(16)),
        'username' => strtoupper(trim($username)),
        'role' => $role,
        'shopId' => $role === 'Administrator' ? ($shopId !== '' ? $shopId : 'shop-1') : ($shopId !== '' ? $shopId : 'shop-1'),
        'permissions' => $normalizedPerms,
        'canViewFinancialCosts' => $canViewCosts,
        'issuedAt' => gmdate('c', $issuedAtTs),
        'expiresAt' => gmdate('c', $expiresAtTs),
    ];

    $canonicalJson = json_encode(canonicalize_grant_value($grant), JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    if (!is_string($canonicalJson) || $canonicalJson === '') {
        return [
            'offlineGrantAvailable' => false,
            'offlineGrantError' => 'OPENSSL_ECDSA_UNAVAILABLE',
        ];
    }

    $derSig = '';
    if (!@openssl_sign($canonicalJson, $derSig, (string) $signing['ecPrivatePem'], OPENSSL_ALGO_SHA256)) {
        return [
            'offlineGrantAvailable' => false,
            'offlineGrantError' => 'OPENSSL_ECDSA_UNAVAILABLE',
        ];
    }
    $p1363 = der_ecdsa_p256_to_p1363($derSig);
    if ($p1363 === null || strlen($p1363) !== 64) {
        return [
            'offlineGrantAvailable' => false,
            'offlineGrantError' => 'OPENSSL_ECDSA_UNAVAILABLE',
        ];
    }

    $hmac = hash_hmac('sha256', $canonicalJson, (string) ($signing['hmacKeyHex'] ?? ''));

    return [
        'offlineGrantAvailable' => true,
        'offlineGrant' => $grant,
        'offlineGrantCanonical' => $canonicalJson,
        'offlineGrantHmac' => $hmac,
        'offlineGrantSig' => base64url_encode_bytes($p1363),
        'offlineGrantPubKeyJwk' => $signing['ecPublicJwk'],
    ];
}

function require_permission(PDO $pdo, array $auth, string ...$permKeys): void
{
    $level = (string) ($auth['level'] ?? 'User');
    $username = (string) ($auth['username'] ?? '');
    if ($level === 'Administrator' || strtoupper($username) === 'ADMIN') {
        return;
    }
    $perms = get_user_permissions($pdo, $username, $level);
    foreach ($permKeys as $k) {
        if (!empty($perms[$k])) {
            return;
        }
    }
    json_error('Permission denied for this operation.', 403);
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

    $tokenHash = hash_session_token($token);
    $stmt = $pdo->prepare(
        'SELECT s.username, s.level, u.shop_id, u.is_active
         FROM user_sessions s
         JOIN users u ON UPPER(u.username) = UPPER(s.username)
         WHERE s.token = ? AND s.expires_at > NOW()
         LIMIT 1'
    );
    $stmt->execute([$tokenHash]);
    $row = $stmt->fetch();

    if (!$row || (int) $row['is_active'] !== 1) {
        json_error('Session expired or invalid', 401);
    }

    if ($adminOnly && $row['level'] !== 'Administrator') {
        json_error('Administrator permission required', 403);
    }

    $assignedShopId = trim((string) ($row['shop_id'] ?? ''));
    if ($row['level'] !== 'Administrator' && $assignedShopId === '') {
        json_error('Account has no assigned branch scope. Contact HQ Admin.', 403);
    }

    return [
        'token' => $token,
        'username' => $row['username'],
        'level' => $row['level'],
        'shopId' => $assignedShopId !== '' ? $assignedShopId : 'shop-1',
    ];
}

function resolve_authenticated_store_scope(array $auth): string
{
    if (($auth['level'] ?? '') === 'Administrator') {
        return '__hq__';
    }
    $sid = trim((string) ($auth['shopId'] ?? ''));
    return $sid !== '' ? $sid : 'shop-1';
}

function ensure_all_runtime_tables(PDO $pdo): void
{
    if ($pdo->inTransaction()) {
        return;
    }
    ensure_relational_stock_tables($pdo);
    ensure_shop_transfer_meta_table($pdo);
    ensure_bill_metadata_table($pdo);
    ensure_sync_operation_receipts_table($pdo);
    ensure_tax_slab_classification_column($pdo);
    ensure_financial_reconciliation_schema($pdo);
    ensure_cr01_stock_workflow_schema($pdo);
    // Seed initial singleton app_settings rows outside transactions so FOR UPDATE always locks an existing row under READ COMMITTED.
    try {
        $pdo->prepare("INSERT IGNORE INTO app_settings (setting_key, setting_value) VALUES ('store_revision', '1')")->execute();
        $pdo->prepare("INSERT IGNORE INTO app_settings (setting_key, setting_value) VALUES ('erp_state', '{}')")->execute();
        $pdo->prepare("INSERT IGNORE INTO app_settings (setting_key, setting_value) VALUES ('staff_pin_hashes', '{}')")->execute();
        $pdo->prepare("INSERT IGNORE INTO app_settings (setting_key, setting_value) VALUES ('staff_biometrics', '{}')")->execute();
        $pdo->prepare("INSERT IGNORE INTO app_settings (setting_key, setting_value) VALUES ('staff_pin_rate_limits', '{}')")->execute();
        $pdo->prepare("INSERT IGNORE INTO app_settings (setting_key, setting_value) VALUES ('login_rate_limits', '{}')")->execute();
        $pdo->prepare("INSERT IGNORE INTO app_settings (setting_key, setting_value) VALUES ('offline_grant_signing', '{}')")->execute();
        $pdo->prepare("INSERT IGNORE INTO app_settings (setting_key, setting_value) VALUES ('shop_biometrics', '{}')")->execute();
    } catch (PDOException) {
        // Initial pre-schema bootstrap creates app_settings right after connecting.
    }
    ensure_legacy_gst_slab_mappings($pdo);
}

function ensure_cr01_stock_workflow_schema(PDO $pdo): void
{
    static $checked = false;
    if ($checked || $pdo->inTransaction()) {
        return;
    }
    try {
        $purCols = [];
        foreach ($pdo->query('SHOW COLUMNS FROM purchases')->fetchAll() as $colRow) {
            $purCols[(string) ($colRow['Field'] ?? '')] = $colRow;
        }
        $costType = strtolower((string) ($purCols['cost_per_unit']['Type'] ?? ''));
        if ($costType !== '' && !str_contains($costType, '16,6')) {
            $pdo->exec('ALTER TABLE purchases MODIFY COLUMN cost_per_unit DECIMAL(16,6) NOT NULL DEFAULT 0.000000');
        }
        $purAddMap = [
            'selected_unit' => 'ADD COLUMN selected_unit VARCHAR(40) NULL AFTER pack_type',
            'selected_unit_cost' => 'ADD COLUMN selected_unit_cost DECIMAL(16,6) NULL AFTER cost_per_unit',
            'subtotal_amount' => 'ADD COLUMN subtotal_amount DECIMAL(12,2) NULL AFTER selected_unit_cost',
            'tax_amount' => 'ADD COLUMN tax_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00 AFTER subtotal_amount',
            'other_charges' => 'ADD COLUMN other_charges DECIMAL(12,2) NOT NULL DEFAULT 0.00 AFTER tax_amount',
            'payment_mode' => "ADD COLUMN payment_mode VARCHAR(32) NOT NULL DEFAULT 'CASH' AFTER paid_amount",
            'payment_status' => "ADD COLUMN payment_status VARCHAR(24) NOT NULL DEFAULT 'PAID' AFTER payment_mode",
            'lot_no' => 'ADD COLUMN lot_no VARCHAR(64) NULL AFTER target_location',
            'notes' => 'ADD COLUMN notes VARCHAR(255) NULL AFTER lot_no',
            'created_by' => 'ADD COLUMN created_by VARCHAR(64) NULL AFTER notes',
            'source_screen' => 'ADD COLUMN source_screen VARCHAR(32) NULL AFTER created_by',
            'operation_id' => 'ADD COLUMN operation_id VARCHAR(64) NULL AFTER source_screen',
        ];
        foreach ($purAddMap as $col => $ddl) {
            if (!isset($purCols[$col])) {
                $pdo->exec("ALTER TABLE purchases {$ddl}");
            }
        }
        foreach ([
            'ix_purchases_target_date' => '(target_location, date)',
            'ix_purchases_product_date' => '(product_id, date)',
            'ix_purchases_op' => '(operation_id)',
        ] as $idxName => $idxCols) {
            if (!$pdo->query("SHOW INDEX FROM purchases WHERE Key_name = '{$idxName}'")->fetch()) {
                $pdo->exec("ALTER TABLE purchases ADD INDEX {$idxName} {$idxCols}");
            }
        }

        $vpCols = [];
        foreach ($pdo->query('SHOW COLUMNS FROM vendor_payments')->fetchAll() as $colRow) {
            $vpCols[(string) ($colRow['Field'] ?? '')] = $colRow;
        }
        $vpAddMap = [
            'purchase_id' => 'ADD COLUMN purchase_id VARCHAR(64) NULL AFTER vendor_name',
            'payment_phase' => 'ADD COLUMN payment_phase VARCHAR(16) NULL AFTER method',
            'created_by' => 'ADD COLUMN created_by VARCHAR(64) NULL AFTER note',
            'operation_id' => 'ADD COLUMN operation_id VARCHAR(64) NULL AFTER created_by',
        ];
        foreach ($vpAddMap as $col => $ddl) {
            if (!isset($vpCols[$col])) {
                $pdo->exec("ALTER TABLE vendor_payments {$ddl}");
            }
        }
        foreach ([
            'ix_vpay_purchase' => '(purchase_id)',
            'ix_vpay_op' => '(operation_id)',
        ] as $idxName => $idxCols) {
            if (!$pdo->query("SHOW INDEX FROM vendor_payments WHERE Key_name = '{$idxName}'")->fetch()) {
                $pdo->exec("ALTER TABLE vendor_payments ADD INDEX {$idxName} {$idxCols}");
            }
        }

        $smCols = [];
        foreach ($pdo->query('SHOW COLUMNS FROM stock_movements')->fetchAll() as $colRow) {
            $smCols[(string) ($colRow['Field'] ?? '')] = $colRow;
        }
        if (!isset($smCols['lot_no'])) {
            $pdo->exec('ALTER TABLE stock_movements ADD COLUMN lot_no VARCHAR(64) NULL AFTER reference_id');
        }
        if (!isset($smCols['movement_date'])) {
            $pdo->exec('ALTER TABLE stock_movements ADD COLUMN movement_date VARCHAR(32) NULL AFTER note');
        }
        if (!$pdo->query("SHOW INDEX FROM stock_movements WHERE Key_name = 'ix_sm_prod_date'")->fetch()) {
            $pdo->exec('ALTER TABLE stock_movements ADD INDEX ix_sm_prod_date (product_id, movement_date)');
        }
        $checked = true;
    } catch (PDOException) {
        // Initial pre-schema bootstrap applies database/schema.sql directly.
    }
}

function fetch_all_products_hydrated(PDO $pdo): array
{
    $products = array_map(static function (array $r): array {
        $meta = decode_product_meta($r['extra_rates_json'] ?? null);
        $decodedShopStocks = json_decode((string) ($r['shop_stocks_json'] ?? '{}'), true);
        if (!is_array($decodedShopStocks)) {
            $decodedShopStocks = [];
        }
        $p = [
            'id' => $r['id'],
            'code' => $r['code'],
            'name' => $r['name'],
            'tamilName' => $r['tamil_name'],
            'category' => $r['category'],
            'unit' => $r['unit'],
            'boxSize' => (float) $r['box_size'],
            'purchasePrice' => (float) $r['purchase_price'],
            'mrp' => (float) $r['mrp'],
            'rate' => (float) $r['rate'],
            'wholesaleRate' => (float) $r['wholesale_rate'],
            'branchRate' => (float) $r['branch_rate'],
            'extraRates' => $meta['extraRates'],
            'variants' => $meta['variants'],
            'shopRates' => json_object_or_empty($meta['shopRates'] ?? null),
            'hsnCode' => $meta['hsnCode'] ?? '',
            'currentStock' => (float) $r['current_stock'],
            'lowStockThreshold' => (float) $r['low_stock_threshold'],
            'centralStock' => (float) $r['central_stock'],
            'shopStocks' => json_object_or_empty($decodedShopStocks),
            'barcode' => $r['barcode'],
            'lastSoldDaysAgo' => (int) $r['last_sold_days_ago'],
        ];
        if (!empty($meta['baseUnitId'])) {
            $p['baseUnitId'] = $meta['baseUnitId'];
        }
        if (!empty($meta['defaultVendorId'])) {
            $p['defaultVendorId'] = $meta['defaultVendorId'];
        }
        if (!empty($meta['defaultVendorName'])) {
            $p['defaultVendorName'] = $meta['defaultVendorName'];
        }
        if (!empty($r['tax_slab_id'])) {
            $p['taxSlabId'] = $r['tax_slab_id'];
        }
        return $p;
    }, $pdo->query('SELECT * FROM products')->fetchAll());

    return $products;
}

function fetch_all_purchases_hydrated(PDO $pdo): array
{
    return array_map(static function (array $r): array {
        $row = [
            'id' => $r['id'],
            'invoiceNo' => $r['invoice_no'],
            'date' => $r['date'],
            'vendorId' => $r['vendor_id'],
            'vendorName' => $r['vendor_name'],
            'productId' => $r['product_id'],
            'productName' => $r['product_name'],
            'packType' => $r['pack_type'],
            'packCount' => (float) $r['pack_count'],
            'unitsPerPack' => (float) $r['units_per_pack'],
            'totalUnitsAdded' => (float) $r['total_units_added'],
            'costPerUnit' => (float) $r['cost_per_unit'],
            'totalAmount' => (float) $r['total_amount'],
            'paidAmount' => (float) $r['paid_amount'],
            'targetLocation' => $r['target_location'],
        ];
        foreach ([
            'selected_unit' => 'selectedUnit',
            'payment_mode' => 'paymentMode',
            'payment_status' => 'paymentStatus',
            'lot_no' => 'lotNo',
            'notes' => 'notes',
            'created_by' => 'createdBy',
            'source_screen' => 'sourceScreen',
            'operation_id' => 'operationId',
        ] as $col => $key) {
            if (isset($r[$col]) && $r[$col] !== null && $r[$col] !== '') {
                $row[$key] = (string) $r[$col];
            }
        }
        foreach ([
            'selected_unit_cost' => 'selectedUnitCost',
            'subtotal_amount' => 'subtotalAmount',
            'tax_amount' => 'taxAmount',
            'other_charges' => 'otherCharges',
        ] as $col => $key) {
            if (isset($r[$col]) && $r[$col] !== null && $r[$col] !== '') {
                $row[$key] = (float) $r[$col];
            }
        }
        return $row;
    }, $pdo->query('SELECT * FROM purchases ORDER BY date DESC')->fetchAll());
}

function fetch_all_vendor_payments_hydrated(PDO $pdo): array
{
    return array_map(static function (array $r): array {
        $row = [
            'id' => $r['id'],
            'date' => $r['date'],
            'vendorId' => $r['vendor_id'],
            'vendorName' => $r['vendor_name'],
            'amount' => (float) $r['amount'],
            'method' => $r['method'],
            'balanceAfter' => (float) $r['balance_after'],
            'note' => $r['note'],
        ];
        if (!empty($r['purchase_id'])) {
            $row['purchaseId'] = (string) $r['purchase_id'];
        }
        if (!empty($r['payment_phase'])) {
            $row['paymentPhase'] = (string) $r['payment_phase'];
        }
        if (!empty($r['created_by'])) {
            $row['createdBy'] = (string) $r['created_by'];
        }
        if (!empty($r['operation_id'])) {
            $row['operationId'] = (string) $r['operation_id'];
        }
        return $row;
    }, $pdo->query('SELECT * FROM vendor_payments ORDER BY date DESC')->fetchAll());
}

function fetch_all_stock_movements_hydrated(PDO $pdo, array $auth): array
{
    if (!$pdo->inTransaction()) {
        ensure_relational_stock_tables($pdo);
    }
    $isAdmin = (($auth['level'] ?? '') === 'Administrator');
    $branchShopId = (string) ($auth['shopId'] ?? '');
    $rows = $pdo->query('SELECT * FROM stock_movements ORDER BY created_at DESC LIMIT 2000')->fetchAll();
    $out = [];
    foreach ($rows as $r) {
        $fromLoc = (string) ($r['from_location'] ?? '');
        $toLoc = (string) ($r['to_location'] ?? '');
        if (!$isAdmin && $fromLoc !== $branchShopId && $toLoc !== $branchShopId) {
            continue;
        }
        $row = [
            'id' => (string) $r['id'],
            'movementType' => (string) $r['movement_type'],
            'productId' => (string) $r['product_id'],
            'fromLocation' => $fromLoc,
            'toLocation' => $toLoc,
            'qty' => (float) $r['qty'],
            'referenceId' => isset($r['reference_id']) && $r['reference_id'] !== null ? (string) $r['reference_id'] : null,
            'actor' => (string) ($r['actor'] ?? 'SYSTEM'),
            'note' => (string) ($r['note'] ?? ''),
            'createdAt' => (string) ($r['created_at'] ?? ''),
        ];
        if (!empty($r['lot_no'])) {
            $row['lotNo'] = (string) $r['lot_no'];
        }
        if (!empty($r['movement_date'])) {
            $row['movementDate'] = (string) $r['movement_date'];
        } else {
            $row['movementDate'] = substr((string) ($r['created_at'] ?? ''), 0, 10);
        }
        $out[] = $row;
    }
    return $out;
}

function load_erp_state_for_update(PDO $pdo): array
{
    return lock_app_setting_json_for_update($pdo, 'erp_state');
}

function save_erp_state_in_tx(PDO $pdo, array $erpState): void
{
    save_app_setting_json($pdo, 'erp_state', $erpState);
}

function record_erp_purchase_stock_batch(PDO $pdo, array $params): void
{
    $lotNo = trim((string) ($params['lotNo'] ?? ''));
    $productId = trim((string) ($params['productId'] ?? ''));
    if ($lotNo === '' || $productId === '') {
        return;
    }
    $locationId = ((string) ($params['targetLocation'] ?? 'Central')) === 'HQ'
        ? 'Central'
        : ((string) ($params['targetLocation'] ?? 'Central'));
    $qty = from_milli(max(0, to_milli((float) ($params['qty'] ?? 0))));
    if ($qty <= 0) {
        return;
    }
    $erpState = load_erp_state_for_update($pdo);
    $batches = is_array($erpState['stockBatches'] ?? null) ? $erpState['stockBatches'] : [];
    $foundIdx = null;
    foreach ($batches as $i => $b) {
        if (!is_array($b)) continue;
        if (
            (string) ($b['productId'] ?? '') === $productId
            && (string) ($b['locationId'] ?? '') === $locationId
            && strcasecmp((string) ($b['batchNo'] ?? ''), $lotNo) === 0
            && (string) ($b['status'] ?? 'Active') !== 'Written Off'
        ) {
            $foundIdx = $i;
            break;
        }
    }
    if ($foundIdx !== null) {
        $prevQtyMilli = to_milli((float) ($batches[$foundIdx]['qty'] ?? 0));
        $addMilli = to_milli($qty);
        $mergedMilli = $prevQtyMilli + $addMilli;
        $prevCost = (float) ($batches[$foundIdx]['unitCost'] ?? 0);
        $newCost = (float) ($params['unitCost'] ?? $prevCost);
        $batches[$foundIdx]['qty'] = from_milli($mergedMilli);
        if ($mergedMilli > 0 && ($prevCost > 0 || $newCost > 0)) {
            $batches[$foundIdx]['unitCost'] = round(
                ((($prevQtyMilli / 1000.0) * $prevCost) + (($addMilli / 1000.0) * $newCost)) / ($mergedMilli / 1000.0),
                6
            );
        }
        if (!empty($params['invoiceNo'])) {
            $batches[$foundIdx]['sourceGrnNo'] = (string) $params['invoiceNo'];
        }
    } else {
        $batches[] = [
            'id' => 'batch-' . bin2hex(random_bytes(6)),
            'batchNo' => $lotNo,
            'productId' => $productId,
            'productName' => (string) ($params['productName'] ?? ''),
            'locationId' => $locationId,
            'binCode' => $locationId === 'Central' ? 'HQ-RCV' : ($locationId . '-RCV'),
            'qty' => $qty,
            'unit' => (string) ($params['unit'] ?? 'Nos'),
            'unitCost' => round((float) ($params['unitCost'] ?? 0), 6),
            'sourceGrnNo' => (string) ($params['invoiceNo'] ?? ''),
            'status' => 'Active',
        ];
    }
    $erpState['stockBatches'] = $batches;
    save_erp_state_in_tx($pdo, $erpState);
}

/**
 * Deterministically transfers tracked stock batches between locations when real batch records exist.
 * Never fabricates synthetic lots for unattributed legacy stock.
 */
function transfer_erp_stock_batches(
    PDO $pdo,
    string $productId,
    string $fromLoc,
    string $toLoc,
    float $qtyBase,
    ?string $lotNo = null,
    ?string $fallbackFromLoc = null
): void {
    $moveMilli = max(0, to_milli($qtyBase));
    if ($productId === '' || $moveMilli <= 0 || $fromLoc === $toLoc) {
        return;
    }
    $srcLoc = ($fromLoc === 'HQ Warehouse' || $fromLoc === 'HQ') ? 'Central' : $fromLoc;
    $dstLoc = ($toLoc === 'HQ Warehouse' || $toLoc === 'HQ') ? 'Central' : $toLoc;
    $fbLoc = ($fallbackFromLoc !== null && $fallbackFromLoc !== '')
        ? (($fallbackFromLoc === 'HQ Warehouse' || $fallbackFromLoc === 'HQ') ? 'Central' : $fallbackFromLoc)
        : null;
    $erpState = load_erp_state_for_update($pdo);
    $batches = is_array($erpState['stockBatches'] ?? null) ? $erpState['stockBatches'] : [];
    if (empty($batches)) {
        return;
    }
    $cleanLot = $lotNo !== null ? trim($lotNo) : '';

    $findEligible = static function (string $locToCheck) use ($batches, $productId, $cleanLot): array {
        $list = [];
        foreach ($batches as $i => $b) {
            if (!is_array($b)) continue;
            if ((string) ($b['productId'] ?? '') !== $productId) continue;
            if ((string) ($b['locationId'] ?? '') !== $locToCheck) continue;
            if ((string) ($b['status'] ?? 'Active') === 'Written Off') continue;
            if (to_milli((float) ($b['qty'] ?? 0)) <= 0) continue;
            if ($cleanLot !== '' && strcasecmp((string) ($b['batchNo'] ?? ''), $cleanLot) !== 0) continue;
            $list[] = $i;
        }
        return $list;
    };

    $eligibleIndices = $findEligible($srcLoc);
    if (empty($eligibleIndices) && $fbLoc !== null && $fbLoc !== $srcLoc) {
        $eligibleIndices = $findEligible($fbLoc);
    }
    if ($cleanLot !== '' && empty($eligibleIndices)) {
        throw new InvalidArgumentException(sprintf('Selected Lot/Batch "%s" has no available stock at %s.', $cleanLot, $srcLoc));
    }
    if ($cleanLot !== '') {
        $lotAvailMilli = 0;
        foreach ($eligibleIndices as $idx) {
            $lotAvailMilli += to_milli((float) ($batches[$idx]['qty'] ?? 0));
        }
        if ($moveMilli > $lotAvailMilli) {
            throw new InvalidArgumentException(
                sprintf('Requested transfer %.3f exceeds available stock (%.3f) in Lot/Batch "%s".', from_milli($moveMilli), from_milli($lotAvailMilli), $cleanLot)
            );
        }
    }
    if (empty($eligibleIndices)) {
        return;
    }

    // Deterministic order: earliest batchNo first (FIFO)
    usort($eligibleIndices, static function (int $a, int $b) use ($batches): int {
        return strcmp((string) ($batches[$a]['batchNo'] ?? ''), (string) ($batches[$b]['batchNo'] ?? ''));
    });

    $remainingMilli = $moveMilli;
    $changed = false;
    foreach ($eligibleIndices as $idx) {
        if ($remainingMilli <= 0) break;
        $availMilli = to_milli((float) ($batches[$idx]['qty'] ?? 0));
        $takeMilli = min($availMilli, $remainingMilli);
        if ($takeMilli <= 0) continue;
        $batches[$idx]['qty'] = from_milli($availMilli - $takeMilli);
        $remainingMilli -= $takeMilli;
        $changed = true;

        $bNo = trim((string) ($batches[$idx]['batchNo'] ?? ''));
        $srcUnitCost = (float) ($batches[$idx]['unitCost'] ?? 0);
        $dstIdx = null;
        foreach ($batches as $j => $db) {
            if (!is_array($db)) continue;
            if (
                (string) ($db['productId'] ?? '') === $productId
                && (string) ($db['locationId'] ?? '') === $dstLoc
                && strcasecmp((string) ($db['batchNo'] ?? ''), $bNo) === 0
                && (string) ($db['status'] ?? 'Active') !== 'Written Off'
            ) {
                $dstIdx = $j;
                break;
            }
        }
        if ($dstIdx !== null) {
            $prevDstMilli = to_milli((float) ($batches[$dstIdx]['qty'] ?? 0));
            $prevDstCost = (float) ($batches[$dstIdx]['unitCost'] ?? 0);
            $mergedMilli = $prevDstMilli + $takeMilli;
            $batches[$dstIdx]['qty'] = from_milli($mergedMilli);
            if ($mergedMilli > 0 && ($prevDstCost > 0 || $srcUnitCost > 0)) {
                $batches[$dstIdx]['unitCost'] = round(
                    ((($prevDstMilli / 1000.0) * $prevDstCost) + (($takeMilli / 1000.0) * $srcUnitCost)) / ($mergedMilli / 1000.0),
                    6
                );
            }
        } else {
            $batches[] = [
                'id' => 'batch-' . bin2hex(random_bytes(6)),
                'batchNo' => $bNo,
                'productId' => $productId,
                'productName' => (string) ($batches[$idx]['productName'] ?? ''),
                'locationId' => $dstLoc,
                'binCode' => $dstLoc === 'Central'
                    ? 'HQ-RET'
                    : (str_starts_with($dstLoc, 'IN_TRANSIT:') ? 'IN-TRANSIT' : ($dstLoc . '-RCV')),
                'qty' => from_milli($takeMilli),
                'unit' => (string) ($batches[$idx]['unit'] ?? 'Nos'),
                'unitCost' => round($srcUnitCost, 6),
                'sourceGrnNo' => (string) ($batches[$idx]['sourceGrnNo'] ?? ''),
                'status' => 'Active',
                ...(!empty($batches[$idx]['mfgDate']) ? ['mfgDate' => $batches[$idx]['mfgDate']] : []),
                ...(!empty($batches[$idx]['expiryDate']) ? ['expiryDate' => $batches[$idx]['expiryDate']] : []),
            ];
        }
    }

    if ($changed) {
        $erpState['stockBatches'] = $batches;
        save_erp_state_in_tx($pdo, $erpState);
    }
}

function ensure_financial_reconciliation_schema(PDO $pdo): void
{
    static $checked = false;
    if ($checked || $pdo->inTransaction()) {
        return;
    }
    try {
        $denomShop = $pdo->query("SHOW COLUMNS FROM denomination_logs LIKE 'shop_id'")->fetch();
        if (!$denomShop) {
            $pdo->exec('ALTER TABLE denomination_logs ADD COLUMN shop_id VARCHAR(64) NULL AFTER date, ADD INDEX ix_denomination_shop_date (shop_id, date)');
        }
        $cpayShop = $pdo->query("SHOW COLUMNS FROM customer_payments LIKE 'shop_id'")->fetch();
        if (!$cpayShop) {
            $pdo->exec('ALTER TABLE customer_payments ADD COLUMN shop_id VARCHAR(64) NULL AFTER bill_no, ADD INDEX ix_cpay_shop_date (shop_id, date)');
        }
        $cpayPhase = $pdo->query("SHOW COLUMNS FROM customer_payments LIKE 'receipt_phase'")->fetch();
        if (!$cpayPhase) {
            $pdo->exec('ALTER TABLE customer_payments ADD COLUMN receipt_phase VARCHAR(16) NULL AFTER note');
        }
        $cpayActor = $pdo->query("SHOW COLUMNS FROM customer_payments LIKE 'received_by'")->fetch();
        if (!$cpayActor) {
            $pdo->exec('ALTER TABLE customer_payments ADD COLUMN received_by VARCHAR(64) NULL AFTER receipt_phase');
        }
        $cpayOp = $pdo->query("SHOW COLUMNS FROM customer_payments LIKE 'operation_id'")->fetch();
        if (!$cpayOp) {
            $pdo->exec('ALTER TABLE customer_payments ADD COLUMN operation_id VARCHAR(64) NULL AFTER received_by');
        }
        $cpayBillIdx = $pdo->query("SHOW INDEX FROM customer_payments WHERE Key_name = 'idx_cpay_bill_no'")->fetch();
        if (!$cpayBillIdx) {
            $pdo->exec('ALTER TABLE customer_payments ADD INDEX idx_cpay_bill_no (bill_no)');
        }
        $checked = true;
    } catch (PDOException) {
        // Initial schema creation applies database/schema.sql directly.
    }
}

function ensure_tax_slab_classification_column(PDO $pdo): void
{
    static $checked = false;
    if ($checked || $pdo->inTransaction()) {
        return;
    }
    try {
        $col = $pdo->query("SHOW COLUMNS FROM tax_slabs LIKE 'tax_classification'")->fetch();
        if (!$col) {
            $pdo->exec("ALTER TABLE tax_slabs ADD COLUMN tax_classification VARCHAR(24) NOT NULL DEFAULT 'UNCLASSIFIED' AFTER cess");
            $pdo->exec(
                "UPDATE tax_slabs
                 SET tax_classification = CASE
                   WHEN (cgst + sgst + cess) > 0 THEN 'TAXABLE'
                   ELSE 'UNCLASSIFIED'
                 END
                 WHERE tax_classification IS NULL
                    OR TRIM(tax_classification) = ''
                    OR UPPER(TRIM(tax_classification)) IN ('UNCLASSIFIED', 'REQUIRES_REVIEW')"
            );
        }
        $checked = true;
    } catch (PDOException) {
        // Pre-schema bootstrap creates tax_slabs cleanly from database/schema.sql.
    }
}

/**
 * Safely migrates confirmed legacy GST slab references ('T1' -> 'TAX-5', 'T4' -> 'TAX-18')
 * across products and Sub-Master variants without touching uncertain/unassigned slabs or historical bills.
 */
function remediate_legacy_gst_slab_mappings(PDO $pdo): array
{
    if ($pdo->inTransaction()) {
        return ['updatedProducts' => 0, 'updatedVariants' => 0, 'skipped' => true];
    }
    try {
        $probe = $pdo->query(
            "SELECT 1 FROM products
             WHERE UPPER(TRIM(COALESCE(tax_slab_id, ''))) IN ('T1', 'T4')
                OR LOWER(COALESCE(extra_rates_json, '')) LIKE '%\"t1\"%'
                OR LOWER(COALESCE(extra_rates_json, '')) LIKE '%\"t4\"%'
             LIMIT 1"
        )->fetchColumn();
        if (!$probe) {
            return ['updatedProducts' => 0, 'updatedVariants' => 0];
        }

        $slabsByUpper = [];
        foreach ($pdo->query('SELECT id, name, cgst, sgst, cess, tax_classification FROM tax_slabs')->fetchAll() as $ts) {
            $tid = strtoupper(trim((string) ($ts['id'] ?? '')));
            if ($tid !== '') {
                $slabsByUpper[$tid] = $ts;
            }
        }
        $confirmedMap = resolve_confirmed_legacy_gst_slab_map($slabsByUpper);
        if (empty($confirmedMap)) {
            return ['updatedProducts' => 0, 'updatedVariants' => 0];
        }

        $pdo->beginTransaction();
        $rows = $pdo->query(
            "SELECT id, code, name, tax_slab_id, extra_rates_json FROM products
             WHERE UPPER(TRIM(COALESCE(tax_slab_id, ''))) IN ('T1', 'T4')
                OR LOWER(COALESCE(extra_rates_json, '')) LIKE '%\"t1\"%'
                OR LOWER(COALESCE(extra_rates_json, '')) LIKE '%\"t4\"%'
             FOR UPDATE"
        )->fetchAll();

        $updBothStmt = $pdo->prepare('UPDATE products SET tax_slab_id = ?, extra_rates_json = ? WHERE id = ?');
        $updParentOnlyStmt = $pdo->prepare('UPDATE products SET tax_slab_id = ? WHERE id = ?');
        $updatedProducts = 0;
        $updatedVariants = 0;

        foreach ($rows as $row) {
            $oldProdSlab = (string) ($row['tax_slab_id'] ?? '');
            $upperProd = strtoupper(trim($oldProdSlab));
            $newProdSlab = ($upperProd !== '' && isset($confirmedMap[$upperProd])) ? $confirmedMap[$upperProd] : $oldProdSlab;
            $prodSlabChanged = ($upperProd !== '' && isset($confirmedMap[$upperProd]) && trim($oldProdSlab) !== $newProdSlab);

            $rawExtra = $row['extra_rates_json'] ?? null;
            $newExtra = $rawExtra;
            $variantsChanged = 0;
            $variantChanges = [];
            if (is_string($rawExtra) && $rawExtra !== '') {
                $decoded = json_decode($rawExtra, true);
                if (is_array($decoded) && is_array($decoded['variants'] ?? null) && !empty($decoded['variants'])) {
                    $res = apply_legacy_gst_mapping_to_variants($decoded['variants'], $confirmedMap);
                    if ($res['changedCount'] > 0) {
                        $decoded['variants'] = $res['variants'];
                        $newExtra = json_encode($decoded, JSON_UNESCAPED_UNICODE);
                        $variantsChanged = $res['changedCount'];
                        $variantChanges = $res['changes'];
                    }
                }
            }

            if (!$prodSlabChanged && $variantsChanged === 0) {
                continue;
            }
            if ($variantsChanged > 0) {
                $updBothStmt->execute([$newProdSlab, $newExtra, (string) $row['id']]);
            } else {
                $updParentOnlyStmt->execute([$newProdSlab, (string) $row['id']]);
            }

            $updatedProducts++;
            $updatedVariants += $variantsChanged;
            record_admin_audit_log(
                $pdo,
                'product',
                (string) $row['id'],
                'LEGACY_GST_SLAB_MAPPED',
                'SYSTEM_MIGRATION',
                sprintf(
                    '%s (#%s): Migrated legacy GST slab %s -> %s',
                    (string) ($row['name'] ?? $row['id']),
                    (string) ($row['code'] ?? ''),
                    $prodSlabChanged ? trim($oldProdSlab) : 'Sub-Masters',
                    $prodSlabChanged ? $newProdSlab : 'confirmed slab'
                ),
                ['taxSlabId' => $oldProdSlab],
                ['taxSlabId' => $newProdSlab, 'variantUpdates' => $variantChanges]
            );
        }

        if ($updatedProducts > 0) {
            bump_store_revision($pdo);
        }
        $pdo->commit();
        return ['updatedProducts' => $updatedProducts, 'updatedVariants' => $updatedVariants];
    } catch (PDOException) {
        if ($pdo->inTransaction()) {
            $pdo->rollBack();
        }
        return ['updatedProducts' => 0, 'updatedVariants' => 0];
    } catch (Throwable $e) {
        if ($pdo->inTransaction()) {
            $pdo->rollBack();
        }
        throw $e;
    }
}

function ensure_legacy_gst_slab_mappings(PDO $pdo): void
{
    static $checked = false;
    if ($checked || $pdo->inTransaction()) {
        return;
    }
    $checked = true;
    remediate_legacy_gst_slab_mappings($pdo);
}

function ensure_sync_operation_receipts_table(PDO $pdo): void
{
    static $done = false;
    if ($done) {
        return;
    }
    if ($pdo->inTransaction()) {
        return;
    }
    $pdo->exec(
        'CREATE TABLE IF NOT EXISTS sync_operation_receipts (
            store_id VARCHAR(64) NOT NULL,
            operation_id VARCHAR(64) NOT NULL,
            operation_type VARCHAR(48) NOT NULL,
            request_fingerprint CHAR(64) NOT NULL,
            entity_id VARCHAR(96) NOT NULL,
            result_json LONGTEXT NULL,
            committed_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
            PRIMARY KEY (store_id, operation_id),
            INDEX ix_sync_receipt_entity (store_id, operation_type, entity_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4'
    );
    $done = true;
}

function acquire_operation_mutex(PDO $pdo, string $rawKey, int $timeoutSec = 10): string
{
    $clean = trim($rawKey);
    if ($clean === '') {
        return '';
    }
    $lockName = 'bb_op_' . substr(hash('sha256', $clean), 0, 48);
    $stmt = $pdo->prepare('SELECT GET_LOCK(?, ?)');
    $stmt->execute([$lockName, $timeoutSec]);
    $res = $stmt->fetchColumn();
    if ((int) $res !== 1) {
        throw new RuntimeException('Concurrent operation lock timeout; please retry.');
    }
    return $lockName;
}

function release_operation_mutex(PDO $pdo, string $lockName): void
{
    if ($lockName === '') {
        return;
    }
    try {
        $stmt = $pdo->prepare('SELECT RELEASE_LOCK(?)');
        $stmt->execute([$lockName]);
    } catch (Throwable) {
        // Best-effort unlock; connection teardown also releases advisory locks automatically.
    }
}

function read_sync_operation_receipt_readonly(
    PDO $pdo,
    string $storeId,
    string $operationId,
    string $opType,
    string $fingerprint
): ?array {
    if ($operationId === '') {
        return null;
    }
    $stmt = $pdo->prepare(
        'SELECT operation_type, request_fingerprint, entity_id, result_json, committed_at
         FROM sync_operation_receipts
         WHERE store_id = ? AND operation_id = ?
         LIMIT 1'
    );
    $stmt->execute([$storeId, $operationId]);
    $row = $stmt->fetch();
    if (!$row) {
        return null;
    }
    if ((string) $row['operation_type'] !== $opType || !hash_equals((string) $row['request_fingerprint'], $fingerprint)) {
        throw new DomainException("Operation ID '{$operationId}' was already committed with a different payload.");
    }
    $decoded = is_string($row['result_json'] ?? null) ? json_decode($row['result_json'], true) : [];
    return [
        'operationId' => $operationId,
        'operationType' => (string) $row['operation_type'],
        'entityId' => (string) $row['entity_id'],
        'committedAt' => (string) $row['committed_at'],
        'result' => is_array($decoded) ? $decoded : [],
        'replayed' => true,
    ];
}

function canonicalize_for_fingerprint(mixed $value): mixed
{
    if (!is_array($value)) {
        return $value;
    }
    $isAssoc = array_keys($value) !== range(0, count($value) - 1);
    if ($isAssoc) {
        ksort($value, SORT_STRING);
    }
    $out = [];
    foreach ($value as $k => $v) {
        if ($isAssoc && in_array((string) $k, ['operationId', 'opId', 'clientSubmittedAt', 'expectedRevision', 'syncGeneration', 'payloadHash', 'ownerUsername', 'ownerLevel', 'ownerShopId'], true)) {
            continue;
        }
        $out[$k] = canonicalize_for_fingerprint($v);
    }
    return $out;
}

function compute_request_fingerprint(string $opType, array $payload): string
{
    $normalized = canonicalize_for_fingerprint($payload);
    $encoded = json_encode(['op' => $opType, 'payload' => $normalized], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    return hash('sha256', is_string($encoded) ? $encoded : '');
}

function extract_operation_id(array $body): string
{
    $raw = trim((string) ($body['operationId'] ?? ($body['opId'] ?? '')));
    if ($raw === '') {
        return '';
    }
    return strlen($raw) > 64 ? substr($raw, 0, 64) : $raw;
}

function check_sync_operation_receipt(
    PDO $pdo,
    string $storeId,
    string $operationId,
    string $opType,
    string $fingerprint
): ?array {
    if ($operationId === '') {
        return null;
    }
    ensure_sync_operation_receipts_table($pdo);
    $stmt = $pdo->prepare(
        'SELECT operation_type, request_fingerprint, entity_id, result_json, committed_at
         FROM sync_operation_receipts
         WHERE store_id = ? AND operation_id = ?
         LIMIT 1 FOR UPDATE'
    );
    $stmt->execute([$storeId, $operationId]);
    $row = $stmt->fetch();
    if (!$row) {
        return null;
    }
    if ((string) $row['operation_type'] !== $opType || !hash_equals((string) $row['request_fingerprint'], $fingerprint)) {
        throw new DomainException("Operation ID '{$operationId}' was already committed with a different payload.");
    }
    $decoded = is_string($row['result_json'] ?? null) ? json_decode($row['result_json'], true) : [];
    return [
        'operationId' => $operationId,
        'operationType' => (string) $row['operation_type'],
        'entityId' => (string) $row['entity_id'],
        'committedAt' => (string) $row['committed_at'],
        'result' => is_array($decoded) ? $decoded : [],
        'replayed' => true,
    ];
}

function record_sync_operation_receipt(
    PDO $pdo,
    string $storeId,
    string $operationId,
    string $opType,
    string $fingerprint,
    string $entityId,
    array $result = []
): void {
    if ($operationId === '') {
        return;
    }
    ensure_sync_operation_receipts_table($pdo);
    $stmt = $pdo->prepare(
        'INSERT INTO sync_operation_receipts (store_id, operation_id, operation_type, request_fingerprint, entity_id, result_json)
         VALUES (?, ?, ?, ?, ?, ?)'
    );
    $stmt->execute([
        $storeId,
        $operationId,
        $opType,
        $fingerprint,
        strlen($entityId) > 96 ? substr($entityId, 0, 96) : $entityId,
        json_encode($result, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES),
    ]);
}

function get_store_revision(PDO $pdo, bool $forUpdate = false): int
{
    $sql = 'SELECT setting_value FROM app_settings WHERE setting_key = ? LIMIT 1' . ($forUpdate ? ' FOR UPDATE' : '');
    $stmt = $pdo->prepare($sql);
    $stmt->execute(['store_revision']);
    $raw = $stmt->fetchColumn();
    return is_numeric($raw) ? max(1, (int) $raw) : 1;
}

function bump_store_revision(PDO $pdo): int
{
    $raw = lock_app_setting_row_for_update($pdo, 'store_revision', '1');
    $current = is_numeric($raw) ? max(1, (int) $raw) : 1;
    $next = $current + 1;
    $stmt = $pdo->prepare('UPDATE app_settings SET setting_value = ? WHERE setting_key = ?');
    $stmt->execute([(string) $next, 'store_revision']);
    return $next;
}

/**
 * Atomic HQ -> Shop allocation transaction shared by production api/delta.php.
 * Supports an optional neutral checkpoint callback strictly for isolated integration rollback tests.
 */
function allocate_stock_transaction(PDO $pdo, array $auth, array $body, ?callable $onCheckpoint = null): array
{
    $productId = (string) ($body['productId'] ?? '');
    $allocList = $body['allocations'] ?? (isset($body['allocation']) && is_array($body['allocation']) ? [$body['allocation']] : []);
    if ($productId === '' || !is_array($allocList) || empty($allocList)) {
        json_error('Invalid allocation payload.', 400);
    }

    $opStoreScope = resolve_authenticated_store_scope($auth);
    $opId = extract_operation_id($body);
    $opFingerprint = $opId !== '' ? compute_request_fingerprint('allocate_stock', $body) : '';
    ensure_relational_stock_tables($pdo);
    ensure_sync_operation_receipts_table($pdo);
    $opMutex = $opId !== '' ? acquire_operation_mutex($pdo, "{$opStoreScope}::{$opId}") : '';
    $commitPending = false;
    $txOutcome = null;
    try {
        try {
            run_with_deadlock_retry($pdo, static function (int $attempt) use (
                $pdo,
                $auth,
                $productId,
                $allocList,
                $opStoreScope,
                $opId,
                $opFingerprint,
                $onCheckpoint,
                &$commitPending,
                &$txOutcome
            ): void {
                $txOutcome = null;
                $pdo->beginTransaction();
                if ($opId !== '') {
                    $existingReceipt = check_sync_operation_receipt($pdo, $opStoreScope, $opId, 'allocate_stock', $opFingerprint);
                    if ($existingReceipt !== null) {
                        $pdo->commit();
                        $txOutcome = [
                            'result' => array_merge(
                                ['action' => 'allocate_stock', 'idempotent' => true, 'operationId' => $opId, 'receipt' => $existingReceipt],
                                $existingReceipt['result']
                            ),
                        ];
                        return;
                    }
                }
                $shopsById = [];
                foreach ($pdo->query('SELECT id, status FROM shops')->fetchAll() as $sr) {
                    $shopsById[(string) $sr['id']] = (string) ($sr['status'] ?? 'Active');
                }
                // Canonical lock hierarchy Tier 1: erp_state BEFORE products
                $erpStateForAlloc = load_erp_state_for_update($pdo);
                $selProd = $pdo->prepare('SELECT central_stock, shop_stocks_json, unit, extra_rates_json FROM products WHERE id = ? FOR UPDATE');
                $selProd->execute([$productId]);
                $prodRow = $selProd->fetch();
                if (!$prodRow) {
                    $pdo->rollBack();
                    $txOutcome = ['error' => ['status' => 404, 'message' => 'Product not found.']];
                    return;
                }

                $allocMeta = decode_product_meta($prodRow['extra_rates_json'] ?? null);
                $allocBaseUnit = (string) ($prodRow['unit'] ?? 'Nos');
                $allocBaseUnitId = !empty($allocMeta['baseUnitId']) ? (string) $allocMeta['baseUnitId'] : null;
                $allocBaseUnits = is_array($erpStateForAlloc['baseUnits'] ?? null) ? $erpStateForAlloc['baseUnits'] : [];
                $allocBaseInfo = resolve_uom_semantic_php($allocBaseUnit, $allocBaseUnits, $allocBaseUnitId, $allocBaseUnit);
                $isDiscreteAllocBase = (($allocBaseInfo['semanticType'] ?? 'count') === 'count');

                $centralMilli = to_milli((float) $prodRow['central_stock']);
                $selExistingAlloc = $pdo->prepare('SELECT id FROM stock_allocations WHERE id = ? LIMIT 1 FOR UPDATE');
                $pendingAllocs = [];
                $seenAllocIds = [];
                $totalAllocMilli = 0;
                foreach ($allocList as $alloc) {
                    if (!is_array($alloc)) continue;
                    $targetSid = trim((string) ($alloc['toShopId'] ?? ''));
                    validate_allocation_target_shop($shopsById, $targetSid);
                    if (array_key_exists('id', $alloc) && trim((string) $alloc['id']) === '') {
                        throw new InvalidArgumentException('Allocation reference ID cannot be empty.');
                    }
                    $allocId = trim((string) ($alloc['id'] ?? ('alloc-' . time() . '-' . random_int(100, 999))));
                    if (isset($seenAllocIds[$allocId])) {
                        continue;
                    }
                    $seenAllocIds[$allocId] = true;
                    $selExistingAlloc->execute([$allocId]);
                    if ($selExistingAlloc->fetchColumn()) {
                        continue;
                    }
                    $qMilli = parse_supported_stock_milli($alloc['qty'] ?? 0, 'Allocation quantity', false);
                    if ($isDiscreteAllocBase && ($qMilli % 1000) !== 0) {
                        throw new InvalidArgumentException(sprintf('Fractional count allocation (%.3f %s) is not allowed.', from_milli($qMilli), $allocBaseUnit));
                    }
                    $totalAllocMilli += $qMilli;
                    if ($totalAllocMilli > MAX_SCHEMA_STOCK_MILLI) {
                        throw new InvalidArgumentException('Total allocation exceeds the supported limit (max 999,999,999.999).');
                    }
                    $pendingAllocs[] = ['id' => $allocId, 'toShopId' => $targetSid, 'alloc' => $alloc, 'qMilli' => $qMilli];
                }
                if (empty($pendingAllocs)) {
                    $curRev = get_store_revision($pdo);
                    $pdo->commit();
                    $txOutcome = ['result' => ['action' => 'allocate_stock', 'idempotent' => true, 'storeRevision' => $curRev]];
                    return;
                }
                if ($totalAllocMilli > $centralMilli) {
                    throw new InvalidArgumentException(
                        sprintf('Allocation (%.3f) exceeds available HQ stock (%.3f).', from_milli($totalAllocMilli), from_milli($centralMilli))
                    );
                }

                $shopStocks = json_decode((string) ($prodRow['shop_stocks_json'] ?? '{}'), true);
                if (!is_array($shopStocks)) {
                    $shopStocks = [];
                }

                $ins = $pdo->prepare(
                    'INSERT INTO stock_allocations (id, date, from_location, to_shop_id, to_shop_name, product_id, product_name, qty, unit_label, note)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                     ON DUPLICATE KEY UPDATE qty = VALUES(qty), note = VALUES(note)'
                );
                $appliedAllocMilli = 0;
                foreach ($pendingAllocs as $item) {
                    $allocId = $item['id'];
                    $toShopId = $item['toShopId'];
                    $alloc = $item['alloc'];
                    $allocQty = from_milli($item['qMilli']);
                    $appliedAllocMilli += $item['qMilli'];

                    $selBal = $pdo->prepare('SELECT qty FROM shop_stock_balances WHERE shop_id = ? AND product_id = ? FOR UPDATE');
                    $selBal->execute([$toShopId, $productId]);
                    $balRow = $selBal->fetch();
                    $prevShop = $balRow ? (float) $balRow['qty'] : (float) ($shopStocks[$toShopId] ?? 0);
                    $nextShopMilli = to_milli($prevShop) + to_milli($allocQty);
                    if ($nextShopMilli > MAX_SCHEMA_STOCK_MILLI) {
                        throw new InvalidArgumentException(sprintf('Destination stock for %s exceeds supported limit (max 999,999,999.999).', $toShopId));
                    }
                    $nextShop = from_milli($nextShopMilli);
                    $shopStocks[$toShopId] = $nextShop;
                    sync_relational_shop_balance($pdo, $toShopId, $productId, $nextShop);

                    $ins->execute([
                        $allocId,
                        (string) ($alloc['date'] ?? date('Y-m-d')),
                        (string) ($alloc['fromLocation'] ?? 'HQ Warehouse'),
                        $toShopId,
                        (string) ($alloc['toShopName'] ?? ''),
                        $productId,
                        (string) ($alloc['productName'] ?? ''),
                        $allocQty,
                        (string) ($alloc['unitLabel'] ?? $prodRow['unit']),
                        (string) ($alloc['note'] ?? ''),
                    ]);
                    $allocLotNo = isset($alloc['lotNo']) ? trim((string) $alloc['lotNo']) : null;
                    $allocDate = trim((string) ($alloc['date'] ?? date('Y-m-d')));
                    transfer_erp_stock_batches($pdo, $productId, 'Central', $toShopId, $allocQty, $allocLotNo);
                    record_stock_movement($pdo, 'ALLOCATE', $productId, 'HQ', $toShopId, $allocQty, $allocId, (string) $auth['username'], (string) ($alloc['note'] ?? 'HQ Allocation'), $allocLotNo, $allocDate);
                    if ($onCheckpoint !== null) {
                        $onCheckpoint('after_first_item', $attempt);
                    }
                }

                $nextCentral = from_milli(max(0, $centralMilli - $appliedAllocMilli));
                $nextAllShop = sum_shop_stocks($shopStocks);
                $pdo->prepare('UPDATE products SET central_stock = ?, current_stock = ?, shop_stocks_json = ? WHERE id = ?')
                    ->execute([$nextCentral, $nextAllShop, json_encode($shopStocks, JSON_UNESCAPED_UNICODE), $productId]);

                $rev = bump_store_revision($pdo);
                $receiptResult = ['productId' => $productId, 'centralStock' => $nextCentral, 'currentStock' => $nextAllShop, 'storeRevision' => $rev];
                if ($opId !== '') {
                    record_sync_operation_receipt($pdo, $opStoreScope, $opId, 'allocate_stock', $opFingerprint, $productId, $receiptResult);
                }
                if ($onCheckpoint !== null) {
                    $onCheckpoint('before_commit', $attempt);
                }
                $commitPending = true;
                $pdo->commit();
                if ($onCheckpoint !== null) {
                    $onCheckpoint('after_commit', $attempt);
                }
                $commitPending = false;
                $txOutcome = ['result' => array_merge(['action' => 'allocate_stock', 'operationId' => $opId ?: null], $receiptResult)];
            }, 4, $commitPending);
        } catch (PDOException $e) {
            if ($pdo->inTransaction()) $pdo->rollBack();
            if ($opId !== '' && ($commitPending || is_unknown_commit_outcome_pdo_exception($e) || (int) ($e->errorInfo[1] ?? 0) === 1062)) {
                $lookupPdo = $pdo;
                if (is_unknown_commit_outcome_pdo_exception($e)) {
                    try {
                        $lookupPdo = get_pdo();
                    } catch (Throwable) {
                        $lookupPdo = $pdo;
                    }
                }
                $wonReceipt = read_sync_operation_receipt_readonly($lookupPdo, $opStoreScope, $opId, 'allocate_stock', $opFingerprint);
                if ($wonReceipt !== null) {
                    release_operation_mutex($pdo, $opMutex);
                    $opMutex = '';
                    return array_merge(
                        ['action' => 'allocate_stock', 'idempotent' => true, 'operationId' => $opId, 'receipt' => $wonReceipt],
                        $wonReceipt['result']
                    );
                }
            }
            throw $e;
        }
        if (isset($txOutcome['error'])) {
            release_operation_mutex($pdo, $opMutex);
            $opMutex = '';
            json_error((string) $txOutcome['error']['message'], (int) $txOutcome['error']['status']);
        }
    } catch (DomainException $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        release_operation_mutex($pdo, $opMutex);
        $opMutex = '';
        json_error($e->getMessage(), 409);
    } catch (InvalidArgumentException $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        release_operation_mutex($pdo, $opMutex);
        $opMutex = '';
        json_error($e->getMessage(), 422);
    } catch (PDOException $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        release_operation_mutex($pdo, $opMutex);
        $opMutex = '';
        error_log('Barakah allocate stock PDO error: ' . $e->getMessage());
        json_error('Failed to allocate stock.', 500);
    } catch (Throwable $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        release_operation_mutex($pdo, $opMutex);
        $opMutex = '';
        error_log('Barakah allocate stock error: ' . $e->getMessage());
        json_error('Failed to allocate stock.', 500);
    } finally {
        release_operation_mutex($pdo, $opMutex);
    }

    return is_array($txOutcome['result'] ?? null)
        ? $txOutcome['result']
        : ['action' => 'allocate_stock', 'operationId' => $opId ?: null, 'storeRevision' => get_store_revision($pdo)];
}

/**
 * Authoritative RBAC check for whether an authenticated session may receive financial/cost prices,
 * purchase inward ledgers, vendor AP balances, and batch unit costs in API read responses.
 */
function can_view_financial_costs_for_auth(PDO $pdo, array $auth): bool
{
    if (($auth['level'] ?? '') === 'Administrator') {
        return true;
    }
    $perms = get_user_permissions($pdo, (string) ($auth['username'] ?? ''), (string) ($auth['level'] ?? 'User'));
    return !empty($perms['accountsReports']) || !empty($perms['purchaseReport']) || !empty($perms['purchaseInformation']);
}

/**
 * Recursive cost & AP ledger redaction for receipt lookup and idempotent replay payloads (CR01-REP-01-R1).
 */
function redact_financial_costs_recursive(array $data, bool $canViewCosts): array
{
    if ($canViewCosts) {
        return $data;
    }
    static $alwaysCostKeys = [
        'purchasePrice' => true,
        'extraBarcodes' => true,
        'unitCost' => true,
        'costPerUnit' => true,
        'selectedUnitCost' => true,
        'costTotal' => true,
        'cost' => true,
        'persistedCost' => true,
        'sourceGrnNo' => true,
        'totalPurchased' => true,
        'totalPaid' => true,
        'balanceDue' => true,
        'vendorBalance' => true,
        'vendorPayment' => true,
        'purchases' => true,
        'purchaseReturns' => true,
        'vendorPayments' => true,
        'purchaseOrders' => true,
        'journalEntries' => true,
        'ledgers' => true,
        'vouchers' => true,
        'costCenters' => true,
    ];
    static $purchaseNumericKeys = [
        'subtotalAmount' => true,
        'taxAmount' => true,
        'otherCharges' => true,
        'totalAmount' => true,
        'paidAmount' => true,
    ];

    $walk = static function ($node, bool $insidePurchaseNode = false) use (&$walk, $alwaysCostKeys, $purchaseNumericKeys) {
        if (!is_array($node)) {
            return $node;
        }
        $out = [];
        foreach ($node as $k => $v) {
            $ks = (string) $k;
            if (isset($alwaysCostKeys[$ks])) {
                continue;
            }
            if ($insidePurchaseNode && isset($purchaseNumericKeys[$ks])) {
                continue;
            }
            $nextInsidePur = $insidePurchaseNode || in_array($ks, ['purchase', 'purchaseOrder', 'grn', 'receipt'], true);
            $out[$k] = is_array($v) ? $walk($v, $nextInsidePur) : $v;
        }
        return $out;
    };

    /** @var array $redacted */
    $redacted = $walk($data, false);
    return $redacted;
}

/**
 * Authorize receipt lookup by authenticated role, permission, and branch/target ownership (CR01-REP-01-R1).
 */
function authorize_operation_receipt_access(PDO $pdo, array $auth, string $opType, array $resultPayload, string $rowStoreId = ''): void
{
    if (($auth['level'] ?? '') === 'Administrator') {
        return;
    }
    $userShop = (string) ($auth['shopId'] ?? '');
    $adminOnlyOps = [
        'allocate_stock',
        'upsert_product',
        'bulk_upsert_products',
        'delete_product',
        'upsert_shop_rates',
        'save_erp_state',
        'save_company_profile',
        'stock_adjust',
        'collect_udhar',
        'approve_bill_edit',
        'upsert_shop',
        'delete_staff',
        'upsert_shift',
        'staff_advance',
    ];
    if (in_array($opType, $adminOnlyOps, true)) {
        json_error('Forbidden: Administrator authorization required for this operation receipt.', 403);
    }
    if (in_array($opType, ['purchase_inward', 'create_purchase_order', 'confirm_grn'], true)) {
        require_permission($pdo, $auth, 'purchaseInformation');
        $targetLoc = (string) (
            $resultPayload['purchase']['targetLocation']
            ?? $resultPayload['purchaseOrder']['targetLocation']
            ?? $resultPayload['grn']['targetLocation']
            ?? $resultPayload['targetLocation']
            ?? ($rowStoreId !== '' && $rowStoreId !== '__hq__' ? $rowStoreId : 'Central')
        );
        if ($targetLoc === '' || strcasecmp($targetLoc, 'Central') === 0 || $targetLoc !== $userShop) {
            json_error('Forbidden: cannot inspect operation receipts outside your assigned branch.', 403);
        }
        return;
    }
    if ($opType === 'pos_bill') {
        require_permission($pdo, $auth, 'salesInformation');
        $billShop = (string) ($resultPayload['shopId'] ?? ($rowStoreId !== '' && $rowStoreId !== '__hq__' ? $rowStoreId : ''));
        if ($billShop !== '' && $billShop !== $userShop) {
            json_error('Forbidden: cannot inspect another branch receipt.', 403);
        }
        return;
    }
    if ($opType === 'shop_transfer') {
        require_permission($pdo, $auth, 'stockUpdate', 'salesInformation');
        $fromShop = (string) ($resultPayload['fromShopId'] ?? '');
        $toShop = (string) ($resultPayload['toShopId'] ?? '');
        if ($userShop === '' || (($fromShop !== '' || $toShop !== '') ? ($fromShop !== $userShop && $toShop !== $userShop) : ($rowStoreId !== '' && $rowStoreId !== $userShop))) {
            json_error('Forbidden: cannot inspect transfer receipts for unrelated shops.', 403);
        }
        return;
    }
    if ($opType === 'return_to_hq') {
        require_permission($pdo, $auth, 'stockUpdate');
        $retShop = (string) ($resultPayload['shopId'] ?? ($rowStoreId !== '' && $rowStoreId !== '__hq__' ? $rowStoreId : ''));
        if ($retShop === '' || $retShop !== $userShop) {
            json_error('Forbidden: cannot inspect another branch return receipt.', 403);
        }
        return;
    }
    if ($opType === 'purchase_return') {
        require_permission($pdo, $auth, 'purchaseReturnInformation');
        $retShop = (string) ($resultPayload['shopId'] ?? ($rowStoreId !== '' && $rowStoreId !== '__hq__' ? $rowStoreId : ''));
        if ($retShop === '' || $retShop !== $userShop) {
            json_error('Forbidden: cannot inspect another branch purchase return receipt.', 403);
        }
        return;
    }
    if ($opType === 'convert_stock') {
        require_permission($pdo, $auth, 'stockConvertor');
        $convShop = (string) ($resultPayload['shopId'] ?? ($rowStoreId !== '' && $rowStoreId !== '__hq__' ? $rowStoreId : ''));
        if ($convShop === '' || $convShop !== $userShop) {
            json_error('Forbidden: cannot inspect another branch conversion receipt.', 403);
        }
        return;
    }
    if ($opType === 'cancel_return_bill') {
        require_permission($pdo, $auth, 'salesReturnInformation');
        if ($rowStoreId !== $userShop) {
            json_error('Forbidden: cannot inspect another branch sales return receipt.', 403);
        }
        return;
    }
    if ($opType === 'record_pos_event') {
        $evType = (string) ($resultPayload['recorded'] ?? '');
        if ($evType === 'sales_return') {
            require_permission($pdo, $auth, 'salesReturnInformation');
        } elseif ($evType === 'customer_receipt') {
            require_permission($pdo, $auth, 'receiptInformation');
        } elseif ($evType === 'expense') {
            require_permission($pdo, $auth, 'voucherInformation', 'salesInformation');
        } elseif ($evType === 'denomination') {
            require_permission($pdo, $auth, 'salesInformation', 'voucherInformation', 'accountsReports');
        } else {
            json_error('Forbidden: unauthorized POS event receipt.', 403);
        }
        if ($rowStoreId !== $userShop) {
            json_error('Forbidden: cannot inspect another branch POS event receipt.', 403);
        }
        return;
    }
    if ($opType === 'vendor_payment') {
        require_permission($pdo, $auth, 'paymentInformation');
        if ($rowStoreId !== $userShop) {
            json_error('Forbidden: cannot inspect another branch payment receipt.', 403);
        }
        return;
    }
    if ($opType === 'upsert_vendor') {
        require_permission($pdo, $auth, 'addSupplier');
        return;
    }
    json_error('Forbidden: operation receipt access denied.', 403);
}

/**
 * Server-side cost & ledger redaction for restricted users across store, sync, and live poll endpoints.
 */
function redact_store_financial_costs(array $payload, bool $canViewCosts): array
{
    if ($canViewCosts) {
        return $payload;
    }
    if (isset($payload['products']) && is_array($payload['products'])) {
        foreach ($payload['products'] as &$prod) {
            if (!is_array($prod)) continue;
            unset($prod['purchasePrice'], $prod['extraBarcodes']);
        }
        unset($prod);
    }
    if (isset($payload['bills']) && is_array($payload['bills'])) {
        foreach ($payload['bills'] as &$bill) {
            if (!is_array($bill)) continue;
            unset($bill['costTotal']);
            if (isset($bill['items']) && is_array($bill['items'])) {
                foreach ($bill['items'] as &$it) {
                    if (is_array($it)) {
                        unset($it['cost']);
                    }
                }
                unset($it);
            }
        }
        unset($bill);
    }
    if (isset($payload['vendors']) && is_array($payload['vendors'])) {
        foreach ($payload['vendors'] as &$ven) {
            if (!is_array($ven)) continue;
            unset($ven['totalPurchased'], $ven['totalPaid'], $ven['balanceDue']);
        }
        unset($ven);
    }
    if (isset($payload['stockBatches']) && is_array($payload['stockBatches'])) {
        foreach ($payload['stockBatches'] as &$sb) {
            if (!is_array($sb)) continue;
            unset($sb['unitCost'], $sb['sourceGrnNo']);
        }
        unset($sb);
    }
    if (isset($payload['shopTransfers']) && is_array($payload['shopTransfers'])) {
        foreach ($payload['shopTransfers'] as &$tr) {
            if (!is_array($tr)) continue;
            unset($tr['totalValue'], $tr['paidAmount'], $tr['creditStatus'], $tr['settlementMode'], $tr['settlementNote'], $tr['settledAt']);
            if (isset($tr['items']) && is_array($tr['items'])) {
                foreach ($tr['items'] as &$tIt) {
                    if (is_array($tIt)) {
                        unset($tIt['unitRate'], $tIt['lineValue']);
                    }
                }
                unset($tIt);
            }
        }
        unset($tr);
    }
    $payload['purchases'] = [];
    $payload['purchaseReturns'] = [];
    $payload['vendorPayments'] = [];
    $payload['purchaseOrders'] = [];
    $payload['journalEntries'] = [];
    $payload['ledgers'] = [];
    $payload['vouchers'] = [];
    $payload['costCenters'] = [];
    return $payload;
}

/**
 * Enforces strict branch isolation, role-based field scoping, and financial redaction on snapshot/catalog payloads.
 */
function scope_store_payload_for_auth(PDO $pdo, array $auth, array $payload): array
{
    $canViewFinancialCosts = can_view_financial_costs_for_auth($pdo, $auth);
    $payload = redact_store_financial_costs($payload, $canViewFinancialCosts);
    if (($auth['level'] ?? '') === 'Administrator') {
        return $payload;
    }

    $branchShopId = (string) ($auth['shopId'] ?? '');
    $perms = get_user_permissions($pdo, (string) ($auth['username'] ?? ''), (string) ($auth['level'] ?? 'User'));

    $canCustomer = !empty($perms['salesInformation'])
        || !empty($perms['salesReturnInformation'])
        || !empty($perms['addCustomer'])
        || !empty($perms['receiptInformation'])
        || !empty($perms['customerReport'])
        || !empty($perms['redemption']);
    $canVendor = !empty($perms['addSupplier'])
        || !empty($perms['purchaseInformation'])
        || !empty($perms['purchaseReturnInformation'])
        || !empty($perms['supplierReport'])
        || !empty($perms['paymentInformation'])
        || !empty($perms['purchaseReport']);
    $canStaff = !empty($perms['salesInformation']) || !empty($perms['stockUpdate']) || !empty($perms['redemption']);
    $canAccounting = !empty($perms['accountsReports']) || !empty($perms['voucherInformation']) || !empty($perms['addLedger']);
    $canConversions = !empty($perms['stockConvertor']) || !empty($perms['stockDetails']);

    if (isset($payload['shops']) && is_array($payload['shops'])) {
        $scopedShops = [];
        foreach ($payload['shops'] as $s) {
            if (!is_array($s)) continue;
            $sid = (string) ($s['id'] ?? '');
            if ($sid === $branchShopId) {
                $scopedShops[] = $s;
            } elseif (strcasecmp((string) ($s['status'] ?? 'Active'), 'Active') === 0) {
                $scopedShops[] = [
                    'id' => $sid,
                    'code' => (string) ($s['code'] ?? ''),
                    'name' => (string) ($s['name'] ?? ''),
                    'location' => (string) ($s['location'] ?? ''),
                    'phone' => '',
                    'gstin' => '',
                    'cashierUsername' => '',
                    'status' => (string) ($s['status'] ?? 'Active'),
                    'createdAt' => (string) ($s['createdAt'] ?? ''),
                ];
            }
        }
        $payload['shops'] = $scopedShops;
    }

    if (isset($payload['products']) && is_array($payload['products'])) {
        foreach ($payload['products'] as &$p) {
            if (!is_array($p)) continue;
            $shopStocks = is_array($p['shopStocks'] ?? null) ? $p['shopStocks'] : [];
            $ownStock = (float) ($shopStocks[$branchShopId] ?? 0.0);
            $p['currentStock'] = $ownStock;
            $p['shopStocks'] = [$branchShopId => $ownStock];
            if (isset($p['shopRates']) && is_array($p['shopRates'])) {
                $p['shopRates'] = isset($p['shopRates'][$branchShopId]) && is_array($p['shopRates'][$branchShopId])
                    ? [$branchShopId => $p['shopRates'][$branchShopId]]
                    : new stdClass();
            }
            if (isset($p['variants']) && is_array($p['variants'])) {
                foreach ($p['variants'] as &$v) {
                    if (is_array($v) && isset($v['shopRates']) && is_array($v['shopRates'])) {
                        $v['shopRates'] = isset($v['shopRates'][$branchShopId]) && is_array($v['shopRates'][$branchShopId])
                            ? [$branchShopId => $v['shopRates'][$branchShopId]]
                            : new stdClass();
                    }
                }
                unset($v);
            }
            if (!$canVendor) {
                unset($p['defaultVendorId'], $p['defaultVendorName']);
            }
        }
        unset($p);
    }

    $canBills = !empty($perms['salesInformation'])
        || !empty($perms['salesReport'])
        || !empty($perms['salesReturnInformation'])
        || !empty($perms['receiptInformation'])
        || !empty($perms['accountsReports']);
    $canSalesReturns = !empty($perms['salesReturnInformation']) || !empty($perms['salesReturnReport']);
    $canCashOps = !empty($perms['salesInformation']) || !empty($perms['voucherInformation']) || !empty($perms['accountsReports']);
    $canStockScope = !empty($perms['stockUpdate']) || !empty($perms['stockDetails']) || !empty($perms['salesInformation']);

    $shopPermMap = [
        'bills' => $canBills,
        'salesReturns' => $canSalesReturns,
        'expenses' => $canCashOps,
        'customerPayments' => $canCustomer,
        'denominationLogs' => $canCashOps,
        'attendanceLogs' => $canStaff,
    ];
    foreach ($shopPermMap as $shopKey => $isPermitted) {
        if (isset($payload[$shopKey]) && is_array($payload[$shopKey])) {
            $payload[$shopKey] = $isPermitted
                ? array_values(array_filter(
                    $payload[$shopKey],
                    static fn($r) => is_array($r) && (string) ($r['shopId'] ?? '') === $branchShopId
                ))
                : [];
        }
    }

    if (isset($payload['allocations']) && is_array($payload['allocations'])) {
        $payload['allocations'] = $canStockScope
            ? array_values(array_filter(
                $payload['allocations'],
                static fn($a) => is_array($a) && ((string) ($a['toShopId'] ?? '') === $branchShopId || (string) ($a['fromLocation'] ?? '') === $branchShopId)
            ))
            : [];
    }
    if (isset($payload['shopTransfers']) && is_array($payload['shopTransfers'])) {
        $payload['shopTransfers'] = $canStockScope
            ? array_values(array_filter(
                $payload['shopTransfers'],
                static fn($t) => is_array($t) && ((string) ($t['fromShopId'] ?? '') === $branchShopId || (string) ($t['toShopId'] ?? '') === $branchShopId)
            ))
            : [];
    }
    if (isset($payload['stockBatches']) && is_array($payload['stockBatches'])) {
        $payload['stockBatches'] = $canStockScope
            ? array_values(array_filter(
                $payload['stockBatches'],
                static fn($b) => is_array($b) && (string) ($b['locationId'] ?? '') === $branchShopId
            ))
            : [];
    }
    if (isset($payload['purchases']) && is_array($payload['purchases'])) {
        $payload['purchases'] = array_values(array_filter(
            $payload['purchases'],
            static fn($p) => is_array($p) && (string) ($p['targetLocation'] ?? '') === $branchShopId
        ));
    }
    if (isset($payload['purchaseOrders']) && is_array($payload['purchaseOrders'])) {
        $payload['purchaseOrders'] = array_values(array_filter(
            $payload['purchaseOrders'],
            static fn($po) => is_array($po) && (string) ($po['targetLocation'] ?? '') === $branchShopId
        ));
    }
    if (isset($payload['staff']) && is_array($payload['staff'])) {
        if (!$canStaff) {
            $payload['staff'] = [];
        } else {
            $payload['staff'] = array_values(array_map(
                static function (array $st): array {
                    $st['basePay'] = 0.0;
                    $st['payType'] = '';
                    $st['joinedDate'] = '';
                    $st['phone'] = '';
                    unset($st['biometricTemplateHash']);
                    return $st;
                },
                array_filter(
                    $payload['staff'],
                    static fn($st) => is_array($st) && (string) ($st['shopId'] ?? '') === $branchShopId
                )
            ));
        }
    }

    if (!$canCustomer && isset($payload['customers'])) {
        $payload['customers'] = [];
    }
    if (!$canVendor && isset($payload['vendors'])) {
        $payload['vendors'] = [];
    }
    if (!$canAccounting) {
        foreach (['journalEntries', 'ledgers', 'vouchers', 'costCenters', 'ledgerGroups'] as $acctKey) {
            if (isset($payload[$acctKey])) {
                $payload[$acctKey] = [];
            }
        }
    }
    if (isset($payload['stockConversions']) && is_array($payload['stockConversions'])) {
        $payload['stockConversions'] = $canConversions
            ? array_values(array_filter(
                $payload['stockConversions'],
                static fn($c) => is_array($c) && (string) ($c['shopId'] ?? '') === $branchShopId
            ))
            : [];
    }

    $payload['staffAdvances'] = [];
    $payload['purchaseReturns'] = [];
    foreach (['ewmBins', 'warehouseTasks', 'salesOrders'] as $hqOnlyKey) {
        if (isset($payload[$hqOnlyKey])) {
            $payload[$hqOnlyKey] = [];
        }
    }
    if (isset($payload['ownerWhatsapp']) && empty($perms['accountsReports'])) {
        $payload['ownerWhatsapp'] = '';
    }

    return $payload;
}

/**
 * Atomic CR-01 purchase_inward transaction shared by production api/delta.php and CI fault-injection router.
 */
function purchase_inward_transaction(PDO $pdo, array $auth, array $body, ?callable $onCheckpoint = null): array
{
    $prod = $body['product'] ?? null;
    $vendor = $body['vendor'] ?? null;
    $pur = $body['purchase'] ?? null;
    $createProduct = !empty($body['createProduct']);
    if (!is_array($pur)) {
        json_error('Invalid purchase inward payload.', 400);
    }

    $productId = trim((string) ($pur['productId'] ?? (is_array($prod) ? ($prod['id'] ?? '') : '')));
    $vendorId = trim((string) ($pur['vendorId'] ?? (is_array($vendor) ? ($vendor['id'] ?? '') : '')));
    $purId = trim((string) ($pur['id'] ?? ''));
    if ($productId === '') {
        json_error('Product ID is required for stock receiving.', 400);
    }
    if ($vendorId === '') {
        json_error('A valid supplier from Supplier Masters is required for stock receiving.', 422);
    }
    if ($createProduct && (!is_array($prod) || empty($prod['id']) || trim((string) ($prod['name'] ?? '')) === '')) {
        json_error('Complete product details are required when creating a new product with stock receiving.', 422);
    }
    if ($createProduct && ($auth['level'] ?? '') !== 'Administrator') {
        json_error('Only Administrator can create new shared Master products.', 403);
    }

    ensure_all_runtime_tables($pdo);
    $opStoreKey = resolve_authenticated_store_scope($auth);
    $rawOpId = extract_operation_id($body);
    $operationId = $rawOpId !== ''
        ? $rawOpId
        : ($purId !== '' ? substr('pur:' . $purId, 0, 64) : '');
    $fpPayload = $body;
    unset($fpPayload['operationId'], $fpPayload['opId'], $fpPayload['vendor']);
    if (!$createProduct) {
        unset($fpPayload['product']);
    }
    $fingerprint = $operationId !== '' ? compute_request_fingerprint('purchase_inward', $fpPayload) : '';
    $opMutex = $operationId !== '' ? acquire_operation_mutex($pdo, "delta:{$opStoreKey}:{$operationId}") : '';

    $commitPending = false;
    $txOutcome = null;
    try {
        try {
            run_with_deadlock_retry($pdo, static function (int $attempt) use (
                $pdo,
                $auth,
                $body,
                $prod,
                $pur,
                $createProduct,
                $productId,
                $vendorId,
                $purId,
                $opStoreKey,
                $operationId,
                $fingerprint,
                $onCheckpoint,
                &$commitPending,
                &$txOutcome
            ): void {
                $txOutcome = null;
                $localPurId = $purId;
                $pdo->beginTransaction();
                if ($operationId !== '') {
                    $replayed = check_sync_operation_receipt($pdo, $opStoreKey, $operationId, 'purchase_inward', $fingerprint);
                    if ($replayed !== null) {
                        $curRev = get_store_revision($pdo);
                        $pdo->commit();
                        $canViewCosts = can_view_financial_costs_for_auth($pdo, $auth);
                        $replayRes = is_array($replayed['result'] ?? null) ? $replayed['result'] : ['action' => 'purchase_inward'];
                        $replayRes = redact_financial_costs_recursive($replayRes, $canViewCosts);
                        $replayRes['idempotent'] = true;
                        $replayRes['duplicate'] = true;
                        $replayRes['storeRevision'] = (int) ($replayRes['storeRevision'] ?? $curRev);
                        $txOutcome = ['result' => $replayRes, 'alreadyRedacted' => true];
                        return;
                    }
                }

                if ($localPurId === '') {
                    $localPurId = $operationId !== ''
                        ? ('pur-' . substr(hash('sha256', $operationId), 0, 20))
                        : ('pur-' . time() . '-' . random_int(100, 999));
                }
                $selExistingPur = $pdo->prepare(
                    'SELECT id, operation_id, vendor_id, product_id, pack_count, total_amount, paid_amount, target_location
                     FROM purchases WHERE id = ? LIMIT 1 FOR UPDATE'
                );
                $selExistingPur->execute([$localPurId]);
                $existingPurRow = $selExistingPur->fetch();
                if ($existingPurRow) {
                    $existingPurOpId = trim((string) ($existingPurRow['operation_id'] ?? ''));
                    if ($operationId !== '' && $existingPurOpId !== '' && hash_equals($existingPurOpId, $operationId)) {
                        $curRev = get_store_revision($pdo);
                        $pdo->commit();
                        $txOutcome = [
                            'result' => ['action' => 'purchase_inward', 'duplicate' => true, 'idempotent' => true, 'storeRevision' => $curRev],
                            'alreadyRedacted' => true,
                        ];
                        return;
                    }
                    throw new DomainException("Purchase ID '{$localPurId}' already exists with a conflicting operation or payload.");
                }

                $rawTarget = trim((string) ($pur['targetLocation'] ?? 'Central'));
                $targetLocation = ($rawTarget === '' || strcasecmp($rawTarget, 'HQ') === 0 || strcasecmp($rawTarget, 'Central') === 0)
                    ? 'Central'
                    : $rawTarget;

                $shopsById = [];
                foreach ($pdo->query('SELECT id, status FROM shops')->fetchAll() as $sr) {
                    $shopsById[(string) $sr['id']] = (string) ($sr['status'] ?? 'Active');
                }
                if ($targetLocation !== 'Central') {
                    validate_allocation_target_shop($shopsById, $targetLocation);
                    if (($auth['level'] ?? '') !== 'Administrator' && $targetLocation !== (string) ($auth['shopId'] ?? '')) {
                        $pdo->rollBack();
                        $txOutcome = ['error' => ['status' => 403, 'message' => 'Shop staff can only receive supplier stock into their assigned branch.']];
                        return;
                    }
                } elseif (($auth['level'] ?? '') !== 'Administrator') {
                    $pdo->rollBack();
                    $txOutcome = ['error' => ['status' => 403, 'message' => 'Only Administrator can receive supplier stock into HQ Warehouse.']];
                    return;
                }

                // Canonical lock hierarchy Tier 1: erp_state BEFORE vendors & products
                $erpState = load_erp_state_for_update($pdo);
                $baseUnits = is_array($erpState['baseUnits'] ?? null) ? $erpState['baseUnits'] : [];

                $selVen = $pdo->prepare('SELECT id, name, total_purchased, total_paid, balance_due FROM vendors WHERE id = ? LIMIT 1 FOR UPDATE');
                $selVen->execute([$vendorId]);
                $venRow = $selVen->fetch();
                if (!$venRow) {
                    throw new InvalidArgumentException(sprintf('Supplier "%s" not found in Supplier Masters.', $vendorId));
                }

                if ($createProduct) {
                    $selDupProd = $pdo->prepare('SELECT id FROM products WHERE id = ? OR (code <> \'\' AND code = ?) LIMIT 1 FOR UPDATE');
                    $selDupProd->execute([$productId, trim((string) ($prod['code'] ?? ''))]);
                    if ($selDupProd->fetchColumn()) {
                        throw new DomainException('Product ID or code already exists. Use Existing Product mode to receive stock.');
                    }
                    validate_shop_rates_against_base($prod);
                    $newBoxSize = parse_supported_decimal($prod['boxSize'] ?? 1, 'Pack / Box size', 2, 99999999.99, true);
                    if ($newBoxSize <= 0.0) $newBoxSize = 1.0;
                    $newPurchasePrice = round(parse_supported_decimal($prod['purchasePrice'] ?? 0, 'Purchase cost', 4, 9999999999.99, true), 2);
                    $newMrp = round(parse_supported_decimal($prod['mrp'] ?? 0, 'MRP', 4, 9999999999.99, true), 2);
                    $newRate = round(parse_supported_decimal($prod['rate'] ?? 0, 'HQ retail rate', 4, 9999999999.99, true), 2);
                    $newWsRate = round(parse_supported_decimal($prod['wholesaleRate'] ?? 0, 'Wholesale rate', 4, 9999999999.99, true), 2);
                    $newBrRate = round(parse_supported_decimal($prod['branchRate'] ?? 0, 'Branch rate', 4, 9999999999.99, true), 2);
                    $newLowThresh = from_milli(parse_supported_stock_milli($prod['lowStockThreshold'] ?? 10, 'Low stock threshold', true));
                    $prodForMeta = $prod;
                    if (empty($prodForMeta['defaultVendorId'])) {
                        $prodForMeta['defaultVendorId'] = $vendorId;
                        $prodForMeta['defaultVendorName'] = (string) $venRow['name'];
                    }
                    $pdo->prepare(
                        'INSERT INTO products (id, code, name, tamil_name, category, unit, box_size, purchase_price, mrp, rate, wholesale_rate, branch_rate, extra_rates_json, current_stock, low_stock_threshold, central_stock, shop_stocks_json, barcode, tax_slab_id, last_sold_days_ago)
                         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 0, ?, ?, ?, 0)'
                    )->execute([
                        $productId,
                        trim((string) ($prod['code'] ?? '')),
                        trim((string) ($prod['name'] ?? '')),
                        trim((string) ($prod['tamilName'] ?? '')),
                        trim((string) ($prod['category'] ?? 'Groceries')) ?: 'Groceries',
                        trim((string) ($prod['unit'] ?? 'Nos')) ?: 'Nos',
                        $newBoxSize,
                        $newPurchasePrice,
                        $newMrp,
                        $newRate,
                        $newWsRate,
                        $newBrRate,
                        encode_product_meta($prodForMeta),
                        $newLowThresh,
                        '{}',
                        trim((string) ($prod['barcode'] ?? '')),
                        !empty($prod['taxSlabId']) ? (string) $prod['taxSlabId'] : null,
                    ]);
                }

                $selProd = $pdo->prepare(
                    'SELECT id, code, name, unit, box_size, purchase_price, extra_rates_json, central_stock, current_stock, shop_stocks_json FROM products WHERE id = ? LIMIT 1 FOR UPDATE'
                );
                $selProd->execute([$productId]);
                $prodRow = $selProd->fetch();
                if (!$prodRow) {
                    throw new InvalidArgumentException(sprintf('Product "%s" not found in Product Masters.', $productId));
                }

                $prodMeta = decode_product_meta($prodRow['extra_rates_json'] ?? null);

                $calc = compute_purchase_receiving_totals([
                    'baseUnit' => (string) ($prodRow['unit'] ?? 'Nos'),
                    'baseUnitId' => $prodMeta['baseUnitId'] ?? null,
                    'baseUnits' => $baseUnits,
                    'boxSize' => (float) ($prodRow['box_size'] ?? 1.0),
                    'variants' => $prodMeta['variants'] ?? [],
                    'variantId' => $pur['variantId'] ?? '',
                    'packType' => $pur['packType'] ?? 'Loose',
                    'selectedUnit' => $pur['selectedUnit'] ?? '',
                    'packCount' => $pur['packCount'] ?? 0,
                    'unitsPerPack' => $pur['unitsPerPack'] ?? null,
                    'costPerSelectedUnit' => $pur['costPerSelectedUnit'] ?? null,
                    'costPerUnit' => $pur['costPerUnit'] ?? 0,
                    'taxAmount' => $pur['taxAmount'] ?? 0,
                    'otherCharges' => $pur['otherCharges'] ?? 0,
                    'paidAmount' => $pur['paidAmount'] ?? 0,
                ]);

                $shopStocks = json_decode((string) ($prodRow['shop_stocks_json'] ?? '{}'), true);
                if (!is_array($shopStocks)) {
                    $shopStocks = [];
                }
                $nextCentralMilli = to_milli((float) $prodRow['central_stock']);
                if ($targetLocation === 'Central') {
                    $nextCentralMilli += $calc['addedBaseMilli'];
                    if ($nextCentralMilli > MAX_SCHEMA_STOCK_MILLI) {
                        throw new InvalidArgumentException('Resulting HQ stock exceeds maximum supported limit (999,999,999.999).');
                    }
                } else {
                    $selBal = $pdo->prepare('SELECT qty FROM shop_stock_balances WHERE shop_id = ? AND product_id = ? LIMIT 1 FOR UPDATE');
                    $selBal->execute([$targetLocation, $productId]);
                    $balRow = $selBal->fetch();
                    $prevShopMilli = to_milli($balRow ? (float) $balRow['qty'] : (float) ($shopStocks[$targetLocation] ?? 0));
                    $nextShopMilli = $prevShopMilli + $calc['addedBaseMilli'];
                    if ($nextShopMilli > MAX_SCHEMA_STOCK_MILLI) {
                        throw new InvalidArgumentException('Resulting shop stock exceeds maximum supported limit (999,999,999.999).');
                    }
                    $nextShopFloat = from_milli($nextShopMilli);
                    $shopStocks[$targetLocation] = $nextShopFloat;
                    sync_relational_shop_balance($pdo, $targetLocation, $productId, $nextShopFloat);
                }
                $nextCentral = from_milli($nextCentralMilli);
                $nextAllShop = sum_shop_stocks($shopStocks);
                $nextProdPurchasePrice = $calc['costPerUnit'] > 0
                    ? round((float) $calc['costPerUnit'], 2)
                    : (float) $prodRow['purchase_price'];

                $pdo->prepare(
                    'UPDATE products SET purchase_price = ?, central_stock = ?, current_stock = ?, shop_stocks_json = ? WHERE id = ?'
                )->execute([
                    $nextProdPurchasePrice,
                    $nextCentral,
                    $nextAllShop,
                    json_encode(!empty($shopStocks) ? $shopStocks : new stdClass(), JSON_UNESCAPED_UNICODE),
                    $productId,
                ]);

                $nextVendorPurchased = from_paise(to_paise($venRow['total_purchased'] ?? 0) + $calc['totalPaise']);
                $nextVendorPaid = from_paise(to_paise($venRow['total_paid'] ?? 0) + $calc['paidPaise']);
                $nextVendorDue = from_paise(max(0, to_paise($venRow['balance_due'] ?? 0) + $calc['duePaise']));
                $pdo->prepare(
                    'UPDATE vendors SET total_purchased = ?, total_paid = ?, balance_due = ? WHERE id = ?'
                )->execute([$nextVendorPurchased, $nextVendorPaid, $nextVendorDue, $vendorId]);

                $clip = static fn(string $v, int $m): string => function_exists('mb_substr') ? mb_substr($v, 0, $m, 'UTF-8') : substr($v, 0, $m);
                $purDate = trim((string) ($pur['date'] ?? '')) ?: date('Y-m-d');
                $invoiceNo = $clip(trim((string) ($pur['invoiceNo'] ?? ('PINV-' . time()))), 64);
                $payModeRaw = strtoupper(trim((string) ($pur['paymentMode'] ?? ($calc['duePaise'] > 0 && $calc['paidPaise'] === 0 ? 'CREDIT' : 'CASH'))));
                $paymentMode = in_array($payModeRaw, ['CASH', 'UPI', 'BANK', 'CREDIT'], true) ? $payModeRaw : 'CASH';
                $lotNo = $clip(trim((string) ($pur['lotNo'] ?? '')), 64);
                $notes = $clip(trim((string) ($pur['notes'] ?? '')), 255);
                $sourceScreen = $clip(trim((string) ($pur['sourceScreen'] ?? ($body['sourceScreen'] ?? 'Purchase'))), 32);
                $actor = (string) ($auth['username'] ?? 'SYSTEM');
                $vendorName = (string) ($venRow['name'] ?? ($pur['vendorName'] ?? ''));
                $prodName = (string) ($prodRow['name'] ?? ($pur['productName'] ?? ''));
                $packType = in_array((string) ($pur['packType'] ?? 'Loose'), ['Loose', 'Box', 'Bag'], true)
                    ? (string) $pur['packType']
                    : 'Loose';

                $pdo->prepare(
                    'INSERT INTO purchases (id, invoice_no, date, vendor_id, vendor_name, product_id, product_name, pack_type, selected_unit, pack_count, units_per_pack, total_units_added, cost_per_unit, selected_unit_cost, subtotal_amount, tax_amount, other_charges, total_amount, paid_amount, payment_mode, payment_status, target_location, lot_no, notes, created_by, source_screen, operation_id)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
                )->execute([
                    $localPurId, $invoiceNo, $purDate, $vendorId, $clip($vendorName, 160),
                    $productId, $clip($prodName, 180),
                    $packType, $clip($calc['selectedUnit'], 40),
                    $calc['packCount'], $calc['unitsPerPack'], $calc['totalUnitsAdded'],
                    $calc['costPerUnit'], $calc['selectedUnitCost'],
                    $calc['subtotalAmount'], $calc['taxAmount'], $calc['otherCharges'],
                    $calc['totalAmount'], $calc['paidAmount'], $paymentMode, $calc['paymentStatus'],
                    $targetLocation, $lotNo !== '' ? $lotNo : null, $notes !== '' ? $notes : null,
                    $clip($actor, 64), $sourceScreen, $operationId !== '' ? $operationId : null,
                ]);

                if ($onCheckpoint !== null) {
                    $onCheckpoint('after_purchase_write', $attempt);
                }

                $recordedUpfrontVp = null;
                if ($calc['paidPaise'] > 0) {
                    $vpId = 'vpay-' . substr(hash('sha256', 'upfront:' . $localPurId), 0, 16);
                    $vpMethod = in_array($paymentMode, ['CASH', 'UPI', 'BANK'], true) ? $paymentMode : 'CASH';
                    $vpNote = $clip('Upfront payment against purchase ' . $invoiceNo, 255);
                    $pdo->prepare(
                        'INSERT INTO vendor_payments (id, date, vendor_id, vendor_name, purchase_id, amount, method, payment_phase, balance_after, note, created_by, operation_id)
                         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
                    )->execute([
                        $vpId, $purDate, $vendorId, $clip($vendorName, 160),
                        $localPurId, $calc['paidAmount'], $vpMethod, 'UPFRONT', $nextVendorDue, $vpNote, $clip($actor, 64), $operationId !== '' ? $operationId : null,
                    ]);
                    $recordedUpfrontVp = [
                        'id' => $vpId,
                        'date' => $purDate,
                        'vendorId' => $vendorId,
                        'vendorName' => $vendorName,
                        'purchaseId' => $localPurId,
                        'amount' => $calc['paidAmount'],
                        'method' => $vpMethod,
                        'paymentPhase' => 'UPFRONT',
                        'balanceAfter' => $nextVendorDue,
                        'note' => $vpNote,
                        'createdBy' => $actor,
                        ...($operationId !== '' ? ['operationId' => $operationId] : []),
                    ];
                }

                if ($lotNo !== '') {
                    record_erp_purchase_stock_batch($pdo, [
                        'lotNo' => $lotNo,
                        'productId' => $productId,
                        'productName' => $prodName,
                        'targetLocation' => $targetLocation,
                        'qty' => $calc['totalUnitsAdded'],
                        'unit' => (string) ($prodRow['unit'] ?? 'Nos'),
                        'unitCost' => $calc['costPerUnit'],
                        'invoiceNo' => $invoiceNo,
                    ]);
                }

                $mvDest = $targetLocation === 'Central' ? 'HQ' : $targetLocation;
                $mvNote = $notes !== ''
                    ? $notes
                    : sprintf('Purchase Inward #%s (%s)', $invoiceNo, $sourceScreen);
                record_stock_movement(
                    $pdo,
                    'PURCHASE_INWARD',
                    $productId,
                    'SUPPLIER:' . $vendorId,
                    $mvDest,
                    $calc['totalUnitsAdded'],
                    $localPurId,
                    $actor,
                    $mvNote,
                    $lotNo !== '' ? $lotNo : null,
                    $purDate
                );
                record_admin_audit_log(
                    $pdo,
                    'purchase',
                    $localPurId,
                    'PURCHASE_INWARD',
                    $actor,
                    sprintf('%s: +%.3g %s from %s -> %s (Total ₹%.2f, Paid ₹%.2f)', $prodName, $calc['totalUnitsAdded'], (string) ($prodRow['unit'] ?? 'Nos'), $vendorName, $mvDest, $calc['totalAmount'], $calc['paidAmount']),
                    ['centralStock' => (float) $prodRow['central_stock'], 'currentStock' => (float) $prodRow['current_stock']],
                    ['centralStock' => $nextCentral, 'currentStock' => $nextAllShop, 'totalAmount' => $calc['totalAmount'], 'paidAmount' => $calc['paidAmount']]
                );

                $rev = bump_store_revision($pdo);
                $resPayload = [
                    'action' => 'purchase_inward',
                    'storeRevision' => $rev,
                    'purchase' => [
                        'id' => $localPurId,
                        'invoiceNo' => $invoiceNo,
                        'date' => $purDate,
                        'vendorId' => $vendorId,
                        'vendorName' => $vendorName,
                        'productId' => $productId,
                        'productName' => $prodName,
                        'packType' => $packType,
                        'selectedUnit' => $calc['selectedUnit'],
                        'packCount' => $calc['packCount'],
                        'unitsPerPack' => $calc['unitsPerPack'],
                        'totalUnitsAdded' => $calc['totalUnitsAdded'],
                        'costPerUnit' => $calc['costPerUnit'],
                        'selectedUnitCost' => $calc['selectedUnitCost'],
                        'subtotalAmount' => $calc['subtotalAmount'],
                        'taxAmount' => $calc['taxAmount'],
                        'otherCharges' => $calc['otherCharges'],
                        'totalAmount' => $calc['totalAmount'],
                        'paidAmount' => $calc['paidAmount'],
                        'paymentMode' => $paymentMode,
                        'paymentStatus' => $calc['paymentStatus'],
                        'targetLocation' => $targetLocation,
                        ...($lotNo !== '' ? ['lotNo' => $lotNo] : []),
                        ...($notes !== '' ? ['notes' => $notes] : []),
                        'createdBy' => $actor,
                        'sourceScreen' => $sourceScreen,
                    ],
                    'productBalance' => [
                        'id' => $productId,
                        'purchasePrice' => $nextProdPurchasePrice,
                        'centralStock' => $nextCentral,
                        'currentStock' => $nextAllShop,
                        'shopStocks' => $shopStocks,
                    ],
                    'vendorBalance' => [
                        'id' => $vendorId,
                        'totalPurchased' => $nextVendorPurchased,
                        'totalPaid' => $nextVendorPaid,
                        'balanceDue' => $nextVendorDue,
                    ],
                    ...($recordedUpfrontVp ? ['vendorPayment' => $recordedUpfrontVp] : []),
                ];
                if ($operationId !== '') {
                    record_sync_operation_receipt($pdo, $opStoreKey, $operationId, 'purchase_inward', $fingerprint, $localPurId, $resPayload);
                }
                if ($onCheckpoint !== null) {
                    $onCheckpoint('before_commit', $attempt);
                }
                $commitPending = true;
                $pdo->commit();
                if ($onCheckpoint !== null) {
                    $onCheckpoint('after_commit', $attempt);
                }
                $commitPending = false;
                $txOutcome = ['result' => $resPayload, 'alreadyRedacted' => false];
            }, 4, $commitPending);
        } catch (PDOException $e) {
            if ($pdo->inTransaction()) $pdo->rollBack();
            if ($operationId !== '' && ($commitPending || is_unknown_commit_outcome_pdo_exception($e) || (int) ($e->errorInfo[1] ?? 0) === 1062)) {
                $lookupPdo = $pdo;
                if (is_unknown_commit_outcome_pdo_exception($e)) {
                    try {
                        $lookupPdo = get_pdo();
                    } catch (Throwable) {
                        $lookupPdo = $pdo;
                    }
                }
                $won = read_sync_operation_receipt_readonly($lookupPdo, $opStoreKey, $operationId, 'purchase_inward', $fingerprint);
                if ($won !== null) {
                    $replayRes = is_array($won['result'] ?? null) ? $won['result'] : ['action' => 'purchase_inward'];
                    $replayRes = redact_financial_costs_recursive($replayRes, can_view_financial_costs_for_auth($lookupPdo, $auth));
                    $replayRes['idempotent'] = true;
                    $replayRes['duplicate'] = true;
                    $replayRes['storeRevision'] = (int) ($replayRes['storeRevision'] ?? get_store_revision($lookupPdo));
                    release_operation_mutex($pdo, $opMutex);
                    $opMutex = '';
                    return $replayRes;
                }
                if ((int) ($e->errorInfo[1] ?? 0) === 1062) {
                    release_operation_mutex($pdo, $opMutex);
                    $opMutex = '';
                    json_error("Operation ID '{$operationId}' collided with an existing purchase transaction.", 409);
                }
            }
            throw $e;
        }
        if (isset($txOutcome['error'])) {
            release_operation_mutex($pdo, $opMutex);
            $opMutex = '';
            json_error((string) $txOutcome['error']['message'], (int) $txOutcome['error']['status']);
        }
    } catch (DomainException $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        release_operation_mutex($pdo, $opMutex);
        $opMutex = '';
        json_error($e->getMessage(), 409);
    } catch (InvalidArgumentException $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        release_operation_mutex($pdo, $opMutex);
        $opMutex = '';
        json_error($e->getMessage(), 422);
    } catch (PDOException $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        release_operation_mutex($pdo, $opMutex);
        $opMutex = '';
        error_log('Barakah purchase inward PDO error: ' . $e->getMessage());
        json_error('Failed to record purchase inward.', 500);
    } catch (Throwable $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        release_operation_mutex($pdo, $opMutex);
        $opMutex = '';
        error_log('Barakah purchase inward error: ' . $e->getMessage());
        json_error('Failed to record purchase inward.', 500);
    } finally {
        release_operation_mutex($pdo, $opMutex);
    }
    if (!empty($txOutcome['alreadyRedacted']) && is_array($txOutcome['result'] ?? null)) {
        return $txOutcome['result'];
    }
    $finalPayload = is_array($txOutcome['result'] ?? null) ? $txOutcome['result'] : ['action' => 'purchase_inward'];
    return redact_financial_costs_recursive($finalPayload, can_view_financial_costs_for_auth($pdo, $auth));
}
