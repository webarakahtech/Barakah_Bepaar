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
class ApiHttpException extends RuntimeException
{
    public int $httpStatus;
    public string $errorCode;

    public function __construct(string $message, int $httpStatus = 400, string $errorCode = '')
    {
        parent::__construct($message);
        $this->httpStatus = $httpStatus;
        $this->errorCode = $errorCode;
    }
}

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

function read_json_body(?string &$rawOut = null): array
{
    $maxBytes = 10485760;
    $contentLen = isset($_SERVER['CONTENT_LENGTH']) ? (int) $_SERVER['CONTENT_LENGTH'] : 0;
    if ($contentLen > $maxBytes) {
        json_error('Request payload too large.', 413);
    }
    $raw = file_get_contents('php://input', false, null, 0, $maxBytes + 1);
    if ($raw === false || trim($raw) === '') {
        $rawOut = '';
        return [];
    }
    if (strlen($raw) > $maxBytes) {
        json_error('Request payload too large.', 413);
    }
    $decoded = json_decode($raw, true);
    if (json_last_error() !== JSON_ERROR_NONE || !is_array($decoded) || (!empty($decoded) && array_is_list($decoded))) {
        json_error('Invalid JSON request body', 400);
    }
    $rawOut = $raw;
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
    $port = isset($cfg['db_port']) ? (int) $cfg['db_port'] : null;
    $name = $cfg['db_name'] ?? '';
    $user = $cfg['db_user'] ?? '';
    $pass = $cfg['db_pass'] ?? '';
    $charset = $cfg['db_charset'] ?? 'utf8mb4';

    $dsn = "mysql:host={$host}" . ($port ? ";port={$port}" : '') . ";dbname={$name};charset={$charset}";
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

function attach_product_meta_fields_php(array &$p, array $meta): void
{
    if (!empty($meta['baseUnitId'])) {
        $p['baseUnitId'] = $meta['baseUnitId'];
    }
    if (!empty($meta['defaultVendorId'])) {
        $p['defaultVendorId'] = $meta['defaultVendorId'];
    }
    if (!empty($meta['defaultVendorName'])) {
        $p['defaultVendorName'] = $meta['defaultVendorName'];
    }
    if (isset($meta['packContentQty']) && is_numeric($meta['packContentQty']) && (float) $meta['packContentQty'] > 0) {
        $p['packContentQty'] = (float) $meta['packContentQty'];
    }
    if (!empty($meta['packContentUnit'])) {
        $p['packContentUnit'] = (string) $meta['packContentUnit'];
    }
    if (!empty($meta['packContentUnitId'])) {
        $p['packContentUnitId'] = (string) $meta['packContentUnitId'];
    }
    if (!empty($meta['uomConfigStatus'])) {
        $p['uomConfigStatus'] = (string) $meta['uomConfigStatus'];
    }
    if (!empty($meta['uomConfigNote'])) {
        $p['uomConfigNote'] = (string) $meta['uomConfigNote'];
    }
}

function fetch_all_shifts(PDO $pdo): array
{
    return array_map(static function (array $r): array {
        $row = [
            'id' => $r['id'],
            'name' => $r['name'],
            'startTime' => $r['start_time'],
            'endTime' => $r['end_time'],
            'graceMinutes' => (int) $r['grace_minutes'],
            'halfDayMinutes' => (int) $r['half_day_minutes'],
            'overtimeMultiplier' => (float) $r['overtime_multiplier'],
        ];
        if (!empty($r['shop_id'])) {
            $row['shopId'] = (string) $r['shop_id'];
        }
        return $row;
    }, $pdo->query('SELECT * FROM shifts')->fetchAll());
}

function fetch_all_expenses_hydrated(PDO $pdo): array
{
    return array_map(static function (array $r): array {
        $row = [
            'id' => (string) $r['id'],
            'date' => (string) $r['date'],
            'title' => (string) $r['title'],
            'category' => (string) $r['category'],
            'shopId' => (string) $r['shop_id'],
            'amount' => (float) $r['amount'],
            'status' => !empty($r['status']) ? (string) $r['status'] : 'Recognized',
        ];
        foreach ([
            'source_module' => 'sourceModule',
            'source_ref_id' => 'sourceRefId',
            'payment_mode' => 'paymentMode',
            'notes' => 'notes',
            'created_by' => 'createdBy',
            'updated_by' => 'updatedBy',
            'updated_at' => 'updatedAt',
            'reversal_reason' => 'reversalReason',
            'operation_id' => 'operationId',
        ] as $col => $key) {
            if (!empty($r[$col])) {
                $row[$key] = (string) $r[$col];
            }
        }
        return $row;
    }, $pdo->query('SELECT * FROM expenses ORDER BY date DESC')->fetchAll());
}

function fetch_all_staff_advances_hydrated(PDO $pdo): array
{
    return array_map(static function (array $r): array {
        $row = [
            'id' => (string) $r['id'],
            'date' => (string) $r['date'],
            'staffId' => (string) $r['staff_id'],
            'staffName' => (string) $r['staff_name'],
            'amount' => (float) $r['amount'],
            'method' => (string) $r['method'],
            'note' => (string) $r['note'],
        ];
        if (!empty($r['shop_id'])) {
            $row['shopId'] = (string) $r['shop_id'];
        }
        if (!empty($r['expense_id'])) {
            $row['expenseId'] = (string) $r['expense_id'];
        }
        if (array_key_exists('expense_posted', $r)) {
            $row['expensePosted'] = ((int) $r['expense_posted']) === 1;
        }
        return $row;
    }, $pdo->query('SELECT * FROM staff_advances ORDER BY date DESC')->fetchAll());
}

function fetch_cr03_collections(PDO $pdo): array
{
    $rentConfigs = array_map(static function (array $r): array {
        return array_filter([
            'id' => (string) $r['id'],
            'shopId' => (string) $r['shop_id'],
            'landlordName' => (string) $r['landlord_name'],
            'landlordPhone' => !empty($r['landlord_phone']) ? (string) $r['landlord_phone'] : null,
            'monthlyRent' => (float) $r['monthly_rent'],
            'dueDay' => (int) $r['due_day'],
            'securityDeposit' => (float) ($r['security_deposit'] ?? 0),
            'agreementStartDate' => !empty($r['agreement_start_date']) ? (string) $r['agreement_start_date'] : null,
            'notes' => !empty($r['notes']) ? (string) $r['notes'] : null,
            'status' => (string) ($r['status'] ?? 'Active'),
            'updatedBy' => !empty($r['updated_by']) ? (string) $r['updated_by'] : null,
            'updatedAt' => !empty($r['updated_at']) ? (string) $r['updated_at'] : null,
        ], static fn($v) => $v !== null);
    }, $pdo->query('SELECT * FROM shop_rent_configs')->fetchAll());

    $rentPayments = array_map(static function (array $r): array {
        return array_filter([
            'id' => (string) $r['id'],
            'shopId' => (string) $r['shop_id'],
            'rentConfigId' => !empty($r['rent_config_id']) ? (string) $r['rent_config_id'] : null,
            'billingMonth' => (string) $r['billing_month'],
            'dueDate' => (string) $r['due_date'],
            'dueAmount' => (float) $r['due_amount'],
            'paidAmount' => (float) $r['paid_amount'],
            'paidDate' => !empty($r['paid_date']) ? (string) $r['paid_date'] : null,
            'paymentMethod' => !empty($r['payment_method']) ? (string) $r['payment_method'] : null,
            'referenceNo' => !empty($r['reference_no']) ? (string) $r['reference_no'] : null,
            'status' => (string) ($r['status'] ?? 'Pending'),
            'approvedBy' => !empty($r['approved_by']) ? (string) $r['approved_by'] : null,
            'expenseId' => !empty($r['expense_id']) ? (string) $r['expense_id'] : null,
            'operationId' => !empty($r['operation_id']) ? (string) $r['operation_id'] : null,
            'notes' => !empty($r['notes']) ? (string) $r['notes'] : null,
            'createdAt' => (string) $r['created_at'],
        ], static fn($v) => $v !== null);
    }, $pdo->query('SELECT * FROM shop_rent_payments ORDER BY billing_month DESC, created_at DESC')->fetchAll());

    $ebConfigs = array_map(static function (array $r): array {
        $slabs = json_decode((string) ($r['slabs_json'] ?? '[]'), true);
        return array_filter([
            'id' => (string) $r['id'],
            'shopId' => (string) $r['shop_id'],
            'tariffName' => (string) $r['tariff_name'],
            'meterNumber' => !empty($r['meter_number']) ? (string) $r['meter_number'] : null,
            'tariffType' => (string) ($r['tariff_type'] ?? 'Flat'),
            'flatRatePerUnit' => (float) $r['flat_rate_per_unit'],
            'slabs' => is_array($slabs) ? $slabs : [],
            'fixedMonthlyCharge' => (float) $r['fixed_monthly_charge'],
            'dutyPercent' => (float) $r['duty_percent'],
            'additionalSurcharge' => (float) $r['additional_surcharge'],
            'updatedBy' => !empty($r['updated_by']) ? (string) $r['updated_by'] : null,
            'updatedAt' => !empty($r['updated_at']) ? (string) $r['updated_at'] : null,
        ], static fn($v) => $v !== null);
    }, $pdo->query('SELECT * FROM shop_eb_configs')->fetchAll());

    $ebBills = array_map(static function (array $r): array {
        $bd = json_decode((string) ($r['slab_breakdown_json'] ?? '[]'), true);
        return array_filter([
            'id' => (string) $r['id'],
            'shopId' => (string) $r['shop_id'],
            'configId' => !empty($r['config_id']) ? (string) $r['config_id'] : null,
            'billingMonth' => (string) $r['billing_month'],
            'billNumber' => !empty($r['bill_number']) ? (string) $r['bill_number'] : null,
            'readingDate' => (string) $r['reading_date'],
            'dueDate' => !empty($r['due_date']) ? (string) $r['due_date'] : null,
            'previousReading' => (float) $r['previous_reading'],
            'currentReading' => (float) $r['current_reading'],
            'unitsConsumed' => (float) $r['units_consumed'],
            'energyCharges' => (float) $r['energy_charges'],
            'fixedCharges' => (float) $r['fixed_charges'],
            'dutyAmount' => (float) $r['duty_amount'],
            'additionalSurcharge' => (float) $r['additional_surcharge'],
            'totalBillAmount' => (float) $r['total_bill_amount'],
            'slabBreakdown' => is_array($bd) ? $bd : [],
            'paymentStatus' => (string) ($r['payment_status'] ?? 'Pending'),
            'paidDate' => !empty($r['paid_date']) ? (string) $r['paid_date'] : null,
            'paymentMethod' => !empty($r['payment_method']) ? (string) $r['payment_method'] : null,
            'paidAmount' => (float) ($r['paid_amount'] ?? 0),
            'expenseId' => !empty($r['expense_id']) ? (string) $r['expense_id'] : null,
            'approvedBy' => !empty($r['approved_by']) ? (string) $r['approved_by'] : null,
            'operationId' => !empty($r['operation_id']) ? (string) $r['operation_id'] : null,
            'notes' => !empty($r['notes']) ? (string) $r['notes'] : null,
            'createdAt' => (string) $r['created_at'],
        ], static fn($v) => $v !== null);
    }, $pdo->query('SELECT * FROM shop_eb_bills ORDER BY reading_date DESC, created_at DESC')->fetchAll());

    $staffAllocations = array_map(static function (array $r): array {
        $wds = !empty($r['weekdays_json']) ? json_decode((string) $r['weekdays_json'], true) : null;
        return array_filter([
            'id' => (string) $r['id'],
            'staffId' => (string) $r['staff_id'],
            'staffName' => !empty($r['staff_name']) ? (string) $r['staff_name'] : null,
            'shopId' => (string) $r['shop_id'],
            'shiftId' => (string) $r['shift_id'],
            'shiftName' => !empty($r['shift_name']) ? (string) $r['shift_name'] : null,
            'allocationType' => (string) ($r['allocation_type'] ?? 'Permanent'),
            'effectiveFrom' => (string) $r['effective_from'],
            'effectiveTo' => !empty($r['effective_to']) ? (string) $r['effective_to'] : null,
            'weekdays' => is_array($wds) ? $wds : null,
            'roleAtShop' => !empty($r['role_at_shop']) ? (string) $r['role_at_shop'] : null,
            'status' => (string) ($r['status'] ?? 'Active'),
            'notes' => !empty($r['notes']) ? (string) $r['notes'] : null,
            'createdBy' => !empty($r['created_by']) ? (string) $r['created_by'] : null,
            'updatedAt' => !empty($r['updated_at']) ? (string) $r['updated_at'] : null,
            'operationId' => !empty($r['operation_id']) ? (string) $r['operation_id'] : null,
        ], static fn($v) => $v !== null);
    }, $pdo->query('SELECT * FROM staff_allocations ORDER BY effective_from DESC')->fetchAll());

    $salarySettlements = array_map(static function (array $r): array {
        return array_filter([
            'id' => (string) $r['id'],
            'staffId' => (string) $r['staff_id'],
            'staffName' => (string) $r['staff_name'],
            'shopId' => (string) $r['shop_id'],
            'billingMonth' => (string) $r['billing_month'],
            'daysPresent' => (float) $r['days_present'],
            'overtimeMinutes' => (int) $r['overtime_minutes'],
            'grossEarned' => (float) $r['gross_earned'],
            'advancesDeducted' => (float) $r['advances_deducted'],
            'advancesAlreadyExpensed' => (float) $r['advances_already_expensed'],
            'netPayablePaid' => (float) $r['net_payable_paid'],
            'expensePostedAmount' => (float) $r['expense_posted_amount'],
            'paymentMethod' => (string) ($r['payment_method'] ?? 'BANK'),
            'paidDate' => (string) $r['paid_date'],
            'approvedBy' => (string) $r['approved_by'],
            'expenseId' => !empty($r['expense_id']) ? (string) $r['expense_id'] : null,
            'operationId' => !empty($r['operation_id']) ? (string) $r['operation_id'] : null,
            'notes' => !empty($r['notes']) ? (string) $r['notes'] : null,
            'status' => (string) ($r['status'] ?? 'Settled'),
            'createdAt' => (string) $r['created_at'],
        ], static fn($v) => $v !== null);
    }, $pdo->query('SELECT * FROM staff_salary_settlements ORDER BY billing_month DESC, created_at DESC')->fetchAll());

    return [
        'shopRentConfigs' => $rentConfigs,
        'shopRentPayments' => $rentPayments,
        'ebConfigs' => $ebConfigs,
        'ebBills' => $ebBills,
        'staffAllocations' => $staffAllocations,
        'staffSalarySettlements' => $salarySettlements,
    ];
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
    string $actor = 'POS',
    string $note = 'POS Billing'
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
    record_stock_movement($pdo, $mvType, $prodId, $fromLoc, $toLoc, abs(from_milli($deltaMilli)), $refId, $actor, $note);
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
        $packContentUnitMeta = !empty($pMeta['packContentUnit']) ? (string) $pMeta['packContentUnit'] : null;
        $lineReqMilli = resolve_trusted_bill_base_milli($soldQty, $sellingUnit, $prodBaseUnit, $prodBoxSize, $clientBaseRaw, $subFactorOverride, $erpBaseUnits, $prodBaseUnitId, $packContentUnitMeta);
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
        $billRef = trim((string) ($b['billNo'] ?? '')) ?: $billId;
        foreach ($sortedRestoreItems as $restoreItem) {
            apply_bill_item_stock_deduction($pdo, $restoreItem, $oldShopId, 1, $billRef, (string) ($auth['username'] ?? 'POS'), 'Bill Edit Restore ' . $billRef);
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
    $billRef = trim((string) ($b['billNo'] ?? '')) ?: $billId;
    $sortedDeductItems = $cleanItems;
    usort($sortedDeductItems, static fn(array $a, array $b): int => strcmp(resolve_bill_item_master_id($a), resolve_bill_item_master_id($b)));
    foreach ($sortedDeductItems as $it) {
        apply_bill_item_stock_deduction($pdo, $it, $shopId, -1, $billRef, (string) ($auth['username'] ?? 'POS'), 'Bill ' . $billRef);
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

    $billChangeEvents = [
        ['entityType' => 'bills', 'entityId' => $billId, 'shopId' => $shopId, 'actionType' => $isNewBill ? 'create' : 'update', 'actor' => (string) ($auth['username'] ?? '')],
    ];
    foreach ($sortedMasterIds as $mId) {
        $billChangeEvents[] = ['entityType' => 'products', 'entityId' => $mId, 'shopId' => $shopId, 'actionType' => 'stock_sale', 'actor' => (string) ($auth['username'] ?? '')];
        $billChangeEvents[] = ['entityType' => 'shopStockBalances', 'entityId' => "{$shopId}:{$mId}", 'shopId' => $shopId, 'actionType' => 'stock_sale', 'actor' => (string) ($auth['username'] ?? '')];
        if (!$isNewBill && $oldShopId !== '' && $oldShopId !== $shopId) {
            $billChangeEvents[] = ['entityType' => 'products', 'entityId' => $mId, 'shopId' => $oldShopId, 'actionType' => 'stock_restore', 'actor' => (string) ($auth['username'] ?? '')];
            $billChangeEvents[] = ['entityType' => 'shopStockBalances', 'entityId' => "{$oldShopId}:{$mId}", 'shopId' => $oldShopId, 'actionType' => 'stock_restore', 'actor' => (string) ($auth['username'] ?? '')];
        }
    }
    if ($customerSwapped && $oldCustCode !== '' && $oldCustCode !== 'F1') {
        $billChangeEvents[] = ['entityType' => 'customers', 'entityId' => $oldCustCode, 'shopId' => '', 'actionType' => 'update', 'actor' => (string) ($auth['username'] ?? '')];
    }
    if ($custCode !== '' && $custCode !== 'F1') {
        $billChangeEvents[] = ['entityType' => 'customers', 'entityId' => $custCode, 'shopId' => '', 'actionType' => !$custExists ? 'create' : 'update', 'actor' => (string) ($auth['username'] ?? '')];
    }

    $newStoreRev = $bumpRevision ? bump_store_revision($pdo, $billChangeEvents) : get_store_revision($pdo);

    return [
        'storeRevision' => $newStoreRev,
        'unchangedRetry' => false,
        'editCount' => (int) ($b['editCount'] ?? 0),
        'changeEvents' => $billChangeEvents,
    ];
}

/**
 * Atomic POS bill transaction wrapper with consistent operation mutex, bounded deadlock
 * retry (preserving original operationId & request fingerprint after verified rollback),
 * and authoritative receipt reconciliation for unknown commit outcomes.
 */
function pos_bill_transaction(PDO $pdo, array $auth, array $rawBillInput, ?callable $onCheckpoint = null): array
{
    if (empty($rawBillInput['id']) || empty($rawBillInput['billNo'])) {
        throw new InvalidArgumentException('Invalid bill payload: id and billNo are required.');
    }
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
    ensure_sync_hybrid_tables($pdo);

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
        'viewShopStaff', 'manageShopShifts', 'viewShopSalary',
        'manageShopExpenses', 'viewShopRent', 'viewShopProfit',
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

function check_permission_or_throw(PDO $pdo, array $auth, string ...$permKeys): void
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
    throw new ForbiddenException('Permission denied for this operation.');
}

function require_permission(PDO $pdo, array $auth, string ...$permKeys): void
{
    try {
        check_permission_or_throw($pdo, $auth, ...$permKeys);
    } catch (ForbiddenException $e) {
        json_error($e->getMessage(), 403);
    }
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
    ensure_sync_hybrid_tables($pdo);
    ensure_tax_slab_classification_column($pdo);
    ensure_financial_reconciliation_schema($pdo);
    ensure_cr01_stock_workflow_schema($pdo);
    ensure_cr03_customizations_schema($pdo);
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

function ensure_cr03_customizations_schema(PDO $pdo): void
{
    static $checked = false;
    if ($checked || $pdo->inTransaction()) {
        return;
    }
    try {
        $expCols = [];
        foreach ($pdo->query('SHOW COLUMNS FROM expenses')->fetchAll() as $colRow) {
            $expCols[(string) ($colRow['Field'] ?? '')] = $colRow;
        }
        foreach ([
            'status' => "ADD COLUMN status VARCHAR(24) NOT NULL DEFAULT 'Recognized'",
            'source_module' => 'ADD COLUMN source_module VARCHAR(48) NULL',
            'source_ref_id' => 'ADD COLUMN source_ref_id VARCHAR(96) NULL',
            'payment_mode' => 'ADD COLUMN payment_mode VARCHAR(24) NULL',
            'notes' => 'ADD COLUMN notes VARCHAR(255) NULL',
            'created_by' => 'ADD COLUMN created_by VARCHAR(64) NULL',
            'updated_by' => 'ADD COLUMN updated_by VARCHAR(64) NULL',
            'updated_at' => 'ADD COLUMN updated_at VARCHAR(48) NULL',
            'reversal_reason' => 'ADD COLUMN reversal_reason VARCHAR(255) NULL',
            'operation_id' => 'ADD COLUMN operation_id VARCHAR(64) NULL',
        ] as $col => $ddl) {
            if (!isset($expCols[$col])) {
                $pdo->exec("ALTER TABLE expenses {$ddl}");
            }
        }

        $shfCols = [];
        foreach ($pdo->query('SHOW COLUMNS FROM shifts')->fetchAll() as $colRow) {
            $shfCols[(string) ($colRow['Field'] ?? '')] = $colRow;
        }
        if (!isset($shfCols['shop_id'])) {
            $pdo->exec('ALTER TABLE shifts ADD COLUMN shop_id VARCHAR(64) NULL');
        }

        $advCols = [];
        foreach ($pdo->query('SHOW COLUMNS FROM staff_advances')->fetchAll() as $colRow) {
            $advCols[(string) ($colRow['Field'] ?? '')] = $colRow;
        }
        foreach ([
            'shop_id' => 'ADD COLUMN shop_id VARCHAR(64) NULL',
            'expense_id' => 'ADD COLUMN expense_id VARCHAR(64) NULL',
            'expense_posted' => 'ADD COLUMN expense_posted TINYINT(1) NOT NULL DEFAULT 0',
        ] as $col => $ddl) {
            if (!isset($advCols[$col])) {
                $pdo->exec("ALTER TABLE staff_advances {$ddl}");
            }
        }

        $pdo->exec(
            'CREATE TABLE IF NOT EXISTS shop_rent_configs (
                id VARCHAR(64) PRIMARY KEY,
                shop_id VARCHAR(64) NOT NULL,
                landlord_name VARCHAR(160) NOT NULL,
                landlord_phone VARCHAR(40) NULL,
                monthly_rent DECIMAL(12,2) NOT NULL DEFAULT 0.00,
                due_day INT NOT NULL DEFAULT 5,
                security_deposit DECIMAL(12,2) NOT NULL DEFAULT 0.00,
                agreement_start_date VARCHAR(32) NULL,
                notes VARCHAR(255) NULL,
                status VARCHAR(24) NOT NULL DEFAULT \'Active\',
                updated_by VARCHAR(64) NULL,
                updated_at VARCHAR(48) NULL,
                UNIQUE KEY uk_rent_cfg_shop (shop_id)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci'
        );
        $pdo->exec(
            'CREATE TABLE IF NOT EXISTS shop_rent_payments (
                id VARCHAR(64) PRIMARY KEY,
                shop_id VARCHAR(64) NOT NULL,
                rent_config_id VARCHAR(64) NULL,
                billing_month VARCHAR(16) NOT NULL,
                due_date VARCHAR(32) NOT NULL,
                due_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
                paid_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
                paid_date VARCHAR(32) NULL,
                payment_method VARCHAR(24) NULL,
                reference_no VARCHAR(96) NULL,
                status VARCHAR(24) NOT NULL DEFAULT \'Pending\',
                approved_by VARCHAR(64) NULL,
                expense_id VARCHAR(64) NULL,
                operation_id VARCHAR(64) NULL,
                notes VARCHAR(255) NULL,
                created_at VARCHAR(48) NOT NULL,
                INDEX ix_rent_pay_shop_month (shop_id, billing_month),
                INDEX ix_rent_pay_op (operation_id)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci'
        );
        $pdo->exec(
            'CREATE TABLE IF NOT EXISTS shop_eb_configs (
                id VARCHAR(64) PRIMARY KEY,
                shop_id VARCHAR(64) NOT NULL,
                tariff_name VARCHAR(160) NOT NULL,
                meter_number VARCHAR(64) NULL,
                tariff_type VARCHAR(16) NOT NULL DEFAULT \'Flat\',
                flat_rate_per_unit DECIMAL(12,4) NOT NULL DEFAULT 0.0000,
                slabs_json LONGTEXT NULL,
                fixed_monthly_charge DECIMAL(12,2) NOT NULL DEFAULT 0.00,
                duty_percent DECIMAL(6,2) NOT NULL DEFAULT 0.00,
                additional_surcharge DECIMAL(12,2) NOT NULL DEFAULT 0.00,
                updated_by VARCHAR(64) NULL,
                updated_at VARCHAR(48) NULL,
                UNIQUE KEY uk_eb_cfg_shop (shop_id)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci'
        );
        $pdo->exec(
            'CREATE TABLE IF NOT EXISTS shop_eb_bills (
                id VARCHAR(64) PRIMARY KEY,
                shop_id VARCHAR(64) NOT NULL,
                config_id VARCHAR(64) NULL,
                billing_month VARCHAR(16) NOT NULL,
                bill_number VARCHAR(64) NULL,
                reading_date VARCHAR(32) NOT NULL,
                due_date VARCHAR(32) NULL,
                previous_reading DECIMAL(12,3) NOT NULL DEFAULT 0.000,
                current_reading DECIMAL(12,3) NOT NULL DEFAULT 0.000,
                units_consumed DECIMAL(12,3) NOT NULL DEFAULT 0.000,
                energy_charges DECIMAL(12,2) NOT NULL DEFAULT 0.00,
                fixed_charges DECIMAL(12,2) NOT NULL DEFAULT 0.00,
                duty_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
                additional_surcharge DECIMAL(12,2) NOT NULL DEFAULT 0.00,
                total_bill_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
                slab_breakdown_json LONGTEXT NULL,
                payment_status VARCHAR(24) NOT NULL DEFAULT \'Pending\',
                paid_date VARCHAR(32) NULL,
                payment_method VARCHAR(24) NULL,
                paid_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
                expense_id VARCHAR(64) NULL,
                approved_by VARCHAR(64) NULL,
                operation_id VARCHAR(64) NULL,
                notes VARCHAR(255) NULL,
                created_at VARCHAR(48) NOT NULL,
                INDEX ix_eb_bill_shop_month (shop_id, billing_month),
                INDEX ix_eb_bill_op (operation_id)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci'
        );
        $pdo->exec(
            'CREATE TABLE IF NOT EXISTS staff_allocations (
                id VARCHAR(64) PRIMARY KEY,
                staff_id VARCHAR(64) NOT NULL,
                staff_name VARCHAR(160) NULL,
                shop_id VARCHAR(64) NOT NULL,
                shift_id VARCHAR(64) NOT NULL,
                shift_name VARCHAR(120) NULL,
                allocation_type VARCHAR(24) NOT NULL DEFAULT \'Permanent\',
                effective_from VARCHAR(32) NOT NULL,
                effective_to VARCHAR(32) NULL,
                weekdays_json VARCHAR(64) NULL,
                role_at_shop VARCHAR(64) NULL,
                status VARCHAR(24) NOT NULL DEFAULT \'Active\',
                notes VARCHAR(255) NULL,
                created_by VARCHAR(64) NULL,
                updated_at VARCHAR(48) NULL,
                operation_id VARCHAR(64) NULL,
                INDEX ix_salloc_staff_status (staff_id, status),
                INDEX ix_salloc_shop_dates (shop_id, effective_from, effective_to)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci'
        );
        $pdo->exec(
            'CREATE TABLE IF NOT EXISTS staff_salary_settlements (
                id VARCHAR(64) PRIMARY KEY,
                staff_id VARCHAR(64) NOT NULL,
                staff_name VARCHAR(160) NOT NULL,
                shop_id VARCHAR(64) NOT NULL,
                billing_month VARCHAR(16) NOT NULL,
                days_present DECIMAL(6,2) NOT NULL DEFAULT 0.00,
                overtime_minutes INT NOT NULL DEFAULT 0,
                gross_earned DECIMAL(12,2) NOT NULL DEFAULT 0.00,
                advances_deducted DECIMAL(12,2) NOT NULL DEFAULT 0.00,
                advances_already_expensed DECIMAL(12,2) NOT NULL DEFAULT 0.00,
                net_payable_paid DECIMAL(12,2) NOT NULL DEFAULT 0.00,
                expense_posted_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
                payment_method VARCHAR(24) NOT NULL DEFAULT \'BANK\',
                paid_date VARCHAR(32) NOT NULL,
                approved_by VARCHAR(64) NOT NULL,
                expense_id VARCHAR(64) NULL,
                operation_id VARCHAR(64) NULL,
                notes VARCHAR(255) NULL,
                status VARCHAR(24) NOT NULL DEFAULT \'Settled\',
                created_at VARCHAR(48) NOT NULL,
                INDEX ix_sal_staff_month (staff_id, billing_month),
                INDEX ix_sal_shop_month (shop_id, billing_month),
                INDEX ix_sal_op (operation_id)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci'
        );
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
        attach_product_meta_fields_php($p, $meta);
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
    static $volatileKeys = [
        'operationId', 'opId', 'clientSubmittedAt', 'expectedRevision',
        'syncGeneration', 'payloadHash', 'ownerUsername', 'ownerLevel',
        'ownerShopId', 'localSeq', 'deviceId', 'contractVersion', 'baseRevision',
    ];
    if ($value instanceof stdClass) {
        $vars = get_object_vars($value);
        ksort($vars, SORT_STRING);
        $out = new stdClass();
        foreach ($vars as $k => $v) {
            if (in_array((string) $k, $volatileKeys, true)) {
                continue;
            }
            $out->{$k} = canonicalize_for_fingerprint($v);
        }
        return $out;
    }
    if (!is_array($value)) {
        return $value;
    }
    if (empty($value)) {
        return [];
    }
    if (array_is_list($value)) {
        $outList = [];
        foreach ($value as $item) {
            $outList[] = canonicalize_for_fingerprint($item);
        }
        return $outList;
    }
    ksort($value, SORT_STRING);
    $out = new stdClass();
    foreach ($value as $k => $v) {
        if (in_array((string) $k, $volatileKeys, true)) {
            continue;
        }
        $out->{(string) $k} = canonicalize_for_fingerprint($v);
    }
    return $out;
}

function compute_request_fingerprint(string $opType, array|stdClass $payload): string
{
    $normalized = canonicalize_for_fingerprint($payload);
    $encoded = json_encode(['op' => $opType, 'payload' => $normalized], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    return hash('sha256', is_string($encoded) ? $encoded : '');
}

function compute_contract_fingerprint(string $opType, array|stdClass $payload): string
{
    $normalized = canonicalize_for_fingerprint($payload);
    $encoded = json_encode(['opType' => $opType, 'payload' => $normalized], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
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

function ensure_sync_hybrid_tables(PDO $pdo): void
{
    static $done = false;
    if ($done || $pdo->inTransaction()) {
        return;
    }
    $pdo->exec(
        "CREATE TABLE IF NOT EXISTS sync_change_log (
            id BIGINT AUTO_INCREMENT PRIMARY KEY,
            store_revision BIGINT NOT NULL,
            entity_type VARCHAR(48) NOT NULL,
            entity_id VARCHAR(96) NOT NULL DEFAULT '',
            shop_id VARCHAR(64) NOT NULL DEFAULT '',
            action_type VARCHAR(48) NOT NULL DEFAULT '',
            actor VARCHAR(64) NOT NULL DEFAULT '',
            payload_json LONGTEXT NULL,
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            INDEX ix_scl_rev (store_revision),
            INDEX ix_scl_shop_rev (shop_id, store_revision)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci"
    );
    $pdo->exec(
        "CREATE TABLE IF NOT EXISTS sync_device_checkpoints (
            device_id VARCHAR(64) NOT NULL,
            shop_id VARCHAR(64) NOT NULL,
            username VARCHAR(64) NOT NULL,
            last_local_seq BIGINT NOT NULL DEFAULT 0,
            last_acked_revision BIGINT NOT NULL DEFAULT 1,
            updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            PRIMARY KEY (device_id, shop_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci"
    );
    $done = true;
}

function validate_device_id_or_throw(string $rawDeviceId): string
{
    $clean = trim($rawDeviceId);
    if ($clean === '' || strlen($clean) > 64 || !preg_match('/^[A-Za-z0-9._:-]+$/', $clean)) {
        throw new InvalidArgumentException('Invalid deviceId (must be 1..64 chars matching [A-Za-z0-9._:-]+).');
    }
    return $clean;
}

function record_sync_change_event(
    PDO $pdo,
    int $storeRevision,
    string $entityType,
    string $entityId = '',
    string $shopId = '',
    string $actionType = '',
    string $actor = '',
    ?array $payload = null
): void {
    $clip = static fn(string $v, int $m): string => function_exists('mb_substr') ? mb_substr($v, 0, $m, 'UTF-8') : substr($v, 0, $m);
    $stmt = $pdo->prepare(
        'INSERT INTO sync_change_log (store_revision, entity_type, entity_id, shop_id, action_type, actor, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP())'
    );
    $stmt->execute([
        $storeRevision,
        $clip($entityType, 48),
        $clip($entityId, 96),
        $clip($shopId, 64),
        $clip($actionType, 48),
        $clip($actor, 64),
        $payload !== null ? json_encode($payload, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES) : null,
    ]);
}

function fetch_sync_device_checkpoint(PDO $pdo, string $deviceId, string $shopId): ?array
{
    $stmt = $pdo->prepare(
        'SELECT device_id, shop_id, username, last_local_seq, last_acked_revision, updated_at
         FROM sync_device_checkpoints
         WHERE device_id = ? AND shop_id = ?
         LIMIT 1'
    );
    $stmt->execute([$deviceId, $shopId]);
    $row = $stmt->fetch();
    if (!$row) {
        return null;
    }
    return [
        'deviceId' => (string) $row['device_id'],
        'shopId' => (string) $row['shop_id'],
        'username' => (string) $row['username'],
        'lastLocalSeq' => (int) $row['last_local_seq'],
        'lastAckedRevision' => (int) $row['last_acked_revision'],
        'updatedAt' => (string) $row['updated_at'],
    ];
}

function upsert_sync_device_checkpoint(
    PDO $pdo,
    string $deviceId,
    string $shopId,
    string $username,
    int $lastLocalSeq,
    int $lastAckedRevision
): array {
    ensure_sync_hybrid_tables($pdo);
    $stmt = $pdo->prepare(
        'INSERT INTO sync_device_checkpoints (device_id, shop_id, username, last_local_seq, last_acked_revision, updated_at)
         VALUES (?, ?, ?, ?, ?, UTC_TIMESTAMP())
         ON DUPLICATE KEY UPDATE
            username = VALUES(username),
            last_local_seq = GREATEST(last_local_seq, VALUES(last_local_seq)),
            last_acked_revision = GREATEST(last_acked_revision, VALUES(last_acked_revision)),
            updated_at = UTC_TIMESTAMP()'
    );
    $stmt->execute([
        $deviceId,
        $shopId,
        $username,
        max(0, $lastLocalSeq),
        max(1, $lastAckedRevision),
    ]);
    return fetch_sync_device_checkpoint($pdo, $deviceId, $shopId) ?? [
        'deviceId' => $deviceId,
        'shopId' => $shopId,
        'username' => $username,
        'lastLocalSeq' => max(0, $lastLocalSeq),
        'lastAckedRevision' => max(1, $lastAckedRevision),
        'updatedAt' => gmdate('Y-m-d H:i:s'),
    ];
}

function get_store_revision(PDO $pdo, bool $forUpdate = false): int
{
    $sql = 'SELECT setting_value FROM app_settings WHERE setting_key = ? LIMIT 1' . ($forUpdate ? ' FOR UPDATE' : '');
    $stmt = $pdo->prepare($sql);
    $stmt->execute(['store_revision']);
    $raw = $stmt->fetchColumn();
    return is_numeric($raw) ? max(1, (int) $raw) : 1;
}

function bump_store_revision(PDO $pdo, array $changeEvents = []): int
{
    $raw = lock_app_setting_row_for_update($pdo, 'store_revision', '1');
    $current = is_numeric($raw) ? max(1, (int) $raw) : 1;
    $next = $current + 1;
    $stmt = $pdo->prepare('UPDATE app_settings SET setting_value = ? WHERE setting_key = ?');
    $stmt->execute([(string) $next, 'store_revision']);
    foreach ($changeEvents as $ev) {
        if (!is_array($ev) || empty($ev['entityType'])) {
            continue;
        }
        record_sync_change_event(
            $pdo,
            $next,
            (string) $ev['entityType'],
            (string) ($ev['entityId'] ?? ''),
            (string) ($ev['shopId'] ?? ''),
            (string) ($ev['actionType'] ?? ''),
            (string) ($ev['actor'] ?? ''),
            isset($ev['payload']) && is_array($ev['payload']) ? $ev['payload'] : null
        );
    }
    return $next;
}

/**
 * Atomic HQ -> Shop allocation transaction shared by production api/delta.php.
 * Supports an optional neutral checkpoint callback strictly for isolated integration rollback tests.
 */
function allocate_stock_transaction(PDO $pdo, array $auth, array $body, ?callable $onCheckpoint = null, bool $throwOnError = false): array
{
    $fail = static function (string $msg, int $status, string $code = '') use ($throwOnError): never {
        if ($throwOnError) {
            throw new ApiHttpException($msg, $status, $code);
        }
        json_error($msg, $status);
    };
    $productId = (string) ($body['productId'] ?? '');
    $allocList = $body['allocations'] ?? (isset($body['allocation']) && is_array($body['allocation']) ? [$body['allocation']] : []);
    if ($productId === '' || !is_array($allocList) || empty($allocList)) {
        $fail('Invalid allocation payload.', 400);
    }

    $opStoreScope = resolve_authenticated_store_scope($auth);
    $opId = extract_operation_id($body);
    $opFingerprint = $opId !== '' ? compute_request_fingerprint('allocate_stock', $body) : '';
    ensure_relational_stock_tables($pdo);
    ensure_sync_operation_receipts_table($pdo);
    ensure_sync_hybrid_tables($pdo);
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

                $allocChangeEvents = [
                    ['entityType' => 'products', 'entityId' => $productId, 'shopId' => '__hq__', 'actionType' => 'allocate_stock', 'actor' => (string) ($auth['username'] ?? '')],
                ];
                $touchedShops = [];
                foreach ($pendingAllocs as $item) {
                    $tSid = (string) $item['toShopId'];
                    $allocChangeEvents[] = ['entityType' => 'allocations', 'entityId' => (string) $item['id'], 'shopId' => $tSid, 'actionType' => 'allocate_stock', 'actor' => (string) ($auth['username'] ?? '')];
                    if (!isset($touchedShops[$tSid])) {
                        $touchedShops[$tSid] = true;
                        $allocChangeEvents[] = ['entityType' => 'products', 'entityId' => $productId, 'shopId' => $tSid, 'actionType' => 'allocate_stock', 'actor' => (string) ($auth['username'] ?? '')];
                        $allocChangeEvents[] = ['entityType' => 'shopStockBalances', 'entityId' => "{$tSid}:{$productId}", 'shopId' => $tSid, 'actionType' => 'allocate_stock', 'actor' => (string) ($auth['username'] ?? '')];
                    }
                }
                $rev = bump_store_revision($pdo, $allocChangeEvents);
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
            $fail((string) $txOutcome['error']['message'], (int) $txOutcome['error']['status']);
        }
    } catch (DomainException $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        release_operation_mutex($pdo, $opMutex);
        $opMutex = '';
        if ($throwOnError) throw $e;
        json_error($e->getMessage(), 409);
    } catch (InvalidArgumentException $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        release_operation_mutex($pdo, $opMutex);
        $opMutex = '';
        if ($throwOnError) throw $e;
        json_error($e->getMessage(), 422);
    } catch (PDOException $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        release_operation_mutex($pdo, $opMutex);
        $opMutex = '';
        error_log('Barakah allocate stock PDO error: ' . $e->getMessage());
        if ($throwOnError) throw $e;
        json_error('Failed to allocate stock.', 500);
    } catch (Throwable $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        release_operation_mutex($pdo, $opMutex);
        $opMutex = '';
        if ($e instanceof ApiHttpException || $e instanceof ForbiddenException) {
            throw $e;
        }
        error_log('Barakah allocate stock error: ' . $e->getMessage());
        if ($throwOnError) throw $e;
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
function authorize_operation_receipt_access(PDO $pdo, array $auth, string $opType, array $resultPayload, string $rowStoreId = '', bool $throwOnError = false): void
{
    $deny = static function (string $msg) use ($throwOnError): never {
        if ($throwOnError) {
            throw new ForbiddenException($msg);
        }
        json_error($msg, 403);
    };
    $reqPerm = static function (string ...$keys) use ($pdo, $auth, $throwOnError): void {
        if ($throwOnError) {
            check_permission_or_throw($pdo, $auth, ...$keys);
            return;
        }
        require_permission($pdo, $auth, ...$keys);
    };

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
        'upsert_shop_rent_config',
        'pay_shop_rent',
        'reverse_expense',
        'settle_staff_salary',
    ];
    if (in_array($opType, $adminOnlyOps, true)) {
        $deny('Forbidden: Administrator authorization required for this operation receipt.');
    }
    if ($opType === 'upsert_staff_allocation') {
        $reqPerm('manageShopShifts');
        $allocShop = (string) ($resultPayload['shopId'] ?? ($rowStoreId !== '' && $rowStoreId !== '__hq__' ? $rowStoreId : ''));
        if ($allocShop === '' || $allocShop !== $userShop) {
            $deny('Forbidden: cannot inspect or modify staff shifts outside your assigned shop.');
        }
        return;
    }
    if (in_array($opType, ['upsert_eb_config', 'record_eb_bill', 'pay_eb_bill'], true)) {
        $reqPerm('manageShopExpenses');
        $ebShop = (string) ($resultPayload['shopId'] ?? ($rowStoreId !== '' && $rowStoreId !== '__hq__' ? $rowStoreId : ''));
        if ($ebShop === '' || $ebShop !== $userShop) {
            $deny('Forbidden: cannot access EB bills outside your assigned shop.');
        }
        return;
    }
    if (in_array($opType, ['purchase_inward', 'create_purchase_order', 'confirm_grn'], true)) {
        $reqPerm('purchaseInformation');
        $targetLoc = (string) (
            $resultPayload['purchase']['targetLocation']
            ?? $resultPayload['purchaseOrder']['targetLocation']
            ?? $resultPayload['grn']['targetLocation']
            ?? $resultPayload['targetLocation']
            ?? ($rowStoreId !== '' && $rowStoreId !== '__hq__' ? $rowStoreId : 'Central')
        );
        if ($targetLoc === '' || strcasecmp($targetLoc, 'Central') === 0 || $targetLoc !== $userShop) {
            $deny('Forbidden: cannot inspect operation receipts outside your assigned branch.');
        }
        return;
    }
    if ($opType === 'pos_bill') {
        $reqPerm('salesInformation');
        $billShop = (string) ($resultPayload['shopId'] ?? ($rowStoreId !== '' && $rowStoreId !== '__hq__' ? $rowStoreId : ''));
        if ($billShop !== '' && $billShop !== $userShop) {
            $deny('Forbidden: cannot inspect another branch receipt.');
        }
        return;
    }
    if ($opType === 'shop_transfer') {
        $reqPerm('stockUpdate', 'salesInformation');
        $fromShop = (string) ($resultPayload['fromShopId'] ?? '');
        $toShop = (string) ($resultPayload['toShopId'] ?? '');
        if ($userShop === '' || (($fromShop !== '' || $toShop !== '') ? ($fromShop !== $userShop && $toShop !== $userShop) : ($rowStoreId !== '' && $rowStoreId !== $userShop))) {
            $deny('Forbidden: cannot inspect transfer receipts for unrelated shops.');
        }
        return;
    }
    if ($opType === 'return_to_hq') {
        $reqPerm('stockUpdate');
        $retShop = (string) ($resultPayload['shopId'] ?? ($rowStoreId !== '' && $rowStoreId !== '__hq__' ? $rowStoreId : ''));
        if ($retShop === '' || $retShop !== $userShop) {
            $deny('Forbidden: cannot inspect another branch return receipt.');
        }
        return;
    }
    if ($opType === 'purchase_return') {
        $reqPerm('purchaseReturnInformation');
        $retShop = (string) ($resultPayload['shopId'] ?? ($rowStoreId !== '' && $rowStoreId !== '__hq__' ? $rowStoreId : ''));
        if ($retShop === '' || $retShop !== $userShop) {
            $deny('Forbidden: cannot inspect another branch purchase return receipt.');
        }
        return;
    }
    if ($opType === 'convert_stock') {
        $reqPerm('stockConvertor');
        $convShop = (string) ($resultPayload['shopId'] ?? ($rowStoreId !== '' && $rowStoreId !== '__hq__' ? $rowStoreId : ''));
        if ($convShop === '' || $convShop !== $userShop) {
            $deny('Forbidden: cannot inspect another branch conversion receipt.');
        }
        return;
    }
    if ($opType === 'cancel_return_bill') {
        $reqPerm('salesReturnInformation');
        if ($rowStoreId !== $userShop) {
            $deny('Forbidden: cannot inspect another branch sales return receipt.');
        }
        return;
    }
    if ($opType === 'record_pos_event') {
        $evType = (string) ($resultPayload['recorded'] ?? '');
        if ($evType === 'sales_return') {
            $reqPerm('salesReturnInformation');
        } elseif ($evType === 'customer_receipt') {
            $reqPerm('receiptInformation');
        } elseif ($evType === 'expense') {
            $reqPerm('voucherInformation', 'salesInformation', 'manageShopExpenses');
        } elseif ($evType === 'denomination') {
            $reqPerm('salesInformation', 'voucherInformation', 'accountsReports');
        } else {
            $deny('Forbidden: unauthorized POS event receipt.');
        }
        if ($rowStoreId !== $userShop) {
            $deny('Forbidden: cannot inspect another branch POS event receipt.');
        }
        return;
    }
    if ($opType === 'vendor_payment') {
        $reqPerm('paymentInformation');
        if ($rowStoreId !== $userShop) {
            $deny('Forbidden: cannot inspect another branch payment receipt.');
        }
        return;
    }
    if ($opType === 'upsert_vendor') {
        $reqPerm('addSupplier');
        return;
    }
    if ($opType === 'upsert_customer') {
        $reqPerm('addCustomer');
        if ($rowStoreId !== '' && $rowStoreId !== '__hq__' && $rowStoreId !== $userShop) {
            $deny('Forbidden: cannot inspect another branch customer receipt.');
        }
        return;
    }
    $deny('Forbidden: operation receipt access denied.');
}

/**
 * Server-side cost & ledger redaction for restricted users across store, sync, and live poll endpoints.
 */
function redact_store_financial_costs(array $payload, bool $canViewCosts, string $billCostScopeShopId = ''): array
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
            $billSid = (string) ($bill['shopId'] ?? '');
            $keepOwnShopBillCost = ($billCostScopeShopId !== '' && $billSid === $billCostScopeShopId);
            if (!$keepOwnShopBillCost) {
                unset($bill['costTotal']);
            }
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
    if (($auth['level'] ?? '') === 'Administrator') {
        return redact_store_financial_costs($payload, $canViewFinancialCosts);
    }

    $branchShopId = (string) ($auth['shopId'] ?? '');
    $perms = get_user_permissions($pdo, (string) ($auth['username'] ?? ''), (string) ($auth['level'] ?? 'User'));
    $canMgrStaff = !empty($perms['viewShopStaff']) || !empty($perms['manageShopShifts']) || !empty($perms['viewShopSalary']);
    $canMgrSalary = !empty($perms['viewShopSalary']);
    $canMgrExpense = !empty($perms['manageShopExpenses']) || !empty($perms['viewShopProfit']);
    $canMgrRent = !empty($perms['viewShopRent']) || !empty($perms['viewShopProfit']);
    $canMgrProfit = !empty($perms['viewShopProfit']);
    $payload = redact_store_financial_costs($payload, $canViewFinancialCosts, $canMgrProfit ? $branchShopId : '');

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
    $canStaff = !empty($perms['salesInformation']) || !empty($perms['stockUpdate']) || !empty($perms['redemption']) || $canMgrStaff;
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
        || !empty($perms['accountsReports'])
        || $canMgrProfit;
    $canSalesReturns = !empty($perms['salesReturnInformation']) || !empty($perms['salesReturnReport']);
    $canCashOps = !empty($perms['salesInformation']) || !empty($perms['voucherInformation']) || !empty($perms['accountsReports']) || $canMgrExpense;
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
                static function (array $st) use ($canMgrSalary): array {
                    if (!$canMgrSalary) {
                        $st['basePay'] = 0.0;
                        $st['payType'] = '';
                    }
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

    $payload['staffAdvances'] = ($canMgrSalary && isset($payload['staffAdvances']) && is_array($payload['staffAdvances']))
        ? array_values(array_filter(
            $payload['staffAdvances'],
            static fn($a) => is_array($a) && (string) ($a['shopId'] ?? '') === $branchShopId
        ))
        : [];
    foreach ([
        'shopRentConfigs' => $canMgrRent,
        'shopRentPayments' => $canMgrRent,
        'ebConfigs' => $canMgrExpense,
        'ebBills' => $canMgrExpense,
        'staffAllocations' => $canMgrStaff,
        'staffSalarySettlements' => ($canMgrSalary || $canMgrProfit),
    ] as $cr03Key => $isPermitted) {
        if (isset($payload[$cr03Key]) && is_array($payload[$cr03Key])) {
            $payload[$cr03Key] = $isPermitted
                ? array_values(array_filter(
                    $payload[$cr03Key],
                    static fn($r) => is_array($r) && (string) ($r['shopId'] ?? '') === $branchShopId
                ))
                : [];
        }
    }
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
function purchase_inward_transaction(PDO $pdo, array $auth, array $body, ?callable $onCheckpoint = null, bool $throwOnError = false): array
{
    $fail = static function (string $msg, int $status, string $code = '') use ($throwOnError): never {
        if ($throwOnError) {
            throw new ApiHttpException($msg, $status, $code);
        }
        json_error($msg, $status);
    };
    $prod = $body['product'] ?? null;
    $vendor = $body['vendor'] ?? null;
    $pur = $body['purchase'] ?? null;
    $createProduct = !empty($body['createProduct']);
    if (!is_array($pur)) {
        $fail('Invalid purchase inward payload.', 400);
    }

    $productId = trim((string) ($pur['productId'] ?? (is_array($prod) ? ($prod['id'] ?? '') : '')));
    $vendorId = trim((string) ($pur['vendorId'] ?? (is_array($vendor) ? ($vendor['id'] ?? '') : '')));
    $purId = trim((string) ($pur['id'] ?? ''));
    if ($productId === '') {
        $fail('Product ID is required for stock receiving.', 400);
    }
    if ($vendorId === '') {
        $fail('A valid supplier from Supplier Masters is required for stock receiving.', 422);
    }
    if ($createProduct && (!is_array($prod) || empty($prod['id']) || trim((string) ($prod['name'] ?? '')) === '')) {
        $fail('Complete product details are required when creating a new product with stock receiving.', 422);
    }
    if ($createProduct && ($auth['level'] ?? '') !== 'Administrator') {
        $fail('Only Administrator can create new shared Master products.', 403);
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
                    'packContentUnit' => $prodMeta['packContentUnit'] ?? null,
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

                $purShopScope = $targetLocation === 'Central' ? '__hq__' : $targetLocation;
                $purChangeEvents = [
                    ['entityType' => 'purchases', 'entityId' => $localPurId, 'shopId' => $purShopScope, 'actionType' => 'purchase_inward', 'actor' => $actor],
                    ['entityType' => 'products', 'entityId' => $productId, 'shopId' => $purShopScope, 'actionType' => 'purchase_inward', 'actor' => $actor],
                    ['entityType' => 'vendors', 'entityId' => $vendorId, 'shopId' => '', 'actionType' => 'purchase_inward', 'actor' => $actor],
                ];
                if ($targetLocation !== 'Central') {
                    $purChangeEvents[] = ['entityType' => 'shopStockBalances', 'entityId' => "{$targetLocation}:{$productId}", 'shopId' => $targetLocation, 'actionType' => 'purchase_inward', 'actor' => $actor];
                }
                if ($recordedUpfrontVp !== null) {
                    $purChangeEvents[] = ['entityType' => 'vendorPayments', 'entityId' => (string) $recordedUpfrontVp['id'], 'shopId' => '', 'actionType' => 'purchase_inward', 'actor' => $actor];
                }
                $rev = bump_store_revision($pdo, $purChangeEvents);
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
                    $fail("Operation ID '{$operationId}' collided with an existing purchase transaction.", 409);
                }
            }
            throw $e;
        }
        if (isset($txOutcome['error'])) {
            release_operation_mutex($pdo, $opMutex);
            $opMutex = '';
            $fail((string) $txOutcome['error']['message'], (int) $txOutcome['error']['status']);
        }
    } catch (DomainException $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        release_operation_mutex($pdo, $opMutex);
        $opMutex = '';
        if ($throwOnError) throw $e;
        json_error($e->getMessage(), 409);
    } catch (InvalidArgumentException $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        release_operation_mutex($pdo, $opMutex);
        $opMutex = '';
        if ($throwOnError) throw $e;
        json_error($e->getMessage(), 422);
    } catch (PDOException $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        release_operation_mutex($pdo, $opMutex);
        $opMutex = '';
        error_log('Barakah purchase inward PDO error: ' . $e->getMessage());
        if ($throwOnError) throw $e;
        json_error('Failed to record purchase inward.', 500);
    } catch (Throwable $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        release_operation_mutex($pdo, $opMutex);
        $opMutex = '';
        if ($e instanceof ApiHttpException || $e instanceof ForbiddenException) {
            throw $e;
        }
        error_log('Barakah purchase inward error: ' . $e->getMessage());
        if ($throwOnError) throw $e;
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

/**
 * Shared atomic runner with advisory mutex, bounded deadlock retry, receipt idempotency,
 * unknown-commit reconciliation, and revisioned sync_change_log emission.
 */
function run_idempotent_tx_operation(
    PDO $pdo,
    array $auth,
    string $opType,
    string $mutexKey,
    string $opStoreKey,
    string $operationId,
    string $fingerprint,
    bool $throwOnError,
    string $defaultErrorMessage,
    callable $txCallback
): array {
    ensure_all_runtime_tables($pdo);
    $opMutex = $operationId !== '' ? acquire_operation_mutex($pdo, $mutexKey) : '';
    $commitPending = false;
    $txResult = null;
    try {
        try {
            run_with_deadlock_retry($pdo, static function (int $attempt) use (
                $pdo,
                $auth,
                $opType,
                $opStoreKey,
                $operationId,
                $fingerprint,
                $txCallback,
                &$commitPending,
                &$txResult
            ): void {
                $txResult = null;
                $pdo->beginTransaction();
                if ($operationId !== '') {
                    $replayed = check_sync_operation_receipt($pdo, $opStoreKey, $operationId, $opType, $fingerprint);
                    if ($replayed !== null) {
                        $curRev = get_store_revision($pdo);
                        $pdo->commit();
                        $canViewCosts = can_view_financial_costs_for_auth($pdo, $auth);
                        $replayRes = is_array($replayed['result'] ?? null)
                            ? redact_financial_costs_recursive($replayed['result'], $canViewCosts)
                            : ['action' => $opType];
                        $replayRes['idempotent'] = true;
                        $replayRes['storeRevision'] = (int) ($replayRes['storeRevision'] ?? $curRev);
                        $txResult = $replayRes;
                        return;
                    }
                }

                $outcome = $txCallback($pdo, $attempt);
                if (!empty($outcome['alreadyIdempotent'])) {
                    $curRev = get_store_revision($pdo);
                    $pdo->commit();
                    $resp = is_array($outcome['response'] ?? null) ? $outcome['response'] : ['action' => $opType];
                    $resp['storeRevision'] = (int) ($resp['storeRevision'] ?? $curRev);
                    $txResult = $resp;
                    return;
                }

                $changeEvents = is_array($outcome['changeEvents'] ?? null) ? $outcome['changeEvents'] : [];
                $rev = bump_store_revision($pdo, $changeEvents);
                $resp = is_array($outcome['response'] ?? null) ? $outcome['response'] : ['action' => $opType];
                $resp['storeRevision'] = $rev;

                if ($operationId !== '') {
                    $receiptPayload = is_array($outcome['receiptPayload'] ?? null) ? $outcome['receiptPayload'] : $resp;
                    $receiptPayload['storeRevision'] = $rev;
                    record_sync_operation_receipt(
                        $pdo,
                        $opStoreKey,
                        $operationId,
                        $opType,
                        $fingerprint,
                        (string) ($outcome['entityId'] ?? $operationId),
                        $receiptPayload
                    );
                }

                $commitPending = true;
                $pdo->commit();
                $commitPending = false;
                $txResult = $resp;
            }, 4, $commitPending);
        } catch (PDOException $e) {
            if ($pdo->inTransaction()) {
                $pdo->rollBack();
            }
            if ($operationId !== '' && ($commitPending || is_unknown_commit_outcome_pdo_exception($e) || (int) ($e->errorInfo[1] ?? 0) === 1062)) {
                $lookupPdo = $pdo;
                if (is_unknown_commit_outcome_pdo_exception($e)) {
                    try {
                        $lookupPdo = get_pdo();
                    } catch (Throwable) {
                        $lookupPdo = $pdo;
                    }
                }
                $won = read_sync_operation_receipt_readonly($lookupPdo, $opStoreKey, $operationId, $opType, $fingerprint);
                if ($won !== null) {
                    $canViewCosts = can_view_financial_costs_for_auth($lookupPdo, $auth);
                    $replayRes = is_array($won['result'] ?? null)
                        ? redact_financial_costs_recursive($won['result'], $canViewCosts)
                        : ['action' => $opType];
                    $replayRes['idempotent'] = true;
                    $replayRes['storeRevision'] = (int) ($replayRes['storeRevision'] ?? get_store_revision($lookupPdo));
                    return $replayRes;
                }
                if ((int) ($e->errorInfo[1] ?? 0) === 1062) {
                    throw new DomainException("Duplicate record ID conflict detected for '{$opType}'; refresh before retrying.");
                }
            }
            throw $e;
        }
    } catch (ForbiddenException $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        if ($throwOnError) throw $e;
        json_error($e->getMessage(), 403);
    } catch (DomainException $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        if ($throwOnError) throw $e;
        json_error($e->getMessage(), 409);
    } catch (InvalidArgumentException $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        if ($throwOnError) throw $e;
        json_error($e->getMessage(), 422);
    } catch (ApiHttpException $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        if ($throwOnError) throw $e;
        json_error($e->getMessage(), $e->httpStatus, $e->errorCode !== '' ? ['code' => $e->errorCode] : []);
    } catch (PDOException $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        error_log("Barakah {$opType} PDO error: " . $e->getMessage());
        if ($throwOnError) throw $e;
        json_error($defaultErrorMessage, 500);
    } catch (Throwable $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        error_log("Barakah {$opType} error: " . $e->getMessage());
        if ($throwOnError) throw $e;
        json_error($defaultErrorMessage, 500);
    } finally {
        release_operation_mutex($pdo, $opMutex);
    }

    return is_array($txResult) ? $txResult : ['action' => $opType, 'storeRevision' => get_store_revision($pdo)];
}

function record_pos_event_transaction(PDO $pdo, array $auth, array $body, bool $throwOnError = false): array
{
    $fail = static function (string $msg, int $status) use ($throwOnError): never {
        if ($throwOnError) {
            throw new ApiHttpException($msg, $status);
        }
        json_error($msg, $status);
    };
    $type = api_str($body['type'] ?? '', 'Event type', 64);
    $data = $body['data'] ?? [];
    if (!is_array($data)) {
        $fail('Invalid event data.', 400);
    }

    $reqShopId = isset($data['shopId']) ? trim((string) $data['shopId']) : '';
    if (($auth['level'] ?? '') !== 'Administrator' && $reqShopId !== '' && $reqShopId !== (string) ($auth['shopId'] ?? '')) {
        if ($throwOnError) {
            throw new ForbiddenException('Forbidden: cannot record POS events for another shop.');
        }
        json_error('Forbidden: cannot record POS events for another shop.', 403);
    }
    $shopId = (($auth['level'] ?? '') === 'Administrator' && $reqShopId !== '')
        ? $reqShopId
        : (string) ($auth['shopId'] ?? '');

    try {
        if ($type === 'sales_return') {
            check_permission_or_throw($pdo, $auth, 'salesReturnInformation');
        } elseif ($type === 'customer_receipt') {
            check_permission_or_throw($pdo, $auth, 'receiptInformation');
        } elseif ($type === 'expense') {
            check_permission_or_throw($pdo, $auth, 'voucherInformation', 'salesInformation', 'manageShopExpenses');
        } elseif ($type === 'denomination') {
            check_permission_or_throw($pdo, $auth, 'salesInformation', 'voucherInformation', 'accountsReports');
        } else {
            $fail('Unknown POS event type.', 400);
        }
    } catch (ForbiddenException $e) {
        if ($throwOnError) throw $e;
        json_error($e->getMessage(), 403);
    }

    $rawEventOpId = extract_operation_id($body);
    $eventIdHint = trim((string) ($data['id'] ?? ''));
    $operationId = $rawEventOpId !== '' ? $rawEventOpId : ($eventIdHint !== '' ? substr($type . ':' . $eventIdHint, 0, 64) : '');
    $opStoreKey = resolve_authenticated_store_scope($auth);
    $fpBody = $body;
    unset($fpBody['operationId'], $fpBody['opId']);
    $fingerprint = compute_request_fingerprint('record_pos_event:' . $type, $fpBody);
    $actor = (string) ($auth['username'] ?? 'POS');

    return run_idempotent_tx_operation(
        $pdo,
        $auth,
        'record_pos_event',
        "delta:{$opStoreKey}:{$operationId}",
        $opStoreKey,
        $operationId,
        $fingerprint,
        $throwOnError,
        'Failed to record POS event.',
        static function (PDO $pdo) use ($auth, $type, $data, $shopId, $opStoreKey, $operationId, $actor): array {
            $changeEvents = [];
            $entityId = (string) ($data['id'] ?? ($type . '-' . $opStoreKey));
            if ($type === 'sales_return') {
                $retId = api_str($data['id'] ?? ('sr-' . time()), 'Sales return ID', 64);
                if ($retId === '') {
                    throw new InvalidArgumentException('Sales return ID is required.');
                }
                $entityId = $retId;
                $retAmtVal = parse_supported_decimal($data['amount'] ?? 0, 'Sales return amount', 2, 9999999999.99, true);
                $origBillNo = api_str($data['originalBillNo'] ?? '', 'Original bill number', 64);
                $retCustCode = strtoupper(trim((string) ($data['customerCode'] ?? '')));

                if ($retCustCode !== '' && $retCustCode !== 'F1') {
                    $pdo->prepare('SELECT code FROM customers WHERE code = ? LIMIT 1 FOR UPDATE')->execute([$retCustCode]);
                }
                if ($origBillNo !== '' && ($auth['level'] ?? '') !== 'Administrator') {
                    $selOrigBill = $pdo->prepare('SELECT shop_id FROM bills WHERE UPPER(bill_no) = UPPER(?) LIMIT 1 FOR UPDATE');
                    $selOrigBill->execute([$origBillNo]);
                    $origBillShop = $selOrigBill->fetchColumn();
                    if ($origBillShop !== false && (string) $origBillShop !== $shopId) {
                        throw new ForbiddenException('Forbidden: cannot process sales return against another branch bill.');
                    }
                }
                $selRetExists = $pdo->prepare('SELECT id, shop_id FROM sales_returns WHERE id = ? LIMIT 1 FOR UPDATE');
                $selRetExists->execute([$retId]);
                $existingRetRow = $selRetExists->fetch();
                if ($existingRetRow && ($auth['level'] ?? '') !== 'Administrator' && (string) ($existingRetRow['shop_id'] ?? '') !== $shopId) {
                    throw new ForbiddenException('Forbidden: sales return belongs to another shop.');
                }
                $retAlreadyExists = (bool) $existingRetRow;

                $restockItems = !$retAlreadyExists && is_array($data['restockItems'] ?? null) ? $data['restockItems'] : [];
                $sortedRestockItems = $restockItems;
                usort($sortedRestockItems, static fn($a, $b): int => strcmp((string) ($a['productId'] ?? ''), (string) ($b['productId'] ?? '')));
                $sortedRestockPids = [];
                foreach ($sortedRestockItems as $ri) {
                    if (is_array($ri) && !empty($ri['productId'])) {
                        $pid = (string) $ri['productId'];
                        $sortedRestockPids[$pid] = $pid;
                    }
                }
                ksort($sortedRestockPids, SORT_STRING);
                if (!empty($sortedRestockPids)) {
                    $selPreP = $pdo->prepare('SELECT id FROM products WHERE id = ? LIMIT 1 FOR UPDATE');
                    $selPreBal = $pdo->prepare('SELECT qty FROM shop_stock_balances WHERE shop_id = ? AND product_id = ? LIMIT 1 FOR UPDATE');
                    foreach ($sortedRestockPids as $pid) {
                        $selPreP->execute([$pid]);
                        $selPreP->fetch();
                    }
                    foreach ($sortedRestockPids as $pid) {
                        $selPreBal->execute([$shopId, $pid]);
                        $selPreBal->fetch();
                    }
                }

                $pdo->prepare(
                    'INSERT INTO sales_returns (id, return_no, original_bill_no, date, shop_id, shop_name, customer_name, amount, reason)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                     ON DUPLICATE KEY UPDATE amount = VALUES(amount), reason = VALUES(reason)'
                )->execute([
                    $retId,
                    api_str($data['returnNo'] ?? 'SR', 'Return number', 64, 'SR'),
                    $origBillNo,
                    api_str($data['date'] ?? date('Y-m-d'), 'Return date', 32, date('Y-m-d')),
                    $shopId,
                    api_str($data['shopName'] ?? 'Barakah Main Store', 'Shop name', 160, 'Barakah Main Store'),
                    api_str($data['customerName'] ?? 'CASH', 'Customer name', 160, 'CASH'),
                    $retAmtVal,
                    api_str($data['reason'] ?? 'POS Sales Return', 'Return reason', 255, 'POS Sales Return'),
                ]);
                $changeEvents[] = ['entityType' => 'salesReturns', 'entityId' => $retId, 'shopId' => $shopId, 'actionType' => 'sales_return', 'actor' => $actor];

                if (!$retAlreadyExists) {
                    if (!empty($sortedRestockItems)) {
                        $erpStateRet = load_app_setting_json($pdo, 'erp_state');
                        $erpBaseUnitsRet = is_array($erpStateRet['baseUnits'] ?? null) ? $erpStateRet['baseUnits'] : [];
                        $selP = $pdo->prepare('SELECT unit, extra_rates_json, shop_stocks_json FROM products WHERE id = ? FOR UPDATE');
                        $updP = $pdo->prepare('UPDATE products SET current_stock = ?, shop_stocks_json = ? WHERE id = ?');
                        foreach ($sortedRestockItems as $ri) {
                            if (!is_array($ri) || empty($ri['productId'])) continue;
                            $pid = (string) $ri['productId'];
                            $selP->execute([$pid]);
                            $pr = $selP->fetch();
                            if (!$pr) continue;
                            $pMetaRet = decode_product_meta($pr['extra_rates_json'] ?? null);
                            $prodBaseUnitRet = trim((string) ($pr['unit'] ?? 'Nos')) ?: 'Nos';
                            $prodBaseUnitIdRet = (string) ($pMetaRet['baseUnitId'] ?? '');
                            if (empty($ri['isHistoricalReversal']) && isset($ri['qty'])) {
                                $retUnit = trim((string) ($ri['unit'] ?? '')) ?: $prodBaseUnitRet;
                                validate_selling_quantity_for_unit((float) $ri['qty'], $retUnit, 'Return item quantity', $erpBaseUnitsRet, $prodBaseUnitIdRet, $prodBaseUnitRet);
                            }
                            $addMilli = parse_supported_stock_milli($ri['baseQty'] ?? 0, 'Return base quantity', false);
                            $addBase = from_milli($addMilli);
                            $shops = json_decode((string) ($pr['shop_stocks_json'] ?? '{}'), true);
                            if (!is_array($shops)) $shops = [];
                            $nextShopQty = from_milli(to_milli((float) ($shops[$shopId] ?? 0)) + to_milli($addBase));
                            $shops[$shopId] = $nextShopQty;
                            sync_relational_shop_balance($pdo, $shopId, $pid, $nextShopQty);
                            $updP->execute([sum_shop_stocks($shops), json_encode($shops, JSON_UNESCAPED_UNICODE), $pid]);
                            record_stock_movement(
                                $pdo,
                                'SALES_RETURN',
                                $pid,
                                'CUSTOMER',
                                $shopId,
                                $addBase,
                                $retId,
                                $actor,
                                'Sales Return #' . (string) ($data['returnNo'] ?? $retId)
                            );
                            $changeEvents[] = ['entityType' => 'products', 'entityId' => $pid, 'shopId' => $shopId, 'actionType' => 'sales_return', 'actor' => $actor];
                            $changeEvents[] = ['entityType' => 'shopStockBalances', 'entityId' => "{$shopId}:{$pid}", 'shopId' => $shopId, 'actionType' => 'sales_return', 'actor' => $actor];
                        }
                    }
                    $retAmt = max(0.0, $retAmtVal);
                    if ($retCustCode !== '' && $retCustCode !== 'F1' && $retAmt > 0.0) {
                        $pdo->prepare('UPDATE customers SET balance = GREATEST(0, balance - ?) WHERE code = ? LIMIT 1')
                            ->execute([$retAmt, $retCustCode]);
                        $changeEvents[] = ['entityType' => 'customers', 'entityId' => $retCustCode, 'shopId' => '', 'actionType' => 'sales_return', 'actor' => $actor];
                    }
                }
            } elseif ($type === 'expense') {
                $expId = api_str($data['id'] ?? ('exp-' . time()), 'Expense ID', 64);
                if ($expId === '') {
                    throw new InvalidArgumentException('Expense ID is required.');
                }
                $entityId = $expId;
                $selExp = $pdo->prepare('SELECT shop_id FROM expenses WHERE id = ? LIMIT 1 FOR UPDATE');
                $selExp->execute([$expId]);
                $existingExpShop = $selExp->fetchColumn();
                if ($existingExpShop !== false && ($auth['level'] ?? '') !== 'Administrator' && (string) $existingExpShop !== $shopId) {
                    throw new ForbiddenException('Forbidden: expense record belongs to another shop.');
                }
                $expAmt = parse_supported_decimal($data['amount'] ?? 0, 'Expense amount', 2, 9999999999.99, false);
                $expStatus = (($data['status'] ?? '') === 'Reversed') ? 'Reversed' : 'Recognized';
                $pdo->prepare(
                    'INSERT INTO expenses (id, date, title, category, shop_id, amount, status, source_module, source_ref_id, payment_mode, notes, created_by, operation_id)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                     ON DUPLICATE KEY UPDATE amount = VALUES(amount), title = VALUES(title), shop_id = VALUES(shop_id), category = VALUES(category)'
                )->execute([
                    $expId,
                    api_str($data['date'] ?? date('Y-m-d'), 'Expense date', 32, date('Y-m-d')),
                    api_str($data['title'] ?? 'POS Expense', 'Expense title', 255, 'POS Expense'),
                    api_str($data['category'] ?? 'POS', 'Expense category', 120, 'POS'),
                    $shopId,
                    $expAmt,
                    $expStatus,
                    isset($data['sourceModule']) ? api_str($data['sourceModule'], 'Source module', 48) : 'POS',
                    isset($data['sourceRefId']) ? api_str($data['sourceRefId'], 'Source ref ID', 96) : null,
                    isset($data['paymentMode']) ? api_str($data['paymentMode'], 'Payment mode', 24) : null,
                    isset($data['notes']) ? api_str($data['notes'], 'Notes', 255) : null,
                    isset($data['createdBy']) ? api_str($data['createdBy'], 'Created by', 64) : $actor,
                    $operationId !== '' ? $operationId : null,
                ]);
                $changeEvents[] = ['entityType' => 'expenses', 'entityId' => $expId, 'shopId' => $shopId, 'actionType' => 'expense', 'actor' => $actor];
            } elseif ($type === 'denomination') {
                $denId = api_str($data['id'] ?? ('denom-' . time()), 'Denomination ID', 64);
                if ($denId === '') {
                    throw new InvalidArgumentException('Denomination ID is required.');
                }
                $entityId = $denId;
                $selDen = $pdo->prepare('SELECT shop_id FROM denomination_logs WHERE id = ? LIMIT 1 FOR UPDATE');
                $selDen->execute([$denId]);
                $existingDenShop = $selDen->fetchColumn();
                if ($existingDenShop !== false && ($auth['level'] ?? '') !== 'Administrator' && (string) $existingDenShop !== $shopId) {
                    throw new ForbiddenException('Forbidden: denomination log belongs to another shop.');
                }
                $notesTotal = parse_supported_decimal($data['notesTotal'] ?? 0, 'Notes total', 2, 9999999999.99, true);
                $paidIn = parse_supported_decimal($data['paidIn'] ?? 0, 'Paid in', 2, 9999999999.99, true);
                $paidOut = parse_supported_decimal($data['paidOut'] ?? 0, 'Paid out', 2, 9999999999.99, true);
                $closingNet = parse_supported_decimal($data['closingNet'] ?? 0, 'Closing net cash', 2, 9999999999.99, true);
                $denShopId = trim($shopId);
                if ($denShopId === '') {
                    throw new InvalidArgumentException('Shop ID is required for cash denomination tally.');
                }
                $pdo->prepare(
                    'INSERT INTO denomination_logs (id, date, shop_id, cashier, notes_total, paid_in, paid_out, closing_net, note)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                     ON DUPLICATE KEY UPDATE notes_total = VALUES(notes_total), closing_net = VALUES(closing_net), shop_id = VALUES(shop_id)'
                )->execute([
                    $denId,
                    api_str($data['date'] ?? date('Y-m-d'), 'Date', 32, date('Y-m-d')),
                    $denShopId,
                    api_str($data['cashier'] ?? $auth['username'], 'Cashier', 64, (string) $auth['username']),
                    $notesTotal,
                    $paidIn,
                    $paidOut,
                    $closingNet,
                    api_str($data['note'] ?? '', 'Note', 255),
                ]);
                $changeEvents[] = ['entityType' => 'denominationLogs', 'entityId' => $denId, 'shopId' => $denShopId, 'actionType' => 'denomination', 'actor' => $actor];
            } elseif ($type === 'customer_receipt') {
                $custCode = strtoupper(api_str($data['customerCode'] ?? '', 'Customer code', 64));
                if ($custCode === '' || $custCode === 'F1') {
                    throw new InvalidArgumentException('Valid customer code is required for Udhar receipt.');
                }
                $amt = parse_supported_decimal($data['amount'] ?? 0, 'Receipt amount', 2, 9999999999.99, false);
                $payId = api_str($data['id'] ?? ('cpay-' . time()), 'Receipt ID', 64);
                if ($payId === '') {
                    throw new InvalidArgumentException('Receipt payment ID is required.');
                }
                $entityId = $payId;
                $phaseRaw = strtoupper(api_str($data['receiptPhase'] ?? 'RECOVERY', 'Receipt phase', 16, 'RECOVERY'));
                $receiptPhase = in_array($phaseRaw, ['UPFRONT', 'RECOVERY'], true) ? $phaseRaw : 'RECOVERY';

                $sel = $pdo->prepare('SELECT code, balance, name, phone1 FROM customers WHERE code = ? LIMIT 1 FOR UPDATE');
                $sel->execute([$custCode]);
                $cust = $sel->fetch();
                if (!$cust) {
                    throw new InvalidArgumentException("Customer '{$custCode}' not found.");
                }

                $curBalPaise = to_paise($cust['balance'] ?? 0);
                $amtPaise = to_paise($amt);
                if ($amtPaise > $curBalPaise) {
                    throw new InvalidArgumentException(sprintf('Receipt amount ₹%.2f exceeds outstanding Udhar balance ₹%.2f.', from_paise($amtPaise), from_paise($curBalPaise)));
                }

                if ($shopId !== '' && ($auth['level'] ?? '') !== 'Administrator') {
                    $selBills = $pdo->prepare("SELECT id, date, bill_no, shop_id, paid_amount, pending_amount FROM bills WHERE UPPER(customer_code) = ? AND shop_id = ? AND pending_amount > 0 AND status <> 'Cancelled' ORDER BY id ASC FOR UPDATE");
                    $selBills->execute([$custCode, $shopId]);
                } else {
                    $selBills = $pdo->prepare("SELECT id, date, bill_no, shop_id, paid_amount, pending_amount FROM bills WHERE UPPER(customer_code) = ? AND pending_amount > 0 AND status <> 'Cancelled' ORDER BY id ASC FOR UPDATE");
                    $selBills->execute([$custCode]);
                }
                $billRowsToSettle = $selBills->fetchAll();

                $selPay = $pdo->prepare('SELECT id FROM customer_payments WHERE id = ? LIMIT 1 FOR UPDATE');
                $selPay->execute([$payId]);
                if ($selPay->fetchColumn()) {
                    throw new DomainException("Duplicate receipt ID '{$payId}' detected.");
                }

                if ($shopId !== '' && ($auth['level'] ?? '') !== 'Administrator') {
                    $branchPendingPaise = 0;
                    foreach ($billRowsToSettle as $ub) {
                        $branchPendingPaise += max(0, to_paise($ub['pending_amount']));
                    }
                    if ($branchPendingPaise <= 0 || $amtPaise > $branchPendingPaise) {
                        throw new ForbiddenException(sprintf('Receipt amount ₹%.2f exceeds this branch pending credit dues (₹%.2f).', from_paise($amtPaise), from_paise($branchPendingPaise)));
                    }
                }

                usort($billRowsToSettle, static function (array $a, array $b): int {
                    $dc = strcmp((string) ($a['date'] ?? ''), (string) ($b['date'] ?? ''));
                    return $dc !== 0 ? $dc : strcmp((string) ($a['id'] ?? ''), (string) ($b['id'] ?? ''));
                });

                $newBal = from_paise(max(0, $curBalPaise - $amtPaise));
                $pdo->prepare('UPDATE customers SET balance = ? WHERE code = ? LIMIT 1')->execute([$newBal, (string) $cust['code']]);
                $changeEvents[] = ['entityType' => 'customers', 'entityId' => (string) $cust['code'], 'shopId' => '', 'actionType' => 'customer_receipt', 'actor' => $actor];

                $remToSettlePaise = $amtPaise;
                $settledBillNos = [];
                $updBillStmt = $pdo->prepare('UPDATE bills SET paid_amount = ?, pending_amount = ?, status = ? WHERE id = ?');
                foreach ($billRowsToSettle as $ub) {
                    if ($remToSettlePaise <= 0) break;
                    $pendPaise = to_paise($ub['pending_amount']);
                    if ($pendPaise <= 0) continue;
                    $applyPaise = min($pendPaise, $remToSettlePaise);
                    $nextPendPaise = max(0, $pendPaise - $applyPaise);
                    $nextPaidPaise = to_paise($ub['paid_amount']) + $applyPaise;
                    $updBillStmt->execute([from_paise($nextPaidPaise), from_paise($nextPendPaise), $nextPendPaise === 0 ? 'Completed' : 'Credit Pending', $ub['id']]);
                    if (!empty($ub['bill_no'])) {
                        $settledBillNos[] = (string) $ub['bill_no'];
                    }
                    $changeEvents[] = ['entityType' => 'bills', 'entityId' => (string) $ub['id'], 'shopId' => (string) ($ub['shop_id'] ?? $shopId), 'actionType' => 'customer_receipt', 'actor' => $actor];
                    $remToSettlePaise -= $applyPaise;
                }
                $rawBillNo = trim((string) ($data['billNo'] ?? ''));
                $effectiveBillNo = ($rawBillNo === '' || $rawBillNo === 'POS Receipt') && !empty($settledBillNos)
                    ? implode(', ', $settledBillNos)
                    : ($rawBillNo !== '' ? $rawBillNo : 'POS Receipt');

                $methodClean = strtoupper(trim((string) ($data['method'] ?? 'CASH')));
                if (!in_array($methodClean, ['CASH', 'UPI', 'CARD'], true)) {
                    $methodClean = 'CASH';
                }
                $pdo->prepare(
                    'INSERT INTO customer_payments (id, date, time, customer_code, customer_name, customer_phone, bill_no, shop_id, amount, method, balance_after, note, receipt_phase, received_by, operation_id)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
                )->execute([
                    $payId,
                    api_str($data['date'] ?? date('Y-m-d'), 'Date', 32, date('Y-m-d')),
                    api_str($data['time'] ?? date('h:i A'), 'Time', 32, date('h:i A')),
                    (string) $cust['code'],
                    (string) ($cust['name'] ?? ($data['customerName'] ?? $custCode)),
                    (string) ($cust['phone1'] ?? ''),
                    $effectiveBillNo,
                    $shopId !== '' ? $shopId : null,
                    from_paise($amtPaise),
                    $methodClean,
                    $newBal,
                    api_str($data['note'] ?? 'POS Receipt Entry', 'Note', 255, 'POS Receipt Entry'),
                    $receiptPhase,
                    (string) $auth['username'],
                    $operationId !== '' ? $operationId : null,
                ]);
                $changeEvents[] = ['entityType' => 'customerPayments', 'entityId' => $payId, 'shopId' => $shopId, 'actionType' => 'customer_receipt', 'actor' => $actor];
            }

            $resp = ['recorded' => $type, 'shopId' => $shopId];
            return [
                'response' => $resp,
                'receiptPayload' => $resp,
                'entityId' => $entityId,
                'changeEvents' => $changeEvents,
            ];
        }
    );
}

function return_to_hq_transaction(PDO $pdo, array $auth, array $body, bool $throwOnError = false): array
{
    $fail = static function (string $msg, int $status) use ($throwOnError): never {
        if ($throwOnError) {
            throw new ApiHttpException($msg, $status);
        }
        json_error($msg, $status);
    };
    try {
        if (($auth['level'] ?? '') !== 'Administrator') {
            check_permission_or_throw($pdo, $auth, 'stockUpdate');
        }
    } catch (ForbiddenException $e) {
        if ($throwOnError) throw $e;
        json_error($e->getMessage(), 403);
    }

    $productId = api_str($body['productId'] ?? '', 'Product ID', 64);
    $reqShopId = isset($body['shopId']) ? trim((string) $body['shopId']) : '';
    if (($auth['level'] ?? '') !== 'Administrator' && $reqShopId !== '' && $reqShopId !== (string) ($auth['shopId'] ?? '')) {
        if ($throwOnError) {
            throw new ForbiddenException('Forbidden: cannot return stock for another shop.');
        }
        json_error('Forbidden: cannot return stock for another shop.', 403);
    }
    $shopId = (($auth['level'] ?? '') === 'Administrator' && $reqShopId !== '')
        ? $reqShopId
        : (string) ($auth['shopId'] ?? '');
    if ($productId === '' || $shopId === '') {
        $fail('Invalid Shop → HQ return payload.', 400);
    }

    $opStoreKey = resolve_authenticated_store_scope($auth);
    $rawOpId = extract_operation_id($body);
    $operationId = $rawOpId;
    $fpPayload = $body;
    unset($fpPayload['operationId'], $fpPayload['opId']);
    $fingerprint = $operationId !== '' ? compute_request_fingerprint('return_to_hq', $fpPayload) : '';
    $actor = (string) ($auth['username'] ?? 'SYSTEM');

    return run_idempotent_tx_operation(
        $pdo,
        $auth,
        'return_to_hq',
        "delta:{$opStoreKey}:{$operationId}",
        $opStoreKey,
        $operationId,
        $fingerprint,
        $throwOnError,
        'Failed to process Shop → HQ return.',
        static function (PDO $pdo) use ($auth, $body, $productId, $shopId, $rawOpId, $actor): array {
            $retId = array_key_exists('id', $body) ? trim((string) $body['id']) : '';
            if (array_key_exists('id', $body) && $retId === '') {
                throw new InvalidArgumentException('Return reference ID cannot be empty.');
            }
            if ($retId !== '') {
                $selExistingRet = $pdo->prepare('SELECT id, from_location FROM stock_allocations WHERE id = ? LIMIT 1 FOR UPDATE');
                $selExistingRet->execute([$retId]);
                $existingRetAlloc = $selExistingRet->fetch();
                if ($existingRetAlloc) {
                    if (($auth['level'] ?? '') !== 'Administrator' && (string) ($existingRetAlloc['from_location'] ?? '') !== $shopId) {
                        throw new ForbiddenException('Forbidden: return reference ID belongs to another shop.');
                    }
                    return [
                        'alreadyIdempotent' => true,
                        'response' => ['action' => 'return_to_hq', 'idempotent' => true],
                    ];
                }
            } else {
                $retId = $rawOpId !== ''
                    ? ('ret-' . substr(hash('sha256', $rawOpId), 0, 24))
                    : ('ret-hq-' . time() . '-' . random_int(100, 999));
            }

            $selShop = $pdo->prepare('SELECT id, status FROM shops WHERE id = ? LIMIT 1');
            $selShop->execute([$shopId]);
            $shopRow = $selShop->fetch();
            if (!$shopRow || strcasecmp((string) ($shopRow['status'] ?? 'Active'), 'Active') !== 0) {
                throw new InvalidArgumentException(sprintf('Unknown or inactive shop "%s".', $shopId));
            }

            $selProd = $pdo->prepare('SELECT name, unit, box_size, extra_rates_json, central_stock, shop_stocks_json FROM products WHERE id = ? FOR UPDATE');
            $selProd->execute([$productId]);
            $prodRow = $selProd->fetch();
            if (!$prodRow) {
                throw new ApiHttpException('Product not found.', 404);
            }

            $prodMeta = decode_product_meta($prodRow['extra_rates_json'] ?? null);
            $baseUnit = (string) ($prodRow['unit'] ?? 'Nos');
            $baseUnitId = !empty($prodMeta['baseUnitId']) ? (string) $prodMeta['baseUnitId'] : null;
            $erpState = load_erp_state_for_update($pdo);
            $baseUnits = is_array($erpState['baseUnits'] ?? null) ? $erpState['baseUnits'] : [];

            $inputMilli = parse_supported_stock_milli($body['qty'] ?? 0, 'Return quantity', false);
            $selectedUnit = trim((string) ($body['selectedUnit'] ?? ''));
            $reqMilli = $inputMilli;
            if ($selectedUnit !== '' && strcasecmp($selectedUnit, $baseUnit) !== 0) {
                $ratio = get_unit_factor_ratio_php($selectedUnit, $baseUnit, max(1.0, (float) ($prodRow['box_size'] ?? 1.0)), $baseUnits, $baseUnitId, !empty($prodMeta['packContentUnit']) ? (string) $prodMeta['packContentUnit'] : null);
                $rawBase = ($inputMilli * (float) $ratio['num']) / max(1.0, (float) $ratio['den']);
                $reqMilli = (int) round($rawBase);
                if (abs($rawBase - (float) $reqMilli) > 0.0001 || $reqMilli <= 0 || $reqMilli > MAX_SCHEMA_STOCK_MILLI) {
                    throw new InvalidArgumentException('Converted return quantity is invalid or exceeds 3-decimal precision.');
                }
            }
            $baseInfo = resolve_uom_semantic_php($baseUnit, $baseUnits, $baseUnitId, $baseUnit);
            if (($baseInfo['semanticType'] ?? 'count') === 'count' && ($reqMilli % 1000) !== 0) {
                throw new InvalidArgumentException(sprintf('Fractional count return (%.3f %s) is not allowed.', from_milli($reqMilli), $baseUnit));
            }

            $selBal = $pdo->prepare('SELECT qty FROM shop_stock_balances WHERE shop_id = ? AND product_id = ? FOR UPDATE');
            $selBal->execute([$shopId, $productId]);
            $balRow = $selBal->fetch();

            $shopStocks = json_decode((string) ($prodRow['shop_stocks_json'] ?? '{}'), true);
            if (!is_array($shopStocks)) {
                $shopStocks = [];
            }
            $prevShopMilli = to_milli($balRow ? (float) $balRow['qty'] : (float) ($shopStocks[$shopId] ?? 0));
            if ($reqMilli > $prevShopMilli) {
                throw new InvalidArgumentException(
                    sprintf('Return quantity (%.3f) exceeds available shop stock (%.3f).', from_milli($reqMilli), from_milli($prevShopMilli))
                );
            }

            $nextShop = from_milli($prevShopMilli - $reqMilli);
            $shopStocks[$shopId] = $nextShop;
            sync_relational_shop_balance($pdo, $shopId, $productId, $nextShop);

            $nextCentralMilli = to_milli((float) $prodRow['central_stock']) + $reqMilli;
            if ($nextCentralMilli > MAX_SCHEMA_STOCK_MILLI) {
                throw new InvalidArgumentException('Returned stock exceeds HQ supported limit (max 999,999,999.999).');
            }
            $nextCentral = from_milli($nextCentralMilli);
            $nextAllShop = sum_shop_stocks($shopStocks);
            $pdo->prepare('UPDATE products SET central_stock = ?, current_stock = ?, shop_stocks_json = ? WHERE id = ?')
                ->execute([$nextCentral, $nextAllShop, json_encode($shopStocks, JSON_UNESCAPED_UNICODE), $productId]);

            $retDate = trim((string) ($body['date'] ?? '')) ?: date('Y-m-d');
            $retLotNo = isset($body['lotNo']) ? trim((string) $body['lotNo']) : null;
            transfer_erp_stock_batches($pdo, $productId, $shopId, 'Central', from_milli($reqMilli), $retLotNo);

            $note = trim((string) ($body['note'] ?? 'Shop → HQ stock return'));
            $pdo->prepare(
                'INSERT INTO stock_allocations (id, date, from_location, to_shop_id, to_shop_name, product_id, product_name, qty, unit_label, note)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
            )->execute([
                $retId, $retDate, $shopId, 'Central', 'HQ Warehouse',
                $productId, (string) $prodRow['name'], from_milli($reqMilli), $baseUnit, $note,
            ]);
            record_stock_movement($pdo, 'SHOP_TO_HQ_RETURN', $productId, $shopId, 'HQ', from_milli($reqMilli), $retId, $actor, $note, $retLotNo, $retDate);

            $resPayload = ['action' => 'return_to_hq', 'shopId' => $shopId, 'centralStock' => $nextCentral, 'currentStock' => $nextAllShop];
            return [
                'response' => $resPayload,
                'receiptPayload' => $resPayload,
                'entityId' => $retId,
                'changeEvents' => [
                    ['entityType' => 'products', 'entityId' => $productId, 'shopId' => $shopId, 'actionType' => 'return_to_hq', 'actor' => $actor],
                    ['entityType' => 'products', 'entityId' => $productId, 'shopId' => '__hq__', 'actionType' => 'return_to_hq', 'actor' => $actor],
                    ['entityType' => 'shopStockBalances', 'entityId' => "{$shopId}:{$productId}", 'shopId' => $shopId, 'actionType' => 'return_to_hq', 'actor' => $actor],
                    ['entityType' => 'allocations', 'entityId' => $retId, 'shopId' => $shopId, 'actionType' => 'return_to_hq', 'actor' => $actor],
                ],
            ];
        }
    );
}

function shop_transfer_transaction(PDO $pdo, array $auth, array $body, bool $throwOnError = false): array
{
    $fail = static function (string $msg, int $status) use ($throwOnError): never {
        if ($throwOnError) {
            throw new ApiHttpException($msg, $status);
        }
        json_error($msg, $status);
    };
    try {
        if (($auth['level'] ?? '') !== 'Administrator') {
            check_permission_or_throw($pdo, $auth, 'stockUpdate', 'salesInformation');
        }
    } catch (ForbiddenException $e) {
        if ($throwOnError) throw $e;
        json_error($e->getMessage(), 403);
    }

    $tr = $body['transfer'] ?? null;
    if (!is_array($tr) || empty($tr['id'])) {
        $fail('Invalid transfer payload.', 400);
    }

    $op = (string) ($body['operation'] ?? (($tr['status'] ?? '') === 'Received' ? 'receive' : 'dispatch'));
    if (!in_array($op, ['dispatch', 'receive', 'direct'], true)) {
        $fail('Unsupported shop transfer operation.', 422);
    }
    $transferId = trim((string) $tr['id']);
    $fromShopId = trim((string) ($tr['fromShopId'] ?? ''));
    $toShopId = trim((string) ($tr['toShopId'] ?? ''));
    if ($fromShopId === '' || $toShopId === '' || $fromShopId === $toShopId) {
        $fail('Valid distinct source and destination shops are required.', 422);
    }

    if ($op === 'direct' && ($auth['level'] ?? '') !== 'Administrator') {
        if ($throwOnError) throw new ForbiddenException('Only Administrator can execute immediate Shop-to-Shop direct transfers.');
        json_error('Only Administrator can execute immediate Shop-to-Shop direct transfers.', 403);
    }
    if (($auth['level'] ?? '') !== 'Administrator') {
        $userShop = (string) ($auth['shopId'] ?? '');
        if ($op === 'dispatch' && $fromShopId !== $userShop) {
            if ($throwOnError) throw new ForbiddenException('Shop cashier can only dispatch transfers from their own shop.');
            json_error('Shop cashier can only dispatch transfers from their own shop.', 403);
        }
        if ($op === 'receive' && $toShopId !== $userShop) {
            if ($throwOnError) throw new ForbiddenException('Shop cashier can only receive transfers destined to their own shop.');
            json_error('Shop cashier can only receive transfers destined to their own shop.', 403);
        }
    }

    $trItemsRaw = is_array($tr['items'] ?? null) && count($tr['items']) > 0
        ? $tr['items']
        : [['productId' => $tr['productId'] ?? '', 'qty' => $tr['qty'] ?? 0, 'receivedQty' => $tr['qty'] ?? 0]];

    $operationId = extract_operation_id($body);
    $opStoreKey = resolve_authenticated_store_scope($auth);
    $fpPayload = $body;
    unset($fpPayload['operationId'], $fpPayload['opId']);
    $fingerprint = compute_request_fingerprint('shop_transfer', $fpPayload);
    $actor = (string) ($auth['username'] ?? 'SYSTEM');

    return run_idempotent_tx_operation(
        $pdo,
        $auth,
        'shop_transfer',
        "delta:{$opStoreKey}:{$operationId}",
        $opStoreKey,
        $operationId,
        $fingerprint,
        $throwOnError,
        'Failed to save shop transfer.',
        static function (PDO $pdo) use ($auth, $op, $transferId, $fromShopId, $toShopId, $tr, $trItemsRaw, $actor): array {
            $shopsById = [];
            foreach ($pdo->query('SELECT id, status FROM shops')->fetchAll() as $sr) {
                $shopsById[(string) $sr['id']] = (string) ($sr['status'] ?? 'Active');
            }
            validate_allocation_target_shop($shopsById, $fromShopId);
            validate_allocation_target_shop($shopsById, $toShopId);

            $erpStateForTr = load_erp_state_for_update($pdo);
            $trBaseUnits = is_array($erpStateForTr['baseUnits'] ?? null) ? $erpStateForTr['baseUnits'] : [];

            $selExistingTr = $pdo->prepare('SELECT id, from_shop_id, to_shop_id, status, product_id, qty FROM shop_transfers WHERE id = ? LIMIT 1 FOR UPDATE');
            $selExistingTr->execute([$transferId]);
            $existingTr = $selExistingTr->fetch();
            $existingTrMeta = [];
            if (!$existingTr && $op === 'receive' && ($auth['level'] ?? '') !== 'Administrator') {
                throw new ForbiddenException('Forbidden: transfer must be dispatched by source shop or HQ Admin before receiving.');
            }
            if ($existingTr) {
                $dbFrom = (string) ($existingTr['from_shop_id'] ?? '');
                $dbTo = (string) ($existingTr['to_shop_id'] ?? '');
                if (($auth['level'] ?? '') !== 'Administrator') {
                    $userShop = (string) ($auth['shopId'] ?? '');
                    if ($op === 'dispatch' && $dbFrom !== $userShop) {
                        throw new ForbiddenException('Cannot modify another shop transfer.');
                    }
                    if ($op === 'receive' && $dbTo !== $userShop) {
                        throw new ForbiddenException('Cannot receive transfer destined to another shop.');
                    }
                }
                if ($dbFrom !== $fromShopId || $dbTo !== $toShopId) {
                    if (($auth['level'] ?? '') === 'Administrator') {
                        throw new InvalidArgumentException('Transfer source/destination shops do not match the dispatched transfer ticket.');
                    }
                    throw new ForbiddenException('Transfer source/destination shops do not match the dispatched transfer ticket.');
                }
                $dbStatus = (string) ($existingTr['status'] ?? '');
                if (($op === 'receive' || $op === 'direct') && $dbStatus === 'Received') {
                    return ['alreadyIdempotent' => true, 'response' => ['action' => 'shop_transfer', 'idempotent' => true]];
                }
                if ($op === 'dispatch' && ($dbStatus === 'Dispatched' || $dbStatus === 'Received')) {
                    return ['alreadyIdempotent' => true, 'response' => ['action' => 'shop_transfer', 'idempotent' => true]];
                }
                $selMeta = $pdo->prepare('SELECT meta_json FROM shop_transfer_meta WHERE transfer_id = ? LIMIT 1 FOR UPDATE');
                $selMeta->execute([$transferId]);
                $rawMeta = $selMeta->fetchColumn();
                if (is_string($rawMeta) && $rawMeta !== '') {
                    $decMeta = json_decode($rawMeta, true);
                    if (is_array($decMeta)) {
                        $existingTrMeta = $decMeta;
                    }
                }
            }

            $deltaMilliByProd = [];
            $parsedLines = [];
            foreach ($trItemsRaw as $trIt) {
                if (!is_array($trIt)) continue;
                $pid = trim((string) ($trIt['productId'] ?? ''));
                if ($pid === '') continue;
                $qtyRaw = ($op === 'receive') ? ($trIt['receivedQty'] ?? $trIt['qty'] ?? 0) : ($trIt['qty'] ?? 0);
                $qMilli = parse_supported_stock_milli($qtyRaw, 'Transfer quantity', false);
                $trLot = isset($trIt['lotNo']) ? trim((string) $trIt['lotNo']) : (isset($tr['lotNo']) ? trim((string) $tr['lotNo']) : null);
                $selUnit = trim((string) ($trIt['selectedUnit'] ?? ''));
                $deltaMilliByProd[$pid] = ($deltaMilliByProd[$pid] ?? 0) + $qMilli;
                $parsedLines[] = ['productId' => $pid, 'qMilli' => $qMilli, 'selectedUnit' => $selUnit, 'lotNo' => $trLot];
            }
            if (empty($deltaMilliByProd)) {
                throw new InvalidArgumentException('At least one valid transfer item is required.');
            }

            $sortedPids = array_keys($deltaMilliByProd);
            sort($sortedPids, SORT_STRING);
            $selProdLock = $pdo->prepare('SELECT id, name, unit, box_size, extra_rates_json, shop_stocks_json FROM products WHERE id = ? FOR UPDATE');
            $selBalLock = $pdo->prepare('SELECT qty FROM shop_stock_balances WHERE shop_id = ? AND product_id = ? FOR UPDATE');
            $updProdStmt = $pdo->prepare('UPDATE products SET current_stock = ?, shop_stocks_json = ? WHERE id = ?');

            $dispatchedBaseMilliByProd = [];
            if ($existingTr && $op === 'receive') {
                $metaItems = is_array($existingTrMeta['items'] ?? null) ? $existingTrMeta['items'] : [];
                if (!empty($metaItems)) {
                    foreach ($metaItems as $mi) {
                        if (!is_array($mi) || empty($mi['productId'])) continue;
                        $mPid = (string) $mi['productId'];
                        $dispatchedBaseMilliByProd[$mPid] = ($dispatchedBaseMilliByProd[$mPid] ?? 0) + to_milli((float) ($mi['qty'] ?? 0));
                    }
                } elseif (!empty($existingTr['product_id'])) {
                    $dispatchedBaseMilliByProd[(string) $existingTr['product_id']] = to_milli((float) ($existingTr['qty'] ?? 0));
                }
            }

            $isImmediateDeductAndCredit = ($op === 'direct') || ($op === 'receive' && !$existingTr);
            $resolvedBaseMilliByProd = [];
            $unreceivedMilliByProd = [];
            foreach ($sortedPids as $pid) {
                $selProdLock->execute([$pid]);
                $dbProd = $selProdLock->fetch();
                if (!$dbProd) {
                    throw new InvalidArgumentException(sprintf('Product "%s" not found for shop transfer.', $pid));
                }
                $prodMeta = decode_product_meta($dbProd['extra_rates_json'] ?? null);
                $baseUnit = (string) ($dbProd['unit'] ?? 'Nos');
                $baseUnitId = !empty($prodMeta['baseUnitId']) ? (string) $prodMeta['baseUnitId'] : null;
                $baseInfo = resolve_uom_semantic_php($baseUnit, $trBaseUnits, $baseUnitId, $baseUnit);
                $isDiscrete = (($baseInfo['semanticType'] ?? 'count') === 'count');

                $reqMilli = 0;
                foreach ($parsedLines as &$pln) {
                    if ($pln['productId'] !== $pid) continue;
                    $lineMilli = $pln['qMilli'];
                    if ($pln['selectedUnit'] !== '' && strcasecmp($pln['selectedUnit'], $baseUnit) !== 0) {
                        $ratio = get_unit_factor_ratio_php($pln['selectedUnit'], $baseUnit, max(1.0, (float) ($dbProd['box_size'] ?? 1.0)), $trBaseUnits, $baseUnitId, !empty($prodMeta['packContentUnit']) ? (string) $prodMeta['packContentUnit'] : null);
                        $rawConv = ($lineMilli * (float) $ratio['num']) / max(1.0, (float) $ratio['den']);
                        $lineMilli = (int) round($rawConv);
                        if (abs($rawConv - (float) $lineMilli) > 0.0001 || $lineMilli <= 0 || $lineMilli > MAX_SCHEMA_STOCK_MILLI) {
                            throw new InvalidArgumentException('Converted transfer quantity is invalid or exceeds 3-decimal precision.');
                        }
                    }
                    if ($isDiscrete && ($lineMilli % 1000) !== 0) {
                        throw new InvalidArgumentException(sprintf('Fractional count transfer (%.3f %s) is not allowed.', from_milli($lineMilli), $baseUnit));
                    }
                    $pln['baseMilli'] = $lineMilli;
                    $reqMilli += $lineMilli;
                }
                unset($pln);
                if ($existingTr && $op === 'receive' && !empty($dispatchedBaseMilliByProd)) {
                    $dispMilli = (int) ($dispatchedBaseMilliByProd[$pid] ?? 0);
                    if ($reqMilli > $dispMilli) {
                        throw new InvalidArgumentException(
                            sprintf('Received quantity (%.3f) exceeds dispatched quantity (%.3f) for %s.', from_milli($reqMilli), from_milli($dispMilli), (string) $dbProd['name'])
                        );
                    }
                    if ($dispMilli > $reqMilli) {
                        $unreceivedMilliByProd[$pid] = $dispMilli - $reqMilli;
                    }
                }
                $resolvedBaseMilliByProd[$pid] = $reqMilli;

                $mergedStocks = json_decode((string) ($dbProd['shop_stocks_json'] ?? '{}'), true);
                if (!is_array($mergedStocks)) $mergedStocks = [];

                if ($op === 'dispatch' || $isImmediateDeductAndCredit) {
                    $selBalLock->execute([$fromShopId, $pid]);
                    $fromBalRow = $selBalLock->fetch();
                    $fromPrevMilli = to_milli($fromBalRow ? (float) $fromBalRow['qty'] : (float) ($mergedStocks[$fromShopId] ?? 0));
                    if ($reqMilli > $fromPrevMilli) {
                        throw new InvalidArgumentException(
                            sprintf('Insufficient stock at %s for %s: requested %.3f, available %.3f.', $fromShopId, (string) $dbProd['name'], from_milli($reqMilli), from_milli(max(0, $fromPrevMilli)))
                        );
                    }
                    $nextFrom = from_milli($fromPrevMilli - $reqMilli);
                    $mergedStocks[$fromShopId] = $nextFrom;
                    sync_relational_shop_balance($pdo, $fromShopId, $pid, $nextFrom);
                }

                if ($op === 'receive' || $op === 'direct') {
                    $selBalLock->execute([$toShopId, $pid]);
                    $toBalRow = $selBalLock->fetch();
                    $toPrevMilli = to_milli($toBalRow ? (float) $toBalRow['qty'] : (float) ($mergedStocks[$toShopId] ?? 0));
                    $nextToMilli = $toPrevMilli + $reqMilli;
                    if ($nextToMilli > MAX_SCHEMA_STOCK_MILLI) {
                        throw new InvalidArgumentException('Destination shop stock exceeds supported limit.');
                    }
                    $nextTo = from_milli($nextToMilli);
                    $mergedStocks[$toShopId] = $nextTo;
                    sync_relational_shop_balance($pdo, $toShopId, $pid, $nextTo);
                }

                if (!empty($unreceivedMilliByProd[$pid])) {
                    $selBalLock->execute([$fromShopId, $pid]);
                    $retFromRow = $selBalLock->fetch();
                    $retFromPrevMilli = to_milli($retFromRow ? (float) $retFromRow['qty'] : (float) ($mergedStocks[$fromShopId] ?? 0));
                    $nextRetFrom = from_milli($retFromPrevMilli + $unreceivedMilliByProd[$pid]);
                    $mergedStocks[$fromShopId] = $nextRetFrom;
                    sync_relational_shop_balance($pdo, $fromShopId, $pid, $nextRetFrom);
                }

                $allShop = sum_shop_stocks($mergedStocks);
                $updProdStmt->execute([
                    $allShop,
                    json_encode(!empty($mergedStocks) ? $mergedStocks : new stdClass(), JSON_UNESCAPED_UNICODE),
                    $pid,
                ]);
            }

            $trDate = trim((string) ($tr['date'] ?? '')) ?: date('Y-m-d');
            $trReason = (string) ($tr['reason'] ?? 'Shop Transfer');
            foreach ($parsedLines as $ln) {
                $lnBaseQty = from_milli((int) ($ln['baseMilli'] ?? $ln['qMilli']));
                $lnLot = $ln['lotNo'] ?? null;
                if ($isImmediateDeductAndCredit) {
                    transfer_erp_stock_batches($pdo, $ln['productId'], $fromShopId, $toShopId, $lnBaseQty, $lnLot);
                    record_stock_movement($pdo, 'SHOP_TO_SHOP', $ln['productId'], $fromShopId, $toShopId, $lnBaseQty, $transferId, $actor, $trReason, $lnLot, $trDate);
                } else {
                    $inTransitLoc = 'IN_TRANSIT:' . $transferId;
                    if ($op === 'dispatch') {
                        transfer_erp_stock_batches($pdo, $ln['productId'], $fromShopId, $inTransitLoc, $lnBaseQty, $lnLot);
                    } elseif ($op === 'receive') {
                        transfer_erp_stock_batches($pdo, $ln['productId'], $inTransitLoc, $toShopId, $lnBaseQty, $lnLot, $fromShopId);
                        if (!empty($unreceivedMilliByProd[$ln['productId']])) {
                            $retQty = from_milli($unreceivedMilliByProd[$ln['productId']]);
                            transfer_erp_stock_batches($pdo, $ln['productId'], $inTransitLoc, $fromShopId, $retQty, $lnLot, $fromShopId);
                            record_stock_movement($pdo, 'TRANSFER_RETURN', $ln['productId'], $inTransitLoc, $fromShopId, $retQty, $transferId, $actor, 'Unreceived transfer remainder returned', $lnLot, $trDate);
                            unset($unreceivedMilliByProd[$ln['productId']]);
                        }
                    }
                    $mvType = $op === 'receive' ? 'TRANSFER_IN' : 'TRANSFER_OUT';
                    record_stock_movement($pdo, $mvType, $ln['productId'], $fromShopId, $toShopId, $lnBaseQty, $transferId, $actor, $trReason, $lnLot, $trDate);
                }
            }

            $clip = static fn(string $v, int $m): string => function_exists('mb_substr') ? mb_substr($v, 0, $m, 'UTF-8') : substr($v, 0, $m);
            $finalTrStatus = ($op === 'receive' || $op === 'direct') ? 'Received' : 'Dispatched';
            $pdo->prepare(
                'INSERT INTO shop_transfers (id, transfer_no, date, from_shop_id, from_shop_name, to_shop_id, to_shop_name, product_id, product_name, qty, unit_label, status, reason)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE
                    status = VALUES(status),
                    qty = VALUES(qty),
                    reason = VALUES(reason)'
            )->execute([
                $transferId, $clip((string) ($tr['transferNo'] ?? ''), 64), $trDate,
                $fromShopId, $clip((string) ($tr['fromShopName'] ?? ''), 160),
                $toShopId, $clip((string) ($tr['toShopName'] ?? ''), 160),
                $clip((string) ($tr['productId'] ?? ''), 64), $clip((string) ($tr['productName'] ?? ''), 180),
                from_milli(array_sum($resolvedBaseMilliByProd)), $clip((string) ($tr['unitLabel'] ?? ''), 64),
                $finalTrStatus, $clip($trReason, 255),
            ]);
            if ($op === 'receive' && $existingTr && ($auth['level'] ?? '') !== 'Administrator') {
                $safeMeta = $existingTrMeta;
                $safeMeta['receivedBy'] = $tr['receivedBy'] ?? ($auth['username'] ?? $toShopId);
                $safeMeta['receivedAt'] = $tr['receivedAt'] ?? gmdate('c');
                if (!empty($existingTrMeta['items']) && is_array($existingTrMeta['items'])) {
                    $recvQtyByPid = [];
                    foreach ($parsedLines as $pln) {
                        $recvQtyByPid[$pln['productId']] = ($recvQtyByPid[$pln['productId']] ?? 0.0) + from_milli((int) ($pln['baseMilli'] ?? $pln['qMilli']));
                    }
                    $updatedItems = [];
                    $recomputedTotal = 0.0;
                    foreach ($existingTrMeta['items'] as $mi) {
                        if (!is_array($mi)) continue;
                        $mPid = (string) ($mi['productId'] ?? '');
                        $rq = $recvQtyByPid[$mPid] ?? (float) ($mi['qty'] ?? 0);
                        $ur = (float) ($mi['unitRate'] ?? 0);
                        $lv = round($rq * $ur, 2);
                        $recomputedTotal += $lv;
                        $mi['receivedQty'] = $rq;
                        $mi['lineValue'] = $lv;
                        $updatedItems[] = $mi;
                    }
                    $safeMeta['items'] = $updatedItems;
                    if ($recomputedTotal > 0 || isset($existingTrMeta['totalValue'])) {
                        $safeMeta['totalValue'] = round($recomputedTotal, 2);
                    }
                }
                $safeMeta['id'] = $transferId;
                save_shop_transfer_meta($pdo, $safeMeta);
            } else {
                save_shop_transfer_meta($pdo, $tr);
            }

            $changeEvents = [
                ['entityType' => 'shopTransfers', 'entityId' => $transferId, 'shopId' => $fromShopId, 'actionType' => 'shop_transfer', 'actor' => $actor],
                ['entityType' => 'shopTransfers', 'entityId' => $transferId, 'shopId' => $toShopId, 'actionType' => 'shop_transfer', 'actor' => $actor],
            ];
            foreach ($sortedPids as $pid) {
                $changeEvents[] = ['entityType' => 'products', 'entityId' => $pid, 'shopId' => $fromShopId, 'actionType' => 'shop_transfer', 'actor' => $actor];
                $changeEvents[] = ['entityType' => 'products', 'entityId' => $pid, 'shopId' => $toShopId, 'actionType' => 'shop_transfer', 'actor' => $actor];
                $changeEvents[] = ['entityType' => 'shopStockBalances', 'entityId' => "{$fromShopId}:{$pid}", 'shopId' => $fromShopId, 'actionType' => 'shop_transfer', 'actor' => $actor];
                $changeEvents[] = ['entityType' => 'shopStockBalances', 'entityId' => "{$toShopId}:{$pid}", 'shopId' => $toShopId, 'actionType' => 'shop_transfer', 'actor' => $actor];
            }

            return [
                'response' => ['action' => 'shop_transfer', 'fromShopId' => $fromShopId, 'toShopId' => $toShopId],
                'receiptPayload' => ['action' => 'shop_transfer', 'fromShopId' => $fromShopId, 'toShopId' => $toShopId],
                'entityId' => $transferId,
                'changeEvents' => $changeEvents,
            ];
        }
    );
}

function collect_udhar_transaction(PDO $pdo, array $auth, array $body, bool $throwOnError = false): array
{
    $fail = static function (string $msg, int $status) use ($throwOnError): never {
        if ($throwOnError) {
            throw new ApiHttpException($msg, $status);
        }
        json_error($msg, $status);
    };
    if (($auth['level'] ?? '') !== 'Administrator') {
        if ($throwOnError) throw new ForbiddenException('Administrator permission required');
        json_error('Administrator permission required', 403);
    }

    $custCode = strtoupper(trim((string) ($body['customerCode'] ?? '')));
    $billUpdates = is_array($body['billUpdates'] ?? null) ? $body['billUpdates'] : [];
    $payment = $body['payment'] ?? null;
    if ($custCode === '' || !is_array($payment)) {
        $fail('Invalid Udhar collection payload.', 400);
    }
    $payId = trim((string) ($payment['id'] ?? ''));
    if ($payId === '') {
        $fail('Payment ID is required for idempotent Udhar collection.', 422);
    }

    $rawUdharOpId = extract_operation_id($body);
    $operationId = $rawUdharOpId !== '' ? $rawUdharOpId : substr('udhar:' . $payId, 0, 64);
    $opStoreKey = resolve_authenticated_store_scope($auth);
    $fpPayload = $body;
    unset($fpPayload['operationId'], $fpPayload['opId']);
    $fingerprint = compute_request_fingerprint('collect_udhar', $fpPayload);
    $actor = (string) ($auth['username'] ?? 'ADMIN');

    return run_idempotent_tx_operation(
        $pdo,
        $auth,
        'collect_udhar',
        "delta:{$opStoreKey}:{$operationId}",
        $opStoreKey,
        $operationId,
        $fingerprint,
        $throwOnError,
        'Failed to collect Udhar payment.',
        static function (PDO $pdo) use ($auth, $body, $custCode, $billUpdates, $payment, $payId, $operationId, $actor): array {
            $amt = parse_supported_decimal($payment['amount'] ?? 0, 'Payment amount', 2, 9999999999.99, false);
            $amtPaise = to_paise($amt);

            $selCust = $pdo->prepare('SELECT code, balance, name, phone1 FROM customers WHERE code = ? LIMIT 1 FOR UPDATE');
            $selCust->execute([$custCode]);
            $custRow = $selCust->fetch();
            $isWalkInBillSettlement = (!$custRow && $custCode === 'F1' && (!empty($billUpdates) || !empty($body['billId'])));
            if (!$custRow && !$isWalkInBillSettlement) {
                throw new InvalidArgumentException("Customer '{$custCode}' not found.");
            }
            if ($custRow) {
                $currentBalancePaise = to_paise($custRow['balance'] ?? 0);
                if ($amtPaise > $currentBalancePaise) {
                    throw new InvalidArgumentException(sprintf('Collection amount ₹%.2f exceeds outstanding Udhar balance ₹%.2f.', from_paise($amtPaise), from_paise($currentBalancePaise)));
                }
            }

            $singleBillId = trim((string) ($body['billId'] ?? ''));
            if ($isWalkInBillSettlement) {
                $targetBillId = $singleBillId !== '' ? $singleBillId : trim((string) ($billUpdates[0]['id'] ?? ''));
                $selCustBills = $pdo->prepare("SELECT id, date, bill_no, shop_id, paid_amount, pending_amount, net_amount FROM bills WHERE id = ? AND pending_amount > 0 AND status <> 'Cancelled' LIMIT 1 FOR UPDATE");
                $selCustBills->execute([$targetBillId]);
                $openBills = $selCustBills->fetchAll();
                if (empty($openBills)) {
                    throw new InvalidArgumentException('No pending walk-in bill found to settle.');
                }
                $walkInPendPaise = to_paise($openBills[0]['pending_amount'] ?? 0);
                if ($amtPaise > $walkInPendPaise) {
                    throw new InvalidArgumentException(sprintf('Collection amount ₹%.2f exceeds pending bill amount ₹%.2f.', from_paise($amtPaise), from_paise($walkInPendPaise)));
                }
            } else {
                $selCustBills = $pdo->prepare("SELECT id, date, bill_no, shop_id, paid_amount, pending_amount, net_amount FROM bills WHERE UPPER(customer_code) = ? AND pending_amount > 0 AND status <> 'Cancelled' ORDER BY id ASC FOR UPDATE");
                $selCustBills->execute([$custCode]);
                $openBills = $selCustBills->fetchAll();
                usort($openBills, static function (array $a, array $b): int {
                    $dc = strcmp((string) ($a['date'] ?? ''), (string) ($b['date'] ?? ''));
                    return $dc !== 0 ? $dc : strcmp((string) ($a['id'] ?? ''), (string) ($b['id'] ?? ''));
                });
            }

            $selExistingUdhar = $pdo->prepare('SELECT id FROM customer_payments WHERE id = ? LIMIT 1 FOR UPDATE');
            $selExistingUdhar->execute([$payId]);
            if ($selExistingUdhar->fetchColumn()) {
                throw new DomainException("Udhar payment ID '{$payId}' already exists with a different request.");
            }

            if ($custRow) {
                $newBalance = from_paise(max(0, to_paise($custRow['balance'] ?? 0) - $amtPaise));
                $pdo->prepare('UPDATE customers SET balance = ? WHERE code = ? LIMIT 1')->execute([$newBalance, (string) $custRow['code']]);
            } else {
                $newBalance = 0.0;
            }

            $openMap = [];
            foreach ($openBills as $ob) {
                $openMap[(string) $ob['id']] = $ob;
            }
            $orderedIds = [];
            if ($singleBillId !== '' && isset($openMap[$singleBillId])) {
                $orderedIds[] = $singleBillId;
            }
            foreach ($billUpdates as $bu) {
                if (is_array($bu) && !empty($bu['id'])) {
                    $bid = (string) $bu['id'];
                    if (isset($openMap[$bid]) && !in_array($bid, $orderedIds, true)) {
                        $orderedIds[] = $bid;
                    }
                }
            }
            foreach ($openMap as $bid => $_) {
                if (!in_array($bid, $orderedIds, true)) {
                    $orderedIds[] = $bid;
                }
            }

            $remainingToAllocatePaise = $amtPaise;
            $settledBillShops = [];
            $settledBillNos = [];
            $changeEvents = [];
            if ($custRow) {
                $changeEvents[] = ['entityType' => 'customers', 'entityId' => (string) $custRow['code'], 'shopId' => '', 'actionType' => 'collect_udhar', 'actor' => $actor];
            }
            $updBill = $pdo->prepare('UPDATE bills SET paid_amount = ?, pending_amount = ?, status = ? WHERE id = ?');
            foreach ($orderedIds as $bid) {
                if ($remainingToAllocatePaise <= 0) {
                    break;
                }
                $row = $openMap[$bid];
                $pendPaise = to_paise($row['pending_amount']);
                if ($pendPaise <= 0) {
                    continue;
                }
                $applyPaise = min($pendPaise, $remainingToAllocatePaise);
                $nextPaidPaise = to_paise($row['paid_amount']) + $applyPaise;
                $nextPendPaise = max(0, $pendPaise - $applyPaise);
                $nextStatus = $nextPendPaise === 0 ? 'Completed' : 'Credit Pending';
                $updBill->execute([from_paise($nextPaidPaise), from_paise($nextPendPaise), $nextStatus, $bid]);
                if (!empty($row['shop_id'])) {
                    $settledBillShops[(string) $row['shop_id']] = true;
                }
                if (!empty($row['bill_no'])) {
                    $settledBillNos[] = (string) $row['bill_no'];
                }
                $changeEvents[] = ['entityType' => 'bills', 'entityId' => $bid, 'shopId' => (string) ($row['shop_id'] ?? ''), 'actionType' => 'collect_udhar', 'actor' => $actor];
                $remainingToAllocatePaise -= $applyPaise;
            }

            $explicitShop = trim((string) ($payment['shopId'] ?? ($body['shopId'] ?? '')));
            $payShopId = $explicitShop !== ''
                ? $explicitShop
                : (count($settledBillShops) === 1 ? (string) array_key_first($settledBillShops) : null);
            $phaseRaw = strtoupper(trim((string) ($payment['receiptPhase'] ?? 'RECOVERY')));
            $receiptPhase = in_array($phaseRaw, ['UPFRONT', 'RECOVERY'], true) ? $phaseRaw : 'RECOVERY';

            $methodClean = strtoupper(trim((string) ($payment['method'] ?? 'CASH')));
            if (!in_array($methodClean, ['CASH', 'UPI', 'CARD'], true)) {
                $methodClean = 'CASH';
            }
            $pdo->prepare(
                'INSERT INTO customer_payments (id, date, time, customer_code, customer_name, customer_phone, bill_no, shop_id, amount, method, balance_after, note, receipt_phase, received_by, operation_id)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
            )->execute([
                $payId,
                (string) ($payment['date'] ?? date('Y-m-d')),
                (string) ($payment['time'] ?? ''),
                (string) ($custRow['code'] ?? $custCode),
                (string) ($payment['customerName'] ?? ($custRow['name'] ?? $custCode)),
                (string) ($payment['customerPhone'] ?? ($custRow['phone1'] ?? '')),
                (string) ($payment['billNo'] ?? (!empty($settledBillNos) ? implode(', ', $settledBillNos) : '')),
                $payShopId,
                from_paise($amtPaise),
                $methodClean,
                $newBalance,
                (string) ($payment['note'] ?? ''),
                $receiptPhase,
                (string) $auth['username'],
                $operationId,
            ]);
            $changeEvents[] = ['entityType' => 'customerPayments', 'entityId' => $payId, 'shopId' => (string) ($payShopId ?? ''), 'actionType' => 'collect_udhar', 'actor' => $actor];

            return [
                'response' => ['action' => 'collect_udhar'],
                'receiptPayload' => ['action' => 'collect_udhar'],
                'entityId' => $payId,
                'changeEvents' => $changeEvents,
            ];
        }
    );
}

function cancel_return_bill_transaction(PDO $pdo, array $auth, array $body, bool $throwOnError = false): array
{
    $fail = static function (string $msg, int $status) use ($throwOnError): never {
        if ($throwOnError) {
            throw new ApiHttpException($msg, $status);
        }
        json_error($msg, $status);
    };
    try {
        check_permission_or_throw($pdo, $auth, 'salesReturnInformation');
    } catch (ForbiddenException $e) {
        if ($throwOnError) throw $e;
        json_error($e->getMessage(), 403);
    }

    $billId = trim((string) ($body['billId'] ?? ''));
    $ret = $body['salesReturn'] ?? null;
    if ($billId === '' || !is_array($ret) || empty($ret['id'])) {
        $fail('Invalid bill return payload.', 400);
    }

    $rawCancelOpId = extract_operation_id($body);
    $operationId = $rawCancelOpId !== '' ? $rawCancelOpId : substr('cancel:' . $billId, 0, 64);
    $opStoreKey = resolve_authenticated_store_scope($auth);
    $fpCancel = $body;
    unset($fpCancel['operationId'], $fpCancel['opId']);
    $fingerprint = compute_request_fingerprint('cancel_return_bill', $fpCancel);
    $actor = (string) ($auth['username'] ?? 'SYSTEM');

    return run_idempotent_tx_operation(
        $pdo,
        $auth,
        'cancel_return_bill',
        "delta:{$opStoreKey}:{$operationId}",
        $opStoreKey,
        $operationId,
        $fingerprint,
        $throwOnError,
        'Failed to process sales return.',
        static function (PDO $pdo) use ($auth, $billId, $ret, $actor): array {
            $selPreCust = $pdo->prepare('SELECT customer_code FROM bills WHERE id = ? LIMIT 1');
            $selPreCust->execute([$billId]);
            $preCustCode = strtoupper(trim((string) ($selPreCust->fetchColumn() ?: '')));
            if ($preCustCode !== '' && $preCustCode !== 'F1') {
                $pdo->prepare('SELECT code FROM customers WHERE code = ? LIMIT 1 FOR UPDATE')->execute([$preCustCode]);
            }

            $selBill = $pdo->prepare('SELECT status, shop_id, customer_code, net_amount, pending_amount FROM bills WHERE id = ? LIMIT 1 FOR UPDATE');
            $selBill->execute([$billId]);
            $existingBill = $selBill->fetch();
            if (!$existingBill) {
                throw new ApiHttpException('Original bill not found for return.', 404);
            }
            if (strtolower((string) ($existingBill['status'] ?? '')) === 'cancelled') {
                return ['alreadyIdempotent' => true, 'response' => ['action' => 'cancel_return_bill', 'alreadyCancelled' => true]];
            }
            if (($auth['level'] ?? '') !== 'Administrator' && (string) ($existingBill['shop_id'] ?? '') !== (string) ($auth['shopId'] ?? '')) {
                throw new ForbiddenException('Cannot return bill belonging to another shop.');
            }

            $billCustCode = strtoupper(trim((string) ($existingBill['customer_code'] ?? '')));
            if ($billCustCode !== '' && $billCustCode !== 'F1' && $billCustCode !== $preCustCode) {
                throw new RetryableTransactionConflictException('Bill customer changed concurrently before lock; restarting transaction.');
            }

            $selExistingRet = $pdo->prepare('SELECT id FROM sales_returns WHERE id = ? LIMIT 1 FOR UPDATE');
            $selExistingRet->execute([(string) $ret['id']]);
            if ($selExistingRet->fetchColumn()) {
                return ['alreadyIdempotent' => true, 'response' => ['action' => 'cancel_return_bill', 'alreadyCancelled' => true]];
            }

            $billShopId = (string) ($existingBill['shop_id'] ?: ($auth['shopId'] ?? 'shop-1'));
            $selOldMeta = $pdo->prepare('SELECT meta_json FROM bill_metadata WHERE bill_id = ? LIMIT 1');
            $selOldMeta->execute([$billId]);
            $oldMetaRaw = $selOldMeta->fetchColumn();
            $oldMeta = is_string($oldMetaRaw) ? (json_decode($oldMetaRaw, true) ?: []) : [];
            $oldItemsExtra = is_array($oldMeta['itemsExtra'] ?? null) ? $oldMeta['itemsExtra'] : [];

            $billItemsStmt = $pdo->prepare('SELECT product_id, qty FROM bill_items WHERE bill_id = ? ORDER BY id ASC');
            $billItemsStmt->execute([$billId]);
            $billLines = $billItemsStmt->fetchAll();

            $restoreMilliByMaster = [];
            foreach ($billLines as $idx => $bl) {
                $extra = is_array($oldItemsExtra[$idx] ?? null) ? $oldItemsExtra[$idx] : [];
                $itemObj = array_merge($extra, [
                    'productId' => $bl['product_id'],
                    'qty' => (float) ($bl['qty'] ?? 0),
                ]);
                $masterId = resolve_bill_item_master_id($itemObj);
                if ($masterId === '') continue;
                $baseMilli = max(0, to_milli(resolve_bill_item_base_qty($itemObj)));
                if ($baseMilli > 0) {
                    $restoreMilliByMaster[$masterId] = ($restoreMilliByMaster[$masterId] ?? 0) + $baseMilli;
                }
            }

            $pdo->prepare('UPDATE bills SET status = ?, pending_amount = 0 WHERE id = ?')->execute(['Cancelled', $billId]);

            $changeEvents = [
                ['entityType' => 'bills', 'entityId' => $billId, 'shopId' => $billShopId, 'actionType' => 'cancel_return_bill', 'actor' => $actor],
                ['entityType' => 'salesReturns', 'entityId' => (string) $ret['id'], 'shopId' => $billShopId, 'actionType' => 'cancel_return_bill', 'actor' => $actor],
            ];

            ksort($restoreMilliByMaster, SORT_STRING);
            $selProdLock = $pdo->prepare('SELECT id, shop_stocks_json FROM products WHERE id = ? FOR UPDATE');
            $selBalLock = $pdo->prepare('SELECT qty FROM shop_stock_balances WHERE shop_id = ? AND product_id = ? FOR UPDATE');
            $updProd = $pdo->prepare('UPDATE products SET current_stock = ?, shop_stocks_json = ? WHERE id = ?');

            foreach ($restoreMilliByMaster as $masterId => $restoreMilli) {
                $selProdLock->execute([$masterId]);
                $dbProd = $selProdLock->fetch();
                if (!$dbProd) continue;

                $selBalLock->execute([$billShopId, $masterId]);
                $balRow = $selBalLock->fetch();
                $shopStocks = json_decode((string) ($dbProd['shop_stocks_json'] ?? '{}'), true);
                if (!is_array($shopStocks)) $shopStocks = [];

                $prevMilli = to_milli($balRow ? (float) $balRow['qty'] : (float) ($shopStocks[$billShopId] ?? 0));
                $nextMilli = min(MAX_SCHEMA_STOCK_MILLI, $prevMilli + $restoreMilli);
                $nextQty = from_milli($nextMilli);
                $shopStocks[$billShopId] = $nextQty;
                sync_relational_shop_balance($pdo, $billShopId, $masterId, $nextQty);

                $updProd->execute([
                    sum_shop_stocks($shopStocks),
                    json_encode(!empty($shopStocks) ? $shopStocks : new stdClass(), JSON_UNESCAPED_UNICODE),
                    $masterId,
                ]);
                record_stock_movement(
                    $pdo,
                    'SALES_RETURN',
                    $masterId,
                    'CUSTOMER',
                    $billShopId,
                    from_milli($restoreMilli),
                    (string) $ret['id'],
                    $actor,
                    'Sales Return #' . (string) ($ret['returnNo'] ?? $billId)
                );
                $changeEvents[] = ['entityType' => 'products', 'entityId' => $masterId, 'shopId' => $billShopId, 'actionType' => 'cancel_return_bill', 'actor' => $actor];
                $changeEvents[] = ['entityType' => 'shopStockBalances', 'entityId' => "{$billShopId}:{$masterId}", 'shopId' => $billShopId, 'actionType' => 'cancel_return_bill', 'actor' => $actor];
            }

            $billPending = max(0.0, (float) ($existingBill['pending_amount'] ?? 0));
            if ($billCustCode !== '' && $billCustCode !== 'F1' && $billPending > 0.0) {
                $pdo->prepare('UPDATE customers SET balance = GREATEST(0, balance - ?) WHERE code = ? LIMIT 1')->execute([
                    $billPending,
                    $billCustCode,
                ]);
                $changeEvents[] = ['entityType' => 'customers', 'entityId' => $billCustCode, 'shopId' => '', 'actionType' => 'cancel_return_bill', 'actor' => $actor];
            }

            $pdo->prepare(
                'INSERT INTO sales_returns (id, return_no, original_bill_no, date, shop_id, shop_name, customer_name, amount, reason)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE amount = VALUES(amount)'
            )->execute([
                (string) $ret['id'], (string) ($ret['returnNo'] ?? ''), (string) ($ret['originalBillNo'] ?? ''),
                (string) ($ret['date'] ?? date('Y-m-d')), $billShopId, (string) ($ret['shopName'] ?? ''),
                (string) ($ret['customerName'] ?? ''), parse_supported_decimal($ret['amount'] ?? ($existingBill['net_amount'] ?? 0), 'Return amount', 2, 9999999999.99, true),
                (string) ($ret['reason'] ?? ''),
            ]);

            return [
                'response' => ['action' => 'cancel_return_bill'],
                'receiptPayload' => ['action' => 'cancel_return_bill'],
                'entityId' => $billId,
                'changeEvents' => $changeEvents,
            ];
        }
    );
}

function vendor_payment_transaction(PDO $pdo, array $auth, array $body, bool $throwOnError = false): array
{
    $fail = static function (string $msg, int $status) use ($throwOnError): never {
        if ($throwOnError) {
            throw new ApiHttpException($msg, $status);
        }
        json_error($msg, $status);
    };
    try {
        check_permission_or_throw($pdo, $auth, 'paymentInformation');
    } catch (ForbiddenException $e) {
        if ($throwOnError) throw $e;
        json_error($e->getMessage(), 403);
    }

    $vp = $body['payment'] ?? null;
    if (!is_array($vp) || empty($vp['id']) || empty($vp['vendorId'])) {
        $fail('Invalid vendor payment payload.', 400);
    }
    $reqShopId = trim((string) ($body['shopId'] ?? ($vp['shopId'] ?? '')));
    if (($auth['level'] ?? '') !== 'Administrator' && $reqShopId !== '' && $reqShopId !== (string) ($auth['shopId'] ?? '')) {
        if ($throwOnError) throw new ForbiddenException('Forbidden: cannot record vendor payment for another branch.');
        json_error('Forbidden: cannot record vendor payment for another branch.', 403);
    }

    $vpId = trim((string) $vp['id']);
    $vendorId = trim((string) $vp['vendorId']);
    $rawVpOpId = extract_operation_id($body);
    $operationId = $rawVpOpId !== '' ? $rawVpOpId : substr('vp:' . $vpId, 0, 64);
    $opStoreKey = resolve_authenticated_store_scope($auth);
    $fpPayload = $body;
    unset($fpPayload['operationId'], $fpPayload['opId']);
    $fingerprint = compute_request_fingerprint('vendor_payment', $fpPayload);
    $actor = (string) ($auth['username'] ?? 'SYSTEM');

    return run_idempotent_tx_operation(
        $pdo,
        $auth,
        'vendor_payment',
        "delta:{$opStoreKey}:{$operationId}",
        $opStoreKey,
        $operationId,
        $fingerprint,
        $throwOnError,
        'Failed to save vendor payment.',
        static function (PDO $pdo) use ($vp, $vpId, $vendorId, $rawVpOpId, $operationId, $actor): array {
            $selExistingVp = $pdo->prepare('SELECT id, vendor_id, amount, method, note FROM vendor_payments WHERE id = ? LIMIT 1 FOR UPDATE');
            $selExistingVp->execute([$vpId]);
            $existingVpRow = $selExistingVp->fetch();
            if ($existingVpRow) {
                if ($rawVpOpId !== '') {
                    throw new DomainException("Vendor payment ID '{$vpId}' already exists with a different operation.");
                }
                if (
                    (string) ($existingVpRow['vendor_id'] ?? '') !== $vendorId ||
                    to_paise($existingVpRow['amount'] ?? 0) !== to_paise($vp['amount'] ?? 0) ||
                    strtoupper(trim((string) ($existingVpRow['method'] ?? ''))) !== strtoupper(trim((string) ($vp['method'] ?? 'CASH')))
                ) {
                    throw new DomainException("Vendor payment ID '{$vpId}' already exists with conflicting payload.");
                }
                $pdo->prepare('UPDATE vendor_payments SET note = ? WHERE id = ?')
                    ->execute([(string) ($vp['note'] ?? ''), $vpId]);
                return [
                    'response' => ['action' => 'vendor_payment', 'duplicate' => true],
                    'receiptPayload' => ['action' => 'vendor_payment', 'duplicate' => true],
                    'entityId' => $vpId,
                    'changeEvents' => [
                        ['entityType' => 'vendorPayments', 'entityId' => $vpId, 'shopId' => '', 'actionType' => 'vendor_payment', 'actor' => $actor],
                    ],
                ];
            }

            $amt = parse_supported_decimal($vp['amount'] ?? 0, 'Vendor payment amount', 2, 9999999999.99, false);
            $amtPaise = to_paise($amt);
            $selV = $pdo->prepare('SELECT id, total_paid, balance_due FROM vendors WHERE id = ? FOR UPDATE');
            $selV->execute([$vendorId]);
            $vRow = $selV->fetch();
            if (!$vRow) {
                throw new InvalidArgumentException("Vendor '{$vendorId}' not found.");
            }
            $curDuePaise = to_paise($vRow['balance_due'] ?? 0);
            if ($amtPaise > $curDuePaise) {
                throw new InvalidArgumentException(sprintf('Vendor payment ₹%.2f exceeds outstanding payable ₹%.2f.', from_paise($amtPaise), from_paise($curDuePaise)));
            }
            $nextPaid = from_paise(to_paise($vRow['total_paid'] ?? 0) + $amtPaise);
            $nextDue = from_paise(max(0, $curDuePaise - $amtPaise));
            $pdo->prepare('UPDATE vendors SET total_paid = ?, balance_due = ? WHERE id = ?')
                ->execute([$nextPaid, $nextDue, $vendorId]);

            $pdo->prepare(
                'INSERT INTO vendor_payments (id, date, vendor_id, vendor_name, purchase_id, amount, method, payment_phase, balance_after, note, created_by, operation_id)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
            )->execute([
                $vpId, (string) ($vp['date'] ?? date('Y-m-d')), $vendorId,
                (string) ($vp['vendorName'] ?? ''), isset($vp['purchaseId']) ? (string) $vp['purchaseId'] : null,
                from_paise($amtPaise), (string) ($vp['method'] ?? 'CASH'), 'SETTLEMENT', $nextDue,
                (string) ($vp['note'] ?? ''), $actor, $operationId,
            ]);

            return [
                'response' => ['action' => 'vendor_payment'],
                'receiptPayload' => ['action' => 'vendor_payment'],
                'entityId' => $vpId,
                'changeEvents' => [
                    ['entityType' => 'vendors', 'entityId' => $vendorId, 'shopId' => '', 'actionType' => 'vendor_payment', 'actor' => $actor],
                    ['entityType' => 'vendorPayments', 'entityId' => $vpId, 'shopId' => '', 'actionType' => 'vendor_payment', 'actor' => $actor],
                ],
            ];
        }
    );
}

function upsert_customer_transaction(PDO $pdo, array $auth, array $body, bool $throwOnError = false): array
{
    $fail = static function (string $msg, int $status) use ($throwOnError): never {
        if ($throwOnError) {
            throw new ApiHttpException($msg, $status);
        }
        json_error($msg, $status);
    };
    try {
        check_permission_or_throw($pdo, $auth, 'addCustomer');
    } catch (ForbiddenException $e) {
        if ($throwOnError) throw $e;
        json_error($e->getMessage(), 403);
    }

    $c = $body['customer'] ?? null;
    if (!is_array($c) || empty($c['code']) || empty($c['name'])) {
        $fail('Invalid customer payload.', 400);
    }
    $reqShopId = trim((string) ($body['shopId'] ?? ($c['shopId'] ?? '')));
    if (($auth['level'] ?? '') !== 'Administrator' && $reqShopId !== '' && $reqShopId !== (string) ($auth['shopId'] ?? '')) {
        if ($throwOnError) throw new ForbiddenException('Forbidden: cannot upsert customer for another shop.');
        json_error('Forbidden: cannot upsert customer for another shop.', 403);
    }

    $custCode = strtoupper(api_str($c['code'], 'Customer code', 64));
    if ($custCode === 'F1') {
        $fail('Walk-in customer code F1 cannot be overwritten.', 422);
    }
    $cleanName = api_str($c['name'], 'Customer name', 160);
    $cleanPhone = api_str($c['phone1'] ?? '', 'Phone', 32);
    $isAdm = ($auth['level'] ?? '') === 'Administrator';
    $custTypeRaw = api_str($c['customerType'] ?? 'Retail', 'Customer type', 16, 'Retail');
    $custType = in_array($custTypeRaw, ['Retail', 'Wholesale'], true) ? $custTypeRaw : 'Retail';
    $opStoreKey = resolve_authenticated_store_scope($auth);
    $operationId = extract_operation_id($body);
    $fpBody = $body;
    unset($fpBody['operationId'], $fpBody['opId']);
    $fingerprint = $operationId !== '' ? compute_request_fingerprint('upsert_customer', $fpBody) : '';
    $actor = (string) ($auth['username'] ?? 'SYSTEM');

    $normPhone = static function (string $raw): string {
        $d = preg_replace('/\D+/', '', $raw) ?: '';
        return strlen($d) > 10 ? substr($d, -10) : $d;
    };
    $normIn = $normPhone($cleanPhone);

    return run_idempotent_tx_operation(
        $pdo,
        $auth,
        'upsert_customer',
        "delta:{$opStoreKey}:{$operationId}",
        $opStoreKey,
        $operationId,
        $fingerprint,
        $throwOnError,
        'Failed to save customer.',
        static function (PDO $pdo) use ($c, $custCode, $cleanName, $cleanPhone, $normIn, $normPhone, $isAdm, $custType, $actor): array {
            if ($normIn !== '') {
                $phoneRows = $pdo->query("SELECT code, name, phone1 FROM customers WHERE code <> 'F1' AND phone1 <> '' FOR UPDATE")->fetchAll();
                foreach ($phoneRows as $pr) {
                    $rowCode = strtoupper(trim((string) ($pr['code'] ?? '')));
                    if ($rowCode !== $custCode && $normPhone((string) ($pr['phone1'] ?? '')) === $normIn) {
                        throw new DomainException(sprintf(
                            'Customer "%s" (%s) already exists for phone number %s.',
                            (string) ($pr['name'] ?? $rowCode),
                            $rowCode,
                            $cleanPhone
                        ));
                    }
                }
            }

            $sql = $isAdm
                ? 'INSERT INTO customers (code, name, tamil_name, phone1, phone2, balance, previous_purchase, points, customer_type, credit_limit, total_orders, total_spent)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                   ON DUPLICATE KEY UPDATE
                      name = VALUES(name), tamil_name = VALUES(tamil_name), phone1 = VALUES(phone1), phone2 = VALUES(phone2),
                      balance = VALUES(balance), points = VALUES(points), customer_type = VALUES(customer_type),
                      credit_limit = VALUES(credit_limit)'
                : 'INSERT INTO customers (code, name, tamil_name, phone1, phone2, balance, previous_purchase, points, customer_type, credit_limit, total_orders, total_spent)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                   ON DUPLICATE KEY UPDATE
                      name = VALUES(name), tamil_name = VALUES(tamil_name), phone1 = VALUES(phone1), phone2 = VALUES(phone2),
                      customer_type = VALUES(customer_type)';

            $pdo->prepare($sql)->execute([
                $custCode,
                $cleanName,
                isset($c['tamilName']) ? api_str($c['tamilName'], 'Tamil name', 160) : null,
                $cleanPhone,
                isset($c['phone2']) ? api_str($c['phone2'], 'Alt phone', 32) : null,
                $isAdm ? parse_supported_decimal($c['balance'] ?? 0, 'Customer balance', 2, 9999999999.99, true) : 0.0,
                isset($c['previousPurchase']) ? api_str($c['previousPurchase'], 'Previous purchase', 32) : null,
                $isAdm ? parse_supported_decimal($c['points'] ?? 0, 'Customer points', 2, 9999999999.99, true) : 0.0,
                $custType,
                $isAdm ? parse_supported_decimal($c['creditLimit'] ?? 0, 'Credit limit', 2, 9999999999.99, true) : 0.0,
                $isAdm ? max(0, (int) ($c['totalOrders'] ?? 0)) : 0,
                $isAdm ? parse_supported_decimal($c['totalSpent'] ?? 0, 'Total spent', 2, 9999999999.99, true) : 0.0,
            ]);

            return [
                'response' => ['action' => 'upsert_customer', 'code' => $custCode, 'customerCode' => $custCode],
                'receiptPayload' => ['action' => 'upsert_customer', 'code' => $custCode, 'customerCode' => $custCode],
                'entityId' => $custCode,
                'changeEvents' => [
                    ['entityType' => 'customers', 'entityId' => $custCode, 'shopId' => '', 'actionType' => 'upsert_customer', 'actor' => $actor],
                ],
            ];
        }
    );
}

function upsert_product_transaction(PDO $pdo, array $auth, array $body, bool $throwOnError = false): array
{
    $fail = static function (string $msg, int $status) use ($throwOnError): never {
        if ($throwOnError) {
            throw new ApiHttpException($msg, $status);
        }
        json_error($msg, $status);
    };
    if (($auth['level'] ?? '') !== 'Administrator') {
        if ($throwOnError) throw new ForbiddenException('Only Administrator can create or edit Product Masters and pricing.');
        json_error('Only Administrator can create or edit Product Masters and pricing.', 403);
    }
    $p = $body['product'] ?? null;
    if (!is_array($p) || empty($p['id'])) {
        $fail('Invalid product payload.', 400);
    }

    try {
        validate_shop_rates_against_base($p);
        $cleanCentralQty = from_milli(parse_supported_stock_milli($p['centralStock'] ?? 0, 'HQ stock', true));
        $cleanBoxSize = parse_supported_decimal($p['boxSize'] ?? 1, 'Pack / Box size', 2, 99999999.99, true);
        if ($cleanBoxSize <= 0.0) {
            $cleanBoxSize = 1.0;
        }
        $cleanPurchasePrice = round(parse_supported_decimal($p['purchasePrice'] ?? 0, 'Purchase cost', 4, 9999999999.99, true), 2);
        $cleanMrp = round(parse_supported_decimal($p['mrp'] ?? 0, 'MRP', 4, 9999999999.99, true), 2);
        $cleanRate = round(parse_supported_decimal($p['rate'] ?? 0, 'HQ retail rate', 4, 9999999999.99, true), 2);
        $cleanWsRate = round(parse_supported_decimal($p['wholesaleRate'] ?? 0, 'Wholesale rate', 4, 9999999999.99, true), 2);
        $cleanBrRate = round(parse_supported_decimal($p['branchRate'] ?? 0, 'Branch rate', 4, 9999999999.99, true), 2);
        $cleanLowThresh = from_milli(parse_supported_stock_milli($p['lowStockThreshold'] ?? 10, 'Low stock threshold', true));
        $cleanShopStocks = [];
        if (is_array($p['shopStocks'] ?? null)) {
            $sumShopMilli = 0;
            foreach ($p['shopStocks'] as $sid => $sqty) {
                $cleanSid = trim((string) $sid);
                if ($cleanSid === '') continue;
                $sMilli = parse_supported_stock_milli($sqty, "Shop stock ({$cleanSid})", true);
                $sumShopMilli += $sMilli;
                if ($sumShopMilli > MAX_SCHEMA_STOCK_MILLI) {
                    throw new InvalidArgumentException('Total shop stock across branches exceeds supported limit (max 999,999,999.999).');
                }
                $cleanShopStocks[$cleanSid] = from_milli($sMilli);
            }
        }
    } catch (InvalidArgumentException $e) {
        if ($throwOnError) throw $e;
        json_error($e->getMessage(), 422);
    }

    $opStoreScope = resolve_authenticated_store_scope($auth);
    $opId = extract_operation_id($body);
    $opFingerprint = $opId !== '' ? compute_request_fingerprint('upsert_product', $body) : '';
    $actor = (string) ($auth['username'] ?? 'SYSTEM');

    return run_idempotent_tx_operation(
        $pdo,
        $auth,
        'upsert_product',
        "{$opStoreScope}::{$opId}",
        $opStoreScope,
        $opId,
        $opFingerprint,
        $throwOnError,
        'Failed to save product.',
        static function (PDO $pdo) use (
            $body,
            $p,
            $opId,
            $cleanCentralQty,
            $cleanBoxSize,
            $cleanPurchasePrice,
            $cleanMrp,
            $cleanRate,
            $cleanWsRate,
            $cleanBrRate,
            $cleanLowThresh,
            $cleanShopStocks,
            $actor
        ): array {
            $selExistingProd = $pdo->prepare(
                'SELECT id, code, name, unit, purchase_price, mrp, rate, wholesale_rate, branch_rate, central_stock, extra_rates_json, shop_stocks_json, tax_slab_id FROM products WHERE id = ? LIMIT 1 FOR UPDATE'
            );
            $selExistingProd->execute([(string) $p['id']]);
            $existingProdRow = $selExistingProd->fetch() ?: null;

            $shopsById = [];
            foreach ($pdo->query('SELECT id, status FROM shops')->fetchAll() as $sr) {
                $shopsById[(string) $sr['id']] = (string) ($sr['status'] ?? 'Active');
            }
            $erpStateForUom = load_erp_state_for_update($pdo);
            $baseUnitsList = is_array($erpStateForUom['baseUnits'] ?? null) ? $erpStateForUom['baseUnits'] : [];
            $prodBaseUnit = (string) ($p['unit'] ?? 'Nos');
            $prodBaseUnitId = isset($p['baseUnitId']) && $p['baseUnitId'] !== '' ? (string) $p['baseUnitId'] : null;
            $baseUomInfo = resolve_uom_semantic_php($prodBaseUnit, $baseUnitsList, $prodBaseUnitId, $prodBaseUnit);
            $isDiscreteBase = (($baseUomInfo['semanticType'] ?? 'count') === 'count');

            $shopStocks = $cleanShopStocks;
            if (!empty($body['preserveShopStocks']) && $existingProdRow && is_string($existingProdRow['shop_stocks_json'])) {
                $decodedLive = json_decode($existingProdRow['shop_stocks_json'], true);
                if (is_array($decodedLive)) {
                    $shopStocks = $decodedLive;
                }
            }

            $recordingInitialOpeningOnZeroProduct = false;
            if ($existingProdRow) {
                $oldHqMilli = to_milli((float) ($existingProdRow['central_stock'] ?? 0));
                $newHqMilli = to_milli($cleanCentralQty);
                $oldShopMap = json_decode((string) ($existingProdRow['shop_stocks_json'] ?? '{}'), true);
                if (!is_array($oldShopMap)) $oldShopMap = [];
                $existingTotalShopMilli = 0;
                foreach ($oldShopMap as $oldSq) {
                    $existingTotalShopMilli += max(0, to_milli((float) $oldSq));
                }
                if (!empty($body['recordOpeningStock'])) {
                    if ($oldHqMilli > 0 || $existingTotalShopMilli > 0) {
                        throw new InvalidArgumentException('Initial opening stock can only be recorded when current HQ and shop stocks are all 0.');
                    }
                    $relBalStmt = $pdo->prepare('SELECT COALESCE(SUM(qty), 0) FROM shop_stock_balances WHERE product_id = ?');
                    $relBalStmt->execute([(string) $p['id']]);
                    if (to_milli((float) $relBalStmt->fetchColumn()) > 0) {
                        throw new InvalidArgumentException('Initial opening stock can only be recorded when branch stock balances are all 0.');
                    }
                    $purHistStmt = $pdo->prepare('SELECT COUNT(*) FROM purchases WHERE product_id = ?');
                    $purHistStmt->execute([(string) $p['id']]);
                    $mvHistStmt = $pdo->prepare('SELECT COUNT(*) FROM stock_movements WHERE product_id = ?');
                    $mvHistStmt->execute([(string) $p['id']]);
                    $allocHistStmt = $pdo->prepare('SELECT COUNT(*) FROM stock_allocations WHERE product_id = ?');
                    $allocHistStmt->execute([(string) $p['id']]);
                    $prHistStmt = $pdo->prepare('SELECT COUNT(*) FROM purchase_returns WHERE product_id = ?');
                    $prHistStmt->execute([(string) $p['id']]);
                    $billHistStmt = $pdo->prepare("SELECT COUNT(*) FROM bill_items WHERE product_id = ? OR product_id LIKE CONCAT(?, '__%')");
                    $billHistStmt->execute([(string) $p['id'], (string) $p['id']]);
                    $hasHistory = ((int) $purHistStmt->fetchColumn()) > 0
                        || ((int) $mvHistStmt->fetchColumn()) > 0
                        || ((int) $allocHistStmt->fetchColumn()) > 0
                        || ((int) $prHistStmt->fetchColumn()) > 0
                        || ((int) $billHistStmt->fetchColumn()) > 0;
                    if ($hasHistory) {
                        throw new InvalidArgumentException('Product already has inventory/sales history. Use Purchase Receiving or Transfer Stock.');
                    }
                    if ($isDiscreteBase && $newHqMilli > 0 && ($newHqMilli % 1000) !== 0) {
                        throw new InvalidArgumentException(sprintf('Fractional count opening HQ stock (%.3f %s) is not allowed.', $cleanCentralQty, $prodBaseUnit));
                    }
                    foreach ($shopStocks as $sid => $sqty) {
                        $sMilli = to_milli((float) $sqty);
                        if ($sMilli <= 0) continue;
                        validate_allocation_target_shop($shopsById, (string) $sid);
                        if ($isDiscreteBase && ($sMilli % 1000) !== 0) {
                            throw new InvalidArgumentException(sprintf('Fractional count opening shop stock (%.3f %s) is not allowed.', (float) $sqty, $prodBaseUnit));
                        }
                    }
                    $recordingInitialOpeningOnZeroProduct = ($newHqMilli > 0 || to_milli(sum_shop_stocks($shopStocks)) > 0);
                } else {
                    if ($newHqMilli > $oldHqMilli && empty($body['allowHqAuditAdjustment'])) {
                        throw new InvalidArgumentException('Use Add Stock / Purchase Receiving or Transfer Stock to add HQ inventory to an existing product.');
                    }
                    if (empty($body['preserveShopStocks'])) {
                        foreach ($shopStocks as $sid => $sqty) {
                            $newShopMilli = to_milli((float) $sqty);
                            $oldShopMilli = to_milli((float) ($oldShopMap[$sid] ?? 0));
                            if ($newShopMilli > $oldShopMilli) {
                                throw new InvalidArgumentException('Use Purchase Receiving or Transfer Stock to add shop inventory to an existing product.');
                            }
                        }
                    }
                }
            } else {
                $newHqMilli = to_milli($cleanCentralQty);
                if ($isDiscreteBase && $newHqMilli > 0 && ($newHqMilli % 1000) !== 0) {
                    throw new InvalidArgumentException(sprintf('Fractional count opening HQ stock (%.3f %s) is not allowed.', $cleanCentralQty, $prodBaseUnit));
                }
                foreach ($shopStocks as $sid => $sqty) {
                    $sMilli = to_milli((float) $sqty);
                    if ($sMilli <= 0) continue;
                    validate_allocation_target_shop($shopsById, (string) $sid);
                    if ($isDiscreteBase && ($sMilli % 1000) !== 0) {
                        throw new InvalidArgumentException(sprintf('Fractional count opening shop stock (%.3f %s) is not allowed.', (float) $sqty, $prodBaseUnit));
                    }
                }
            }

            $allShopStock = sum_shop_stocks($shopStocks);
            $stmt = $pdo->prepare(
                'INSERT INTO products (id, code, name, tamil_name, category, unit, box_size, purchase_price, mrp, rate, wholesale_rate, branch_rate, extra_rates_json, current_stock, low_stock_threshold, central_stock, shop_stocks_json, barcode, tax_slab_id, last_sold_days_ago)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE
                    code = VALUES(code), name = VALUES(name), tamil_name = VALUES(tamil_name),
                    category = VALUES(category), unit = VALUES(unit), box_size = VALUES(box_size),
                    purchase_price = VALUES(purchase_price), mrp = VALUES(mrp), rate = VALUES(rate),
                    wholesale_rate = VALUES(wholesale_rate), branch_rate = VALUES(branch_rate),
                    extra_rates_json = VALUES(extra_rates_json), current_stock = VALUES(current_stock),
                    low_stock_threshold = VALUES(low_stock_threshold), central_stock = VALUES(central_stock),
                    shop_stocks_json = VALUES(shop_stocks_json), barcode = VALUES(barcode),
                    tax_slab_id = VALUES(tax_slab_id), last_sold_days_ago = VALUES(last_sold_days_ago)'
            );
            $resolvedTaxSlabId = array_key_exists('taxSlabId', $p)
                ? ($p['taxSlabId'] ?: null)
                : ($existingProdRow ? ($existingProdRow['tax_slab_id'] ?? null) : null);
            $stmt->execute([
                (string) $p['id'], (string) ($p['code'] ?? ''), (string) ($p['name'] ?? ''), (string) ($p['tamilName'] ?? ''),
                (string) ($p['category'] ?? 'Groceries'), $prodBaseUnit, $cleanBoxSize,
                $cleanPurchasePrice, $cleanMrp, $cleanRate,
                $cleanWsRate, $cleanBrRate,
                encode_product_meta($p),
                $allShopStock, $cleanLowThresh, $cleanCentralQty,
                json_encode(!empty($shopStocks) ? $shopStocks : new stdClass(), JSON_UNESCAPED_UNICODE),
                (string) ($p['barcode'] ?? ''), $resolvedTaxSlabId, (int) ($p['lastSoldDaysAgo'] ?? 0),
            ]);
            foreach ($shopStocks as $sid => $sqty) {
                sync_relational_shop_balance($pdo, (string) $sid, (string) $p['id'], (float) $sqty);
            }
            $prodName = (string) ($p['name'] ?? $p['id']);
            $unitLbl = $prodBaseUnit;
            if (!$existingProdRow || $recordingInitialOpeningOnZeroProduct) {
                $openingDate = trim((string) ($body['openingDate'] ?? '')) ?: date('Y-m-d');
                $openingStamp = str_replace('-', '', $openingDate);
                $openingCode = trim((string) ($p['code'] ?? $p['id'])) ?: (string) $p['id'];
                $clientOpenBatch = is_array($body['openingBatch'] ?? null) ? $body['openingBatch'] : null;
                $erpBatchesUpdated = false;
                $nextErpBatches = is_array($erpStateForUom['stockBatches'] ?? null) ? $erpStateForUom['stockBatches'] : [];
                if (to_milli($cleanCentralQty) > 0) {
                    $openLotNo = ($clientOpenBatch && !empty($clientOpenBatch['batchNo']) && (($clientOpenBatch['locationId'] ?? '') === 'Central'))
                        ? api_str($clientOpenBatch['batchNo'], 'Opening lot', 64)
                        : ("OPEN-{$openingStamp}-{$openingCode}-HQ");
                    record_stock_movement(
                        $pdo, 'OPENING_STOCK', (string) $p['id'], 'OPENING_BALANCE', 'HQ',
                        $cleanCentralQty, $openLotNo, $actor,
                        sprintf('Opening HQ stock %.3g %s', $cleanCentralQty, $unitLbl),
                        $openLotNo, $openingDate
                    );
                    $nextErpBatches[] = [
                        'id' => ($clientOpenBatch && !empty($clientOpenBatch['id'])) ? (string) $clientOpenBatch['id'] : ('batch-open-' . (string) $p['id'] . '-hq'),
                        'batchNo' => $openLotNo,
                        'productId' => (string) $p['id'],
                        'productName' => $prodName,
                        'locationId' => 'Central',
                        'binCode' => 'RCV-DOCK',
                        'qty' => $cleanCentralQty,
                        'unit' => $unitLbl,
                        'mfgDate' => $openingDate,
                        'unitCost' => $cleanPurchasePrice,
                        'sourceGrnNo' => $openLotNo,
                        'status' => 'Active',
                    ];
                    $erpBatchesUpdated = true;
                    record_admin_audit_log(
                        $pdo, 'product', (string) $p['id'], 'OPENING_STOCK', $actor,
                        sprintf('%s: Opening HQ Stock %.3g %s (valuation @ ₹%.2f)', $prodName, $cleanCentralQty, $unitLbl, $cleanPurchasePrice),
                        ['centralStock' => 0], ['centralStock' => $cleanCentralQty, 'purchasePrice' => $cleanPurchasePrice, 'lotNo' => $openLotNo]
                    );
                }
                foreach ($shopStocks as $sid => $sqty) {
                    if (to_milli((float) $sqty) <= 0) continue;
                    $openLotShop = ($clientOpenBatch && !empty($clientOpenBatch['batchNo']) && (($clientOpenBatch['locationId'] ?? '') === (string) $sid))
                        ? api_str($clientOpenBatch['batchNo'], 'Opening lot', 64)
                        : ("OPEN-{$openingStamp}-{$openingCode}-" . strtoupper(preg_replace('/[^A-Za-z0-9]/', '', (string) $sid)));
                    record_stock_movement(
                        $pdo, 'OPENING_STOCK', (string) $p['id'], 'OPENING_BALANCE', (string) $sid,
                        (float) $sqty, $openLotShop, $actor,
                        sprintf('Opening shop stock at %s: %.3g %s', $sid, (float) $sqty, $unitLbl),
                        $openLotShop, $openingDate
                    );
                    $nextErpBatches[] = [
                        'id' => ($clientOpenBatch && !empty($clientOpenBatch['id']) && (($clientOpenBatch['locationId'] ?? '') === (string) $sid)) ? (string) $clientOpenBatch['id'] : ('batch-open-' . (string) $p['id'] . '-' . (string) $sid),
                        'batchNo' => $openLotShop,
                        'productId' => (string) $p['id'],
                        'productName' => $prodName,
                        'locationId' => (string) $sid,
                        'binCode' => strtoupper((string) $sid) . '-FLOOR',
                        'qty' => (float) $sqty,
                        'unit' => $unitLbl,
                        'mfgDate' => $openingDate,
                        'unitCost' => $cleanPurchasePrice,
                        'sourceGrnNo' => $openLotShop,
                        'status' => 'Active',
                    ];
                    $erpBatchesUpdated = true;
                    record_admin_audit_log(
                        $pdo, 'product', (string) $p['id'], 'OPENING_STOCK', $actor,
                        sprintf('%s: Opening Shop %s Stock %.3g %s (valuation @ ₹%.2f)', $prodName, $sid, (float) $sqty, $unitLbl, $cleanPurchasePrice),
                        ['shopId' => $sid, 'qty' => 0], ['shopId' => $sid, 'qty' => (float) $sqty, 'purchasePrice' => $cleanPurchasePrice, 'lotNo' => $openLotShop]
                    );
                }
                if ($erpBatchesUpdated) {
                    $erpStateForUom['stockBatches'] = $nextErpBatches;
                    save_app_setting_json($pdo, 'erp_state', $erpStateForUom);
                }
            } else {
                $auditDiff = detect_product_audit_changes($existingProdRow, $p);
                if (!empty($auditDiff['hqChanged'])) {
                    $oldHq = (float) $auditDiff['oldHq'];
                    $newHq = (float) $auditDiff['newHq'];
                    $deltaHq = abs(from_milli(to_milli($newHq) - to_milli($oldHq)));
                    $fromLoc = $newHq >= $oldHq ? 'MANUAL_COUNT' : 'HQ';
                    $toLoc = $newHq >= $oldHq ? 'HQ' : 'MANUAL_COUNT';
                    record_stock_movement(
                        $pdo, 'HQ_CORRECTION', (string) $p['id'], $fromLoc, $toLoc,
                        $deltaHq, null, $actor, sprintf('HQ Stock changed %.3g -> %.3g %s', $oldHq, $newHq, $unitLbl)
                    );
                    record_admin_audit_log(
                        $pdo, 'product', (string) $p['id'], 'HQ_CORRECTION', $actor,
                        sprintf('%s: HQ Stock %.3g -> %.3g %s', $prodName, $oldHq, $newHq, $unitLbl),
                        ['centralStock' => $oldHq], ['centralStock' => $newHq]
                    );
                }
                if (!empty($auditDiff['priceChanges'])) {
                    record_admin_audit_log(
                        $pdo, 'product', (string) $p['id'], 'PRICE_CHANGE', $actor,
                        sprintf('%s: Master/Sub-Master price updated (%d field(s))', $prodName, count($auditDiff['priceChanges'])),
                        array_map(static fn(array $c) => $c['old'], $auditDiff['priceChanges']),
                        array_map(static fn(array $c) => $c['new'], $auditDiff['priceChanges'])
                    );
                }
            }

            $changeEvents = [
                ['entityType' => 'products', 'entityId' => (string) $p['id'], 'shopId' => '', 'actionType' => 'upsert_product', 'actor' => $actor],
            ];
            foreach ($shopStocks as $sid => $_) {
                $changeEvents[] = ['entityType' => 'shopStockBalances', 'entityId' => "{$sid}:{$p['id']}", 'shopId' => (string) $sid, 'actionType' => 'upsert_product', 'actor' => $actor];
            }

            return [
                'response' => ['action' => 'upsert_product', 'operationId' => $opId ?: null, 'id' => (string) $p['id']],
                'receiptPayload' => ['id' => (string) $p['id']],
                'entityId' => (string) $p['id'],
                'changeEvents' => $changeEvents,
            ];
        }
    );
}

function upsert_shop_rates_transaction(PDO $pdo, array $auth, array $body, bool $throwOnError = false): array
{
    $fail = static function (string $msg, int $status) use ($throwOnError): never {
        if ($throwOnError) {
            throw new ApiHttpException($msg, $status);
        }
        json_error($msg, $status);
    };
    if (($auth['level'] ?? '') !== 'Administrator') {
        if ($throwOnError) throw new ForbiddenException('Only Administrator can update per-shop selling prices.');
        json_error('Only Administrator can update per-shop selling prices.', 403);
    }
    $productId = (string) ($body['productId'] ?? '');
    $incomingRates = $body['shopRates'] ?? null;
    if ($productId === '' || !is_array($incomingRates)) {
        $fail('Invalid shopRates payload.', 400);
    }

    $opStoreKey = resolve_authenticated_store_scope($auth);
    $operationId = extract_operation_id($body);
    $fpBody = $body;
    unset($fpBody['operationId'], $fpBody['opId']);
    $fingerprint = $operationId !== '' ? compute_request_fingerprint('upsert_shop_rates', $fpBody) : '';
    $actor = (string) ($auth['username'] ?? 'SYSTEM');

    return run_idempotent_tx_operation(
        $pdo,
        $auth,
        'upsert_shop_rates',
        "delta:{$opStoreKey}:{$operationId}",
        $opStoreKey,
        $operationId,
        $fingerprint,
        $throwOnError,
        'Failed to update shop rates.',
        static function (PDO $pdo) use ($productId, $incomingRates, $actor): array {
            $sel = $pdo->prepare('SELECT id, name, rate, extra_rates_json FROM products WHERE id = ? FOR UPDATE');
            $sel->execute([$productId]);
            $row = $sel->fetch();
            if (!$row) {
                throw new InvalidArgumentException('Product not found.');
            }
            $meta = decode_product_meta($row['extra_rates_json'] ?? null);
            $oldShopRatesSnapshot = is_array($meta['shopRates'] ?? null) ? $meta['shopRates'] : [];
            $mergedShopRates = $oldShopRatesSnapshot;
            foreach ($incomingRates as $shopId => $subMap) {
                $sid = trim((string) $shopId);
                if ($sid === '' || !is_array($subMap) || empty($subMap)) continue;
                if (!isset($mergedShopRates[$sid]) || !is_array($mergedShopRates[$sid])) {
                    $mergedShopRates[$sid] = [];
                }
                foreach ($subMap as $subId => $rateVal) {
                    if (!is_numeric($rateVal)) {
                        throw new InvalidArgumentException('Shop price must be numeric.');
                    }
                    $mergedShopRates[$sid][(string) $subId] = round((float) $rateVal, 2);
                }
            }
            $checkProd = ['rate' => (float) $row['rate'], 'variants' => $meta['variants'], 'shopRates' => $mergedShopRates];
            validate_shop_rates_against_base($checkProd);
            $newMetaJson = encode_product_meta([
                'extraRates' => $meta['extraRates'],
                'variants' => $meta['variants'],
                'hsnCode' => $meta['hsnCode'] ?? '',
                'baseUnitId' => $meta['baseUnitId'] ?? null,
                'shopRates' => $mergedShopRates,
            ]);
            $pdo->prepare('UPDATE products SET extra_rates_json = ? WHERE id = ?')->execute([$newMetaJson, $productId]);
            if ($oldShopRatesSnapshot != $mergedShopRates) {
                record_admin_audit_log(
                    $pdo,
                    'product',
                    $productId,
                    'PRICE_CHANGE',
                    $actor,
                    sprintf('%s: Per-shop price updated', (string) ($row['name'] ?? $productId)),
                    $oldShopRatesSnapshot,
                    $mergedShopRates
                );
            }
            return [
                'response' => ['action' => 'upsert_shop_rates', 'productId' => $productId],
                'receiptPayload' => ['action' => 'upsert_shop_rates', 'productId' => $productId],
                'entityId' => $productId,
                'changeEvents' => [
                    ['entityType' => 'products', 'entityId' => $productId, 'shopId' => '', 'actionType' => 'upsert_shop_rates', 'actor' => $actor],
                ],
            ];
        }
    );
}

function stock_adjust_transaction(PDO $pdo, array $auth, array $body, bool $throwOnError = false): array
{
    $fail = static function (string $msg, int $status) use ($throwOnError): never {
        if ($throwOnError) {
            throw new ApiHttpException($msg, $status);
        }
        json_error($msg, $status);
    };
    if (($auth['level'] ?? '') !== 'Administrator') {
        if ($throwOnError) throw new ForbiddenException('Administrator permission required for stock adjustment.');
        json_error('Administrator permission required for stock adjustment.', 403);
    }
    $prodId = (string) ($body['productId'] ?? '');
    if ($prodId === '') {
        $fail('Invalid product ID.', 400);
    }

    $opStoreKey = resolve_authenticated_store_scope($auth);
    $operationId = extract_operation_id($body);
    $fpBody = $body;
    unset($fpBody['operationId'], $fpBody['opId']);
    $fingerprint = $operationId !== '' ? compute_request_fingerprint('stock_adjust', $fpBody) : '';
    $actor = (string) ($auth['username'] ?? 'SYSTEM');

    return run_idempotent_tx_operation(
        $pdo,
        $auth,
        'stock_adjust',
        "delta:{$opStoreKey}:{$operationId}",
        $opStoreKey,
        $operationId,
        $fingerprint,
        $throwOnError,
        'Failed to adjust stock.',
        static function (PDO $pdo) use ($body, $prodId, $actor): array {
            $sel = $pdo->prepare('SELECT name, current_stock, central_stock, rate, shop_stocks_json FROM products WHERE id = ? FOR UPDATE');
            $sel->execute([$prodId]);
            $row = $sel->fetch();
            if (!$row) {
                throw new ApiHttpException('Product not found.', 404);
            }
            $prevShops = json_decode((string) ($row['shop_stocks_json'] ?? '{}'), true);
            if (!is_array($prevShops)) {
                $prevShops = [];
            }
            $incomingShops = is_array($body['shopStocks'] ?? null) ? $body['shopStocks'] : [];
            $nextShops = $prevShops;
            foreach ($incomingShops as $sid => $sqty) {
                $cleanSid = trim((string) $sid);
                if ($cleanSid !== '') {
                    $nextShops[$cleanSid] = from_milli(parse_supported_stock_milli($sqty, "Shop stock ({$cleanSid})", true));
                }
            }
            $nextRate = array_key_exists('rate', $body) && $body['rate'] !== null
                ? parse_supported_decimal($body['rate'], 'Rate', 2, 9999999999.99, true)
                : (float) $row['rate'];
            $pdo->prepare('UPDATE products SET current_stock = ?, rate = ?, shop_stocks_json = ? WHERE id = ?')->execute([
                sum_shop_stocks($nextShops),
                $nextRate,
                json_encode(!empty($nextShops) ? $nextShops : new stdClass(), JSON_UNESCAPED_UNICODE),
                $prodId,
            ]);
            $changeEvents = [
                ['entityType' => 'products', 'entityId' => $prodId, 'shopId' => '', 'actionType' => 'stock_adjust', 'actor' => $actor],
            ];
            foreach ($nextShops as $sid => $sqty) {
                sync_relational_shop_balance($pdo, (string) $sid, $prodId, max(0.0, (float) $sqty));
                $changeEvents[] = ['entityType' => 'shopStockBalances', 'entityId' => "{$sid}:{$prodId}", 'shopId' => (string) $sid, 'actionType' => 'stock_adjust', 'actor' => $actor];
                $prevVal = (float) ($prevShops[$sid] ?? 0);
                $diff = round((float) $sqty - $prevVal, 3);
                if (abs($diff) > 0.0005) {
                    record_stock_movement(
                        $pdo,
                        'ADJUSTMENT',
                        $prodId,
                        $diff > 0 ? 'ADJUST' : (string) $sid,
                        $diff > 0 ? (string) $sid : 'ADJUST',
                        abs($diff),
                        $prodId,
                        $actor,
                        (string) ($body['reason'] ?? 'Stock Adjustment')
                    );
                }
            }
            return [
                'response' => ['action' => 'stock_adjust', 'productId' => $prodId],
                'receiptPayload' => ['action' => 'stock_adjust', 'productId' => $prodId],
                'entityId' => $prodId,
                'changeEvents' => $changeEvents,
            ];
        }
    );
}

function cr03_compute_eb_totals_php(array $cfg, float $prevReading, float $currReading): array
{
    if (!is_finite($prevReading) || !is_finite($currReading) || $prevReading < 0 || $currReading < 0) {
        throw new InvalidArgumentException('Previous and current EB meter readings must be non-negative.');
    }
    if ($currReading < $prevReading) {
        throw new InvalidArgumentException(sprintf('Current meter reading (%.3f) cannot be below previous reading (%.3f).', $currReading, $prevReading));
    }
    $units = from_milli(max(0, to_milli($currReading) - to_milli($prevReading)));
    $fixed = round(max(0.0, (float) ($cfg['fixedMonthlyCharge'] ?? 0.0)), 2);
    $dutyPct = max(0.0, (float) ($cfg['dutyPercent'] ?? 0.0));
    $surcharge = round(max(0.0, (float) ($cfg['additionalSurcharge'] ?? 0.0)), 2);
    $tariffType = ((string) ($cfg['tariffType'] ?? 'Flat')) === 'Slab' ? 'Slab' : 'Flat';
    $energy = 0.0;
    $breakdown = [];

    if ($tariffType === 'Flat') {
        $rate = max(0.0, (float) ($cfg['flatRatePerUnit'] ?? 0.0));
        $energy = round($units * $rate, 2);
        $breakdown[] = ['label' => sprintf('Flat Rate (%.2f/kWh)', $rate), 'units' => $units, 'rate' => $rate, 'amount' => $energy];
    } else {
        $slabs = is_array($cfg['slabs'] ?? null) ? $cfg['slabs'] : [];
        if (empty($slabs)) {
            throw new InvalidArgumentException('At least one EB tariff slab must be configured in Slab mode.');
        }
        usort($slabs, static fn($a, $b) => ((float) ($a['fromUnit'] ?? 0)) <=> ((float) ($b['fromUnit'] ?? 0)));
        $remaining = $units;
        foreach ($slabs as $i => $slab) {
            if (!is_array($slab)) continue;
            $from = (float) ($slab['fromUnit'] ?? 0);
            $to = array_key_exists('toUnit', $slab) && $slab['toUnit'] !== null && $slab['toUnit'] !== '' ? (float) $slab['toUnit'] : null;
            $rate = max(0.0, (float) ($slab['ratePerUnit'] ?? 0));
            if ($from < 0 || $rate < 0 || ($to !== null && $to <= $from)) {
                throw new InvalidArgumentException('Invalid EB slab bounds or rate.');
            }
            if ($i > 0) {
                $prevTo = array_key_exists('toUnit', $slabs[$i - 1]) && $slabs[$i - 1]['toUnit'] !== null && $slabs[$i - 1]['toUnit'] !== ''
                    ? (float) $slabs[$i - 1]['toUnit']
                    : null;
                if ($prevTo === null || $from < $prevTo) {
                    throw new InvalidArgumentException('EB tariff slabs overlap or leave open-ended slab non-final.');
                }
            }
            if ($remaining <= 0.0) continue;
            $span = $to === null ? INF : max(0.0, $to - $from);
            $consumed = round(min($remaining, $span), 3);
            $amt = round($consumed * $rate, 2);
            $energy = round($energy + $amt, 2);
            $remaining = max(0.0, from_milli(to_milli($remaining) - to_milli($consumed)));
            $breakdown[] = ['label' => $to === null ? "{$from}+" : "{$from}-{$to}", 'units' => $consumed, 'rate' => $rate, 'amount' => $amt];
        }
    }
    $dutyAmt = round(($energy + $fixed) * ($dutyPct / 100.0), 2);
    $total = round($energy + $fixed + $dutyAmt + $surcharge, 2);
    return [
        'unitsConsumed' => $units,
        'energyCharges' => $energy,
        'fixedCharges' => $fixed,
        'dutyAmount' => $dutyAmt,
        'additionalSurcharge' => $surcharge,
        'totalBillAmount' => $total,
        'slabBreakdown' => $breakdown,
    ];
}

function upsert_shop_rent_config_transaction(PDO $pdo, array $auth, array $body, bool $throwOnError = false): array
{
    if (($auth['level'] ?? '') !== 'Administrator') {
        if ($throwOnError) throw new ForbiddenException('Only HQ Administrator can configure shop rent.');
        json_error('Only HQ Administrator can configure shop rent.', 403);
    }
    $cfg = $body['config'] ?? null;
    if (!is_array($cfg) || empty($cfg['shopId']) || trim((string) ($cfg['landlordName'] ?? '')) === '') {
        if ($throwOnError) throw new InvalidArgumentException('Shop ID and Landlord name are required.');
        json_error('Shop ID and Landlord name are required.', 422);
    }
    $opStoreScope = resolve_authenticated_store_scope($auth);
    $opId = extract_operation_id($body);
    $fp = $opId !== '' ? compute_request_fingerprint('upsert_shop_rent_config', $body) : '';
    $actor = (string) ($auth['username'] ?? 'ADMIN');

    return run_idempotent_tx_operation(
        $pdo, $auth, 'upsert_shop_rent_config', "{$opStoreScope}::{$opId}", $opStoreScope, $opId, $fp, $throwOnError,
        'Failed to save shop rent configuration.',
        static function (PDO $pdo) use ($cfg, $actor, $opId): array {
            $shopId = api_str($cfg['shopId'], 'Shop ID', 64);
            $monthly = parse_supported_decimal($cfg['monthlyRent'] ?? 0, 'Monthly rent', 2, 9999999999.99, false);
            $dueDay = min(28, max(1, (int) ($cfg['dueDay'] ?? 5)));
            $id = api_str($cfg['id'] ?? "rent-cfg-{$shopId}", 'Rent Config ID', 64);
            $now = gmdate('c');
            $pdo->prepare(
                'INSERT INTO shop_rent_configs (id, shop_id, landlord_name, landlord_phone, monthly_rent, due_day, security_deposit, agreement_start_date, notes, status, updated_by, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE
                    landlord_name = VALUES(landlord_name), landlord_phone = VALUES(landlord_phone),
                    monthly_rent = VALUES(monthly_rent), due_day = VALUES(due_day),
                    notes = VALUES(notes), status = VALUES(status), updated_by = VALUES(updated_by), updated_at = VALUES(updated_at)'
            )->execute([
                $id, $shopId, api_str($cfg['landlordName'], 'Landlord name', 160),
                isset($cfg['landlordPhone']) ? api_str($cfg['landlordPhone'], 'Landlord phone', 40) : null,
                $monthly, $dueDay,
                round((float) ($cfg['securityDeposit'] ?? 0), 2),
                isset($cfg['agreementStartDate']) ? api_str($cfg['agreementStartDate'], 'Start date', 32) : null,
                isset($cfg['notes']) ? api_str($cfg['notes'], 'Notes', 255) : null,
                (($cfg['status'] ?? 'Active') === 'Inactive') ? 'Inactive' : 'Active',
                $actor, $now,
            ]);
            return [
                'response' => ['action' => 'upsert_shop_rent_config', 'id' => $id, 'shopId' => $shopId, 'operationId' => $opId ?: null],
                'receiptPayload' => ['id' => $id, 'shopId' => $shopId],
                'entityId' => $id,
                'changeEvents' => [['entityType' => 'shopRentConfigs', 'entityId' => $id, 'shopId' => $shopId, 'actionType' => 'upsert_shop_rent_config', 'actor' => $actor]],
            ];
        }
    );
}

function pay_shop_rent_transaction(PDO $pdo, array $auth, array $body, bool $throwOnError = false): array
{
    if (($auth['level'] ?? '') !== 'Administrator') {
        if ($throwOnError) throw new ForbiddenException('Shop Rent payment approval is restricted to HQ Administrator.');
        json_error('Shop Rent payment approval is restricted to HQ Administrator.', 403);
    }
    $pay = $body['payment'] ?? null;
    $exp = $body['expense'] ?? null;
    if (!is_array($pay) || empty($pay['shopId']) || empty($pay['billingMonth'])) {
        if ($throwOnError) throw new InvalidArgumentException('Shop ID and billing month are required.');
        json_error('Shop ID and billing month are required.', 422);
    }
    $opStoreScope = resolve_authenticated_store_scope($auth);
    $opId = extract_operation_id($body);
    $fp = $opId !== '' ? compute_request_fingerprint('pay_shop_rent', $body) : '';
    $actor = (string) ($auth['username'] ?? 'ADMIN');

    return run_idempotent_tx_operation(
        $pdo, $auth, 'pay_shop_rent', "{$opStoreScope}::{$opId}", $opStoreScope, $opId, $fp, $throwOnError,
        'Failed to post shop rent payment.',
        static function (PDO $pdo) use ($pay, $exp, $actor, $opId): array {
            $shopId = api_str($pay['shopId'], 'Shop ID', 64);
            $month = api_str($pay['billingMonth'], 'Billing month', 16);
            $selDup = $pdo->prepare("SELECT id, operation_id FROM shop_rent_payments WHERE shop_id = ? AND billing_month = ? AND status = 'Paid' LIMIT 1 FOR UPDATE");
            $selDup->execute([$shopId, $month]);
            $dup = $selDup->fetch();
            if ($dup && ((string) ($dup['operation_id'] ?? '')) !== $opId) {
                throw new InvalidArgumentException("Shop Rent for {$month} is already marked Paid.");
            }
            $paidAmt = parse_supported_decimal($pay['paidAmount'] ?? 0, 'Paid rent amount', 2, 9999999999.99, false);
            $dueAmt = parse_supported_decimal($pay['dueAmount'] ?? $paidAmt, 'Due rent amount', 2, 9999999999.99, true);
            $payId = api_str($pay['id'] ?? ("rent-{$shopId}-{$month}"), 'Rent payment ID', 64);
            $expId = is_array($exp) && !empty($exp['id']) ? api_str($exp['id'], 'Expense ID', 64) : ("exp-rent-{$payId}");
            $paidDate = api_str($pay['paidDate'] ?? date('Y-m-d'), 'Paid date', 32, date('Y-m-d'));
            $mode = api_str($pay['paymentMethod'] ?? 'BANK', 'Payment method', 24, 'BANK');
            $now = gmdate('c');

            $pdo->prepare(
                "INSERT INTO shop_rent_payments (id, shop_id, rent_config_id, billing_month, due_date, due_amount, paid_amount, paid_date, payment_method, reference_no, status, approved_by, expense_id, operation_id, notes, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Paid', ?, ?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE paid_amount = VALUES(paid_amount), paid_date = VALUES(paid_date), status = 'Paid', expense_id = VALUES(expense_id)"
            )->execute([
                $payId, $shopId,
                isset($pay['rentConfigId']) ? api_str($pay['rentConfigId'], 'Config ID', 64) : null,
                $month, api_str($pay['dueDate'] ?? $paidDate, 'Due date', 32, $paidDate),
                $dueAmt, $paidAmt, $paidDate, $mode,
                isset($pay['referenceNo']) ? api_str($pay['referenceNo'], 'Reference', 96) : null,
                $actor, $expId, $opId !== '' ? $opId : null,
                isset($pay['notes']) ? api_str($pay['notes'], 'Notes', 255) : null,
                $now,
            ]);

            $expTitle = is_array($exp) && !empty($exp['title']) ? api_str($exp['title'], 'Expense title', 200) : "Shop Rent ({$month})";
            $pdo->prepare(
                "INSERT INTO expenses (id, date, title, category, shop_id, amount, status, source_module, source_ref_id, payment_mode, created_by, operation_id)
                 VALUES (?, ?, ?, 'Shop Rent', ?, ?, 'Recognized', 'SHOP_RENT', ?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE amount = VALUES(amount), status = 'Recognized'"
            )->execute([
                $expId, $paidDate, $expTitle, $shopId, $paidAmt, $payId, $mode, $actor, $opId !== '' ? $opId : null,
            ]);

            return [
                'response' => ['action' => 'pay_shop_rent', 'id' => $payId, 'expenseId' => $expId, 'shopId' => $shopId, 'operationId' => $opId ?: null],
                'receiptPayload' => ['id' => $payId, 'expenseId' => $expId, 'shopId' => $shopId],
                'entityId' => $payId,
                'changeEvents' => [
                    ['entityType' => 'shopRentPayments', 'entityId' => $payId, 'shopId' => $shopId, 'actionType' => 'pay_shop_rent', 'actor' => $actor],
                    ['entityType' => 'expenses', 'entityId' => $expId, 'shopId' => $shopId, 'actionType' => 'pay_shop_rent', 'actor' => $actor],
                ],
            ];
        }
    );
}

function upsert_eb_config_transaction(PDO $pdo, array $auth, array $body, bool $throwOnError = false): array
{
    $cfg = $body['config'] ?? null;
    if (!is_array($cfg) || empty($cfg['shopId']) || trim((string) ($cfg['tariffName'] ?? '')) === '') {
        if ($throwOnError) throw new InvalidArgumentException('Shop ID and Tariff name are required.');
        json_error('Shop ID and Tariff name are required.', 422);
    }
    $shopId = api_str($cfg['shopId'], 'Shop ID', 64);
    if (($auth['level'] ?? '') !== 'Administrator') {
        $reqPerm = $throwOnError ? 'check_permission_or_throw' : 'require_permission';
        $reqPerm($pdo, $auth, 'manageShopExpenses');
        if ($shopId !== (string) ($auth['shopId'] ?? '')) {
            if ($throwOnError) throw new ForbiddenException('Cannot configure EB tariff for another shop.');
            json_error('Cannot configure EB tariff for another shop.', 403);
        }
    }
    $opStoreScope = resolve_authenticated_store_scope($auth);
    $opId = extract_operation_id($body);
    $fp = $opId !== '' ? compute_request_fingerprint('upsert_eb_config', $body) : '';
    $actor = (string) ($auth['username'] ?? 'ADMIN');

    return run_idempotent_tx_operation(
        $pdo, $auth, 'upsert_eb_config', "{$opStoreScope}::{$opId}", $opStoreScope, $opId, $fp, $throwOnError,
        'Failed to save EB tariff configuration.',
        static function (PDO $pdo) use ($cfg, $shopId, $actor, $opId): array {
            cr03_compute_eb_totals_php($cfg, 0.0, 0.0);
            $id = api_str($cfg['id'] ?? "eb-cfg-{$shopId}", 'EB Config ID', 64);
            $slabsJson = json_encode(is_array($cfg['slabs'] ?? null) ? $cfg['slabs'] : [], JSON_UNESCAPED_UNICODE);
            $pdo->prepare(
                'INSERT INTO shop_eb_configs (id, shop_id, tariff_name, meter_number, tariff_type, flat_rate_per_unit, slabs_json, fixed_monthly_charge, duty_percent, additional_surcharge, updated_by, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE
                    tariff_name = VALUES(tariff_name), meter_number = VALUES(meter_number),
                    tariff_type = VALUES(tariff_type), flat_rate_per_unit = VALUES(flat_rate_per_unit),
                    slabs_json = VALUES(slabs_json), fixed_monthly_charge = VALUES(fixed_monthly_charge),
                    duty_percent = VALUES(duty_percent), additional_surcharge = VALUES(additional_surcharge),
                    updated_by = VALUES(updated_by), updated_at = VALUES(updated_at)'
            )->execute([
                $id, $shopId, api_str($cfg['tariffName'], 'Tariff name', 160),
                isset($cfg['meterNumber']) ? api_str($cfg['meterNumber'], 'Meter no', 64) : null,
                (($cfg['tariffType'] ?? 'Flat') === 'Slab') ? 'Slab' : 'Flat',
                round(max(0.0, (float) ($cfg['flatRatePerUnit'] ?? 0)), 4),
                $slabsJson,
                round(max(0.0, (float) ($cfg['fixedMonthlyCharge'] ?? 0)), 2),
                round(max(0.0, (float) ($cfg['dutyPercent'] ?? 0)), 2),
                round(max(0.0, (float) ($cfg['additionalSurcharge'] ?? 0)), 2),
                $actor, gmdate('c'),
            ]);
            return [
                'response' => ['action' => 'upsert_eb_config', 'id' => $id, 'shopId' => $shopId, 'operationId' => $opId ?: null],
                'receiptPayload' => ['id' => $id, 'shopId' => $shopId],
                'entityId' => $id,
                'changeEvents' => [['entityType' => 'ebConfigs', 'entityId' => $id, 'shopId' => $shopId, 'actionType' => 'upsert_eb_config', 'actor' => $actor]],
            ];
        }
    );
}

function record_eb_bill_transaction(PDO $pdo, array $auth, array $body, bool $throwOnError = false): array
{
    $eb = $body['ebBill'] ?? null;
    if (!is_array($eb) || empty($eb['shopId']) || empty($eb['billingMonth'])) {
        if ($throwOnError) throw new InvalidArgumentException('Invalid EB bill payload.');
        json_error('Invalid EB bill payload.', 422);
    }
    $shopId = api_str($eb['shopId'], 'Shop ID', 64);
    if (($auth['level'] ?? '') !== 'Administrator') {
        $reqPerm = $throwOnError ? 'check_permission_or_throw' : 'require_permission';
        $reqPerm($pdo, $auth, 'manageShopExpenses');
        if ($shopId !== (string) ($auth['shopId'] ?? '')) {
            if ($throwOnError) throw new ForbiddenException('Cannot record EB bill for another shop.');
            json_error('Cannot record EB bill for another shop.', 403);
        }
    }
    $opStoreScope = resolve_authenticated_store_scope($auth);
    $opId = extract_operation_id($body);
    $fp = $opId !== '' ? compute_request_fingerprint('record_eb_bill', $body) : '';
    $actor = (string) ($auth['username'] ?? 'ADMIN');

    return run_idempotent_tx_operation(
        $pdo, $auth, 'record_eb_bill', "{$opStoreScope}::{$opId}", $opStoreScope, $opId, $fp, $throwOnError,
        'Failed to save EB bill.',
        static function (PDO $pdo) use ($eb, $body, $shopId, $actor, $opId): array {
            $selCfg = $pdo->prepare('SELECT * FROM shop_eb_configs WHERE shop_id = ? LIMIT 1');
            $selCfg->execute([$shopId]);
            $cfgRow = $selCfg->fetch();
            $cfg = $cfgRow ? [
                'tariffType' => $cfgRow['tariff_type'],
                'flatRatePerUnit' => (float) $cfgRow['flat_rate_per_unit'],
                'slabs' => json_decode((string) ($cfgRow['slabs_json'] ?? '[]'), true) ?: [],
                'fixedMonthlyCharge' => (float) $cfgRow['fixed_monthly_charge'],
                'dutyPercent' => (float) $cfgRow['duty_percent'],
                'additionalSurcharge' => (float) $cfgRow['additional_surcharge'],
            ] : [
                'tariffType' => 'Flat',
                'flatRatePerUnit' => 0.0,
                'slabs' => [],
                'fixedMonthlyCharge' => 0.0,
                'dutyPercent' => 0.0,
                'additionalSurcharge' => 0.0,
            ];
            $prevR = (float) ($eb['previousReading'] ?? 0);
            $currR = (float) ($eb['currentReading'] ?? 0);
            if ($cfgRow) {
                $calc = cr03_compute_eb_totals_php($cfg, $prevR, $currR);
            } else {
                if ($currR < $prevR || $prevR < 0) {
                    throw new InvalidArgumentException('Invalid EB meter readings.');
                }
                $calc = [
                    'unitsConsumed' => round((float) ($eb['unitsConsumed'] ?? ($currR - $prevR)), 3),
                    'energyCharges' => round((float) ($eb['energyCharges'] ?? 0), 2),
                    'fixedCharges' => round((float) ($eb['fixedCharges'] ?? 0), 2),
                    'dutyAmount' => round((float) ($eb['dutyAmount'] ?? 0), 2),
                    'additionalSurcharge' => round((float) ($eb['additionalSurcharge'] ?? 0), 2),
                    'totalBillAmount' => round((float) ($eb['totalBillAmount'] ?? 0), 2),
                    'slabBreakdown' => is_array($eb['slabBreakdown'] ?? null) ? $eb['slabBreakdown'] : [],
                ];
            }

            $billId = api_str($eb['id'] ?? ('eb-' . time()), 'EB Bill ID', 64);
            $month = api_str($eb['billingMonth'], 'Billing month', 16);
            $readingDate = api_str($eb['readingDate'] ?? date('Y-m-d'), 'Reading date', 32, date('Y-m-d'));
            $isPaid = (($eb['paymentStatus'] ?? 'Pending') === 'Paid') && $calc['totalBillAmount'] > 0.0;
            $exp = $body['expense'] ?? null;
            $expId = ($isPaid && is_array($exp) && !empty($exp['id'])) ? api_str($exp['id'], 'Expense ID', 64) : ($isPaid ? ("exp-eb-{$billId}") : null);
            $mode = $isPaid ? api_str($eb['paymentMethod'] ?? 'BANK', 'Payment method', 24, 'BANK') : null;

            $pdo->prepare(
                'INSERT INTO shop_eb_bills (id, shop_id, config_id, billing_month, bill_number, reading_date, due_date, previous_reading, current_reading, units_consumed, energy_charges, fixed_charges, duty_amount, additional_surcharge, total_bill_amount, slab_breakdown_json, payment_status, paid_date, payment_method, paid_amount, expense_id, approved_by, operation_id, notes, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE payment_status = VALUES(payment_status), paid_amount = VALUES(paid_amount), expense_id = VALUES(expense_id)'
            )->execute([
                $billId, $shopId, $cfgRow ? (string) $cfgRow['id'] : null, $month,
                isset($eb['billNumber']) ? api_str($eb['billNumber'], 'Bill number', 64) : null,
                $readingDate, isset($eb['dueDate']) ? api_str($eb['dueDate'], 'Due date', 32) : null,
                $prevR, $currR, $calc['unitsConsumed'], $calc['energyCharges'], $calc['fixedCharges'],
                $calc['dutyAmount'], $calc['additionalSurcharge'], $calc['totalBillAmount'],
                json_encode($calc['slabBreakdown'], JSON_UNESCAPED_UNICODE),
                $isPaid ? 'Paid' : 'Pending',
                $isPaid ? api_str($eb['paidDate'] ?? $readingDate, 'Paid date', 32, $readingDate) : null,
                $mode, $isPaid ? $calc['totalBillAmount'] : 0.0,
                $expId, $isPaid ? $actor : null, $opId !== '' ? $opId : null,
                isset($eb['notes']) ? api_str($eb['notes'], 'Notes', 255) : null,
                gmdate('c'),
            ]);

            $events = [['entityType' => 'ebBills', 'entityId' => $billId, 'shopId' => $shopId, 'actionType' => 'record_eb_bill', 'actor' => $actor]];
            if ($isPaid && $expId !== null) {
                $expTitle = is_array($exp) && !empty($exp['title'])
                    ? api_str($exp['title'], 'Expense title', 200)
                    : sprintf('EB Electricity Bill (%s, %.3g kWh)', $month, $calc['unitsConsumed']);
                $pdo->prepare(
                    "INSERT INTO expenses (id, date, title, category, shop_id, amount, status, source_module, source_ref_id, payment_mode, created_by, operation_id)
                     VALUES (?, ?, ?, 'Electricity (EB)', ?, ?, 'Recognized', 'EB_BILL', ?, ?, ?, ?)
                     ON DUPLICATE KEY UPDATE amount = VALUES(amount), status = 'Recognized'"
                )->execute([$expId, api_str($eb['paidDate'] ?? $readingDate, 'Date', 32, $readingDate), $expTitle, $shopId, $calc['totalBillAmount'], $billId, $mode, $actor, $opId !== '' ? $opId : null]);
                $events[] = ['entityType' => 'expenses', 'entityId' => $expId, 'shopId' => $shopId, 'actionType' => 'record_eb_bill', 'actor' => $actor];
            }
            return [
                'response' => ['action' => 'record_eb_bill', 'id' => $billId, 'expenseId' => $expId, 'shopId' => $shopId, 'operationId' => $opId ?: null],
                'receiptPayload' => ['id' => $billId, 'expenseId' => $expId, 'shopId' => $shopId],
                'entityId' => $billId,
                'changeEvents' => $events,
            ];
        }
    );
}

function pay_eb_bill_transaction(PDO $pdo, array $auth, array $body, bool $throwOnError = false): array
{
    $eb = $body['ebBill'] ?? null;
    $exp = $body['expense'] ?? null;
    if (!is_array($eb) || empty($eb['id'])) {
        if ($throwOnError) throw new InvalidArgumentException('EB bill ID is required.');
        json_error('EB bill ID is required.', 422);
    }
    $billId = api_str($eb['id'], 'EB bill ID', 64);
    if (($auth['level'] ?? '') !== 'Administrator') {
        $reqPerm = $throwOnError ? 'check_permission_or_throw' : 'require_permission';
        $reqPerm($pdo, $auth, 'manageShopExpenses');
    }
    $opStoreScope = resolve_authenticated_store_scope($auth);
    $opId = extract_operation_id($body);
    $fp = $opId !== '' ? compute_request_fingerprint('pay_eb_bill', $body) : '';
    $actor = (string) ($auth['username'] ?? 'ADMIN');

    return run_idempotent_tx_operation(
        $pdo, $auth, 'pay_eb_bill', "{$opStoreScope}::{$opId}", $opStoreScope, $opId, $fp, $throwOnError,
        'Failed to mark EB bill paid.',
        static function (PDO $pdo) use ($auth, $eb, $exp, $billId, $actor, $opId): array {
            $sel = $pdo->prepare('SELECT * FROM shop_eb_bills WHERE id = ? LIMIT 1 FOR UPDATE');
            $sel->execute([$billId]);
            $row = $sel->fetch();
            if (!$row) {
                throw new InvalidArgumentException('EB bill not found.');
            }
            $shopId = (string) $row['shop_id'];
            if (($auth['level'] ?? '') !== 'Administrator' && $shopId !== (string) ($auth['shopId'] ?? '')) {
                throw new ForbiddenException('Cannot pay EB bill belonging to another shop.');
            }
            if ((string) ($row['payment_status'] ?? 'Pending') === 'Paid') {
                return [
                    'response' => ['action' => 'pay_eb_bill', 'id' => $billId, 'idempotent' => true, 'shopId' => $shopId],
                    'receiptPayload' => ['id' => $billId, 'shopId' => $shopId],
                    'entityId' => $billId,
                    'changeEvents' => [],
                ];
            }
            $amt = round((float) $row['total_bill_amount'], 2);
            $paidDate = api_str($eb['paidDate'] ?? date('Y-m-d'), 'Paid date', 32, date('Y-m-d'));
            $mode = api_str($eb['paymentMethod'] ?? 'BANK', 'Payment method', 24, 'BANK');
            $expId = is_array($exp) && !empty($exp['id']) ? api_str($exp['id'], 'Expense ID', 64) : ("exp-eb-{$billId}");

            $pdo->prepare("UPDATE shop_eb_bills SET payment_status = 'Paid', paid_date = ?, payment_method = ?, paid_amount = ?, expense_id = ?, approved_by = ? WHERE id = ?")
                ->execute([$paidDate, $mode, $amt, $expId, $actor, $billId]);
            $expTitle = is_array($exp) && !empty($exp['title']) ? api_str($exp['title'], 'Expense title', 200) : sprintf('EB Electricity Bill (%s)', $row['billing_month']);
            $pdo->prepare(
                "INSERT INTO expenses (id, date, title, category, shop_id, amount, status, source_module, source_ref_id, payment_mode, created_by, operation_id)
                 VALUES (?, ?, ?, 'Electricity (EB)', ?, ?, 'Recognized', 'EB_BILL', ?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE amount = VALUES(amount), status = 'Recognized'"
            )->execute([$expId, $paidDate, $expTitle, $shopId, $amt, $billId, $mode, $actor, $opId !== '' ? $opId : null]);

            return [
                'response' => ['action' => 'pay_eb_bill', 'id' => $billId, 'expenseId' => $expId, 'shopId' => $shopId],
                'receiptPayload' => ['id' => $billId, 'expenseId' => $expId, 'shopId' => $shopId],
                'entityId' => $billId,
                'changeEvents' => [
                    ['entityType' => 'ebBills', 'entityId' => $billId, 'shopId' => $shopId, 'actionType' => 'pay_eb_bill', 'actor' => $actor],
                    ['entityType' => 'expenses', 'entityId' => $expId, 'shopId' => $shopId, 'actionType' => 'pay_eb_bill', 'actor' => $actor],
                ],
            ];
        }
    );
}

function reverse_expense_transaction(PDO $pdo, array $auth, array $body, bool $throwOnError = false): array
{
    if (($auth['level'] ?? '') !== 'Administrator') {
        if ($throwOnError) throw new ForbiddenException('Only HQ Administrator can reverse recognized expenses.');
        json_error('Only HQ Administrator can reverse recognized expenses.', 403);
    }
    $expenseId = trim((string) ($body['expenseId'] ?? ''));
    $reason = trim((string) ($body['reason'] ?? ''));
    if ($expenseId === '' || $reason === '') {
        if ($throwOnError) throw new InvalidArgumentException('Expense ID and reversal reason are required.');
        json_error('Expense ID and reversal reason are required.', 422);
    }
    $opStoreScope = resolve_authenticated_store_scope($auth);
    $opId = extract_operation_id($body);
    $fp = $opId !== '' ? compute_request_fingerprint('reverse_expense', $body) : '';
    $actor = (string) ($auth['username'] ?? 'ADMIN');

    return run_idempotent_tx_operation(
        $pdo, $auth, 'reverse_expense', "{$opStoreScope}::{$opId}", $opStoreScope, $opId, $fp, $throwOnError,
        'Failed to reverse expense.',
        static function (PDO $pdo) use ($expenseId, $reason, $actor): array {
            $sel = $pdo->prepare('SELECT * FROM expenses WHERE id = ? LIMIT 1 FOR UPDATE');
            $sel->execute([$expenseId]);
            $row = $sel->fetch();
            if (!$row) {
                throw new InvalidArgumentException('Expense entry not found.');
            }
            if ((string) ($row['status'] ?? 'Recognized') === 'Reversed') {
                throw new InvalidArgumentException('This expense has already been reversed.');
            }
            $now = gmdate('c');
            $pdo->prepare("UPDATE expenses SET status = 'Reversed', reversal_reason = ?, updated_by = ?, updated_at = ? WHERE id = ?")
                ->execute([api_str($reason, 'Reversal reason', 255), $actor, $now, $expenseId]);
            $pdo->prepare("UPDATE shop_rent_payments SET status = 'Pending', paid_amount = 0 WHERE expense_id = ?")->execute([$expenseId]);
            $pdo->prepare("UPDATE shop_eb_bills SET payment_status = 'Pending', paid_amount = 0 WHERE expense_id = ?")->execute([$expenseId]);
            $pdo->prepare("UPDATE staff_salary_settlements SET status = 'Reversed' WHERE expense_id = ?")->execute([$expenseId]);
            $pdo->prepare('UPDATE staff_advances SET expense_posted = 0 WHERE expense_id = ?')->execute([$expenseId]);

            $shopId = (string) ($row['shop_id'] ?? '');
            return [
                'response' => ['action' => 'reverse_expense', 'expenseId' => $expenseId, 'status' => 'Reversed'],
                'receiptPayload' => ['expenseId' => $expenseId, 'status' => 'Reversed'],
                'entityId' => $expenseId,
                'changeEvents' => [
                    ['entityType' => 'expenses', 'entityId' => $expenseId, 'shopId' => $shopId, 'actionType' => 'reverse_expense', 'actor' => $actor],
                    ['entityType' => 'shopRentPayments', 'entityId' => '*', 'shopId' => $shopId, 'actionType' => 'reverse_expense', 'actor' => $actor],
                    ['entityType' => 'ebBills', 'entityId' => '*', 'shopId' => $shopId, 'actionType' => 'reverse_expense', 'actor' => $actor],
                    ['entityType' => 'staffSalarySettlements', 'entityId' => '*', 'shopId' => $shopId, 'actionType' => 'reverse_expense', 'actor' => $actor],
                ],
            ];
        }
    );
}

function upsert_staff_allocation_transaction(PDO $pdo, array $auth, array $body, bool $throwOnError = false): array
{
    $alloc = $body['allocation'] ?? null;
    if (!is_array($alloc) || empty($alloc['staffId']) || empty($alloc['shopId']) || empty($alloc['shiftId']) || empty($alloc['effectiveFrom'])) {
        if ($throwOnError) throw new InvalidArgumentException('Staff ID, shop, shift, and effective date are required.');
        json_error('Staff ID, shop, shift, and effective date are required.', 422);
    }
    $shopId = api_str($alloc['shopId'], 'Shop ID', 64);
    if (($auth['level'] ?? '') !== 'Administrator') {
        $reqPerm = $throwOnError ? 'check_permission_or_throw' : 'require_permission';
        $reqPerm($pdo, $auth, 'manageShopShifts');
        if ($shopId !== (string) ($auth['shopId'] ?? '')) {
            if ($throwOnError) throw new ForbiddenException('Managers can only allocate shifts within their assigned shop.');
            json_error('Managers can only allocate shifts within their assigned shop.', 403);
        }
    }
    $opStoreScope = resolve_authenticated_store_scope($auth);
    $opId = extract_operation_id($body);
    $fp = $opId !== '' ? compute_request_fingerprint('upsert_staff_allocation', $body) : '';
    $actor = (string) ($auth['username'] ?? 'SYSTEM');

    return run_idempotent_tx_operation(
        $pdo, $auth, 'upsert_staff_allocation', "{$opStoreScope}::{$opId}", $opStoreScope, $opId, $fp, $throwOnError,
        'Failed to save staff allocation.',
        static function (PDO $pdo) use ($auth, $alloc, $body, $shopId, $actor, $opId): array {
            $id = api_str($alloc['id'] ?? ('salloc-' . time()), 'Allocation ID', 64);
            $staffId = api_str($alloc['staffId'], 'Staff ID', 64);
            $shiftId = api_str($alloc['shiftId'], 'Shift ID', 64);
            $from = api_str($alloc['effectiveFrom'], 'Effective from', 32);
            $to = isset($alloc['effectiveTo']) && trim((string) $alloc['effectiveTo']) !== '' ? api_str($alloc['effectiveTo'], 'Effective to', 32) : null;
            if ($to !== null && $to < $from) {
                throw new InvalidArgumentException('Effective To date cannot precede Effective From date.');
            }
            $type = api_str($alloc['allocationType'] ?? 'Permanent', 'Allocation type', 24, 'Permanent');
            $weekdays = is_array($alloc['weekdays'] ?? null) ? array_values(array_map('intval', $alloc['weekdays'])) : null;
            $status = api_str($alloc['status'] ?? 'Active', 'Status', 24, 'Active');

            // Ensure non-Admin manager cannot reassign staff owned by another shop
            if (($auth['level'] ?? '') !== 'Administrator') {
                $stChk = $pdo->prepare('SELECT shop_id FROM staff WHERE id = ? LIMIT 1');
                $stChk->execute([$staffId]);
                $ownerShop = $stChk->fetchColumn();
                if ($ownerShop !== false && (string) $ownerShop !== $shopId) {
                    throw new ForbiddenException('Cannot manage shifts for staff assigned to another branch.');
                }
            }

            $endOverlapIds = is_array($body['endOverlapIds'] ?? null) ? array_map('strval', $body['endOverlapIds']) : [];
            if (!empty($endOverlapIds)) {
                $updEnd = $pdo->prepare("UPDATE staff_allocations SET status = 'Ended', effective_to = ? WHERE id = ? AND staff_id = ?");
                foreach ($endOverlapIds as $eid) {
                    $updEnd->execute([$from, $eid, $staffId]);
                }
            }

            if ($status === 'Active') {
                $selExisting = $pdo->prepare("SELECT * FROM staff_allocations WHERE staff_id = ? AND status = 'Active' AND id <> ? FOR UPDATE");
                $selExisting->execute([$staffId, $id]);
                $cToCmp = $to ?? '9999-12-31';
                foreach ($selExisting->fetchAll() as $ex) {
                    $eFrom = (string) ($ex['effective_from'] ?? '0000-01-01');
                    $eToCmp = !empty($ex['effective_to']) ? (string) $ex['effective_to'] : '9999-12-31';
                    if ($from <= $eToCmp && $eFrom <= $cToCmp) {
                        $eWds = !empty($ex['weekdays_json']) ? json_decode((string) $ex['weekdays_json'], true) : null;
                        if ($type === 'Weekly' && ((string) $ex['allocation_type']) === 'Weekly' && is_array($weekdays) && is_array($eWds)) {
                            if (empty(array_intersect($weekdays, array_map('intval', $eWds)))) {
                                continue;
                            }
                        }
                        throw new InvalidArgumentException(sprintf(
                            'Staff %s already has an overlapping active allocation (%s to %s). End existing allocation first.',
                            $staffId,
                            $eFrom,
                            !empty($ex['effective_to']) ? (string) $ex['effective_to'] : 'Ongoing'
                        ));
                    }
                }
            }

            $pdo->prepare(
                'INSERT INTO staff_allocations (id, staff_id, staff_name, shop_id, shift_id, shift_name, allocation_type, effective_from, effective_to, weekdays_json, role_at_shop, status, notes, created_by, updated_at, operation_id)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE
                    shop_id = VALUES(shop_id), shift_id = VALUES(shift_id), shift_name = VALUES(shift_name),
                    allocation_type = VALUES(allocation_type), effective_from = VALUES(effective_from),
                    effective_to = VALUES(effective_to), weekdays_json = VALUES(weekdays_json),
                    status = VALUES(status), updated_at = VALUES(updated_at)'
            )->execute([
                $id, $staffId, isset($alloc['staffName']) ? api_str($alloc['staffName'], 'Staff name', 160) : null,
                $shopId, $shiftId, isset($alloc['shiftName']) ? api_str($alloc['shiftName'], 'Shift name', 120) : null,
                $type, $from, $to, $weekdays !== null ? json_encode($weekdays) : null,
                isset($alloc['roleAtShop']) ? api_str($alloc['roleAtShop'], 'Role', 64) : null,
                $status, isset($alloc['notes']) ? api_str($alloc['notes'], 'Notes', 255) : null,
                $actor, gmdate('c'), $opId !== '' ? $opId : null,
            ]);

            if ($type === 'Permanent' && $status === 'Active' && ($auth['level'] ?? '') === 'Administrator') {
                $pdo->prepare('UPDATE staff SET shop_id = ?, shift_id = ? WHERE id = ?')->execute([$shopId, $shiftId, $staffId]);
            }

            return [
                'response' => ['action' => 'upsert_staff_allocation', 'id' => $id, 'shopId' => $shopId, 'operationId' => $opId ?: null],
                'receiptPayload' => ['id' => $id, 'shopId' => $shopId],
                'entityId' => $id,
                'changeEvents' => [
                    ['entityType' => 'staffAllocations', 'entityId' => $id, 'shopId' => $shopId, 'actionType' => 'upsert_staff_allocation', 'actor' => $actor],
                    ['entityType' => 'staff', 'entityId' => $staffId, 'shopId' => $shopId, 'actionType' => 'upsert_staff_allocation', 'actor' => $actor],
                ],
            ];
        }
    );
}

function settle_staff_salary_transaction(PDO $pdo, array $auth, array $body, bool $throwOnError = false): array
{
    if (($auth['level'] ?? '') !== 'Administrator') {
        if ($throwOnError) throw new ForbiddenException('Salary settlement approval is restricted to HQ Administrator.');
        json_error('Salary settlement approval is restricted to HQ Administrator.', 403);
    }
    $sal = $body['settlement'] ?? null;
    $exp = $body['expense'] ?? null;
    if (!is_array($sal) || empty($sal['staffId']) || empty($sal['billingMonth'])) {
        if ($throwOnError) throw new InvalidArgumentException('Staff ID and billing month are required.');
        json_error('Staff ID and billing month are required.', 422);
    }
    $opStoreScope = resolve_authenticated_store_scope($auth);
    $opId = extract_operation_id($body);
    $fp = $opId !== '' ? compute_request_fingerprint('settle_staff_salary', $body) : '';
    $actor = (string) ($auth['username'] ?? 'ADMIN');

    return run_idempotent_tx_operation(
        $pdo, $auth, 'settle_staff_salary', "{$opStoreScope}::{$opId}", $opStoreScope, $opId, $fp, $throwOnError,
        'Failed to settle staff salary.',
        static function (PDO $pdo) use ($sal, $exp, $actor, $opId): array {
            $staffId = api_str($sal['staffId'], 'Staff ID', 64);
            $month = api_str($sal['billingMonth'], 'Billing month', 16);
            $selDup = $pdo->prepare("SELECT id, operation_id FROM staff_salary_settlements WHERE staff_id = ? AND billing_month = ? AND status = 'Settled' LIMIT 1 FOR UPDATE");
            $selDup->execute([$staffId, $month]);
            $dup = $selDup->fetch();
            if ($dup && ((string) ($dup['operation_id'] ?? '')) !== $opId) {
                throw new InvalidArgumentException("Salary for {$staffId} ({$month}) has already been settled.");
            }

            $shopId = api_str($sal['shopId'] ?? 'shop-1', 'Shop ID', 64, 'shop-1');
            $grossEarned = round(max(0.0, (float) ($sal['grossEarned'] ?? 0)), 2);

            // Recompute authoritative advances from staff_advances joined with Recognized expenses to eliminate double-counting
            $advRows = $pdo->prepare('SELECT * FROM staff_advances WHERE staff_id = ? AND date LIKE ?');
            $advRows->execute([$staffId, $month . '%']);
            $totalAdv = 0.0;
            $expensedAdv = 0.0;
            $chkExp = $pdo->prepare("SELECT status FROM expenses WHERE id = ? LIMIT 1");
            foreach ($advRows->fetchAll() as $ar) {
                $aAmt = round(max(0.0, (float) ($ar['amount'] ?? 0)), 2);
                $totalAdv = round($totalAdv + $aAmt, 2);
                if (!empty($ar['expense_posted'])) {
                    $eid = trim((string) ($ar['expense_id'] ?? ''));
                    if ($eid === '') {
                        $expensedAdv = round($expensedAdv + $aAmt, 2);
                    } else {
                        $chkExp->execute([$eid]);
                        $est = $chkExp->fetchColumn();
                        if ($est === false || $est !== 'Reversed') {
                            $expensedAdv = round($expensedAdv + $aAmt, 2);
                        }
                    }
                }
            }
            $netPayable = round(max(0.0, $grossEarned - $totalAdv), 2);
            $expToPost = round(max(0.0, $grossEarned - $expensedAdv), 2);

            $salId = api_str($sal['id'] ?? ("sal-{$staffId}-{$month}"), 'Settlement ID', 64);
            $paidDate = api_str($sal['paidDate'] ?? date('Y-m-d'), 'Paid date', 32, date('Y-m-d'));
            $mode = api_str($sal['paymentMethod'] ?? 'BANK', 'Payment method', 24, 'BANK');
            $expId = ($expToPost > 0.0)
                ? (is_array($exp) && !empty($exp['id']) ? api_str($exp['id'], 'Expense ID', 64) : "exp-sal-{$salId}")
                : null;

            $pdo->prepare(
                "INSERT INTO staff_salary_settlements (id, staff_id, staff_name, shop_id, billing_month, days_present, overtime_minutes, gross_earned, advances_deducted, advances_already_expensed, net_payable_paid, expense_posted_amount, payment_method, paid_date, approved_by, expense_id, operation_id, notes, status, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Settled', ?)
                 ON DUPLICATE KEY UPDATE status = 'Settled', expense_id = VALUES(expense_id)"
            )->execute([
                $salId, $staffId, api_str($sal['staffName'] ?? $staffId, 'Staff name', 160), $shopId, $month,
                round((float) ($sal['daysPresent'] ?? 0), 2), (int) ($sal['overtimeMinutes'] ?? 0),
                $grossEarned, $totalAdv, $expensedAdv, $netPayable, $expToPost, $mode, $paidDate, $actor,
                $expId, $opId !== '' ? $opId : null, isset($sal['notes']) ? api_str($sal['notes'], 'Notes', 255) : null, gmdate('c'),
            ]);

            $events = [['entityType' => 'staffSalarySettlements', 'entityId' => $salId, 'shopId' => $shopId, 'actionType' => 'settle_staff_salary', 'actor' => $actor]];
            if ($expId !== null && $expToPost > 0.0) {
                $expTitle = is_array($exp) && !empty($exp['title']) ? api_str($exp['title'], 'Expense title', 200) : sprintf('Staff Salary - %s (%s)', (string) ($sal['staffName'] ?? $staffId), $month);
                $pdo->prepare(
                    "INSERT INTO expenses (id, date, title, category, shop_id, amount, status, source_module, source_ref_id, payment_mode, created_by, operation_id)
                     VALUES (?, ?, ?, 'Staff Salary', ?, ?, 'Recognized', 'SALARY_SETTLEMENT', ?, ?, ?, ?)
                     ON DUPLICATE KEY UPDATE amount = VALUES(amount), status = 'Recognized'"
                )->execute([$expId, $paidDate, $expTitle, $shopId, $expToPost, $salId, $mode, $actor, $opId !== '' ? $opId : null]);
                $events[] = ['entityType' => 'expenses', 'entityId' => $expId, 'shopId' => $shopId, 'actionType' => 'settle_staff_salary', 'actor' => $actor];
            }

            return [
                'response' => ['action' => 'settle_staff_salary', 'id' => $salId, 'expenseId' => $expId, 'expensePostedAmount' => $expToPost, 'operationId' => $opId ?: null],
                'receiptPayload' => ['id' => $salId, 'expenseId' => $expId, 'expensePostedAmount' => $expToPost, 'shopId' => $shopId],
                'entityId' => $salId,
                'changeEvents' => $events,
            ];
        }
    );
}
