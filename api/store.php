<?php
declare(strict_types=1);

require_once __DIR__ . '/db.php';

$pdo = get_pdo();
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
    ensure_all_runtime_tables($pdo);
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

    $products = fetch_all_products_hydrated($pdo);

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

    $purchases = fetch_all_purchases_hydrated($pdo);

    $expenses = fetch_all_expenses_hydrated($pdo);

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

    $vendorPayments = fetch_all_vendor_payments_hydrated($pdo);
    $stockMovements = fetch_all_stock_movements_hydrated($pdo, $auth);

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
    $staff = fetch_all_staff_with_biometrics($pdo, true);
    $attendanceLogs = fetch_all_attendance_logs($pdo);

    $staffAdvances = fetch_all_staff_advances_hydrated($pdo);
    $cr03Cols = fetch_cr03_collections($pdo);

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
        'shopRentConfigs' => $cr03Cols['shopRentConfigs'],
        'shopRentPayments' => $cr03Cols['shopRentPayments'],
        'ebConfigs' => $cr03Cols['ebConfigs'],
        'ebBills' => $cr03Cols['ebBills'],
        'staffAllocations' => $cr03Cols['staffAllocations'],
        'staffSalarySettlements' => $cr03Cols['staffSalarySettlements'],
        'stockMovements' => $stockMovements,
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
        error_log('Barakah store GET error: ' . $e->getMessage());
        json_error('Failed to load store data.', 500);
    }

    $canViewFinancialCosts = can_view_financial_costs_for_auth($pdo, $auth);
    $storePayload = scope_store_payload_for_auth($pdo, $auth, $storePayload);

    json_ok([
        'empty' => false,
        'storeRevision' => $snapshotRevision,
        'canViewFinancialCosts' => $canViewFinancialCosts,
        'store' => $storePayload,
    ]);
}

