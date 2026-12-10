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
        error_log('Barakah DB connect error: ' . $e->getMessage());
        json_error('Database connection failed. Please try again later.', 503, ['code' => 'DB_CONNECT_FAILED']);
    }
    return $pdo;
}

function encode_product_meta(array $p): string
{
    $extraRates = is_array($p['extraRates'] ?? null) ? $p['extraRates'] : [];
    $variants = is_array($p['variants'] ?? null) ? $p['variants'] : [];
    $hsnCode = trim((string) ($p['hsnCode'] ?? ''));
    if (!empty($variants) || $hsnCode !== '') {
        $payload = ['extraRates' => $extraRates, 'variants' => $variants];
        if ($hsnCode !== '') {
            $payload['hsnCode'] = $hsnCode;
        }
        return json_encode($payload, JSON_UNESCAPED_UNICODE);
    }
    return json_encode($extraRates, JSON_UNESCAPED_UNICODE);
}

function decode_product_meta(?string $raw): array
{
    if (!is_string($raw) || $raw === '') {
        return ['extraRates' => [], 'variants' => [], 'hsnCode' => ''];
    }
    $decoded = json_decode($raw, true);
    if (!is_array($decoded)) {
        return ['extraRates' => [], 'variants' => [], 'hsnCode' => ''];
    }
    if (array_key_exists('extraRates', $decoded) || array_key_exists('variants', $decoded) || array_key_exists('hsnCode', $decoded)) {
        return [
            'extraRates' => is_array($decoded['extraRates'] ?? null) ? $decoded['extraRates'] : [],
            'variants' => is_array($decoded['variants'] ?? null) ? $decoded['variants'] : [],
            'hsnCode' => (string) ($decoded['hsnCode'] ?? ''),
        ];
    }
    return ['extraRates' => $decoded, 'variants' => [], 'hsnCode' => ''];
}

