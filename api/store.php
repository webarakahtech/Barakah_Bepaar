<?php
declare(strict_types=1);

require_once __DIR__ . '/db.php';

$pdo = get_pdo();
ensure_default_users_seeded($pdo);
$auth = require_auth($pdo);

$method = $_SERVER['REQUEST_METHOD'];

function decode_json_col(?string $raw, array $fallback = []): array
{
    if (!is_string($raw) || $raw === '') {
        return $fallback;
    }
    $decoded = json_decode($raw, true);
    return is_array($decoded) ? $decoded : $fallback;
}

if ($method === 'GET') {
    ensure_bill_metadata_table($pdo);
    ensure_shop_transfer_meta_table($pdo);
    $pdo->exec('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    $pdo->exec('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY');
    try {
    $shopCount = (int) $pdo->query('SELECT COUNT(*) FROM shops')->fetchColumn();
    if ($shopCount === 0) {
        $emptyRev = get_store_revision($pdo);
        $pdo->exec('COMMIT');
        json_ok(['empty' => true, 'storeRevision' => $emptyRev, 'store' => null]);
    }

    $settingsRows = $pdo->query('SELECT setting_key, setting_value FROM app_settings')->fetchAll();
    $settingsMap = [];
    foreach ($settingsRows as $r) {
        $settingsMap[$r['setting_key']] = $r['setting_value'];
    }

    $shops = fetch_all_shops_with_biometrics($pdo);

    $products = array_map(static function (array $r): array {
        $meta = decode_product_meta($r['extra_rates_json'] ?? null);
        return [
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
            ...(!empty($meta['baseUnitId']) ? ['baseUnitId' => $meta['baseUnitId']] : []),
            'currentStock' => (float) $r['current_stock'],
            'lowStockThreshold' => (float) $r['low_stock_threshold'],
            'centralStock' => (float) $r['central_stock'],
            'shopStocks' => json_object_or_empty(decode_json_col($r['shop_stocks_json'], [])),
            'barcode' => $r['barcode'],
            'taxSlabId' => $r['tax_slab_id'] ?: undefined_to_null(),
            'lastSoldDaysAgo' => (int) $r['last_sold_days_ago'],
        ];
    }, $pdo->query('SELECT * FROM products')->fetchAll());

    // Remove null taxSlabId cleanly
    foreach ($products as &$prodRef) {
        if ($prodRef['taxSlabId'] === null) {
            unset($prodRef['taxSlabId']);
        }
    }
    unset($prodRef);

    $customers = array_map(static function (array $r): array {
        $c = [
            'code' => $r['code'],
            'name' => $r['name'],
            'tamilName' => $r['tamil_name'] ?: '',
            'phone1' => $r['phone1'],
            'balance' => (float) $r['balance'],
            'points' => (float) $r['points'],
            'customerType' => $r['customer_type'],
            'creditLimit' => (float) $r['credit_limit'],
            'totalOrders' => (int) $r['total_orders'],
            'totalSpent' => (float) $r['total_spent'],
        ];
        if (!empty($r['phone2'])) {
            $c['phone2'] = $r['phone2'];
        }
        if (!empty($r['previous_purchase'])) {
            $c['previousPurchase'] = $r['previous_purchase'];
        }
        return $c;
    }, $pdo->query('SELECT * FROM customers')->fetchAll());

    $billItemsRaw = $pdo->query('SELECT * FROM bill_items ORDER BY id ASC')->fetchAll();
    $itemsByBill = [];
    foreach ($billItemsRaw as $it) {
        $itemsByBill[$it['bill_id']][] = [
            'productId' => $it['product_id'],
            'code' => $it['code'],
            'name' => $it['name'],
            'qty' => (float) $it['qty'],
            'rate' => (float) $it['rate'],
            'cost' => (float) $it['cost'],
            'total' => (float) $it['total'],
        ];
    }

    $billMetaMap = load_all_bill_metadata($pdo);
    $bills = array_map(static function (array $r) use ($itemsByBill, $billMetaMap): array {
        $b = [
            'id' => $r['id'],
            'billNo' => $r['bill_no'],
            'shopId' => $r['shop_id'],
            'shopName' => $r['shop_name'],
            'date' => $r['date'],
            'time' => $r['time'],
            'customerCode' => $r['customer_code'],
            'customerName' => $r['customer_name'],
            'cashier' => $r['cashier'],
            'itemsCount' => (int) $r['items_count'],
            'totalQty' => (float) $r['total_qty'],
            'categorySummary' => $r['category_summary'],
            'grossAmount' => (float) $r['gross_amount'],
            'discountAmount' => (float) $r['discount_amount'],
            'costTotal' => (float) $r['cost_total'],
            'netAmount' => (float) $r['net_amount'],
            'paidAmount' => (float) $r['paid_amount'],
            'pendingAmount' => (float) $r['pending_amount'],
            'paymentMode' => $r['payment_mode'],
            'status' => $r['status'],
            'saleType' => $r['sale_type'],
        ];
        if (!empty($r['customer_phone'])) {
            $b['customerPhone'] = $r['customer_phone'];
        }
        if (isset($itemsByBill[$r['id']])) {
            $b['items'] = $itemsByBill[$r['id']];
        }
        if (isset($billMetaMap[$r['id']])) {
            $b = merge_bill_metadata($b, $billMetaMap[$r['id']]);
        }
        return $b;
    }, $pdo->query('SELECT * FROM bills ORDER BY sort_order ASC, date DESC')->fetchAll());

    $vendors = array_map(static fn(array $r) => [
        'id' => $r['id'],
        'code' => $r['code'],
        'name' => $r['name'],
        'phone' => $r['phone'],
        'category' => $r['category'],
        'totalPurchased' => (float) $r['total_purchased'],
        'totalPaid' => (float) $r['total_paid'],
        'balanceDue' => (float) $r['balance_due'],
    ], $pdo->query('SELECT * FROM vendors')->fetchAll());

    $purchases = array_map(static fn(array $r) => [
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
    ], $pdo->query('SELECT * FROM purchases ORDER BY date DESC')->fetchAll());

    $expenses = array_map(static fn(array $r) => [
        'id' => $r['id'],
        'date' => $r['date'],
        'title' => $r['title'],
        'category' => $r['category'],
        'shopId' => $r['shop_id'],
        'amount' => (float) $r['amount'],
    ], $pdo->query('SELECT * FROM expenses ORDER BY date DESC')->fetchAll());

    $allocations = array_map(static fn(array $r) => [
        'id' => $r['id'],
        'date' => $r['date'],
        'fromLocation' => $r['from_location'],
        'toShopId' => $r['to_shop_id'],
        'toShopName' => $r['to_shop_name'],
        'productId' => $r['product_id'],
        'productName' => $r['product_name'],
        'qty' => (float) $r['qty'],
        'unitLabel' => $r['unit_label'],
        'note' => $r['note'],
    ], $pdo->query('SELECT * FROM stock_allocations ORDER BY date DESC')->fetchAll());

    $shopTransfers = fetch_all_shop_transfers($pdo);

    $salesReturns = array_map(static fn(array $r) => [
        'id' => $r['id'],
        'returnNo' => $r['return_no'],
        'originalBillNo' => $r['original_bill_no'],
        'date' => $r['date'],
        'shopId' => $r['shop_id'],
        'shopName' => $r['shop_name'],
        'customerName' => $r['customer_name'],
        'amount' => (float) $r['amount'],
        'reason' => $r['reason'],
    ], $pdo->query('SELECT * FROM sales_returns ORDER BY date DESC')->fetchAll());

    $customerPayments = array_map(static function (array $r): array {
        $row = [
            'id' => $r['id'],
            'date' => $r['date'],
            'time' => $r['time'],
            'customerCode' => $r['customer_code'],
            'customerName' => $r['customer_name'],
            'customerPhone' => $r['customer_phone'],
            'billNo' => $r['bill_no'],
            'amount' => (float) $r['amount'],
            'method' => $r['method'],
            'balanceAfter' => (float) $r['balance_after'],
            'note' => $r['note'],
        ];
        if (!empty($r['shop_id'])) {
            $row['shopId'] = (string) $r['shop_id'];
        }
        if (!empty($r['receipt_phase'])) {
            $row['receiptPhase'] = (string) $r['receipt_phase'];
        }
        if (!empty($r['received_by'])) {
            $row['receivedBy'] = (string) $r['received_by'];
        }
        if (!empty($r['operation_id'])) {
            $row['operationId'] = (string) $r['operation_id'];
        }
        return $row;
    }, $pdo->query('SELECT * FROM customer_payments ORDER BY date DESC')->fetchAll());

    $categories = array_map(static fn(array $r) => [
        'id' => $r['id'],
        'code' => $r['code'],
        'name' => $r['name'],
        'tamilName' => $r['tamil_name'],
        'description' => $r['description'],
    ], $pdo->query('SELECT * FROM categories ORDER BY code ASC')->fetchAll());

    $taxSlabs = array_map(static fn(array $r) => [
        'id' => $r['id'],
        'name' => $r['name'],
        'cgst' => (float) $r['cgst'],
        'sgst' => (float) $r['sgst'],
        'cess' => (float) $r['cess'],
        'taxClassification' => (string) ($r['tax_classification'] ?? (((float) $r['cgst'] + (float) $r['sgst'] + (float) $r['cess']) > 0 ? 'TAXABLE' : '')),
    ], $pdo->query('SELECT * FROM tax_slabs')->fetchAll());

    $purchaseReturns = array_map(static fn(array $r) => [
        'id' => $r['id'],
        'returnNo' => $r['return_no'],
        'originalInvoiceNo' => $r['original_invoice_no'],
        'date' => $r['date'],
        'vendorId' => $r['vendor_id'],
        'vendorName' => $r['vendor_name'],
        'productId' => $r['product_id'],
        'productName' => $r['product_name'],
        'qty' => (float) $r['qty'],
        'amount' => (float) $r['amount'],
        'reason' => $r['reason'],
    ], $pdo->query('SELECT * FROM purchase_returns ORDER BY date DESC')->fetchAll());

    $vendorPayments = array_map(static fn(array $r) => [
        'id' => $r['id'],
        'date' => $r['date'],
        'vendorId' => $r['vendor_id'],
        'vendorName' => $r['vendor_name'],
        'amount' => (float) $r['amount'],
        'method' => $r['method'],
        'balanceAfter' => (float) $r['balance_after'],
        'note' => $r['note'],
    ], $pdo->query('SELECT * FROM vendor_payments ORDER BY date DESC')->fetchAll());

    $denominationLogs = array_map(static function (array $r): array {
        $row = [
            'id' => $r['id'],
            'date' => $r['date'],
            'cashier' => $r['cashier'],
            'notesTotal' => (float) $r['notes_total'],
            'paidIn' => (float) $r['paid_in'],
            'paidOut' => (float) $r['paid_out'],
            'closingNet' => (float) $r['closing_net'],
            'note' => $r['note'],
        ];
        if (!empty($r['shop_id'])) {
            $row['shopId'] = (string) $r['shop_id'];
        }
        return $row;
    }, $pdo->query('SELECT * FROM denomination_logs ORDER BY date DESC')->fetchAll());

    $shifts = fetch_all_shifts($pdo);
    $staff = fetch_all_staff_with_biometrics($pdo, false);
    $attendanceLogs = fetch_all_attendance_logs($pdo);

    $staffAdvances = array_map(static fn(array $r) => [
        'id' => $r['id'],
        'date' => $r['date'],
        'staffId' => $r['staff_id'],
        'staffName' => $r['staff_name'],
        'amount' => (float) $r['amount'],
        'method' => $r['method'],
        'note' => $r['note'],
    ], $pdo->query('SELECT * FROM staff_advances ORDER BY date DESC')->fetchAll());

    if ($auth['level'] !== 'Administrator') {
        $branchShopId = (string) ($auth['shopId'] ?? '');
        $bills = array_values(array_filter($bills, static fn($b) => ($b['shopId'] ?? '') === $branchShopId));
        $salesReturns = array_values(array_filter($salesReturns, static fn($r) => ($r['shopId'] ?? '') === $branchShopId));
        $expenses = array_values(array_filter($expenses, static fn($e) => ($e['shopId'] ?? '') === $branchShopId));
        $customerPayments = array_values(array_filter($customerPayments, static fn($cp) => ($cp['shopId'] ?? '') === $branchShopId));
        $denominationLogs = array_values(array_filter($denominationLogs, static fn($d) => ($d['shopId'] ?? '') === $branchShopId));
        $attendanceLogs = array_values(array_filter($attendanceLogs, static fn($a) => ($a['shopId'] ?? '') === $branchShopId));
        $staff = array_values(array_filter(array_map(static function ($st) {
            $st['basePay'] = 0.0;
            return $st;
        }, $staff), static fn($st) => ($st['shopId'] ?? '') === $branchShopId));
        $staffAdvances = [];
    }

    $company = decode_json_col($settingsMap['company'] ?? null, [
        'name' => 'Barakah Bepaar Retail & Wholesale',
        'address' => '',
        'phone' => '',
        'gstin' => '',
        'receiptFooter' => 'Thank you!',
    ]);

    $erpState = decode_json_col($settingsMap['erp_state'] ?? null, []);

    $storePayload = [
        'shops' => $shops,
        'products' => $products,
        'customers' => $customers,
        'bills' => $bills,
        'vendors' => $vendors,
        'purchases' => $purchases,
        'expenses' => $expenses,
        'allocations' => $allocations,
        'shopTransfers' => $shopTransfers,
        'salesReturns' => $salesReturns,
        'customerPayments' => $customerPayments,
        'categories' => $categories,
        'taxSlabs' => $taxSlabs,
        'company' => $company,
        'purchaseReturns' => $purchaseReturns,
        'vendorPayments' => $vendorPayments,
        'denominationLogs' => $denominationLogs,
        'shifts' => $shifts,
        'staff' => $staff,
        'attendanceLogs' => $attendanceLogs,
        'staffAdvances' => $staffAdvances,
        'ownerWhatsapp' => $settingsMap['ownerWhatsapp'] ?? '',
    ];
    foreach (['purchaseOrders', 'ewmBins', 'stockBatches', 'warehouseTasks', 'salesOrders', 'costCenters', 'journalEntries', 'schemes', 'baseUnits', 'ledgerGroups', 'ledgers', 'vouchers', 'stockConversions'] as $erpKey) {
        if (isset($erpState[$erpKey]) && is_array($erpState[$erpKey])) {
            $storePayload[$erpKey] = $erpState[$erpKey];
        }
    }
    if (isset($erpState['categoryPoints']) && is_array($erpState['categoryPoints'])) {
        $storePayload['categoryPoints'] = $erpState['categoryPoints'];
    }
    if (isset($erpState['loyaltyEarnPer100'])) {
        $storePayload['loyaltyEarnPer100'] = (float) $erpState['loyaltyEarnPer100'];
    }
    if (isset($erpState['posFinancialConfig']) && is_array($erpState['posFinancialConfig'])) {
        $storePayload['posFinancialConfig'] = $erpState['posFinancialConfig'];
    }
    $snapshotRevision = get_store_revision($pdo);

    $pdo->exec('COMMIT');
    } catch (Throwable $e) {
        if ($pdo->inTransaction()) {
            $pdo->exec('ROLLBACK');
        }
        throw $e;
    }

    json_ok([
        'empty' => false,
        'storeRevision' => $snapshotRevision,
        'store' => $storePayload,
    ]);
}

if ($method === 'POST') {
    $body = read_json_body();
    $store = $body['store'] ?? $body;
    $expectedRevision = isset($body['expectedRevision']) && is_numeric($body['expectedRevision'])
        ? (int) $body['expectedRevision']
        : null;
    if (!is_array($store) || !isset($store['shops']) || !is_array($store['shops'])) {
        json_error('Invalid store snapshot payload.', 400);
    }

    ensure_all_runtime_tables($pdo);

    $pdo->beginTransaction();
    try {
        if ($auth['level'] !== 'Administrator') {
            $pdo->rollBack();
            json_error('Only Administrator can perform full store sync.', 403);
        }
        $currentRevision = get_store_revision($pdo, true);
        $existingShops = (int) $pdo->query('SELECT COUNT(*) FROM shops FOR UPDATE')->fetchColumn();
        if ($existingShops > 0 && ($expectedRevision === null || $expectedRevision !== $currentRevision)) {
            $pdo->rollBack();
            $expLabel = $expectedRevision === null ? 'missing' : (string) $expectedRevision;
            json_error("Stale full-store snapshot rejected (expected rev {$expLabel}, server rev {$currentRevision}). Refresh before retrying.", 409);
        }
        $existingStaffPins = [];
        foreach ($pdo->query('SELECT id, pin_fallback FROM staff FOR UPDATE')->fetchAll() as $pinRow) {
            if (!empty($pinRow['id']) && !empty($pinRow['pin_fallback'])) {
                $existingStaffPins[(string) $pinRow['id']] = (string) $pinRow['pin_fallback'];
            }
        }
        $existingBillMetaMap = load_all_bill_metadata($pdo);
        $tablesToReset = [
            'shop_stock_balances',
            'bill_metadata', 'bill_items', 'bills', 'purchases', 'purchase_returns', 'vendor_payments',
            'sales_returns', 'customer_payments', 'expenses', 'stock_allocations',
            'shop_transfer_meta', 'shop_transfers', 'denomination_logs', 'attendance_logs', 'staff_advances',
            'staff', 'shifts', 'products', 'customers', 'vendors', 'categories', 'tax_slabs', 'shops',
        ];
        foreach ($tablesToReset as $tbl) {
            $pdo->exec("DELETE FROM {$tbl}");
        }

        // Settings
        $stmtSetting = $pdo->prepare(
            'INSERT INTO app_settings (setting_key, setting_value) VALUES (?, ?)
             ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)'
        );
        if (isset($store['company'])) {
            $stmtSetting->execute(['company', json_encode($store['company'], JSON_UNESCAPED_UNICODE)]);
        }
        $stmtSetting->execute(['ownerWhatsapp', (string) ($store['ownerWhatsapp'] ?? '')]);

        $erpStateToSave = [];
        foreach (['purchaseOrders', 'ewmBins', 'stockBatches', 'warehouseTasks', 'salesOrders', 'costCenters', 'journalEntries', 'schemes', 'baseUnits', 'ledgerGroups', 'ledgers', 'vouchers', 'stockConversions'] as $erpKey) {
            if (isset($store[$erpKey]) && is_array($store[$erpKey])) {
                $erpStateToSave[$erpKey] = $store[$erpKey];
            }
        }
        if (isset($store['categoryPoints']) && is_array($store['categoryPoints'])) {
            $erpStateToSave['categoryPoints'] = $store['categoryPoints'];
        }
        if (isset($store['loyaltyEarnPer100'])) {
            $erpStateToSave['loyaltyEarnPer100'] = (float) $store['loyaltyEarnPer100'];
        }
        if (isset($store['posFinancialConfig']) && is_array($store['posFinancialConfig'])) {
            $erpStateToSave['posFinancialConfig'] = $store['posFinancialConfig'];
        }
        if (!empty($erpStateToSave)) {
            $stmtSetting->execute(['erp_state', json_encode($erpStateToSave, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES)]);
        }

        // Shops + biometric scanner metadata
        $stmtShop = $pdo->prepare(
            'INSERT INTO shops (id, code, name, location, phone, gstin, cashier_username, status, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
        );
        $shopBioMap = [];
        foreach ($store['shops'] ?? [] as $s) {
            $stmtShop->execute([
                $s['id'], $s['code'], $s['name'], $s['location'] ?? '', $s['phone'] ?? '',
                $s['gstin'] ?? '', $s['cashierUsername'] ?? '', $s['status'] ?? 'Active', $s['createdAt'] ?? date('Y-m-d'),
            ]);
            if (!empty($s['biometricDriver']) || !empty($s['biometricDeviceUrl'])) {
                $shopBioMap[$s['id']] = array_filter([
                    'biometricDriver' => $s['biometricDriver'] ?? null,
                    'biometricDeviceUrl' => $s['biometricDeviceUrl'] ?? null,
                ]);
            }
        }
        if (!empty($shopBioMap)) {
            $stmtSetting->execute(['shop_biometrics', json_encode($shopBioMap, JSON_UNESCAPED_UNICODE)]);
        }

        // Categories
        $stmtCat = $pdo->prepare('INSERT INTO categories (id, code, name, tamil_name, description) VALUES (?, ?, ?, ?, ?)');
        foreach ($store['categories'] ?? [] as $c) {
            $stmtCat->execute([$c['id'], $c['code'], $c['name'], $c['tamilName'] ?? '', $c['description'] ?? '']);
        }

        // Tax Slabs
        $stmtTax = $pdo->prepare('INSERT INTO tax_slabs (id, name, cgst, sgst, cess, tax_classification) VALUES (?, ?, ?, ?, ?, ?)');
        foreach ($store['taxSlabs'] ?? [] as $t) {
            $tCg = round(max(0.0, (float) ($t['cgst'] ?? 0)), 2);
            $tSg = round(max(0.0, (float) ($t['sgst'] ?? 0)), 2);
            $tCe = round(max(0.0, (float) ($t['cess'] ?? 0)), 2);
            $tTotal = $tCg + $tSg + $tCe;
            $tCls = normalize_stored_tax_classification_php(isset($t['taxClassification']) ? (string) $t['taxClassification'] : null, $tTotal);
            if ($tCls === null) {
                throw new InvalidArgumentException(sprintf("Tax slab '%s' has an invalid taxClassification.", (string) ($t['id'] ?? 'unknown')));
            }
            $stmtTax->execute([$t['id'], $t['name'], $tCg, $tSg, $tCe, $tCls]);
        }

        // Products
        $stmtProd = $pdo->prepare(
            'INSERT INTO products (id, code, name, tamil_name, category, unit, box_size, purchase_price, mrp, rate, wholesale_rate, branch_rate, extra_rates_json, current_stock, low_stock_threshold, central_stock, shop_stocks_json, barcode, tax_slab_id, last_sold_days_ago)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        );
        foreach ($store['products'] ?? [] as $p) {
            validate_shop_rates_against_base($p);
            $stmtProd->execute([
                $p['id'], $p['code'], $p['name'], $p['tamilName'] ?? '', $p['category'] ?? 'Groceries',
                $p['unit'] ?? 'Nos', $p['boxSize'] ?? 1, $p['purchasePrice'] ?? 0, $p['mrp'] ?? 0,
                $p['rate'] ?? 0, $p['wholesaleRate'] ?? 0, $p['branchRate'] ?? 0,
                encode_product_meta($p),
                sum_shop_stocks(is_array($p['shopStocks'] ?? null) ? $p['shopStocks'] : []),
                $p['lowStockThreshold'] ?? 10, $p['centralStock'] ?? 0,
                json_encode(json_object_or_empty($p['shopStocks'] ?? null), JSON_UNESCAPED_UNICODE),
                $p['barcode'] ?? '', $p['taxSlabId'] ?? null, $p['lastSoldDaysAgo'] ?? 0,
            ]);
            foreach (($p['shopStocks'] ?? []) as $sid => $sqty) {
                sync_relational_shop_balance($pdo, (string) $sid, (string) $p['id'], (float) $sqty);
            }
        }

        // Customers
        $stmtCust = $pdo->prepare(
            'INSERT INTO customers (code, name, tamil_name, phone1, phone2, balance, previous_purchase, points, customer_type, credit_limit, total_orders, total_spent)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        );
        foreach ($store['customers'] ?? [] as $c) {
            $stmtCust->execute([
                $c['code'], $c['name'], $c['tamilName'] ?? null, $c['phone1'] ?? '', $c['phone2'] ?? null,
                $c['balance'] ?? 0, $c['previousPurchase'] ?? null, $c['points'] ?? 0,
                $c['customerType'] ?? 'Retail', $c['creditLimit'] ?? 0, $c['totalOrders'] ?? 0, $c['totalSpent'] ?? 0,
            ]);
        }

        // Vendors
        $stmtVendor = $pdo->prepare(
            'INSERT INTO vendors (id, code, name, phone, category, total_purchased, total_paid, balance_due)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
        );
        foreach ($store['vendors'] ?? [] as $v) {
            $stmtVendor->execute([
                $v['id'], $v['code'], $v['name'], $v['phone'] ?? '', $v['category'] ?? '',
                $v['totalPurchased'] ?? 0, $v['totalPaid'] ?? 0, $v['balanceDue'] ?? 0,
            ]);
        }

        // Bills + Items
        $stmtBill = $pdo->prepare(
            'INSERT INTO bills (id, bill_no, shop_id, shop_name, date, time, customer_code, customer_name, customer_phone, cashier, items_count, total_qty, category_summary, gross_amount, discount_amount, cost_total, net_amount, paid_amount, pending_amount, payment_mode, status, sale_type, sort_order)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        );
        $stmtBillItem = $pdo->prepare(
            'INSERT INTO bill_items (bill_id, product_id, code, name, qty, rate, cost, total)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
        );
        foreach ($store['bills'] ?? [] as $idx => $b) {
            $stmtBill->execute([
                $b['id'], $b['billNo'], $b['shopId'], $b['shopName'], $b['date'], $b['time'],
                $b['customerCode'], $b['customerName'], $b['customerPhone'] ?? null, $b['cashier'] ?? '',
                $b['itemsCount'] ?? 0, $b['totalQty'] ?? 0, $b['categorySummary'] ?? '',
                $b['grossAmount'] ?? 0, $b['discountAmount'] ?? 0, $b['costTotal'] ?? 0,
                $b['netAmount'] ?? 0, $b['paidAmount'] ?? 0, $b['pendingAmount'] ?? 0,
                $b['paymentMode'] ?? 'CASH', $b['status'] ?? 'Completed', $b['saleType'] ?? 'Retail', $idx,
            ]);
            foreach ($b['items'] ?? [] as $it) {
                $stmtBillItem->execute([
                    $b['id'], $it['productId'] ?? '', $it['code'] ?? '', $it['name'] ?? '',
                    $it['qty'] ?? 0, $it['rate'] ?? 0, $it['cost'] ?? 0, $it['total'] ?? 0,
                ]);
            }
            $billIdKey = (string) ($b['id'] ?? '');
            unset($b['approvedEditCount'], $b['editApprovedAt'], $b['editApprovedBy'], $b['approvalHistory'], $b['lastEditedAt'], $b['lastEditedBy']);
            if ($billIdKey !== '' && isset($existingBillMetaMap[$billIdKey]) && is_array($existingBillMetaMap[$billIdKey])) {
                $prevBm = $existingBillMetaMap[$billIdKey];
                foreach (['isEdited', 'editCount', 'approvedEditCount', 'editApprovedAt', 'editApprovedBy', 'approvalHistory', 'lastEditedAt', 'lastEditedBy', 'editHistory', 'isGstBill', 'taxClassification', 'taxAmount', 'cessAmount'] as $protectedField) {
                    if (array_key_exists($protectedField, $prevBm)) {
                        $b[$protectedField] = $prevBm[$protectedField];
                    }
                }
                if (is_array($prevBm['itemsExtra'] ?? null) && is_array($b['items'] ?? null)) {
                    $taxExtraKeys = ['taxSlabId', 'taxPercent', 'cgstRate', 'sgstRate', 'cessRate', 'taxRate', 'taxClassification', 'cgstAmount', 'sgstAmount', 'cessPercent', 'cessAmount'];
                    foreach ($b['items'] as $itemI => &$bIt) {
                        if (!is_array($bIt)) continue;
                        $prevExtra = $prevBm['itemsExtra'][$itemI] ?? null;
                        foreach ($taxExtraKeys as $tk) {
                            unset($bIt[$tk]);
                            if (is_array($prevExtra) && array_key_exists($tk, $prevExtra)) {
                                $bIt[$tk] = $prevExtra[$tk];
                            }
                        }
                    }
                    unset($bIt);
                }
            } else {
                $b['isEdited'] = false;
                $b['editCount'] = 0;
                $b['editHistory'] = [];
            }
            save_bill_metadata($pdo, $b);
        }

        // Purchases
        $stmtPur = $pdo->prepare(
            'INSERT INTO purchases (id, invoice_no, date, vendor_id, vendor_name, product_id, product_name, pack_type, pack_count, units_per_pack, total_units_added, cost_per_unit, total_amount, paid_amount, target_location)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        );
        foreach ($store['purchases'] ?? [] as $p) {
            $stmtPur->execute([
                $p['id'], $p['invoiceNo'], $p['date'], $p['vendorId'], $p['vendorName'], $p['productId'], $p['productName'],
                $p['packType'] ?? 'Loose', $p['packCount'] ?? 1, $p['unitsPerPack'] ?? 1, $p['totalUnitsAdded'] ?? 0,
                $p['costPerUnit'] ?? 0, $p['totalAmount'] ?? 0, $p['paidAmount'] ?? 0, $p['targetLocation'] ?? 'Central',
            ]);
        }

        // Expenses
        $stmtExp = $pdo->prepare('INSERT INTO expenses (id, date, title, category, shop_id, amount) VALUES (?, ?, ?, ?, ?, ?)');
        foreach ($store['expenses'] ?? [] as $e) {
            $stmtExp->execute([$e['id'], $e['date'], $e['title'], $e['category'] ?? '', $e['shopId'] ?? 'shop-1', $e['amount'] ?? 0]);
        }

        // Allocations
        $stmtAlloc = $pdo->prepare(
            'INSERT INTO stock_allocations (id, date, from_location, to_shop_id, to_shop_name, product_id, product_name, qty, unit_label, note)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        );
        foreach ($store['allocations'] ?? [] as $a) {
            $stmtAlloc->execute([
                $a['id'], $a['date'], $a['fromLocation'], $a['toShopId'], $a['toShopName'],
                $a['productId'], $a['productName'], $a['qty'] ?? 0, $a['unitLabel'] ?? '', $a['note'] ?? '',
            ]);
        }

        // Shop Transfers
        $stmtTr = $pdo->prepare(
            'INSERT INTO shop_transfers (id, transfer_no, date, from_shop_id, from_shop_name, to_shop_id, to_shop_name, product_id, product_name, qty, unit_label, status, reason)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        );
        foreach ($store['shopTransfers'] ?? [] as $t) {
            $stmtTr->execute([
                $t['id'], $t['transferNo'], $t['date'], $t['fromShopId'], $t['fromShopName'],
                $t['toShopId'], $t['toShopName'], $t['productId'], $t['productName'],
                $t['qty'] ?? 0, $t['unitLabel'] ?? '', $t['status'] ?? 'Dispatched', $t['reason'] ?? '',
            ]);
            save_shop_transfer_meta($pdo, $t);
        }

        // Sales Returns
        $stmtSR = $pdo->prepare(
            'INSERT INTO sales_returns (id, return_no, original_bill_no, date, shop_id, shop_name, customer_name, amount, reason)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
        );
        foreach ($store['salesReturns'] ?? [] as $r) {
            $stmtSR->execute([
                $r['id'], $r['returnNo'], $r['originalBillNo'], $r['date'], $r['shopId'],
                $r['shopName'], $r['customerName'], $r['amount'] ?? 0, $r['reason'] ?? '',
            ]);
        }

        // Customer Payments
        $stmtCP = $pdo->prepare(
            'INSERT INTO customer_payments (id, date, time, customer_code, customer_name, customer_phone, bill_no, shop_id, amount, method, balance_after, note, receipt_phase, received_by, operation_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        );
        foreach ($store['customerPayments'] ?? [] as $cp) {
            $cpShop = isset($cp['shopId']) && trim((string) $cp['shopId']) !== '' ? trim((string) $cp['shopId']) : null;
            $cpPhaseRaw = strtoupper(trim((string) ($cp['receiptPhase'] ?? '')));
            $cpPhase = in_array($cpPhaseRaw, ['UPFRONT', 'RECOVERY'], true) ? $cpPhaseRaw : null;
            $cpBy = isset($cp['receivedBy']) && trim((string) $cp['receivedBy']) !== '' ? trim((string) $cp['receivedBy']) : null;
            $cpOp = isset($cp['operationId']) && trim((string) $cp['operationId']) !== '' ? trim((string) $cp['operationId']) : null;
            $stmtCP->execute([
                $cp['id'], $cp['date'], $cp['time'], $cp['customerCode'], $cp['customerName'],
                $cp['customerPhone'] ?? '', $cp['billNo'] ?? '', $cpShop, $cp['amount'] ?? 0,
                $cp['method'] ?? 'CASH', $cp['balanceAfter'] ?? 0, $cp['note'] ?? '',
                $cpPhase, $cpBy, $cpOp,
            ]);
        }

        // Purchase Returns
        $stmtPR = $pdo->prepare(
            'INSERT INTO purchase_returns (id, return_no, original_invoice_no, date, vendor_id, vendor_name, product_id, product_name, qty, amount, reason)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        );
        foreach ($store['purchaseReturns'] ?? [] as $pr) {
            $stmtPR->execute([
                $pr['id'], $pr['returnNo'], $pr['originalInvoiceNo'], $pr['date'], $pr['vendorId'],
                $pr['vendorName'], $pr['productId'], $pr['productName'], $pr['qty'] ?? 0, $pr['amount'] ?? 0, $pr['reason'] ?? '',
            ]);
        }

        // Vendor Payments
        $stmtVP = $pdo->prepare(
            'INSERT INTO vendor_payments (id, date, vendor_id, vendor_name, amount, method, balance_after, note)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
        );
        foreach ($store['vendorPayments'] ?? [] as $vp) {
            $stmtVP->execute([
                $vp['id'], $vp['date'], $vp['vendorId'], $vp['vendorName'],
                $vp['amount'] ?? 0, $vp['method'] ?? 'CASH', $vp['balanceAfter'] ?? 0, $vp['note'] ?? '',
            ]);
        }

        // Denomination Logs
        $stmtDen = $pdo->prepare(
            'INSERT INTO denomination_logs (id, date, shop_id, cashier, notes_total, paid_in, paid_out, closing_net, note)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
        );
        foreach ($store['denominationLogs'] ?? [] as $d) {
            $denShop = isset($d['shopId']) && trim((string) $d['shopId']) !== '' ? trim((string) $d['shopId']) : null;
            $stmtDen->execute([
                $d['id'], $d['date'], $denShop, $d['cashier'], $d['notesTotal'] ?? 0,
                $d['paidIn'] ?? 0, $d['paidOut'] ?? 0, $d['closingNet'] ?? 0, $d['note'] ?? '',
            ]);
        }

        // Shifts
        $stmtShift = $pdo->prepare(
            'INSERT INTO shifts (id, name, start_time, end_time, grace_minutes, half_day_minutes, overtime_multiplier)
             VALUES (?, ?, ?, ?, ?, ?, ?)'
        );
        foreach ($store['shifts'] ?? [] as $sh) {
            $stmtShift->execute([
                $sh['id'], $sh['name'], $sh['startTime'], $sh['endTime'],
                $sh['graceMinutes'] ?? 15, $sh['halfDayMinutes'] ?? 240, $sh['overtimeMultiplier'] ?? 1.5,
            ]);
        }

        // Staff + biometric template credentials
        $stmtStf = $pdo->prepare(
            'INSERT INTO staff (id, emp_code, device_user_id, name, phone, shop_id, role, shift_id, pay_type, base_pay, finger_enrolled, enrolled_fingers, rfid_card_no, pin_fallback, status, joined_date)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        );
        $staffBioMap = [];
        foreach ($store['staff'] ?? [] as $st) {
            $sid = (string) ($st['id'] ?? '');
            $incomingPin = isset($st['pinFallback']) && $st['pinFallback'] !== '' ? (string) $st['pinFallback'] : null;
            $preservedPin = $incomingPin ?? ($existingStaffPins[$sid] ?? null);
            $stmtStf->execute([
                $sid, $st['empCode'], $st['deviceUserId'], $st['name'], $st['phone'] ?? '',
                $st['shopId'], $st['role'], $st['shiftId'], $st['payType'] ?? 'Monthly', $st['basePay'] ?? 0,
                !empty($st['fingerEnrolled']) ? 1 : 0, $st['enrolledFingers'] ?? 0,
                $st['rfidCardNo'] ?? null, $preservedPin, $st['status'] ?? 'Active', $st['joinedDate'] ?? date('Y-m-d'),
            ]);
            if (!empty($st['biometricCredentialId']) || !empty($st['biometricTemplateHash'])) {
                $staffBioMap[$st['id']] = array_filter([
                    'biometricCredentialId' => $st['biometricCredentialId'] ?? null,
                    'biometricTemplateHash' => $st['biometricTemplateHash'] ?? null,
                ]);
            }
        }
        if (!empty($staffBioMap)) {
            $stmtSetting->execute(['staff_biometrics', json_encode($staffBioMap, JSON_UNESCAPED_UNICODE)]);
        }

        // Attendance Logs
        $stmtAtt = $pdo->prepare(
            'INSERT INTO attendance_logs (id, staff_id, emp_code, staff_name, shop_id, date, check_in, check_out, method, status, late_minutes, overtime_minutes, note)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        );
        foreach ($store['attendanceLogs'] ?? [] as $a) {
            $stmtAtt->execute([
                $a['id'], $a['staffId'], $a['empCode'], $a['staffName'], $a['shopId'], $a['date'],
                $a['checkIn'] ?? null, $a['checkOut'] ?? null, $a['method'], $a['status'],
                $a['lateMinutes'] ?? 0, $a['overtimeMinutes'] ?? 0, $a['note'] ?? null,
            ]);
        }

        // Staff Advances
        $stmtAdv = $pdo->prepare(
            'INSERT INTO staff_advances (id, date, staff_id, staff_name, amount, method, note)
             VALUES (?, ?, ?, ?, ?, ?, ?)'
        );
        foreach ($store['staffAdvances'] ?? [] as $adv) {
            $stmtAdv->execute([
                $adv['id'], $adv['date'], $adv['staffId'], $adv['staffName'],
                $adv['amount'] ?? 0, $adv['method'] ?? 'CASH', $adv['note'] ?? '',
            ]);
        }

        $nextRevision = bump_store_revision($pdo);
        $pdo->commit();
    } catch (InvalidArgumentException $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        json_error($e->getMessage(), 422);
    } catch (Throwable $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        error_log('Barakah store save error: ' . $e->getMessage());
        json_error('Failed to save store data.', 500);
    }

    json_ok(['saved' => true, 'storeRevision' => $nextRevision]);
}

function undefined_to_null(): null
{
    return null;
}

json_error('Unsupported store route.', 405);