if ($method === 'POST') {
    if ($auth['level'] !== 'Administrator') {
        json_error('Only Administrator can perform full store sync.', 403);
    }
    $body = read_json_body();
    $store = $body['store'] ?? $body;
    $rawExpectedRev = $body['expectedRevision'] ?? ($body['storeRevision'] ?? null);
    $expectedRevision = $rawExpectedRev !== null && is_numeric($rawExpectedRev)
        ? (int) $rawExpectedRev
        : null;
    if (!is_array($store) || !isset($store['shops']) || !is_array($store['shops'])) {
        json_error('Invalid store snapshot payload.', 400);
    }

    ensure_all_runtime_tables($pdo);

    $pdo->beginTransaction();
    try {
        $currentRevision = get_store_revision($pdo, true);
        $existingShops = (int) $pdo->query('SELECT COUNT(*) FROM shops FOR UPDATE')->fetchColumn();
        if ($existingShops > 0 && ($expectedRevision === null || $expectedRevision !== $currentRevision)) {
            $pdo->rollBack();
            $expLabel = $expectedRevision === null ? 'missing' : (string) $expectedRevision;
            json_error(
                "Stale full-store snapshot rejected (expected rev {$expLabel}, server rev {$currentRevision}). Refresh before retrying.",
                409,
                [
                    'code' => 'REVISION_CONFLICT',
                    'currentRevision' => $currentRevision,
                    'expectedRevision' => $expectedRevision,
                ]
            );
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
            'shop_rent_payments', 'shop_rent_configs', 'shop_eb_bills', 'shop_eb_configs',
            'staff_allocations', 'staff_salary_settlements',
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
            'INSERT INTO purchases (id, invoice_no, date, vendor_id, vendor_name, product_id, product_name, pack_type, selected_unit, pack_count, units_per_pack, total_units_added, cost_per_unit, selected_unit_cost, subtotal_amount, tax_amount, other_charges, total_amount, paid_amount, payment_mode, payment_status, target_location, lot_no, notes, created_by, source_screen, operation_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        );
        foreach ($store['purchases'] ?? [] as $p) {
            $stmtPur->execute([
                $p['id'], $p['invoiceNo'], $p['date'], $p['vendorId'], $p['vendorName'], $p['productId'], $p['productName'],
                $p['packType'] ?? 'Loose', $p['selectedUnit'] ?? null, $p['packCount'] ?? 1, $p['unitsPerPack'] ?? 1, $p['totalUnitsAdded'] ?? 0,
                $p['costPerUnit'] ?? 0, $p['selectedUnitCost'] ?? null, $p['subtotalAmount'] ?? null, $p['taxAmount'] ?? 0, $p['otherCharges'] ?? 0,
                $p['totalAmount'] ?? 0, $p['paidAmount'] ?? 0, $p['paymentMode'] ?? 'CASH', $p['paymentStatus'] ?? 'PAID',
                $p['targetLocation'] ?? 'Central', $p['lotNo'] ?? null, $p['notes'] ?? null, $p['createdBy'] ?? null, $p['sourceScreen'] ?? null, $p['operationId'] ?? null,
            ]);
        }

        // Expenses
        $stmtExp = $pdo->prepare(
            'INSERT INTO expenses (id, date, title, category, shop_id, amount, status, source_module, source_ref_id, payment_mode, notes, created_by, updated_by, updated_at, reversal_reason, operation_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        );
        foreach ($store['expenses'] ?? [] as $e) {
            $stmtExp->execute([
                $e['id'], $e['date'], $e['title'], $e['category'] ?? '', $e['shopId'] ?? 'shop-1', $e['amount'] ?? 0,
                $e['status'] ?? 'Recognized', $e['sourceModule'] ?? null, $e['sourceRefId'] ?? null,
                $e['paymentMode'] ?? null, $e['notes'] ?? null, $e['createdBy'] ?? null,
                $e['updatedBy'] ?? null, $e['updatedAt'] ?? null, $e['reversalReason'] ?? null, $e['operationId'] ?? null,
            ]);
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
            'INSERT INTO vendor_payments (id, date, vendor_id, vendor_name, purchase_id, amount, method, payment_phase, balance_after, note, created_by, operation_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        );
        foreach ($store['vendorPayments'] ?? [] as $vp) {
            $stmtVP->execute([
                $vp['id'], $vp['date'], $vp['vendorId'], $vp['vendorName'],
                $vp['purchaseId'] ?? null, $vp['amount'] ?? 0, $vp['method'] ?? 'CASH', $vp['paymentPhase'] ?? null,
                $vp['balanceAfter'] ?? 0, $vp['note'] ?? '', $vp['createdBy'] ?? null, $vp['operationId'] ?? null,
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
            'INSERT INTO shifts (id, name, shop_id, start_time, end_time, grace_minutes, half_day_minutes, overtime_multiplier)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
        );
        foreach ($store['shifts'] ?? [] as $sh) {
            $stmtShift->execute([
                $sh['id'], $sh['name'], $sh['shopId'] ?? null, $sh['startTime'], $sh['endTime'],
                $sh['graceMinutes'] ?? 15, $sh['halfDayMinutes'] ?? 240, $sh['overtimeMultiplier'] ?? 1.5,
            ]);
        }

        // Staff + biometric template credentials
        $stmtStf = $pdo->prepare(
            'INSERT INTO staff (id, emp_code, device_user_id, name, phone, shop_id, role, shift_id, pay_type, base_pay, finger_enrolled, enrolled_fingers, rfid_card_no, pin_fallback, status, joined_date)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        );
        $staffBioMap = [];
        $staffPinMap = lock_app_setting_json_for_update($pdo, 'staff_pin_hashes');
        foreach ($store['staff'] ?? [] as $st) {
            $sid = (string) ($st['id'] ?? '');
            $incomingPin = isset($st['pinFallback']) && $st['pinFallback'] !== '' ? (string) $st['pinFallback'] : null;
            if ($incomingPin !== null && $incomingPin !== '__HASHED__') {
                $staffPinMap[$sid] = password_hash($incomingPin, PASSWORD_BCRYPT);
                $preservedPin = '__HASHED__';
            } else {
                $preservedPin = $existingStaffPins[$sid] ?? (!empty($staffPinMap[$sid]) ? '__HASHED__' : null);
            }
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
        if (!empty($staffPinMap)) {
            $stmtSetting->execute(['staff_pin_hashes', json_encode($staffPinMap, JSON_UNESCAPED_UNICODE)]);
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
            'INSERT INTO staff_advances (id, date, staff_id, staff_name, shop_id, amount, method, note, expense_id, expense_posted)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        );
        foreach ($store['staffAdvances'] ?? [] as $adv) {
            $stmtAdv->execute([
                $adv['id'], $adv['date'], $adv['staffId'], $adv['staffName'], $adv['shopId'] ?? null,
                $adv['amount'] ?? 0, $adv['method'] ?? 'CASH', $adv['note'] ?? '',
                $adv['expenseId'] ?? null, !empty($adv['expensePosted']) ? 1 : 0,
            ]);
        }

        // CR-03 Collections
        $stmtRCfg = $pdo->prepare('INSERT INTO shop_rent_configs (id, shop_id, landlord_name, landlord_phone, monthly_rent, due_day, security_deposit, agreement_start_date, notes, status, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
        foreach ($store['shopRentConfigs'] ?? [] as $rc) {
            $stmtRCfg->execute([$rc['id'], $rc['shopId'], $rc['landlordName'], $rc['landlordPhone'] ?? null, $rc['monthlyRent'] ?? 0, $rc['dueDay'] ?? 5, $rc['securityDeposit'] ?? 0, $rc['agreementStartDate'] ?? null, $rc['notes'] ?? null, $rc['status'] ?? 'Active', $rc['updatedBy'] ?? null, $rc['updatedAt'] ?? null]);
        }
        $stmtRPay = $pdo->prepare('INSERT INTO shop_rent_payments (id, shop_id, rent_config_id, billing_month, due_date, due_amount, paid_amount, paid_date, payment_method, reference_no, status, approved_by, expense_id, operation_id, notes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
        foreach ($store['shopRentPayments'] ?? [] as $rp) {
            $stmtRPay->execute([$rp['id'], $rp['shopId'], $rp['rentConfigId'] ?? null, $rp['billingMonth'], $rp['dueDate'], $rp['dueAmount'] ?? 0, $rp['paidAmount'] ?? 0, $rp['paidDate'] ?? null, $rp['paymentMethod'] ?? null, $rp['referenceNo'] ?? null, $rp['status'] ?? 'Pending', $rp['approvedBy'] ?? null, $rp['expenseId'] ?? null, $rp['operationId'] ?? null, $rp['notes'] ?? null, $rp['createdAt'] ?? gmdate('c')]);
        }
        $stmtEbCfg = $pdo->prepare('INSERT INTO shop_eb_configs (id, shop_id, tariff_name, meter_number, tariff_type, flat_rate_per_unit, slabs_json, fixed_monthly_charge, duty_percent, additional_surcharge, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
        foreach ($store['ebConfigs'] ?? [] as $ec) {
            $stmtEbCfg->execute([$ec['id'], $ec['shopId'], $ec['tariffName'], $ec['meterNumber'] ?? null, $ec['tariffType'] ?? 'Flat', $ec['flatRatePerUnit'] ?? 0, json_encode($ec['slabs'] ?? []), $ec['fixedMonthlyCharge'] ?? 0, $ec['dutyPercent'] ?? 0, $ec['additionalSurcharge'] ?? 0, $ec['updatedBy'] ?? null, $ec['updatedAt'] ?? null]);
        }
        $stmtEbBill = $pdo->prepare('INSERT INTO shop_eb_bills (id, shop_id, config_id, billing_month, bill_number, reading_date, due_date, previous_reading, current_reading, units_consumed, energy_charges, fixed_charges, duty_amount, additional_surcharge, total_bill_amount, slab_breakdown_json, payment_status, paid_date, payment_method, paid_amount, expense_id, approved_by, operation_id, notes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
        foreach ($store['ebBills'] ?? [] as $eb) {
            $stmtEbBill->execute([$eb['id'], $eb['shopId'], $eb['configId'] ?? null, $eb['billingMonth'], $eb['billNumber'] ?? null, $eb['readingDate'], $eb['dueDate'] ?? null, $eb['previousReading'] ?? 0, $eb['currentReading'] ?? 0, $eb['unitsConsumed'] ?? 0, $eb['energyCharges'] ?? 0, $eb['fixedCharges'] ?? 0, $eb['dutyAmount'] ?? 0, $eb['additionalSurcharge'] ?? 0, $eb['totalBillAmount'] ?? 0, json_encode($eb['slabBreakdown'] ?? []), $eb['paymentStatus'] ?? 'Pending', $eb['paidDate'] ?? null, $eb['paymentMethod'] ?? null, $eb['paidAmount'] ?? 0, $eb['expenseId'] ?? null, $eb['approvedBy'] ?? null, $eb['operationId'] ?? null, $eb['notes'] ?? null, $eb['createdAt'] ?? gmdate('c')]);
        }
        $stmtSAlloc = $pdo->prepare('INSERT INTO staff_allocations (id, staff_id, staff_name, shop_id, shift_id, shift_name, allocation_type, effective_from, effective_to, weekdays_json, role_at_shop, status, notes, created_by, updated_at, operation_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
        foreach ($store['staffAllocations'] ?? [] as $sa) {
            $stmtSAlloc->execute([$sa['id'], $sa['staffId'], $sa['staffName'] ?? null, $sa['shopId'], $sa['shiftId'], $sa['shiftName'] ?? null, $sa['allocationType'] ?? 'Permanent', $sa['effectiveFrom'], $sa['effectiveTo'] ?? null, isset($sa['weekdays']) ? json_encode($sa['weekdays']) : null, $sa['roleAtShop'] ?? null, $sa['status'] ?? 'Active', $sa['notes'] ?? null, $sa['createdBy'] ?? null, $sa['updatedAt'] ?? null, $sa['operationId'] ?? null]);
        }
        $stmtSal = $pdo->prepare('INSERT INTO staff_salary_settlements (id, staff_id, staff_name, shop_id, billing_month, days_present, overtime_minutes, gross_earned, advances_deducted, advances_already_expensed, net_payable_paid, expense_posted_amount, payment_method, paid_date, approved_by, expense_id, operation_id, notes, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
        foreach ($store['staffSalarySettlements'] ?? [] as $ss) {
            $stmtSal->execute([$ss['id'], $ss['staffId'], $ss['staffName'], $ss['shopId'], $ss['billingMonth'], $ss['daysPresent'] ?? 0, $ss['overtimeMinutes'] ?? 0, $ss['grossEarned'] ?? 0, $ss['advancesDeducted'] ?? 0, $ss['advancesAlreadyExpensed'] ?? 0, $ss['netPayablePaid'] ?? 0, $ss['expensePostedAmount'] ?? 0, $ss['paymentMethod'] ?? 'BANK', $ss['paidDate'], $ss['approvedBy'], $ss['expenseId'] ?? null, $ss['operationId'] ?? null, $ss['notes'] ?? null, $ss['status'] ?? 'Settled', $ss['createdAt'] ?? gmdate('c')]);
        }

        $nextRevision = bump_store_revision($pdo, [
            ['entityType' => 'full_reset', 'entityId' => '*', 'shopId' => '__hq__', 'actionType' => 'full_store_replace', 'actor' => (string) ($auth['username'] ?? 'ADMIN')],
        ]);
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