function ensure_shop_transfer_meta_table(PDO $pdo): void
{
    static $ensured = false;
    if ($ensured) {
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

function save_app_setting_json(PDO $pdo, string $key, array $value): void
{
    $stmt = $pdo->prepare(
        'INSERT INTO app_settings (setting_key, setting_value) VALUES (?, ?)
         ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)'
    );
    $stmt->execute([$key, json_encode($value, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES)]);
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
    return array_map(static function (array $r) use ($staffBioMap, $includeSensitive): array {
        $s = [
            'id' => $r['id'],
            'empCode' => $r['emp_code'],
            'deviceUserId' => $r['device_user_id'],
            'name' => $r['name'],
            'phone' => $r['phone'],
            'shopId' => $r['shop_id'],
            'role' => $r['role'],
            'shiftId' => $r['shift_id'],
            'payType' => $r['pay_type'],
            'basePay' => (float) $r['base_pay'],
            'fingerEnrolled' => (int) $r['finger_enrolled'] === 1,
            'enrolledFingers' => (int) $r['enrolled_fingers'],
            'pinConfigured' => !empty($r['pin_fallback']),
            'status' => $r['status'],
            'joinedDate' => $r['joined_date'],
        ];
        if (!empty($r['rfid_card_no'])) {
            $s['rfidCardNo'] = $r['rfid_card_no'];
        }
        if ($includeSensitive && !empty($r['pin_fallback'])) {
            $s['pinFallback'] = $r['pin_fallback'];
        }
        $bio = $staffBioMap[$r['id']] ?? null;
        if (is_array($bio)) {
            if (!empty($bio['biometricCredentialId'])) {
                $s['biometricCredentialId'] = $bio['biometricCredentialId'];
            }
            if (!empty($bio['biometricTemplateHash'])) {
                $s['biometricTemplateHash'] = $bio['biometricTemplateHash'];
            }
        }
        return $s;
    }, $pdo->query('SELECT * FROM staff ORDER BY emp_code ASC')->fetchAll());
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
        foreach (['variantId', 'variantLabel', 'unit', 'baseQtyDeducted', 'stockMode', 'hsnCode', 'taxPercent', 'cgstAmount', 'sgstAmount'] as $k) {
            if (isset($it[$k]) && $it[$k] !== '') {
                $extra[$k] = $it[$k];
            }
        }
        $itemsExtra[] = $extra;
    }

    $meta = ['itemsExtra' => $itemsExtra];
    foreach (['upiSlot', 'upiLabel', 'paymentBreakdown', 'isEdited', 'editCount', 'lastEditedAt', 'lastEditedBy', 'editHistory'] as $field) {
        if (isset($b[$field]) && $b[$field] !== null) {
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
    foreach (['upiSlot', 'upiLabel', 'paymentBreakdown', 'isEdited', 'editCount', 'lastEditedAt', 'lastEditedBy', 'editHistory'] as $field) {
        if (isset($meta[$field])) {
            $bill[$field] = $meta[$field];
        }
    }
    if (!empty($meta['itemsExtra']) && is_array($meta['itemsExtra']) && !empty($bill['items'])) {
        foreach ($bill['items'] as $idx => &$item) {
            $extra = $meta['itemsExtra'][$idx] ?? null;
            if (is_array($extra)) {
                foreach (['variantId', 'variantLabel', 'unit', 'baseQtyDeducted', 'stockMode', 'hsnCode', 'taxPercent', 'cgstAmount', 'sgstAmount'] as $k) {
                    if (isset($extra[$k])) {
                        $item[$k] = $extra[$k];
                    }
                }
            }
        }
        unset($item);
    }
    return $bill;
}

function apply_bill_item_stock_deduction(PDO $pdo, array $it, string $shopId, int $direction = -1): void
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
    $signedVarQty = $soldQty * ($direction >= 0 ? 1.0 : -1.0);

    if ($stockMode === 'independent' && $variantId !== '') {
        $meta = decode_product_meta($prodRow['extra_rates_json'] ?? null);
        $updated = false;
        foreach ($meta['variants'] as &$v) {
            if (($v['id'] ?? '') === $variantId) {
                $vShops = is_array($v['shopStocks'] ?? null) ? $v['shopStocks'] : [];
                $prevVarStock = isset($vShops[$shopId]) ? (float) $vShops[$shopId] : (float) ($v['centralStock'] ?? 0);
                $vShops[$shopId] = max(0.0, round($prevVarStock + $signedVarQty, 3));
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
    $signedBaseQty = $deductQty * ($direction >= 0 ? 1.0 : -1.0);

    $newStock = max(0.0, round((float) $prodRow['current_stock'] + $signedBaseQty, 3));
    $shopStocks = json_decode((string) $prodRow['shop_stocks_json'], true);
    if (!is_array($shopStocks)) {
        $shopStocks = [];
    }
    $prevShop = isset($shopStocks[$shopId]) ? (float) $shopStocks[$shopId] : (float) $prodRow['current_stock'];
    $shopStocks[$shopId] = max(0.0, round($prevShop + $signedBaseQty, 3));

    $updProd = $pdo->prepare(
        'UPDATE products SET current_stock = ?, shop_stocks_json = ?, last_sold_days_ago = 0 WHERE id = ?'
    );
    $updProd->execute([$newStock, json_encode($shopStocks, JSON_UNESCAPED_UNICODE), $prodId]);
}

/**
 * Shared atomic insert/edit for POS bills (adjusts stock & customer balances cleanly on both create and edit).
 */
function upsert_pos_bill_record(PDO $pdo, array $b, array $auth): void
{
    require_permission($pdo, $auth, 'salesInformation');
    $billId = (string) $b['id'];
    $shopId = ($auth['level'] === 'Administrator' && !empty($b['shopId']))
        ? (string) $b['shopId']
        : (string) $auth['shopId'];

    $selExisting = $pdo->prepare('SELECT id, shop_id, customer_code, net_amount, pending_amount FROM bills WHERE id = ? LIMIT 1 FOR UPDATE');
    $selExisting->execute([$billId]);
    $existingRow = $selExisting->fetch();
    $isNewBill = !$existingRow;

    if (!$isNewBill && $auth['level'] !== 'Administrator' && (string) ($existingRow['shop_id'] ?? '') !== $shopId) {
        throw new RuntimeException('Cannot modify a bill belonging to another shop.');
    }

    if (!$isNewBill) {
        // Restore stock previously deducted by the earlier revision of this bill
        $oldShopId = (string) ($existingRow['shop_id'] ?: $shopId);
        $selOldMeta = $pdo->prepare('SELECT meta_json FROM bill_metadata WHERE bill_id = ? LIMIT 1');
        $selOldMeta->execute([$billId]);
        $oldMetaRaw = $selOldMeta->fetchColumn();
        $oldMeta = is_string($oldMetaRaw) ? (json_decode($oldMetaRaw, true) ?: []) : [];
        $oldItemsExtra = is_array($oldMeta['itemsExtra'] ?? null) ? $oldMeta['itemsExtra'] : [];

        $selOldItems = $pdo->prepare('SELECT product_id, qty FROM bill_items WHERE bill_id = ? ORDER BY id ASC');
        $selOldItems->execute([$billId]);
        foreach ($selOldItems->fetchAll() as $idx => $oldIt) {
            $extra = is_array($oldItemsExtra[$idx] ?? null) ? $oldItemsExtra[$idx] : [];
            $restoreItem = array_merge($extra, [
                'productId' => $oldIt['product_id'],
                'qty' => (float) $oldIt['qty'],
            ]);
            apply_bill_item_stock_deduction($pdo, $restoreItem, $oldShopId, 1);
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
        (int) ($b['itemsCount'] ?? 0),
        (float) ($b['totalQty'] ?? 0),
        (string) ($b['categorySummary'] ?? ''),
        (float) ($b['grossAmount'] ?? 0),
        (float) ($b['discountAmount'] ?? 0),
        (float) ($b['costTotal'] ?? 0),
        (float) ($b['netAmount'] ?? 0),
        (float) ($b['paidAmount'] ?? 0),
        (float) ($b['pendingAmount'] ?? 0),
        (string) ($b['paymentMode'] ?? 'CASH'),
        (string) ($b['status'] ?? 'Completed'),
        (string) ($b['saleType'] ?? 'Retail'),
        -(int) time(),
    ]);

    $pdo->prepare('DELETE FROM bill_items WHERE bill_id = ?')->execute([$billId]);
    $insertItem = $pdo->prepare(
        'INSERT INTO bill_items (bill_id, product_id, code, name, qty, rate, cost, total) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    );
    foreach ($b['items'] ?? [] as $it) {
        if (!is_array($it)) {
            continue;
        }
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
        apply_bill_item_stock_deduction($pdo, $it, $shopId, -1);
    }

    save_bill_metadata($pdo, $b);

    $newPending = (float) ($b['pendingAmount'] ?? 0);
    $newNet = (float) ($b['netAmount'] ?? 0);
    $custCode = strtoupper(trim((string) ($b['customerCode'] ?? 'F1')));
    if ($custCode !== '' && $custCode !== 'F1') {
        $oldPending = $existingRow ? (float) $existingRow['pending_amount'] : 0.0;
        $oldNet = $existingRow ? (float) $existingRow['net_amount'] : 0.0;
        $pendingDelta = round($newPending - $oldPending, 2);
        $spentDelta = round($newNet - $oldNet, 2);
        $orderInc = $isNewBill ? 1 : 0;

        $selCust = $pdo->prepare('SELECT code FROM customers WHERE UPPER(code) = ? LIMIT 1 FOR UPDATE');
        $selCust->execute([$custCode]);
        $custExists = (bool) $selCust->fetchColumn();

        if (!$custExists) {
            $insCust = $pdo->prepare(
                'INSERT INTO customers (code, name, phone1, balance, previous_purchase, points, customer_type, credit_limit, total_orders, total_spent)
                 VALUES (?, ?, ?, ?, ?, 0, ?, 0, ?, ?)'
            );
            $insCust->execute([
                $custCode,
                (string) ($b['customerName'] ?? $custCode),
                (string) ($b['customerPhone'] ?? ''),
                max(0.0, $newPending),
                (string) ($b['date'] ?? date('Y-m-d')),
                (string) ($b['saleType'] ?? 'Retail'),
                $orderInc,
                max(0.0, $newNet),
            ]);
        } elseif ($orderInc > 0 || abs($pendingDelta) > 0.01 || abs($spentDelta) > 0.01) {
            $updCust = $pdo->prepare(
                'UPDATE customers
                 SET balance = GREATEST(0, balance + ?),
                     total_orders = total_orders + ?,
                     total_spent = GREATEST(0, total_spent + ?),
                     previous_purchase = ?
                 WHERE UPPER(code) = ?'
            );
            $updCust->execute([
                $pendingDelta,
                $orderInc,
                $spentDelta,
                (string) ($b['date'] ?? date('Y-m-d')),
                $custCode,
            ]);
        }
    }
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

function get_user_permissions(PDO $pdo, string $username, string $level = 'User'): array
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

function hash_session_token(string $token): string
{
    return hash('sha256', $token);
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
         JOIN users u ON u.username = s.username
         WHERE (s.token = ? OR s.token = ?) AND s.expires_at > NOW()
         LIMIT 1'
    );
    $stmt->execute([$tokenHash, $token]);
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
