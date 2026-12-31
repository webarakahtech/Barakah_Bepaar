<?php
declare(strict_types=1);

require_once __DIR__ . '/db.php';

$pdo = get_pdo();
$auth = require_auth($pdo);

$method = $_SERVER['REQUEST_METHOD'] ?? 'GET';
$action = api_str($_GET['action'] ?? '', 'Action', 64);

if ($method === 'GET' && $action === 'poll_live') {
    if ($auth['level'] !== 'Administrator') {
        json_error('Administrator permission required', 403);
    }

    ensure_all_runtime_tables($pdo);
    $pdo->exec('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    $pdo->exec('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY');
    try {
    $liveRevision = get_store_revision($pdo);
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

    $expenses = fetch_all_expenses_hydrated($pdo);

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

    $staffAdvances = fetch_all_staff_advances_hydrated($pdo);
    $cr03Cols = fetch_cr03_collections($pdo);

    $shopTransfers = fetch_all_shop_transfers($pdo);
    $shops = fetch_all_shops_with_biometrics($pdo);
    $shifts = fetch_all_shifts($pdo);
    $staff = fetch_all_staff_with_biometrics($pdo, true);
    $attendanceLogs = fetch_all_attendance_logs($pdo);
    $companyCfg = load_app_setting_json($pdo, 'company');
    $erpState = load_app_setting_json($pdo, 'erp_state');
    $ownerWaRow = $pdo->query("SELECT setting_value FROM app_settings WHERE setting_key = 'ownerWhatsapp' LIMIT 1")->fetchColumn();

    $livePayload = [
        'shops' => $shops,
        'bills' => $bills,
        'products' => $products,
        'customers' => $customers,
        'vendors' => $vendors,
        'purchases' => $purchases,
        'expenses' => $expenses,
        'allocations' => $allocations,
        'categories' => $categories,
        'taxSlabs' => $taxSlabs,
        'salesReturns' => $salesReturns,
        'purchaseReturns' => $purchaseReturns,
        'customerPayments' => $customerPayments,
        'vendorPayments' => $vendorPayments,
        'denominationLogs' => $denominationLogs,
        'shopTransfers' => $shopTransfers,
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
        'ownerWhatsapp' => is_string($ownerWaRow) ? $ownerWaRow : '',
    ];
    if (!empty($companyCfg)) {
        $livePayload['company'] = $companyCfg;
    }
    foreach (['purchaseOrders', 'ewmBins', 'stockBatches', 'warehouseTasks', 'salesOrders', 'costCenters', 'journalEntries', 'schemes', 'baseUnits', 'ledgerGroups', 'ledgers', 'vouchers', 'stockConversions'] as $erpKey) {
        if (isset($erpState[$erpKey]) && is_array($erpState[$erpKey])) {
            $livePayload[$erpKey] = $erpState[$erpKey];
        }
    }
    if (isset($erpState['categoryPoints']) && is_array($erpState['categoryPoints'])) {
        $livePayload['categoryPoints'] = $erpState['categoryPoints'];
    }
    if (isset($erpState['loyaltyEarnPer100'])) {
        $livePayload['loyaltyEarnPer100'] = (float) $erpState['loyaltyEarnPer100'];
    }
    if (isset($erpState['posFinancialConfig']) && is_array($erpState['posFinancialConfig'])) {
        $livePayload['posFinancialConfig'] = $erpState['posFinancialConfig'];
    }
    $canViewFinancialCosts = can_view_financial_costs_for_auth($pdo, $auth);
    $livePayload = redact_store_financial_costs($livePayload, $canViewFinancialCosts);
    $pdo->exec('COMMIT');
    } catch (Throwable $e) {
        if ($pdo->inTransaction()) {
            $pdo->exec('ROLLBACK');
        }
        error_log('Barakah poll_live error: ' . $e->getMessage());
        json_error('Failed to load live updates.', 500);
    }

    json_ok(['storeRevision' => $liveRevision, 'canViewFinancialCosts' => $canViewFinancialCosts, 'live' => $livePayload]);
}

if ($method === 'POST' && $action === 'record_pos_event') {
    $body = read_json_body();
    json_ok(record_pos_event_transaction($pdo, $auth, $body));
}

if ($method === 'POST' && $action === 'allocate_stock') {
    if ($auth['level'] !== 'Administrator') {
        json_error('Administrator permission required', 403);
    }
    $body = read_json_body();
    $result = allocate_stock_transaction($pdo, $auth, $body);
    json_ok($result);
}

if ($method === 'POST' && $action === 'return_to_hq') {
    $body = read_json_body();
    json_ok(return_to_hq_transaction($pdo, $auth, $body));
}

if ($method === 'POST' && $action === 'upsert_product') {
    $body = read_json_body();
    json_ok(upsert_product_transaction($pdo, $auth, $body));
}

if ($method === 'POST' && $action === 'bulk_upsert_products') {
    if ($auth['level'] !== 'Administrator') {
        json_error('Administrator permission required for bulk import.', 403);
    }
    $body = read_json_body();
    $incomingProducts = is_array($body['products'] ?? null) ? $body['products'] : [];
    $incomingCategories = is_array($body['categories'] ?? null) ? $body['categories'] : [];
    $incomingBaseUnits = $body['baseUnits'] ?? null;

    ensure_relational_stock_tables($pdo);
    $pdo->beginTransaction();
    try {
        $stmtCat = $pdo->prepare(
            'INSERT INTO categories (id, code, name, tamil_name, description)
             VALUES (?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE code = VALUES(code), name = VALUES(name), tamil_name = VALUES(tamil_name), description = VALUES(description)'
        );
        foreach ($incomingCategories as $cat) {
            if (!is_array($cat) || empty($cat['id']) || empty($cat['name'])) continue;
            $stmtCat->execute([
                (string) $cat['id'],
                (string) ($cat['code'] ?? ''),
                (string) $cat['name'],
                (string) ($cat['tamilName'] ?? ''),
                (string) ($cat['description'] ?? ''),
            ]);
        }

        $stmtProd = $pdo->prepare(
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
        foreach ($incomingProducts as $p) {
            if (!is_array($p) || empty($p['id'])) continue;
            validate_shop_rates_against_base($p);
            $boxSizeVal = parse_supported_decimal($p['boxSize'] ?? 1, 'Box size', 4, 1000000.0, false);
            $purPriceVal = parse_supported_decimal($p['purchasePrice'] ?? 0, 'Purchase price', 4, 9999999999.99, true);
            $mrpVal = parse_supported_decimal($p['mrp'] ?? 0, 'MRP', 4, 9999999999.99, true);
            $rateVal = parse_supported_decimal($p['rate'] ?? 0, 'Rate', 4, 9999999999.99, true);
            $whVal = parse_supported_decimal($p['wholesaleRate'] ?? 0, 'Wholesale rate', 4, 9999999999.99, true);
            $brVal = parse_supported_decimal($p['branchRate'] ?? 0, 'Branch rate', 4, 9999999999.99, true);
            $lowThreshVal = from_milli(parse_supported_stock_milli($p['lowStockThreshold'] ?? 10, 'Low stock threshold', true));
            $centralStockVal = from_milli(parse_supported_stock_milli($p['centralStock'] ?? 0, 'Central stock', true));
            $rawShopStocks = is_array($p['shopStocks'] ?? null) ? $p['shopStocks'] : [];
            $shopStocks = [];
            foreach ($rawShopStocks as $sid => $sqty) {
                $cleanSid = trim((string) $sid);
                if ($cleanSid !== '') {
                    $shopStocks[$cleanSid] = from_milli(parse_supported_stock_milli($sqty, "Shop stock ({$cleanSid})", true));
                }
            }
            $allShopStock = sum_shop_stocks($shopStocks);
            $stmtProd->execute([
                api_str($p['id'], 'Product ID', 64), api_str($p['code'] ?? '', 'Product code', 64), api_str($p['name'] ?? '', 'Product name', 180), api_str($p['tamilName'] ?? '', 'Tamil name', 180),
                api_str($p['category'] ?? 'Groceries', 'Category', 120, 'Groceries'), api_str($p['unit'] ?? 'Nos', 'Unit', 64, 'Nos'), $boxSizeVal,
                $purPriceVal, $mrpVal, $rateVal,
                $whVal, $brVal,
                encode_product_meta($p),
                $allShopStock, $lowThreshVal, $centralStockVal,
                json_encode(json_object_or_empty($shopStocks), JSON_UNESCAPED_UNICODE),
                api_str($p['barcode'] ?? '', 'Barcode', 120), $p['taxSlabId'] ?? null, max(0, (int) ($p['lastSoldDaysAgo'] ?? 0)),
            ]);
            foreach ($shopStocks as $sid => $sqty) {
                sync_relational_shop_balance($pdo, (string) $sid, (string) $p['id'], (float) $sqty);
            }
        }

        if (is_array($incomingBaseUnits)) {
            $erpState = load_app_setting_json($pdo, 'erp_state');
            if (!is_array($erpState)) $erpState = [];
            $erpState['baseUnits'] = $incomingBaseUnits;
            save_app_setting_json($pdo, 'erp_state', $erpState);
        }
        $bulkEv = [];
        if (!empty($incomingProducts)) {
            $bulkEv[] = ['entityType' => 'products', 'entityId' => '*', 'shopId' => '', 'actionType' => 'bulk_upsert_products', 'actor' => (string) ($auth['username'] ?? '')];
            $bulkEv[] = ['entityType' => 'shopStockBalances', 'entityId' => '*', 'shopId' => '', 'actionType' => 'bulk_upsert_products', 'actor' => (string) ($auth['username'] ?? '')];
        }
        if (!empty($incomingCategories)) {
            $bulkEv[] = ['entityType' => 'categories', 'entityId' => '*', 'shopId' => '', 'actionType' => 'bulk_upsert_products', 'actor' => (string) ($auth['username'] ?? '')];
        }
        if (is_array($incomingBaseUnits)) {
            $bulkEv[] = ['entityType' => 'baseUnits', 'entityId' => '*', 'shopId' => '', 'actionType' => 'bulk_upsert_products', 'actor' => (string) ($auth['username'] ?? '')];
        }
        $rev = bump_store_revision($pdo, $bulkEv);
        $pdo->commit();
    } catch (InvalidArgumentException $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        json_error($e->getMessage(), 422);
    } catch (Throwable $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        error_log('Barakah bulk_upsert_products error: ' . $e->getMessage());
        json_error('Failed to bulk import products.', 500);
    }
    json_ok(['action' => 'bulk_upsert_products', 'count' => count($incomingProducts), 'storeRevision' => $rev]);
}

if ($method === 'POST' && $action === 'upsert_shop_rates') {
    $body = read_json_body();
    json_ok(upsert_shop_rates_transaction($pdo, $auth, $body));
}

if ($method === 'POST' && $action === 'purchase_inward') {
    require_permission($pdo, $auth, 'purchaseInformation');
    $body = read_json_body();
    $resPayload = purchase_inward_transaction($pdo, $auth, $body);
    json_ok($resPayload);
}

if ($method === 'POST' && $action === 'collect_udhar') {
    $body = read_json_body();
    json_ok(collect_udhar_transaction($pdo, $auth, $body));
}

if ($method === 'POST' && $action === 'shop_transfer') {
    $body = read_json_body();
    json_ok(shop_transfer_transaction($pdo, $auth, $body));
}

if ($method === 'POST' && $action === 'cancel_return_bill') {
    $body = read_json_body();
    json_ok(cancel_return_bill_transaction($pdo, $auth, $body));
}

if ($method === 'POST' && $action === 'staff_attendance') {
    require_permission($pdo, $auth, 'salesInformation', 'stockUpdate');
    $body = read_json_body();
    $a = $body['attendance'] ?? null;
    if (!is_array($a) || empty($a['id']) || empty($a['staffId'])) {
        json_error('Invalid attendance payload.', 400);
    }

    $reqShopId = isset($a['shopId']) ? trim((string) $a['shopId']) : '';
    if (($auth['level'] ?? '') !== 'Administrator' && $reqShopId !== '' && $reqShopId !== (string) ($auth['shopId'] ?? '')) {
        json_error('Shop counter can only record attendance for staff assigned to this shop.', 403);
    }
    $shopId = (($auth['level'] ?? '') === 'Administrator' && $reqShopId !== '')
        ? $reqShopId
        : (string) ($auth['shopId'] ?? 'shop-1');

    $attId = api_str($a['id'], 'Attendance ID', 64);
    $staffId = api_str($a['staffId'], 'Staff ID', 64);
    $lateMins = max(0, min(1440, (int) ($a['lateMinutes'] ?? 0)));
    $otMins = max(0, min(1440, (int) ($a['overtimeMinutes'] ?? 0)));

    $pdo->beginTransaction();
    try {
        $selStaff = $pdo->prepare('SELECT shop_id, status FROM staff WHERE id = ? LIMIT 1 FOR UPDATE');
        $selStaff->execute([$staffId]);
        $staffRow = $selStaff->fetch();
        if (!$staffRow) {
            $pdo->rollBack();
            json_error('Staff member not found.', 404);
        }
        if (($auth['level'] ?? '') !== 'Administrator' && (string) ($staffRow['shop_id'] ?? '') !== $shopId) {
            $pdo->rollBack();
            json_error('Shop counter cannot record attendance for another branch staff member.', 403);
        }
        if (strcasecmp((string) ($staffRow['status'] ?? 'Active'), 'Active') !== 0) {
            $pdo->rollBack();
            json_error('Inactive staff member cannot punch attendance.', 422);
        }
        $selAtt = $pdo->prepare('SELECT shop_id FROM attendance_logs WHERE id = ? LIMIT 1 FOR UPDATE');
        $selAtt->execute([$attId]);
        $existingAttShop = $selAtt->fetchColumn();
        if ($existingAttShop !== false && ($auth['level'] ?? '') !== 'Administrator' && (string) $existingAttShop !== $shopId) {
            $pdo->rollBack();
            json_error('Forbidden: attendance record belongs to another shop.', 403);
        }

        $pdo->prepare(
            'INSERT INTO attendance_logs (id, staff_id, emp_code, staff_name, shop_id, date, check_in, check_out, method, status, late_minutes, overtime_minutes, note)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE
                check_in = VALUES(check_in), check_out = VALUES(check_out),
                method = VALUES(method), status = VALUES(status),
                late_minutes = VALUES(late_minutes), overtime_minutes = VALUES(overtime_minutes),
                note = VALUES(note)'
        )->execute([
            $attId, $staffId, api_str($a['empCode'] ?? '', 'Emp code', 64), api_str($a['staffName'] ?? '', 'Staff name', 160),
            $shopId, api_str($a['date'] ?? date('Y-m-d'), 'Date', 32, date('Y-m-d')), $a['checkIn'] ?? null, $a['checkOut'] ?? null,
            api_str($a['method'] ?? 'Fingerprint', 'Method', 32, 'Fingerprint'), api_str($a['status'] ?? 'Present', 'Status', 32, 'Present'),
            $lateMins, $otMins, isset($a['note']) ? api_str($a['note'], 'Note', 255) : null,
        ]);
        $rev = bump_store_revision($pdo);
        $pdo->commit();
    } catch (Throwable $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        error_log('Barakah staff_attendance error: ' . $e->getMessage());
        json_error('Failed to record attendance.', 500);
    }
    json_ok(['action' => 'staff_attendance', 'storeRevision' => $rev]);
}

if ($method === 'POST' && $action === 'upsert_staff') {
    $body = read_json_body();
    $st = $body['staff'] ?? null;
    if (!is_array($st) || empty($st['id']) || empty($st['name'])) {
        json_error('Invalid staff payload.', 400);
    }
    $staffId = api_str($st['id'], 'Staff ID', 64);
    if ($auth['level'] !== 'Administrator') {
        require_permission($pdo, $auth, 'salesInformation', 'stockUpdate');
        $userShop = (string) ($auth['shopId'] ?? '');
        $reqShop = isset($st['shopId']) ? trim((string) $st['shopId']) : '';
        if ($reqShop !== '' && $reqShop !== $userShop) {
            json_error('Permission denied for another shop staff member.', 403);
        }
    }

    $pdo->beginTransaction();
    try {
        $selExisting = $pdo->prepare('SELECT * FROM staff WHERE id = ? LIMIT 1 FOR UPDATE');
        $selExisting->execute([$staffId]);
        $existingStaff = $selExisting->fetch();

        if ($auth['level'] !== 'Administrator') {
            $userShop = (string) ($auth['shopId'] ?? '');
            if (!$existingStaff) {
                $pdo->rollBack();
                json_error('Only Administrator can create staff records.', 403);
            }
            if ((string) ($existingStaff['shop_id'] ?? '') !== $userShop) {
                $pdo->rollBack();
                json_error('Permission denied for another shop staff member.', 403);
            }
            $fingerEnrolled = !empty($st['fingerEnrolled']) ? 1 : (int) ($existingStaff['finger_enrolled'] ?? 0);
            $enrolledFingers = max((int) ($existingStaff['enrolled_fingers'] ?? 0), min(20, max(0, (int) ($st['enrolledFingers'] ?? 0))));
            $pdo->prepare('UPDATE staff SET finger_enrolled = ?, enrolled_fingers = ? WHERE id = ?')
                ->execute([$fingerEnrolled, $enrolledFingers, $staffId]);
        } else {
            $basePayVal = parse_supported_decimal($st['basePay'] ?? 0, 'Base pay', 2, 9999999999.99, true);
            $enrolledFingers = max(0, min(20, (int) ($st['enrolledFingers'] ?? 0)));
            $rawPin = isset($st['pinFallback']) ? api_str($st['pinFallback'], 'Staff PIN', 32) : '';
            $pinColVal = '';
            if ($rawPin !== '' && $rawPin !== '__HASHED__') {
                set_staff_pin_hash_in_settings($pdo, $staffId, $rawPin);
                $pinColVal = '__HASHED__';
            }

            $pdo->prepare(
                'INSERT INTO staff (id, emp_code, device_user_id, name, phone, shop_id, role, shift_id, pay_type, base_pay, finger_enrolled, enrolled_fingers, rfid_card_no, pin_fallback, status, joined_date)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE
                    emp_code = VALUES(emp_code), device_user_id = VALUES(device_user_id),
                    name = VALUES(name), phone = VALUES(phone), shop_id = VALUES(shop_id),
                    role = VALUES(role), shift_id = VALUES(shift_id), pay_type = VALUES(pay_type),
                    base_pay = VALUES(base_pay), finger_enrolled = VALUES(finger_enrolled),
                    enrolled_fingers = VALUES(enrolled_fingers), rfid_card_no = VALUES(rfid_card_no),
                    pin_fallback = COALESCE(NULLIF(VALUES(pin_fallback), \'\'), pin_fallback), status = VALUES(status)'
            )->execute([
                $staffId, api_str($st['empCode'] ?? '', 'Emp code', 64), api_str($st['deviceUserId'] ?? '', 'Device user ID', 64),
                api_str($st['name'], 'Staff name', 160), api_str($st['phone'] ?? '', 'Phone', 32), api_str($st['shopId'] ?? 'shop-1', 'Shop ID', 64, 'shop-1'),
                api_str($st['role'] ?? 'Cashier', 'Role', 64, 'Cashier'), api_str($st['shiftId'] ?? 'shf-1', 'Shift ID', 64, 'shf-1'),
                api_str($st['payType'] ?? 'Monthly', 'Pay type', 32, 'Monthly'), $basePayVal,
                !empty($st['fingerEnrolled']) ? 1 : 0, $enrolledFingers,
                isset($st['rfidCardNo']) ? api_str($st['rfidCardNo'], 'RFID card', 64) : null,
                $pinColVal !== '' ? $pinColVal : null,
                api_str($st['status'] ?? 'Active', 'Status', 32, 'Active'), api_str($st['joinedDate'] ?? date('Y-m-d'), 'Joined date', 32, date('Y-m-d')),
            ]);
        }

        if (!empty($st['biometricCredentialId']) || !empty($st['biometricTemplateHash'])) {
            $pdo->prepare('SELECT setting_value FROM app_settings WHERE setting_key = ? LIMIT 1 FOR UPDATE')->execute(['staff_biometrics']);
            $bioMap = load_app_setting_json($pdo, 'staff_biometrics');
            $existingBio = is_array($bioMap[$staffId] ?? null) ? $bioMap[$staffId] : [];
            $bioMap[$staffId] = array_merge($existingBio, array_filter([
                'biometricCredentialId' => !empty($st['biometricCredentialId']) ? api_str($st['biometricCredentialId'], 'Biometric credential ID', 255) : null,
                'biometricTemplateHash' => !empty($st['biometricTemplateHash']) ? api_str($st['biometricTemplateHash'], 'Biometric template hash', 255) : null,
            ]));
            save_app_setting_json($pdo, 'staff_biometrics', $bioMap);
        }
        $rev = bump_store_revision($pdo);
        $pdo->commit();
    } catch (InvalidArgumentException $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        json_error($e->getMessage(), 422);
    } catch (Throwable $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        error_log('Barakah upsert_staff error: ' . $e->getMessage());
        json_error('Failed to save staff.', 500);
    }
    json_ok(['action' => 'upsert_staff', 'storeRevision' => $rev]);
}

if ($method === 'POST' && $action === 'delete_staff') {
    if ($auth['level'] !== 'Administrator') {
        json_error('Administrator permission required', 403);
    }
    $body = read_json_body();
    $staffId = (string) ($body['staffId'] ?? '');
    if ($staffId === '') {
        json_error('Missing staffId', 400);
    }
    $rev = 1;
    try {
        run_with_deadlock_retry($pdo, static function () use ($pdo, $staffId, &$rev): void {
            $pdo->beginTransaction();
            $pdo->prepare('DELETE FROM staff WHERE id = ?')->execute([$staffId]);
            $bioMap = lock_app_setting_json_for_update($pdo, 'staff_biometrics');
            if (isset($bioMap[$staffId])) {
                unset($bioMap[$staffId]);
                save_app_setting_json($pdo, 'staff_biometrics', $bioMap);
            }
            $pinMap = lock_app_setting_json_for_update($pdo, 'staff_pin_hashes');
            if (isset($pinMap[$staffId])) {
                unset($pinMap[$staffId]);
                save_app_setting_json($pdo, 'staff_pin_hashes', $pinMap);
            }
            $rev = bump_store_revision($pdo);
            $pdo->commit();
        });
    } catch (Throwable $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        error_log('Barakah delete_staff error: ' . $e->getMessage());
        json_error('Failed to delete staff.', 500);
    }
    json_ok(['action' => 'delete_staff', 'storeRevision' => $rev]);
}

if ($method === 'POST' && $action === 'upsert_shift') {
    if ($auth['level'] !== 'Administrator') {
        json_error('Administrator permission required', 403);
    }
    $body = read_json_body();
    $sh = $body['shift'] ?? null;
    if (!is_array($sh) || empty($sh['id']) || empty($sh['name'])) {
        json_error('Invalid shift payload.', 400);
    }
    $pdo->beginTransaction();
    try {
        $pdo->prepare(
            'INSERT INTO shifts (id, name, shop_id, start_time, end_time, grace_minutes, half_day_minutes, overtime_multiplier)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE
                name = VALUES(name), shop_id = VALUES(shop_id), start_time = VALUES(start_time), end_time = VALUES(end_time),
                grace_minutes = VALUES(grace_minutes), half_day_minutes = VALUES(half_day_minutes),
                overtime_multiplier = VALUES(overtime_multiplier)'
        )->execute([
            (string) $sh['id'], (string) $sh['name'],
            isset($sh['shopId']) && trim((string) $sh['shopId']) !== '' ? (string) $sh['shopId'] : null,
            (string) ($sh['startTime'] ?? '09:00'),
            (string) ($sh['endTime'] ?? '18:00'), (int) ($sh['graceMinutes'] ?? 15),
            (int) ($sh['halfDayMinutes'] ?? 240), (float) ($sh['overtimeMultiplier'] ?? 1.5),
        ]);
        $rev = bump_store_revision($pdo);
        $pdo->commit();
    } catch (Throwable $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        error_log('Barakah upsert_shift error: ' . $e->getMessage());
        json_error('Failed to save shift.', 500);
    }
    json_ok(['action' => 'upsert_shift', 'storeRevision' => $rev]);
}

if ($method === 'POST' && $action === 'update_shop_biometric') {
    if ($auth['level'] !== 'Administrator') {
        require_permission($pdo, $auth, 'salesInformation', 'stockUpdate');
    }
    $body = read_json_body();
    $reqShopId = isset($body['shopId']) ? trim((string) $body['shopId']) : '';
    if ($auth['level'] !== 'Administrator' && $reqShopId !== '' && $reqShopId !== (string) ($auth['shopId'] ?? '')) {
        json_error('Cannot modify another shop biometric scanner settings.', 403);
    }
    $shopId = (($auth['level'] ?? '') === 'Administrator' && $reqShopId !== '')
        ? $reqShopId
        : (string) ($auth['shopId'] ?? '');
    if ($shopId === '') {
        json_error('Missing shopId', 400);
    }
    try {
        $driver = api_str($body['biometricDriver'] ?? 'RD_SERVICE', 'Biometric driver', 64, 'RD_SERVICE');
        $deviceUrl = api_str($body['biometricDeviceUrl'] ?? '', 'Biometric device URL', 255);
        if ($deviceUrl !== '' && !preg_match('#^https?://#i', $deviceUrl)) {
            json_error('Biometric device URL must start with http:// or https://.', 422);
        }
    } catch (InvalidArgumentException $e) {
        json_error($e->getMessage(), 422);
    }
    $pdo->beginTransaction();
    try {
        $chkShop = $pdo->prepare('SELECT id FROM shops WHERE id = ? LIMIT 1');
        $chkShop->execute([$shopId]);
        if (!$chkShop->fetchColumn()) {
            $pdo->rollBack();
            json_error('Unknown shop ID.', 422);
        }
        $pdo->prepare('SELECT setting_value FROM app_settings WHERE setting_key = ? LIMIT 1 FOR UPDATE')->execute(['shop_biometrics']);
        $bioMap = load_app_setting_json($pdo, 'shop_biometrics');
        $bioMap[$shopId] = [
            'biometricDriver' => $driver,
            'biometricDeviceUrl' => $deviceUrl,
        ];
        save_app_setting_json($pdo, 'shop_biometrics', $bioMap);
        $rev = bump_store_revision($pdo);
        $pdo->commit();
    } catch (Throwable $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        error_log('Barakah update_shop_biometric error: ' . $e->getMessage());
        json_error('Failed to update shop biometric settings.', 500);
    }
    json_ok(['action' => 'update_shop_biometric', 'storeRevision' => $rev]);
}

if ($method === 'POST' && $action === 'staff_advance') {
    if ($auth['level'] !== 'Administrator') {
        json_error('Administrator permission required', 403);
    }
    $body = read_json_body();
    $adv = $body['advance'] ?? null;
    if (!is_array($adv) || empty($adv['id'])) {
        json_error('Invalid advance payload.', 400);
    }

    $pdo->beginTransaction();
    try {
        $advAmt = parse_supported_decimal($adv['amount'] ?? 0, 'Staff advance amount', 2, 9999999999.99, false);
        $exp = $body['expense'] ?? null;
        $advShopId = isset($adv['shopId']) && trim((string) $adv['shopId']) !== '' ? api_str($adv['shopId'], 'Shop ID', 64) : (is_array($exp) && !empty($exp['shopId']) ? api_str($exp['shopId'], 'Shop ID', 64) : null);
        $advExpId = !empty($adv['expenseId']) ? api_str($adv['expenseId'], 'Expense ID', 64) : (is_array($exp) && !empty($exp['id']) ? api_str($exp['id'], 'Expense ID', 64) : null);
        $advExpPosted = (!empty($adv['expensePosted']) || (is_array($exp) && !empty($exp['id']))) ? 1 : 0;
        $pdo->prepare(
            'INSERT INTO staff_advances (id, date, staff_id, staff_name, shop_id, amount, method, note, expense_id, expense_posted)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE amount = VALUES(amount), note = VALUES(note), expense_id = VALUES(expense_id), expense_posted = VALUES(expense_posted)'
        )->execute([
            api_str($adv['id'], 'Advance ID', 64), api_str($adv['date'], 'Date', 32), api_str($adv['staffId'], 'Staff ID', 64),
            api_str($adv['staffName'], 'Staff name', 160), $advShopId, $advAmt,
            api_str($adv['method'] ?? 'CASH', 'Method', 32, 'CASH'), api_str($adv['note'] ?? '', 'Note', 255),
            $advExpId, $advExpPosted,
        ]);

        if (is_array($exp) && !empty($exp['id'])) {
            $expAmt = parse_supported_decimal($exp['amount'] ?? 0, 'Advance expense amount', 2, 9999999999.99, false);
            $pdo->prepare(
                "INSERT INTO expenses (id, date, title, category, shop_id, amount, status, source_module, source_ref_id, payment_mode, created_by)
                 VALUES (?, ?, ?, ?, ?, ?, 'Recognized', 'STAFF_ADVANCE', ?, ?, ?)
                 ON DUPLICATE KEY UPDATE amount = VALUES(amount), status = 'Recognized'"
            )->execute([
                api_str($exp['id'], 'Expense ID', 64), api_str($exp['date'], 'Expense date', 32), api_str($exp['title'], 'Expense title', 255),
                api_str($exp['category'] ?? 'Staff Salary Advance', 'Category', 120, 'Staff Salary Advance'),
                api_str($exp['shopId'] ?? 'shop-1', 'Shop ID', 64, 'shop-1'), $expAmt,
                api_str($adv['id'], 'Advance ID', 64),
                api_str($adv['method'] ?? 'CASH', 'Method', 24, 'CASH'),
                (string) ($auth['username'] ?? 'ADMIN'),
            ]);
        }
        $rev = bump_store_revision($pdo);
        $pdo->commit();
    } catch (InvalidArgumentException $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        json_error($e->getMessage(), 422);
    } catch (Throwable $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        error_log('Barakah staff advance error: ' . $e->getMessage());
        json_error('Failed to save staff advance.', 500);
    }
    json_ok(['action' => 'staff_advance', 'storeRevision' => $rev]);
}

if ($method === 'POST' && $action === 'verify_staff_pin') {
    if ($auth['level'] !== 'Administrator') {
        require_permission($pdo, $auth, 'salesInformation', 'stockUpdate');
    }
    $body = read_json_body();
    try {
        $staffId = api_str($body['staffId'] ?? '', 'Staff ID', 64);
        $pin = api_str($body['pin'] ?? '', 'PIN', 32);
    } catch (InvalidArgumentException $e) {
        json_error($e->getMessage(), 400);
    }
    if ($staffId === '' || $pin === '') {
        json_error('Staff ID and PIN are required.', 400);
    }

    $remoteIp = api_str($_SERVER['REMOTE_ADDR'] ?? 'unknown', 'IP', 64, 'unknown');
    $pinRateKey = hash('sha256', ($staffId . '|' . $remoteIp));
    $nowTs = time();
    $outcome = null;
    try {
        run_with_deadlock_retry($pdo, static function () use (
            $pdo,
            $auth,
            $staffId,
            $pin,
            $pinRateKey,
            $nowTs,
            &$outcome
        ): void {
            $outcome = null;
            $pdo->beginTransaction();
            $pinRates = lock_app_setting_json_for_update($pdo, 'staff_pin_rate_limits');
            foreach ($pinRates as $rk => $rv) {
                if (!is_array($rv) || ($nowTs - (int) ($rv['firstAt'] ?? 0)) > 900) {
                    unset($pinRates[$rk]);
                }
            }
            $pEntry = is_array($pinRates[$pinRateKey] ?? null) ? $pinRates[$pinRateKey] : ['count' => 0, 'firstAt' => $nowTs];
            if ((int) ($pEntry['count'] ?? 0) >= 5 && ($nowTs - (int) ($pEntry['firstAt'] ?? $nowTs)) <= 900) {
                $pdo->commit();
                $outcome = ['ok' => false, 'status' => 429, 'error' => 'Too many failed PIN attempts. Wait 15 minutes before retrying.'];
                return;
            }

            $stmt = $pdo->prepare('SELECT shop_id, status, pin_fallback FROM staff WHERE id = ? LIMIT 1');
            $stmt->execute([$staffId]);
            $row = $stmt->fetch();
            if (!$row) {
                $pdo->commit();
                $outcome = ['ok' => false, 'status' => 404, 'error' => 'Staff member not found.'];
                return;
            }
            if ($auth['level'] !== 'Administrator' && (string) ($row['shop_id'] ?? '') !== (string) ($auth['shopId'] ?? '')) {
                $pdo->commit();
                $outcome = ['ok' => false, 'status' => 403, 'error' => 'Permission denied for another shop staff member.'];
                return;
            }
            if (strcasecmp((string) ($row['status'] ?? 'Active'), 'Active') !== 0) {
                $pdo->commit();
                $outcome = ['ok' => false, 'status' => 422, 'error' => 'Inactive staff account cannot verify PIN.'];
                return;
            }

            // Check hashed or legacy PIN without falling back to public device_user_id
            $pinMap = lock_app_setting_json_for_update($pdo, 'staff_pin_hashes');
            $storedHash = $pinMap[$staffId] ?? null;
            $legacy = trim((string) ($row['pin_fallback'] ?? ''));
            $pinValid = false;
            if (is_string($storedHash) && $storedHash !== '') {
                $pinValid = password_verify($pin, $storedHash);
            } elseif ($legacy !== '' && $legacy !== '__HASHED__') {
                $pinValid = hash_equals($legacy, $pin);
                if ($pinValid) {
                    if (set_staff_pin_hash_in_settings($pdo, $staffId, $pin)) {
                        $pdo->prepare('UPDATE staff SET pin_fallback = ? WHERE id = ?')->execute(['__HASHED__', $staffId]);
                    }
                }
            }

            if (!$pinValid) {
                $pinRates[$pinRateKey] = [
                    'count' => ((int) ($pEntry['count'] ?? 0)) + 1,
                    'firstAt' => (int) ($pEntry['firstAt'] ?? $nowTs),
                ];
                save_app_setting_json($pdo, 'staff_pin_rate_limits', $pinRates);
                $pdo->commit();
                $outcome = ['ok' => false, 'status' => 403, 'error' => 'Invalid Staff PIN.'];
                return;
            }

            if (isset($pinRates[$pinRateKey])) {
                unset($pinRates[$pinRateKey]);
                save_app_setting_json($pdo, 'staff_pin_rate_limits', $pinRates);
            }
            $pdo->commit();
            $outcome = ['ok' => true];
        });
    } catch (Throwable $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        error_log('Barakah verify_staff_pin error: ' . $e->getMessage());
        json_error('Failed to verify staff PIN.', 500);
    }
    if (!is_array($outcome) || empty($outcome['ok'])) {
        json_error((string) ($outcome['error'] ?? 'Failed to verify staff PIN.'), (int) ($outcome['status'] ?? 500));
    }
    json_ok(['verified' => true]);
}

if ($method === 'POST' && $action === 'stock_adjust') {
    $body = read_json_body();
    json_ok(stock_adjust_transaction($pdo, $auth, $body));
}

if ($method === 'POST' && $action === 'upsert_customer') {
    $body = read_json_body();
    json_ok(upsert_customer_transaction($pdo, $auth, $body));
}

if ($method === 'POST' && $action === 'delete_customer') {
    require_permission($pdo, $auth, 'addCustomer');
    $body = read_json_body();
    $code = strtoupper(api_str($body['code'] ?? '', 'Customer code', 64));
    if ($code === '' || $code === 'F1') {
        json_error('Missing or protected customer code.', 400);
    }
    $pdo->beginTransaction();
    try {
        $sel = $pdo->prepare('SELECT balance FROM customers WHERE code = ? LIMIT 1 FOR UPDATE');
        $sel->execute([$code]);
        $bal = $sel->fetchColumn();
        if ($bal !== false && to_paise($bal) > 0) {
            $pdo->rollBack();
            json_error('Cannot delete customer with outstanding Udhar balance.', 422);
        }
        if (($auth['level'] ?? '') !== 'Administrator') {
            $chkBills = $pdo->prepare('SELECT COUNT(*) FROM bills WHERE UPPER(customer_code) = ? AND shop_id <> ?');
            $chkBills->execute([$code, (string) ($auth['shopId'] ?? '')]);
            if ((int) $chkBills->fetchColumn() > 0) {
                $pdo->rollBack();
                json_error('Forbidden: cannot delete shared customer referenced by another branch.', 403);
            }
        }
        $pdo->prepare('DELETE FROM customers WHERE code = ? LIMIT 1')->execute([$code]);
        $rev = bump_store_revision($pdo, [
            ['entityType' => 'customers', 'entityId' => $code, 'shopId' => '', 'actionType' => 'delete_customer', 'actor' => (string) ($auth['username'] ?? '')],
        ]);
        $pdo->commit();
    } catch (Throwable $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        error_log('Barakah delete_customer error: ' . $e->getMessage());
        json_error('Failed to delete customer.', 500);
    }
    json_ok(['action' => 'delete_customer', 'storeRevision' => $rev]);
}

if ($method === 'POST' && $action === 'upsert_category') {
    require_permission($pdo, $auth, 'addProductCategory');
    $body = read_json_body();
    $cat = $body['category'] ?? null;
    if (!is_array($cat) || empty($cat['id']) || empty($cat['name'])) {
        json_error('Invalid category payload.', 400);
    }
    $pdo->beginTransaction();
    try {
        $pdo->prepare(
            'INSERT INTO categories (id, code, name, tamil_name, description)
             VALUES (?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE code = VALUES(code), name = VALUES(name), tamil_name = VALUES(tamil_name), description = VALUES(description)'
        )->execute([
            (string) $cat['id'],
            (string) ($cat['code'] ?? ''),
            (string) $cat['name'],
            (string) ($cat['tamilName'] ?? ''),
            (string) ($cat['description'] ?? ''),
        ]);
        $oldCatName = trim((string) ($body['oldName'] ?? ''));
        if ($oldCatName !== '' && $oldCatName !== (string) $cat['name']) {
            $pdo->prepare('UPDATE products SET category = ? WHERE category = ?')->execute([(string) $cat['name'], $oldCatName]);
        }
        if (isset($cat['pointsPer100']) && !empty($cat['code'])) {
            $pdo->prepare('SELECT setting_value FROM app_settings WHERE setting_key = ? LIMIT 1 FOR UPDATE')->execute(['erp_state']);
            $erpState = load_app_setting_json($pdo, 'erp_state');
            if (!is_array($erpState)) {
                $erpState = [];
            }
            if (!isset($erpState['categoryPoints']) || !is_array($erpState['categoryPoints'])) {
                $erpState['categoryPoints'] = [];
            }
            $erpState['categoryPoints'][strtoupper((string) $cat['code'])] = (float) $cat['pointsPer100'];
            save_app_setting_json($pdo, 'erp_state', $erpState);
        }
        $rev = bump_store_revision($pdo, [
            ['entityType' => 'categories', 'entityId' => (string) $cat['id'], 'shopId' => '', 'actionType' => 'upsert_category', 'actor' => (string) ($auth['username'] ?? '')],
        ]);
        $pdo->commit();
    } catch (Throwable $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        error_log('Barakah upsert_category error: ' . $e->getMessage());
        json_error('Failed to save category.', 500);
    }
    json_ok(['action' => 'upsert_category', 'storeRevision' => $rev]);
}

if ($method === 'POST' && $action === 'upsert_vendor') {
    require_permission($pdo, $auth, 'addSupplier');
    $body = read_json_body();
    $v = $body['vendor'] ?? null;
    if (!is_array($v) || empty($v['id']) || empty($v['name'])) {
        json_error('Invalid supplier payload.', 400);
    }
    $opStoreScope = resolve_authenticated_store_scope($auth);
    $opId = extract_operation_id($body);
    $opFingerprint = $opId !== '' ? compute_request_fingerprint('upsert_vendor', $body) : '';
    ensure_sync_operation_receipts_table($pdo);
    $opMutex = $opId !== '' ? acquire_operation_mutex($pdo, "{$opStoreScope}::{$opId}") : '';
    try {
        $pdo->beginTransaction();
        if ($opId !== '') {
            $existingReceipt = check_sync_operation_receipt($pdo, $opStoreScope, $opId, 'upsert_vendor', $opFingerprint);
            if ($existingReceipt !== null) {
                $pdo->commit();
                release_operation_mutex($pdo, $opMutex);
                $opMutex = '';
                json_ok(array_merge(['action' => 'upsert_vendor', 'idempotent' => true, 'operationId' => $opId, 'receipt' => $existingReceipt], $existingReceipt['result']));
            }
        }
        $pdo->prepare(
            'INSERT INTO vendors (id, code, name, phone, category, total_purchased, total_paid, balance_due)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE code = VALUES(code), name = VALUES(name), phone = VALUES(phone), category = VALUES(category)'
        )->execute([
            (string) $v['id'],
            (string) ($v['code'] ?? ''),
            (string) $v['name'],
            (string) ($v['phone'] ?? ''),
            (string) ($v['category'] ?? ''),
            (float) ($v['totalPurchased'] ?? 0),
            (float) ($v['totalPaid'] ?? 0),
            (float) ($v['balanceDue'] ?? 0),
        ]);
        $rev = bump_store_revision($pdo, [
            ['entityType' => 'vendors', 'entityId' => (string) $v['id'], 'shopId' => '', 'actionType' => 'upsert_vendor', 'actor' => (string) ($auth['username'] ?? '')],
        ]);
        $receiptResult = ['id' => (string) $v['id'], 'storeRevision' => $rev];
        if ($opId !== '') {
            record_sync_operation_receipt($pdo, $opStoreScope, $opId, 'upsert_vendor', $opFingerprint, (string) $v['id'], $receiptResult);
        }
        $pdo->commit();
    } catch (DomainException $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        release_operation_mutex($pdo, $opMutex);
        $opMutex = '';
        json_error($e->getMessage(), 409);
    } catch (PDOException $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        if ($opId !== '' && (int) ($e->errorInfo[1] ?? 0) === 1062) {
            try {
                $wonReceipt = read_sync_operation_receipt_readonly($pdo, $opStoreScope, $opId, 'upsert_vendor', $opFingerprint);
                if ($wonReceipt !== null) {
                    release_operation_mutex($pdo, $opMutex);
                    $opMutex = '';
                    json_ok(array_merge(['action' => 'upsert_vendor', 'idempotent' => true, 'operationId' => $opId, 'receipt' => $wonReceipt], $wonReceipt['result']));
                }
            } catch (DomainException $de) {
                release_operation_mutex($pdo, $opMutex);
                $opMutex = '';
                json_error($de->getMessage(), 409);
            }
        }
        release_operation_mutex($pdo, $opMutex);
        $opMutex = '';
        error_log('Barakah upsert_vendor PDO error: ' . $e->getMessage());
        json_error('Failed to save supplier.', 500);
    } catch (Throwable $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        release_operation_mutex($pdo, $opMutex);
        $opMutex = '';
        error_log('Barakah upsert_vendor error: ' . $e->getMessage());
        json_error('Failed to save supplier.', 500);
    } finally {
        release_operation_mutex($pdo, $opMutex);
    }
    json_ok(array_merge(['action' => 'upsert_vendor', 'operationId' => $opId ?: null], $receiptResult));
}

if ($method === 'POST' && $action === 'vendor_payment') {
    $body = read_json_body();
    json_ok(vendor_payment_transaction($pdo, $auth, $body));
}

if ($method === 'POST' && $action === 'delete_product') {
    if ($auth['level'] !== 'Administrator') {
        json_error('Only Administrator can delete products.', 403);
    }
    $body = read_json_body();
    $code = trim((string) ($body['code'] ?? ''));
    $id = trim((string) ($body['id'] ?? ''));
    if ($code === '' && $id === '') {
        json_error('Product code or id required.', 400);
    }
    $pdo->beginTransaction();
    try {
        if ($id !== '') {
            $pdo->prepare('DELETE FROM products WHERE id = ?')->execute([$id]);
            $pdo->prepare('DELETE FROM shop_stock_balances WHERE product_id = ?')->execute([$id]);
        } else {
            $pdo->prepare('DELETE FROM products WHERE UPPER(code) = UPPER(?)')->execute([$code]);
        }
        $rev = bump_store_revision($pdo, [
            ['entityType' => 'products', 'entityId' => $id !== '' ? $id : '*', 'shopId' => '', 'actionType' => 'delete_product', 'actor' => (string) ($auth['username'] ?? '')],
        ]);
        $pdo->commit();
    } catch (Throwable $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        error_log('Barakah delete_product error: ' . $e->getMessage());
        json_error('Failed to delete product.', 500);
    }
    json_ok(['action' => 'delete_product', 'storeRevision' => $rev]);
}

if ($method === 'POST' && $action === 'delete_category') {
    require_permission($pdo, $auth, 'addProductCategory');
    $body = read_json_body();
    $code = strtoupper(trim((string) ($body['code'] ?? '')));
    if ($code === '') {
        json_error('Category code required.', 400);
    }
    $pdo->beginTransaction();
    try {
        $pdo->prepare('DELETE FROM categories WHERE UPPER(code) = ?')->execute([$code]);
        $rev = bump_store_revision($pdo, [
            ['entityType' => 'categories', 'entityId' => '*', 'shopId' => '', 'actionType' => 'delete_category', 'actor' => (string) ($auth['username'] ?? '')],
        ]);
        $pdo->commit();
    } catch (Throwable $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        error_log('Barakah delete_category error: ' . $e->getMessage());
        json_error('Failed to delete category.', 500);
    }
    json_ok(['action' => 'delete_category', 'storeRevision' => $rev]);
}

if ($method === 'POST' && $action === 'delete_vendor') {
    require_permission($pdo, $auth, 'addSupplier');
    $body = read_json_body();
    $code = strtoupper(api_str($body['code'] ?? '', 'Supplier code', 64));
    if ($code === '') {
        json_error('Supplier code required.', 400);
    }
    $pdo->beginTransaction();
    try {
        $selV = $pdo->prepare('SELECT balance_due FROM vendors WHERE UPPER(code) = ? LIMIT 1 FOR UPDATE');
        $selV->execute([$code]);
        $due = $selV->fetchColumn();
        if ($due !== false && to_paise($due) > 0) {
            $pdo->rollBack();
            json_error('Cannot delete supplier with outstanding payable balance.', 422);
        }
        $pdo->prepare('DELETE FROM vendors WHERE UPPER(code) = ?')->execute([$code]);
        $rev = bump_store_revision($pdo, [
            ['entityType' => 'vendors', 'entityId' => '*', 'shopId' => '', 'actionType' => 'delete_vendor', 'actor' => (string) ($auth['username'] ?? '')],
        ]);
        $pdo->commit();
    } catch (Throwable $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        error_log('Barakah delete_vendor error: ' . $e->getMessage());
        json_error('Failed to delete supplier.', 500);
    }
    json_ok(['action' => 'delete_vendor', 'storeRevision' => $rev]);
}

if ($method === 'POST' && $action === 'upsert_tax_slab') {
    require_permission($pdo, $auth, 'taxInformation');
    $body = read_json_body();
    $slab = $body['taxSlab'] ?? null;
    if (!is_array($slab) || empty($slab['id']) || empty($slab['name'])) {
        json_error('Invalid GST tax slab payload.', 400);
    }
    try {
        $cgstVal = parse_supported_decimal($slab['cgst'] ?? 0, 'CGST %', 2, 100.0, true);
        $sgstVal = parse_supported_decimal($slab['sgst'] ?? 0, 'SGST %', 2, 100.0, true);
        $cessVal = parse_supported_decimal($slab['cess'] ?? 0, 'Cess %', 2, 100.0, true);
    } catch (InvalidArgumentException $e) {
        json_error($e->getMessage(), 422);
    }
    $totalPct = round($cgstVal + $sgstVal + $cessVal, 4);
    $rawCls = isset($slab['taxClassification']) ? trim((string) $slab['taxClassification']) : '';
    $resolvedCls = normalize_explicit_tax_classification_php($rawCls, $totalPct);
    if ($resolvedCls === null) {
        json_error(
            $totalPct > 0.0001
                ? 'Non-zero tax slabs must have taxClassification TAXABLE.'
                : 'Zero-rate tax slabs require explicit taxClassification (EXEMPT, NIL_RATED, ZERO_RATED, or NON_GST).',
            422
        );
    }
    $pdo->beginTransaction();
    try {
        $pdo->prepare(
            'INSERT INTO tax_slabs (id, name, cgst, sgst, cess, tax_classification)
             VALUES (?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE name = VALUES(name), cgst = VALUES(cgst), sgst = VALUES(sgst), cess = VALUES(cess), tax_classification = VALUES(tax_classification)'
        )->execute([
            (string) $slab['id'],
            (string) $slab['name'],
            $cgstVal,
            $sgstVal,
            $cessVal,
            $resolvedCls,
        ]);
        $rev = bump_store_revision($pdo, [
            ['entityType' => 'taxSlabs', 'entityId' => (string) $slab['id'], 'shopId' => '', 'actionType' => 'upsert_tax_slab', 'actor' => (string) ($auth['username'] ?? '')],
        ]);
        $pdo->commit();
    } catch (Throwable $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        error_log('Barakah upsert_tax_slab error: ' . $e->getMessage());
        json_error('Failed to save tax slab.', 500);
    }
    json_ok(['action' => 'upsert_tax_slab', 'taxClassification' => $resolvedCls, 'storeRevision' => $rev]);
}

if ($method === 'POST' && $action === 'delete_tax_slab') {
    require_permission($pdo, $auth, 'taxInformation');
    $body = read_json_body();
    $id = trim((string) ($body['id'] ?? ''));
    if ($id === '') {
        json_error('Tax slab id required.', 400);
    }
    $pdo->beginTransaction();
    try {
        $pdo->prepare('DELETE FROM tax_slabs WHERE id = ?')->execute([$id]);
        $rev = bump_store_revision($pdo, [
            ['entityType' => 'taxSlabs', 'entityId' => $id, 'shopId' => '', 'actionType' => 'delete_tax_slab', 'actor' => (string) ($auth['username'] ?? '')],
        ]);
        $pdo->commit();
    } catch (Throwable $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        error_log('Barakah delete_tax_slab error: ' . $e->getMessage());
        json_error('Failed to delete tax slab.', 500);
    }
    json_ok(['action' => 'delete_tax_slab', 'storeRevision' => $rev]);
}

if ($method === 'POST' && $action === 'save_accounting_masters') {
    require_permission($pdo, $auth, 'voucherInformation', 'addLedger', 'stockConvertor');
    $body = read_json_body();
    $isAdm = ($auth['level'] ?? '') === 'Administrator';
    $perms = $isAdm ? default_permission_map(true) : get_user_permissions($pdo, (string) ($auth['username'] ?? ''), (string) ($auth['level'] ?? 'User'));
    $branchShopId = (string) ($auth['shopId'] ?? '');
    $pdo->beginTransaction();
    try {
        $pdo->prepare('SELECT setting_value FROM app_settings WHERE setting_key = ? LIMIT 1 FOR UPDATE')->execute(['erp_state']);
        $erpState = load_app_setting_json($pdo, 'erp_state');
        if (!is_array($erpState)) {
            $erpState = [];
        }
        if ($isAdm) {
            if (isset($body['ledgerGroups']) && is_array($body['ledgerGroups'])) {
                $erpState['ledgerGroups'] = $body['ledgerGroups'];
            }
            if (isset($body['ledgers']) && is_array($body['ledgers'])) {
                $erpState['ledgers'] = $body['ledgers'];
            }
            if (isset($body['vouchers']) && is_array($body['vouchers'])) {
                $erpState['vouchers'] = $body['vouchers'];
            }
            if (isset($body['stockConversions']) && is_array($body['stockConversions'])) {
                $erpState['stockConversions'] = $body['stockConversions'];
            }
        } else {
            if (!empty($perms['voucherInformation']) && isset($body['vouchers']) && is_array($body['vouchers'])) {
                $existingV = is_array($erpState['vouchers'] ?? null) ? $erpState['vouchers'] : [];
                $preservedV = array_values(array_filter(
                    $existingV,
                    static fn($v) => is_array($v) && (string) ($v['shopId'] ?? '') !== $branchShopId
                ));
                $ownV = [];
                foreach ($body['vouchers'] as $v) {
                    if (!is_array($v)) continue;
                    $vShop = trim((string) ($v['shopId'] ?? ''));
                    if ($vShop === '' || $vShop === $branchShopId) {
                        $v['shopId'] = $branchShopId;
                        $ownV[] = $v;
                    }
                }
                $erpState['vouchers'] = array_merge($ownV, $preservedV);
            }
            if (!empty($perms['stockConvertor']) && isset($body['stockConversions']) && is_array($body['stockConversions'])) {
                $existingC = is_array($erpState['stockConversions'] ?? null) ? $erpState['stockConversions'] : [];
                $preservedC = array_values(array_filter(
                    $existingC,
                    static fn($c) => is_array($c) && (string) ($c['shopId'] ?? '') !== $branchShopId
                ));
                $ownC = [];
                foreach ($body['stockConversions'] as $c) {
                    if (!is_array($c)) continue;
                    $cShop = trim((string) ($c['shopId'] ?? ''));
                    if ($cShop === '' || $cShop === $branchShopId) {
                        $c['shopId'] = $branchShopId;
                        $ownC[] = $c;
                    }
                }
                $erpState['stockConversions'] = array_slice(array_merge($ownC, $preservedC), 0, 200);
            }
        }
        save_app_setting_json($pdo, 'erp_state', $erpState);
        $rev = bump_store_revision($pdo);
        $pdo->commit();
    } catch (Throwable $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        error_log('Barakah save_accounting_masters error: ' . $e->getMessage());
        json_error('Failed to save accounting masters.', 500);
    }
    json_ok(['action' => 'save_accounting_masters', 'storeRevision' => $rev]);
}

if ($method === 'POST' && $action === 'purchase_return') {
    require_permission($pdo, $auth, 'purchaseReturnInformation');
    $body = read_json_body();
    $ret = $body['purchaseReturn'] ?? null;
    if (!is_array($ret) || empty($ret['id']) || empty($ret['returnNo'])) {
        json_error('Invalid purchase return payload.', 400);
    }
    $reqShopId = isset($body['shopId']) ? trim((string) $body['shopId']) : '';
    if (($auth['level'] ?? '') !== 'Administrator' && $reqShopId !== '' && $reqShopId !== (string) ($auth['shopId'] ?? '')) {
        json_error('Forbidden: cannot process purchase return for another branch or HQ.', 403);
    }
    $shopId = ($auth['level'] ?? '') === 'Administrator'
        ? $reqShopId
        : (string) ($auth['shopId'] ?? '');
    $vendorCode = strtoupper(api_str($body['vendorCode'] ?? '', 'Vendor code', 64));
    $vendorId = api_str($ret['vendorId'] ?? '', 'Vendor ID', 64);
    $items = is_array($body['items'] ?? null) ? $body['items'] : [];

    ensure_all_runtime_tables($pdo);
    $opStoreKey = resolve_authenticated_store_scope($auth);
    $operationId = extract_operation_id($body);
    $fpBody = $body;
    unset($fpBody['operationId'], $fpBody['opId']);
    $fingerprint = $operationId !== '' ? compute_request_fingerprint('purchase_return', $fpBody) : '';
    $opMutex = $operationId !== '' ? acquire_operation_mutex($pdo, "delta:{$opStoreKey}:{$operationId}") : '';

    $pdo->beginTransaction();
    try {
        if ($operationId !== '') {
            $replayed = check_sync_operation_receipt($pdo, $opStoreKey, $operationId, 'purchase_return', $fingerprint);
            if ($replayed !== null) {
                $curRev = get_store_revision($pdo);
                $pdo->commit();
                release_operation_mutex($pdo, $opMutex);
                $replayRes = is_array($replayed['result'] ?? null) ? $replayed['result'] : ['action' => 'purchase_return'];
                $replayRes['idempotent'] = true;
                $replayRes['storeRevision'] = (int) ($replayRes['storeRevision'] ?? $curRev);
                json_ok($replayRes);
            }
        }
        $retId = api_str($ret['id'], 'Purchase return ID', 64);
        $retAmt = parse_supported_decimal($ret['amount'] ?? 0, 'Return amount', 2, 9999999999.99, true);
        $retQtyHeader = from_milli(parse_supported_stock_milli($ret['qty'] ?? 0, 'Return header quantity', true));

        $selExistingPr = $pdo->prepare('SELECT id FROM purchase_returns WHERE id = ? LIMIT 1 FOR UPDATE');
        $selExistingPr->execute([$retId]);
        if ($selExistingPr->fetchColumn()) {
            $curRev = get_store_revision($pdo);
            $pdo->commit();
            release_operation_mutex($pdo, $opMutex);
            json_ok(['action' => 'purchase_return', 'duplicate' => true, 'storeRevision' => $curRev]);
        }

        $updProd = $pdo->prepare('UPDATE products SET central_stock = ?, current_stock = ?, shop_stocks_json = ? WHERE id = ?');
        foreach ($items as $it) {
            if (!is_array($it) || empty($it['productId'])) continue;
            $pid = api_str($it['productId'], 'Product ID', 64);
            $rMilli = parse_supported_stock_milli($it['qty'] ?? 0, 'Purchase return item quantity', false);
            $rQty = from_milli($rMilli);

            $selP = $pdo->prepare('SELECT central_stock, shop_stocks_json FROM products WHERE id = ? FOR UPDATE');
            $selP->execute([$pid]);
            $pRow = $selP->fetch();
            if (!$pRow) {
                throw new InvalidArgumentException("Product '{$pid}' not found for purchase return.");
            }
            $central = (float) $pRow['central_stock'];
            $shops = json_decode((string) ($pRow['shop_stocks_json'] ?? '{}'), true);
            if (!is_array($shops)) $shops = [];
            if ($shopId !== '' && strtolower($shopId) !== 'central') {
                $curMilli = to_milli((float) ($shops[$shopId] ?? 0));
                if ($rMilli > $curMilli) {
                    throw new InvalidArgumentException(sprintf('Return quantity (%.3f) exceeds available stock at %s (%.3f).', $rQty, $shopId, from_milli($curMilli)));
                }
                $shops[$shopId] = from_milli($curMilli - $rMilli);
                sync_relational_shop_balance($pdo, $shopId, $pid, (float) $shops[$shopId]);
                $fromLoc = $shopId;
            } else {
                $curCentralMilli = to_milli($central);
                if ($rMilli > $curCentralMilli) {
                    throw new InvalidArgumentException(sprintf('Return quantity (%.3f) exceeds available HQ stock (%.3f).', $rQty, from_milli($curCentralMilli)));
                }
                $central = from_milli($curCentralMilli - $rMilli);
                $fromLoc = 'HQ';
            }
            $allShop = sum_shop_stocks($shops);
            $updProd->execute([
                $central,
                $allShop,
                json_encode(!empty($shops) ? $shops : new stdClass(), JSON_UNESCAPED_UNICODE),
                $pid,
            ]);
            record_stock_movement(
                $pdo,
                'PURCHASE_RETURN',
                $pid,
                $fromLoc,
                'SUPPLIER:' . ($vendorId ?: $vendorCode),
                $rQty,
                $retId,
                (string) $auth['username'],
                'Purchase Return #' . api_str($ret['returnNo'], 'Return no', 64)
            );
        }

        if ($vendorId !== '' || $vendorCode !== '') {
            if ($vendorId !== '') {
                $selV = $pdo->prepare('SELECT id, balance_due FROM vendors WHERE id = ? FOR UPDATE');
                $selV->execute([$vendorId]);
            } else {
                $selV = $pdo->prepare('SELECT id, balance_due FROM vendors WHERE UPPER(code) = ? FOR UPDATE');
                $selV->execute([$vendorCode]);
            }
            $vRow = $selV->fetch();
            if ($vRow) {
                $nextDue = max(0.0, round((float) $vRow['balance_due'] - $retAmt, 2));
                $pdo->prepare('UPDATE vendors SET balance_due = ? WHERE id = ?')->execute([$nextDue, $vRow['id']]);
            }
        }

        $pdo->prepare(
            'INSERT INTO purchase_returns (id, return_no, original_invoice_no, date, vendor_id, vendor_name, product_id, product_name, qty, amount, reason)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE amount = VALUES(amount), qty = VALUES(qty)'
        )->execute([
            $retId,
            api_str($ret['returnNo'], 'Return no', 64),
            api_str($ret['originalInvoiceNo'] ?? '', 'Original invoice no', 64),
            api_str($ret['date'] ?? date('Y-m-d'), 'Date', 32, date('Y-m-d')),
            $vendorId !== '' ? $vendorId : $vendorCode,
            api_str($ret['vendorName'] ?? '', 'Vendor name', 160),
            api_str($ret['productId'] ?? '', 'Product ID', 64),
            api_str($ret['productName'] ?? '', 'Product name', 180),
            $retQtyHeader,
            $retAmt,
            api_str($ret['reason'] ?? 'Purchase Return', 'Reason', 255, 'Purchase Return'),
        ]);
        $prScope = $shopId !== '' && strtolower($shopId) !== 'central' ? $shopId : '__hq__';
        $rev = bump_store_revision($pdo, [
            ['entityType' => 'purchaseReturns', 'entityId' => $retId, 'shopId' => $prScope, 'actionType' => 'purchase_return', 'actor' => (string) ($auth['username'] ?? '')],
            ['entityType' => 'products', 'entityId' => '*', 'shopId' => $prScope, 'actionType' => 'purchase_return', 'actor' => (string) ($auth['username'] ?? '')],
            ['entityType' => 'vendors', 'entityId' => $vendorId !== '' ? $vendorId : '*', 'shopId' => '', 'actionType' => 'purchase_return', 'actor' => (string) ($auth['username'] ?? '')],
        ]);
        $resPayload = ['action' => 'purchase_return', 'shopId' => $shopId !== '' ? $shopId : 'Central', 'storeRevision' => $rev];
        if ($operationId !== '') {
            record_sync_operation_receipt($pdo, $opStoreKey, $operationId, 'purchase_return', $fingerprint, $retId, $resPayload);
        }
        $pdo->commit();
    } catch (DomainException $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        release_operation_mutex($pdo, $opMutex);
        json_error($e->getMessage(), 409);
    } catch (InvalidArgumentException $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        release_operation_mutex($pdo, $opMutex);
        json_error($e->getMessage(), 422);
    } catch (Throwable $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        release_operation_mutex($pdo, $opMutex);
        error_log('Barakah purchase return error: ' . $e->getMessage());
        json_error('Failed to process purchase return.', 500);
    }
    release_operation_mutex($pdo, $opMutex);
    json_ok(['action' => 'purchase_return', 'storeRevision' => $rev]);
}

if ($method === 'POST' && $action === 'convert_stock') {
    require_permission($pdo, $auth, 'stockConvertor');
    $body = read_json_body();
    $conv = $body['conversion'] ?? null;
    if (!is_array($conv) || empty($conv['fromProductId']) || empty($conv['toProductId'])) {
        json_error('Invalid stock conversion payload.', 400);
    }
    $reqShopId = trim((string) ($body['shopId'] ?? ($conv['shopId'] ?? '')));
    if (($auth['level'] ?? '') !== 'Administrator' && $reqShopId !== '' && $reqShopId !== (string) ($auth['shopId'] ?? '')) {
        json_error('Forbidden: cannot convert stock for another branch or HQ.', 403);
    }
    $shopId = ($auth['level'] ?? '') === 'Administrator'
        ? $reqShopId
        : (string) ($auth['shopId'] ?? '');
    $fromPid = api_str($conv['fromProductId'], 'Source product ID', 64);
    $toPid = api_str($conv['toProductId'], 'Target product ID', 64);
    try {
        $fromMilli = parse_supported_stock_milli($conv['fromQty'] ?? 0, 'Source conversion quantity', false);
        $toMilli = parse_supported_stock_milli($conv['toQty'] ?? 0, 'Target conversion quantity', false);
        $fromQty = from_milli($fromMilli);
        $toQty = from_milli($toMilli);
    } catch (InvalidArgumentException $e) {
        json_error($e->getMessage(), 422);
    }

    ensure_all_runtime_tables($pdo);
    $opStoreKey = resolve_authenticated_store_scope($auth);
    $operationId = extract_operation_id($body);
    $fpBody = $body;
    unset($fpBody['operationId'], $fpBody['opId']);
    $fingerprint = $operationId !== '' ? compute_request_fingerprint('convert_stock', $fpBody) : '';
    $opMutex = $operationId !== '' ? acquire_operation_mutex($pdo, "delta:{$opStoreKey}:{$operationId}") : '';

    $pdo->beginTransaction();
    try {
        if ($operationId !== '') {
            $replayed = check_sync_operation_receipt($pdo, $opStoreKey, $operationId, 'convert_stock', $fingerprint);
            if ($replayed !== null) {
                $curRev = get_store_revision($pdo);
                $pdo->commit();
                release_operation_mutex($pdo, $opMutex);
                $replayRes = is_array($replayed['result'] ?? null) ? $replayed['result'] : ['action' => 'convert_stock'];
                $replayRes['idempotent'] = true;
                $replayRes['storeRevision'] = (int) ($replayRes['storeRevision'] ?? $curRev);
                json_ok($replayRes);
            }
        }
        $erpState = load_erp_state_for_update($pdo);
        $baseUnitsConv = is_array($erpState['baseUnits'] ?? null) ? $erpState['baseUnits'] : [];
        $existingConvs = is_array($erpState['stockConversions'] ?? null) ? $erpState['stockConversions'] : [];
        $convId = api_str($conv['id'] ?? '', 'Conversion ID', 64);
        if ($convId !== '' && array_filter($existingConvs, static fn($c) => is_array($c) && (string) ($c['id'] ?? '') === $convId)) {
            $curRev = get_store_revision($pdo);
            $pdo->commit();
            release_operation_mutex($pdo, $opMutex);
            json_ok(['action' => 'convert_stock', 'duplicate' => true, 'storeRevision' => $curRev]);
        }

        $selP = $pdo->prepare('SELECT id, name, unit, extra_rates_json, central_stock, shop_stocks_json FROM products WHERE id = ? FOR UPDATE');
        $updP = $pdo->prepare('UPDATE products SET central_stock = ?, current_stock = ?, shop_stocks_json = ? WHERE id = ?');

        $pidsToLock = [$fromPid, $toPid];
        sort($pidsToLock, SORT_STRING);
        $prodMap = [];
        foreach (array_unique($pidsToLock) as $lpid) {
            $selP->execute([$lpid]);
            $prodMap[$lpid] = $selP->fetch();
        }
        $fromRow = $prodMap[$fromPid] ?? null;
        $toRow = $prodMap[$toPid] ?? null;
        if (!$fromRow || !$toRow) {
            if ($pdo->inTransaction()) $pdo->rollBack();
            release_operation_mutex($pdo, $opMutex);
            json_error('Source or target product not found.', 404);
        }

        foreach ([[$fromRow, $fromMilli, 'Source'], [$toRow, $toMilli, 'Target']] as [$pRowChk, $qMilliChk, $lbl]) {
            $metaChk = decode_product_meta($pRowChk['extra_rates_json'] ?? null);
            $bu = (string) ($pRowChk['unit'] ?? 'Nos');
            $buId = !empty($metaChk['baseUnitId']) ? (string) $metaChk['baseUnitId'] : null;
            $uInfo = resolve_uom_semantic_php($bu, $baseUnitsConv, $buId, $bu);
            if (($uInfo['semanticType'] ?? 'count') === 'count' && ($qMilliChk % 1000) !== 0) {
                throw new InvalidArgumentException("{$lbl} conversion quantity must be a whole number for count unit {$bu}.");
            }
        }

        $applyAdjust = static function (array $row, string $pid, float $delta) use ($pdo, $updP, $shopId): string {
            $central = (float) $row['central_stock'];
            $shops = json_decode((string) ($row['shop_stocks_json'] ?? '{}'), true);
            if (!is_array($shops)) $shops = [];
            $deltaMilli = to_milli($delta);
            if ($shopId !== '' && strtolower($shopId) !== 'central') {
                $curMilli = to_milli((float) ($shops[$shopId] ?? 0));
                if ($deltaMilli < 0 && abs($deltaMilli) > $curMilli) {
                    throw new InvalidArgumentException(sprintf('Insufficient source stock at %s: requested %.3f, available %.3f.', $shopId, from_milli(abs($deltaMilli)), from_milli($curMilli)));
                }
                $nextMilli = $curMilli + $deltaMilli;
                if ($nextMilli > MAX_SCHEMA_STOCK_MILLI) {
                    throw new InvalidArgumentException('Converted stock exceeds supported limit.');
                }
                $shops[$shopId] = from_milli($nextMilli);
                sync_relational_shop_balance($pdo, $shopId, $pid, (float) $shops[$shopId]);
                $loc = $shopId;
            } else {
                $curCentralMilli = to_milli($central);
                if ($deltaMilli < 0 && abs($deltaMilli) > $curCentralMilli) {
                    throw new InvalidArgumentException(sprintf('Insufficient source HQ stock: requested %.3f, available %.3f.', from_milli(abs($deltaMilli)), from_milli($curCentralMilli)));
                }
                $nextCentralMilli = $curCentralMilli + $deltaMilli;
                if ($nextCentralMilli > MAX_SCHEMA_STOCK_MILLI) {
                    throw new InvalidArgumentException('Converted stock exceeds supported limit.');
                }
                $central = from_milli($nextCentralMilli);
                $loc = 'HQ';
            }
            $updP->execute([
                $central,
                sum_shop_stocks($shops),
                json_encode(!empty($shops) ? $shops : new stdClass(), JSON_UNESCAPED_UNICODE),
                $pid,
            ]);
            return $loc;
        };

        $fromLoc = $applyAdjust($fromRow, $fromPid, -$fromQty);
        $toLoc = $applyAdjust($toRow, $toPid, $toQty);

        record_stock_movement(
            $pdo,
            'CONVERSION',
            $fromPid,
            $fromLoc,
            $toLoc,
            $fromQty,
            (string) ($conv['code'] ?? ''),
            (string) $auth['username'],
            'Converted to ' . $toPid
        );
        record_stock_movement(
            $pdo,
            'CONVERSION',
            $toPid,
            $fromLoc,
            $toLoc,
            $toQty,
            (string) ($conv['code'] ?? ''),
            (string) $auth['username'],
            'Converted from ' . $fromPid
        );

        $convToSave = $conv;
        if ($shopId !== '' && strtolower($shopId) !== 'central') {
            $convToSave['shopId'] = $shopId;
        }
        $list = is_array($erpState['stockConversions'] ?? null) ? $erpState['stockConversions'] : [];
        array_unshift($list, $convToSave);
        $erpState['stockConversions'] = array_slice($list, 0, 200);
        save_app_setting_json($pdo, 'erp_state', $erpState);
        $convScope = $shopId !== '' && strtolower($shopId) !== 'central' ? $shopId : '__hq__';
        $rev = bump_store_revision($pdo, [
            ['entityType' => 'products', 'entityId' => $fromPid, 'shopId' => $convScope, 'actionType' => 'convert_stock', 'actor' => (string) ($auth['username'] ?? '')],
            ['entityType' => 'products', 'entityId' => $toPid, 'shopId' => $convScope, 'actionType' => 'convert_stock', 'actor' => (string) ($auth['username'] ?? '')],
            ['entityType' => 'shopStockBalances', 'entityId' => "{$convScope}:{$fromPid}", 'shopId' => $convScope, 'actionType' => 'convert_stock', 'actor' => (string) ($auth['username'] ?? '')],
            ['entityType' => 'shopStockBalances', 'entityId' => "{$convScope}:{$toPid}", 'shopId' => $convScope, 'actionType' => 'convert_stock', 'actor' => (string) ($auth['username'] ?? '')],
        ]);
        $resPayload = ['action' => 'convert_stock', 'shopId' => $shopId !== '' ? $shopId : 'Central', 'storeRevision' => $rev];
        if ($operationId !== '') {
            record_sync_operation_receipt($pdo, $opStoreKey, $operationId, 'convert_stock', $fingerprint, $convId ?: $fromPid, $resPayload);
        }
        $pdo->commit();
    } catch (DomainException $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        release_operation_mutex($pdo, $opMutex);
        json_error($e->getMessage(), 409);
    } catch (InvalidArgumentException $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        release_operation_mutex($pdo, $opMutex);
        json_error($e->getMessage(), 422);
    } catch (Throwable $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        release_operation_mutex($pdo, $opMutex);
        error_log('Barakah convert stock error: ' . $e->getMessage());
        json_error('Failed to convert stock.', 500);
    }
    release_operation_mutex($pdo, $opMutex);
    json_ok(['action' => 'convert_stock', 'storeRevision' => $rev]);
}

if ($method === 'POST' && $action === 'approve_bill_edit') {
    if ($auth['level'] !== 'Administrator') {
        json_error('Administrator permission required', 403);
    }
    $body = read_json_body();
    $billId = trim((string) ($body['billId'] ?? ''));
    $approvedEditCount = max(1, (int) ($body['approvedEditCount'] ?? 1));
    if ($billId === '') {
        json_error('Bill ID is required.', 400);
    }
    ensure_bill_metadata_table($pdo);
    $idempotent = false;
    $approvedBy = (string) $auth['username'];
    $serverApprovedAt = gmdate('c');
    $rev = 0;
    $pdo->beginTransaction();
    try {
        $selBill = $pdo->prepare('SELECT id FROM bills WHERE id = ? LIMIT 1 FOR UPDATE');
        $selBill->execute([$billId]);
        if (!$selBill->fetchColumn()) {
            $pdo->rollBack();
            json_error('Bill not found.', 404);
        }
        $selMeta = $pdo->prepare('SELECT meta_json FROM bill_metadata WHERE bill_id = ? LIMIT 1 FOR UPDATE');
        $selMeta->execute([$billId]);
        $rawMeta = $selMeta->fetchColumn();
        $meta = is_string($rawMeta) ? (json_decode($rawMeta, true) ?: []) : [];
        if (empty($meta['isEdited'])) {
            $pdo->rollBack();
            json_error('Bill has no recorded edits to approve.', 422);
        }
        $currentEditCount = max(1, (int) ($meta['editCount'] ?? 1));
        if ($approvedEditCount !== $currentEditCount) {
            $pdo->rollBack();
            json_error("Order has edit revision v{$currentEditCount} (submitted v{$approvedEditCount}); refresh before approving.", 409);
        }
        if ((int) ($meta['approvedEditCount'] ?? 0) === $currentEditCount) {
            // Duplicate approval preserves original actor and timestamp
            $idempotent = true;
            $approvedBy = (string) ($meta['editApprovedBy'] ?? $approvedBy);
            $serverApprovedAt = (string) ($meta['editApprovedAt'] ?? $serverApprovedAt);
            $rev = get_store_revision($pdo, false);
        } else {
            $meta['approvedEditCount'] = $currentEditCount;
            $meta['editApprovedAt'] = $serverApprovedAt;
            $meta['editApprovedBy'] = $approvedBy;
            $approvalHistory = is_array($meta['approvalHistory'] ?? null) ? $meta['approvalHistory'] : [];
            $approvalHistory[] = [
                'revision' => $currentEditCount,
                'approvedBy' => $approvedBy,
                'approvedAt' => $serverApprovedAt,
            ];
            $meta['approvalHistory'] = $approvalHistory;
            $pdo->prepare(
                'INSERT INTO bill_metadata (bill_id, meta_json) VALUES (?, ?) ON DUPLICATE KEY UPDATE meta_json = VALUES(meta_json)'
            )->execute([$billId, json_encode($meta, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES)]);
            $rev = bump_store_revision($pdo, [
                ['entityType' => 'bills', 'entityId' => $billId, 'shopId' => '', 'actionType' => 'approve_bill_edit', 'actor' => $approvedBy],
            ]);
        }
        $pdo->commit();
    } catch (Throwable $e) {
        if ($pdo->inTransaction()) {
            $pdo->rollBack();
        }
        error_log('Barakah approve_bill_edit error: ' . $e->getMessage());
        json_error('Failed to approve bill edit.', 500);
    }
    json_ok([
        'action' => 'approve_bill_edit',
        'billId' => $billId,
        'approvedEditCount' => $approvedEditCount,
        'editApprovedBy' => $approvedBy,
        'editApprovedAt' => $serverApprovedAt,
        'idempotent' => $idempotent,
        'storeRevision' => $rev,
    ]);
}

if ($method === 'POST' && $action === 'save_erp_state') {
    if ($auth['level'] !== 'Administrator') {
        json_error('Administrator permission required.', 403);
    }
    $body = read_json_body();
    $erpState = $body['erpState'] ?? null;
    if (!is_array($erpState)) {
        json_error('Invalid ERP state payload.', 400);
    }
    $pdo->beginTransaction();
    try {
        $sel = $pdo->prepare('SELECT setting_value FROM app_settings WHERE setting_key = ? LIMIT 1 FOR UPDATE');
        $sel->execute(['erp_state']);
        $raw = $sel->fetchColumn();
        $existingErpState = is_string($raw) ? (json_decode($raw, true) ?: []) : [];
        if (!is_array($existingErpState)) {
            $existingErpState = [];
        }
        save_app_setting_json($pdo, 'erp_state', array_merge($existingErpState, $erpState));
        $erpEv = [];
        foreach (['schemes', 'baseUnits', 'posFinancialConfig'] as $ek) {
            if (array_key_exists($ek, $erpState)) {
                $erpEv[] = ['entityType' => $ek, 'entityId' => '*', 'shopId' => '', 'actionType' => 'save_erp_state', 'actor' => (string) ($auth['username'] ?? '')];
            }
        }
        $rev = bump_store_revision($pdo, $erpEv);
        $pdo->commit();
    } catch (InvalidArgumentException $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        json_error($e->getMessage(), 422);
    } catch (Throwable $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        error_log('Barakah save_erp_state error: ' . $e->getMessage());
        json_error('Failed to save ERP state.', 500);
    }
    json_ok(['action' => 'save_erp_state', 'storeRevision' => $rev]);
}

if ($method === 'POST' && $action === 'save_company_profile') {
    if ($auth['level'] !== 'Administrator') {
        json_error('Administrator permission required.', 403);
    }
    $body = read_json_body();
    $company = $body['company'] ?? null;
    if (!is_array($company) && !array_key_exists('ownerWhatsapp', $body)) {
        json_error('Invalid company profile payload.', 400);
    }
    $pdo->beginTransaction();
    try {
        if (is_array($company)) {
            $pdo->prepare('SELECT setting_value FROM app_settings WHERE setting_key = ? LIMIT 1 FOR UPDATE')->execute(['company']);
            $existingCompany = load_app_setting_json($pdo, 'company');
            $mergedCompany = is_array($existingCompany) ? array_merge($existingCompany, $company) : $company;
            save_app_setting_json($pdo, 'company', $mergedCompany);
        }
        if (array_key_exists('ownerWhatsapp', $body)) {
            $pdo->prepare(
                'INSERT INTO app_settings (setting_key, setting_value) VALUES (?, ?)
                 ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)'
            )->execute(['ownerWhatsapp', trim((string) ($body['ownerWhatsapp'] ?? ''))]);
        }
        $rev = bump_store_revision($pdo);
        $pdo->commit();
    } catch (Throwable $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        error_log('Barakah save_company_profile error: ' . $e->getMessage());
        json_error('Failed to save company profile.', 500);
    }
    json_ok(['action' => 'save_company_profile', 'storeRevision' => $rev]);
}

if ($method === 'POST' && $action === 'upsert_shop') {
    if ($auth['level'] !== 'Administrator') {
        json_error('Administrator permission required.', 403);
    }
    $body = read_json_body();
    $s = $body['shop'] ?? null;
    if (!is_array($s) || empty($s['id']) || empty($s['code']) || empty($s['name'])) {
        json_error('Invalid shop payload.', 400);
    }
    $pdo->beginTransaction();
    try {
        $pdo->prepare(
            'INSERT INTO shops (id, code, name, location, phone, gstin, cashier_username, status, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE
                code = VALUES(code), name = VALUES(name), location = VALUES(location),
                phone = VALUES(phone), gstin = VALUES(gstin), cashier_username = VALUES(cashier_username),
                status = VALUES(status)'
        )->execute([
            (string) $s['id'],
            (string) $s['code'],
            (string) $s['name'],
            (string) ($s['location'] ?? ''),
            (string) ($s['phone'] ?? ''),
            (string) ($s['gstin'] ?? ''),
            (string) ($s['cashierUsername'] ?? ''),
            (string) ($s['status'] ?? 'Active'),
            (string) ($s['createdAt'] ?? date('Y-m-d')),
        ]);
        if (!empty($s['biometricDriver']) || !empty($s['biometricDeviceUrl'])) {
            $pdo->prepare('SELECT setting_value FROM app_settings WHERE setting_key = ? LIMIT 1 FOR UPDATE')->execute(['shop_biometrics']);
            $bioMap = load_app_setting_json($pdo, 'shop_biometrics');
            $bioMap[(string) $s['id']] = array_filter([
                'biometricDriver' => $s['biometricDriver'] ?? null,
                'biometricDeviceUrl' => $s['biometricDeviceUrl'] ?? null,
            ]);
            save_app_setting_json($pdo, 'shop_biometrics', $bioMap);
        }
        $rev = bump_store_revision($pdo, [
            ['entityType' => 'shops', 'entityId' => (string) $s['id'], 'shopId' => '', 'actionType' => 'upsert_shop', 'actor' => (string) ($auth['username'] ?? '')],
        ]);
        $pdo->commit();
    } catch (Throwable $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        error_log('Barakah upsert_shop error: ' . $e->getMessage());
        json_error('Failed to save shop.', 500);
    }
    json_ok(['action' => 'upsert_shop', 'storeRevision' => $rev]);
}

if ($method === 'GET' && $action === 'operation_receipt') {
    $opId = trim((string) ($_GET['operationId'] ?? ''));
    if ($opId === '') {
        json_error('operationId is required.', 400);
    }
    ensure_sync_operation_receipts_table($pdo);
    $opStoreScope = resolve_authenticated_store_scope($auth);
    $stmt = $pdo->prepare(
        'SELECT store_id, operation_id, operation_type, entity_id, result_json, committed_at
         FROM sync_operation_receipts
         WHERE operation_id = ?'
    );
    $stmt->execute([$opId]);
    $allRows = $stmt->fetchAll();
    if (!$allRows) {
        json_ok(['found' => false, 'operationId' => $opId]);
    }
    $matchedRow = null;
    $reqReceiptShop = trim((string) ($_GET['shopId'] ?? ''));
    if (($auth['level'] ?? '') === 'Administrator') {
        $preferredStore = $reqReceiptShop !== '' ? $reqReceiptShop : $opStoreScope;
        foreach ($allRows as $candidate) {
            if ((string) ($candidate['store_id'] ?? '') === $preferredStore) {
                $matchedRow = $candidate;
                break;
            }
        }
        if ($matchedRow === null && $reqReceiptShop === '') {
            $matchedRow = $allRows[0];
        }
    } else {
        foreach ($allRows as $candidate) {
            if ((string) ($candidate['store_id'] ?? '') === $opStoreScope) {
                $matchedRow = $candidate;
                break;
            }
        }
    }
    if ($matchedRow === null) {
        // Cross-scope receipt exists for a different branch/authority -> deny explicitly with 403
        json_error('Forbidden: operation receipt belongs to a different store or authorization scope.', 403);
    }
    $decoded = is_string($matchedRow['result_json'] ?? null) ? json_decode($matchedRow['result_json'], true) : [];
    $decodedArr = is_array($decoded) ? $decoded : [];
    authorize_operation_receipt_access($pdo, $auth, (string) $matchedRow['operation_type'], $decodedArr, (string) $matchedRow['store_id']);
    $canViewCosts = can_view_financial_costs_for_auth($pdo, $auth);
    json_ok([
        'found' => true,
        'operationId' => (string) $matchedRow['operation_id'],
        'operationType' => (string) $matchedRow['operation_type'],
        'entityId' => (string) $matchedRow['entity_id'],
        'committedAt' => (string) $matchedRow['committed_at'],
        'result' => redact_financial_costs_recursive($decodedArr, $canViewCosts),
    ]);
}

if ($method === 'POST' && $action === 'create_purchase_order') {
    require_permission($pdo, $auth, 'purchaseInformation');
    $body = read_json_body();
    $po = $body['purchaseOrder'] ?? null;
    if (!is_array($po) || empty($po['id']) || empty($po['vendorId']) || empty($po['productId'])) {
        json_error('Invalid purchase order payload.', 400);
    }
    $poId = trim((string) $po['id']);
    $vendorId = trim((string) $po['vendorId']);
    $productId = trim((string) $po['productId']);
    $opStoreScope = resolve_authenticated_store_scope($auth);
    $opId = extract_operation_id($body);
    $opFingerprint = $opId !== '' ? compute_request_fingerprint('create_purchase_order', $body) : '';

    ensure_relational_stock_tables($pdo);
    ensure_sync_operation_receipts_table($pdo);
    $opMutex = $opId !== '' ? acquire_operation_mutex($pdo, "{$opStoreScope}::{$opId}") : '';
    try {
        $pdo->beginTransaction();
        if ($opId !== '') {
            $existingReceipt = check_sync_operation_receipt($pdo, $opStoreScope, $opId, 'create_purchase_order', $opFingerprint);
            if ($existingReceipt !== null) {
                $pdo->commit();
                release_operation_mutex($pdo, $opMutex);
                $opMutex = '';
                $safeRes = redact_financial_costs_recursive(
                    is_array($existingReceipt['result'] ?? null) ? $existingReceipt['result'] : [],
                    can_view_financial_costs_for_auth($pdo, $auth)
                );
                json_ok(array_merge(['action' => 'create_purchase_order', 'idempotent' => true, 'operationId' => $opId, 'receipt' => $existingReceipt], $safeRes));
            }
        }
        $orderedQty = from_milli(parse_supported_stock_milli($po['orderedQty'] ?? 0, 'Ordered quantity', false));
        $unitCost = round(parse_supported_decimal($po['unitCost'] ?? 0, 'Unit cost', 4, 9999999999.99, false), 4);
        $taxRatePct = round(parse_supported_decimal($po['taxRatePct'] ?? 0, 'Tax rate %', 2, 100.0, true), 2);
        $rawTargetLoc = trim((string) ($po['targetLocation'] ?? ''));
        if (($auth['level'] ?? '') !== 'Administrator') {
            $userShop = (string) ($auth['shopId'] ?? '');
            if ($rawTargetLoc !== '' && (strcasecmp($rawTargetLoc, 'Central') === 0 || strcasecmp($rawTargetLoc, 'HQ') === 0 || $rawTargetLoc !== $userShop)) {
                throw new ForbiddenException('Forbidden: non-administrator users can only create purchase orders for their own assigned branch.');
            }
            $targetLocation = $userShop;
        } else {
            $targetLocation = ($rawTargetLoc === '' || strcasecmp($rawTargetLoc, 'HQ') === 0) ? 'Central' : $rawTargetLoc;
        }

        $stmtV = $pdo->prepare('SELECT id, name FROM vendors WHERE id = ? LIMIT 1 FOR UPDATE');
        $stmtV->execute([$vendorId]);
        $vendorRow = $stmtV->fetch();
        if (!$vendorRow) {
            throw new InvalidArgumentException('Supplier not found.');
        }

        $stmtP = $pdo->prepare('SELECT id, name, unit FROM products WHERE id = ? LIMIT 1 FOR UPDATE');
        $stmtP->execute([$productId]);
        $prodRow = $stmtP->fetch();
        if (!$prodRow) {
            throw new InvalidArgumentException('Product not found.');
        }

        $selErp = $pdo->prepare('SELECT setting_value FROM app_settings WHERE setting_key = ? LIMIT 1 FOR UPDATE');
        $selErp->execute(['erp_state']);
        $rawErp = $selErp->fetchColumn();
        $erpState = is_string($rawErp) ? (json_decode($rawErp, true) ?: []) : [];
        if (!is_array($erpState)) {
            $erpState = [];
        }
        $orders = is_array($erpState['purchaseOrders'] ?? null) ? $erpState['purchaseOrders'] : [];
        foreach ($orders as $existingPo) {
            if (is_array($existingPo) && (string) ($existingPo['id'] ?? '') === $poId) {
                $rev = get_store_revision($pdo, false);
                $receiptResult = ['purchaseOrder' => $existingPo, 'id' => $poId, 'storeRevision' => $rev];
                if ($opId !== '') {
                    record_sync_operation_receipt($pdo, $opStoreScope, $opId, 'create_purchase_order', $opFingerprint, $poId, $receiptResult);
                }
                $pdo->commit();
                release_operation_mutex($pdo, $opMutex);
                $opMutex = '';
                $safeRes = redact_financial_costs_recursive($receiptResult, can_view_financial_costs_for_auth($pdo, $auth));
                json_ok(array_merge(['action' => 'create_purchase_order', 'idempotent' => true, 'operationId' => $opId ?: null], $safeRes));
            }
        }

        $totalAmount = round($orderedQty * $unitCost * (1.0 + $taxRatePct / 100.0), 2);
        $poNumber = trim((string) ($po['poNumber'] ?? ''));
        if ($poNumber === '') {
            $poNumber = 'PO-' . date('Y') . '-' . str_pad((string) (count($orders) + 1), 3, '0', STR_PAD_LEFT);
        }
        $createdPo = [
            'id' => $poId,
            'poNumber' => $poNumber,
            'date' => trim((string) ($po['date'] ?? date('Y-m-d'))) ?: date('Y-m-d'),
            'expectedDate' => (string) ($po['expectedDate'] ?? date('Y-m-d', strtotime('+3 days'))),
            'vendorId' => $vendorId,
            'vendorName' => (string) $vendorRow['name'],
            'productId' => $productId,
            'productName' => (string) $prodRow['name'],
            'orderedQty' => $orderedQty,
            'receivedQty' => 0,
            'unit' => (string) $prodRow['unit'],
            'unitCost' => $unitCost,
            'taxRatePct' => $taxRatePct,
            'totalAmount' => $totalAmount,
            'targetLocation' => $targetLocation,
            'costCenterCode' => (string) ($po['costCenterCode'] ?? ($targetLocation === 'Central' ? 'CC-HQ-MM' : 'CC-SHOP')),
            'status' => 'Ordered',
        ];
        if (!empty($po['note'])) {
            $createdPo['note'] = trim((string) $po['note']);
        }

        array_unshift($orders, $createdPo);
        $erpState['purchaseOrders'] = $orders;
        save_app_setting_json($pdo, 'erp_state', $erpState);
        record_admin_audit_log(
            $pdo,
            'purchase_order',
            $poId,
            'CREATE_PO',
            (string) $auth['username'],
            sprintf('%s: Ordered %.3g %s of %s from %s (₹%.2f)', $poNumber, $orderedQty, (string) $prodRow['unit'], (string) $prodRow['name'], (string) $vendorRow['name'], $totalAmount),
            [],
            ['orderedQty' => $orderedQty, 'unitCost' => $unitCost, 'totalAmount' => $totalAmount]
        );
        $rev = bump_store_revision($pdo);
        $receiptResult = ['purchaseOrder' => $createdPo, 'id' => $poId, 'storeRevision' => $rev];
        if ($opId !== '') {
            record_sync_operation_receipt($pdo, $opStoreScope, $opId, 'create_purchase_order', $opFingerprint, $poId, $receiptResult);
        }
        $pdo->commit();
    } catch (ForbiddenException $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        release_operation_mutex($pdo, $opMutex);
        $opMutex = '';
        json_error($e->getMessage(), 403);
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
        if ($opId !== '' && (int) ($e->errorInfo[1] ?? 0) === 1062) {
            try {
                $wonReceipt = read_sync_operation_receipt_readonly($pdo, $opStoreScope, $opId, 'create_purchase_order', $opFingerprint);
                if ($wonReceipt !== null) {
                    release_operation_mutex($pdo, $opMutex);
                    $opMutex = '';
                    json_ok(array_merge(['action' => 'create_purchase_order', 'idempotent' => true, 'operationId' => $opId, 'receipt' => $wonReceipt], $wonReceipt['result']));
                }
            } catch (DomainException $de) {
                release_operation_mutex($pdo, $opMutex);
                $opMutex = '';
                json_error($de->getMessage(), 409);
            }
        }
        release_operation_mutex($pdo, $opMutex);
        $opMutex = '';
        error_log('Barakah create_purchase_order PDO error: ' . $e->getMessage());
        json_error('Failed to create purchase order.', 500);
    } catch (Throwable $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        release_operation_mutex($pdo, $opMutex);
        $opMutex = '';
        error_log('Barakah create_purchase_order error: ' . $e->getMessage());
        json_error('Failed to create purchase order.', 500);
    } finally {
        release_operation_mutex($pdo, $opMutex);
    }
    $canViewCosts = can_view_financial_costs_for_auth($pdo, $auth);
    $safeReceiptResult = redact_financial_costs_recursive($receiptResult, $canViewCosts);
    json_ok(array_merge(['action' => 'create_purchase_order', 'operationId' => $opId ?: null], $safeReceiptResult));
}

if ($method === 'POST' && $action === 'confirm_grn') {
    require_permission($pdo, $auth, 'purchaseInformation');
    $body = read_json_body();
    $poId = trim((string) ($body['poId'] ?? ''));
    $grnId = trim((string) ($body['grnId'] ?? ''));
    if ($poId === '' || $grnId === '') {
        json_error('Invalid GRN payload: poId and grnId are required.', 400);
    }
    $opStoreScope = resolve_authenticated_store_scope($auth);
    $opId = extract_operation_id($body) ?: $grnId;
    $opFingerprint = compute_request_fingerprint('confirm_grn', $body);

    ensure_relational_stock_tables($pdo);
    ensure_sync_operation_receipts_table($pdo);
    $opMutex = acquire_operation_mutex($pdo, "{$opStoreScope}::{$opId}");
    $grnMutex = ($grnId !== '' && $grnId !== $opId) ? acquire_operation_mutex($pdo, "{$opStoreScope}::grn::{$grnId}") : '';
    try {
        $pdo->beginTransaction();
        $existingReceipt = check_sync_operation_receipt($pdo, $opStoreScope, $opId, 'confirm_grn', $opFingerprint);
        if ($existingReceipt !== null) {
            $pdo->commit();
            release_operation_mutex($pdo, $grnMutex);
            release_operation_mutex($pdo, $opMutex);
            $grnMutex = '';
            $opMutex = '';
            $safeRes = redact_financial_costs_recursive(
                is_array($existingReceipt['result'] ?? null) ? $existingReceipt['result'] : [],
                can_view_financial_costs_for_auth($pdo, $auth)
            );
            json_ok(array_merge(['action' => 'confirm_grn', 'idempotent' => true, 'operationId' => $opId, 'receipt' => $existingReceipt], $safeRes));
        }
        $selExistingPur = $pdo->prepare('SELECT id, invoice_no, total_amount FROM purchases WHERE id = ? LIMIT 1 FOR UPDATE');
        $selExistingPur->execute([$grnId]);
        if ($selExistingPur->fetch()) {
            $pdo->rollBack();
            release_operation_mutex($pdo, $grnMutex);
            release_operation_mutex($pdo, $opMutex);
            $grnMutex = '';
            $opMutex = '';
            json_error("GRN '{$grnId}' was already recorded.", 409);
        }

        $recMilli = parse_supported_stock_milli($body['receivedQty'] ?? 0, 'Received quantity', false);
        $recQty = from_milli($recMilli);
        $paidNow = round(parse_supported_decimal($body['paidNow'] ?? 0, 'Paid amount', 2, 9999999999.99, true), 2);
        $batchNo = trim((string) ($body['batchNo'] ?? ''));
        $expiryDate = trim((string) ($body['expiryDate'] ?? ''));
        $binCode = trim((string) ($body['binCode'] ?? 'A1-SPICE')) ?: 'A1-SPICE';

        $selErp = $pdo->prepare('SELECT setting_value FROM app_settings WHERE setting_key = ? LIMIT 1 FOR UPDATE');
        $selErp->execute(['erp_state']);
        $rawErp = $selErp->fetchColumn();
        $erpState = is_string($rawErp) ? (json_decode($rawErp, true) ?: []) : [];
        if (!is_array($erpState)) {
            $erpState = [];
        }
        $orders = is_array($erpState['purchaseOrders'] ?? null) ? $erpState['purchaseOrders'] : [];
        $poIdx = null;
        foreach ($orders as $idx => $candidate) {
            if (is_array($candidate) && (string) ($candidate['id'] ?? '') === $poId) {
                $poIdx = $idx;
                break;
            }
        }
        if ($poIdx === null) {
            throw new InvalidArgumentException("Purchase order '{$poId}' not found.");
        }
        $po = $orders[$poIdx];
        $productId = (string) ($po['productId'] ?? '');
        $vendorId = (string) ($po['vendorId'] ?? '');
        $targetLoc = trim((string) ($po['targetLocation'] ?? 'Central')) ?: 'Central';
        $isDirectShop = strcasecmp($targetLoc, 'Central') !== 0;
        if (($auth['level'] ?? '') !== 'Administrator') {
            if (!$isDirectShop || $targetLoc !== (string) ($auth['shopId'] ?? '')) {
                throw new ForbiddenException('Forbidden: only Administrator can confirm HQ or other-branch goods receipts.');
            }
        }

        $orderedMilli = to_milli((float) ($po['orderedQty'] ?? 0));
        $prevRecMilli = to_milli((float) ($po['receivedQty'] ?? 0));
        if ($prevRecMilli + $recMilli > $orderedMilli) {
            throw new InvalidArgumentException(
                sprintf('Over-receipt rejected: PO ordered %.3g, already received %.3g, attempted %.3g.', from_milli($orderedMilli), from_milli($prevRecMilli), $recQty)
            );
        }

        $stmtProd = $pdo->prepare('SELECT id, name, unit, central_stock, current_stock, shop_stocks_json FROM products WHERE id = ? LIMIT 1 FOR UPDATE');
        $stmtProd->execute([$productId]);
        $prodRow = $stmtProd->fetch();
        if (!$prodRow) {
            throw new InvalidArgumentException('PO product not found.');
        }

        $stmtVendor = $pdo->prepare('SELECT id, name, total_purchased, total_paid, balance_due FROM vendors WHERE id = ? LIMIT 1 FOR UPDATE');
        $stmtVendor->execute([$vendorId]);
        $vendorRow = $stmtVendor->fetch();
        if (!$vendorRow) {
            throw new InvalidArgumentException('PO supplier not found.');
        }

        $unitCost = (float) ($po['unitCost'] ?? 0);
        $taxPct = (float) ($po['taxRatePct'] ?? 0);
        $grossBill = round($recQty * $unitCost * (1.0 + $taxPct / 100.0), 2);
        if (to_paise($paidNow) > to_paise($grossBill)) {
            throw new InvalidArgumentException(sprintf('GRN paid amount ₹%.2f cannot exceed bill amount ₹%.2f.', $paidNow, $grossBill));
        }
        $paid = max(0.0, $paidNow);
        $due = round(max(0.0, $grossBill - $paid), 2);
        $today = trim((string) ($body['date'] ?? date('Y-m-d'))) ?: date('Y-m-d');
        $purCount = (int) $pdo->query('SELECT COUNT(*) FROM purchases')->fetchColumn();
        $grnNo = trim((string) ($body['grnNo'] ?? '')) ?: ('GRN-' . str_pad((string) ($purCount + 101), 3, '0', STR_PAD_LEFT));

        $centralMilli = to_milli((float) $prodRow['central_stock']);
        $shopStocks = json_decode((string) ($prodRow['shop_stocks_json'] ?? '{}'), true);
        if (!is_array($shopStocks)) {
            $shopStocks = [];
        }
        if ($isDirectShop) {
            $prevShopMilli = to_milli((float) ($shopStocks[$targetLoc] ?? 0));
            $nextShopQty = from_milli($prevShopMilli + $recMilli);
            $shopStocks[$targetLoc] = $nextShopQty;
            sync_relational_shop_balance($pdo, $targetLoc, $productId, $nextShopQty);
            $nextCentral = from_milli($centralMilli);
        } else {
            $nextCentral = from_milli($centralMilli + $recMilli);
        }
        $nextAllShop = sum_shop_stocks($shopStocks);
        $pdo->prepare('UPDATE products SET purchase_price = ?, central_stock = ?, current_stock = ?, shop_stocks_json = ? WHERE id = ?')
            ->execute([$unitCost, $nextCentral, $nextAllShop, json_encode(json_object_or_empty($shopStocks), JSON_UNESCAPED_UNICODE), $productId]);

        $nextTotalPurchased = round((float) $vendorRow['total_purchased'] + $grossBill, 2);
        $nextTotalPaid = round((float) $vendorRow['total_paid'] + $paid, 2);
        $nextBalanceDue = round((float) $vendorRow['balance_due'] + $due, 2);
        $pdo->prepare('UPDATE vendors SET total_purchased = ?, total_paid = ?, balance_due = ? WHERE id = ?')
            ->execute([$nextTotalPurchased, $nextTotalPaid, $nextBalanceDue, $vendorId]);

        $pdo->prepare(
            'INSERT INTO purchases (id, invoice_no, date, vendor_id, vendor_name, product_id, product_name, pack_type, pack_count, units_per_pack, total_units_added, cost_per_unit, total_amount, paid_amount, target_location)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        )->execute([
            $grnId, $grnNo, $today, $vendorId, (string) $vendorRow['name'],
            $productId, (string) $prodRow['name'], 'Loose', 1, $recQty, $recQty,
            $unitCost, $grossBill, $paid, $targetLoc,
        ]);

        record_stock_movement(
            $pdo,
            'PURCHASE_GRN',
            $productId,
            'VENDOR:' . $vendorId,
            $isDirectShop ? $targetLoc : 'HQ',
            $recQty,
            $grnId,
            (string) $auth['username'],
            sprintf('%s (%s) received %.3g %s', $grnNo, (string) ($po['poNumber'] ?? $poId), $recQty, (string) $prodRow['unit'])
        );

        $batches = is_array($erpState['stockBatches'] ?? null) ? $erpState['stockBatches'] : [];
        $newBatch = [
            'id' => 'batch-' . $grnId,
            'batchNo' => $batchNo !== '' ? $batchNo : $grnNo,
            'productId' => $productId,
            'productName' => (string) $prodRow['name'],
            'locationId' => $targetLoc,
            'binCode' => $binCode,
            'qty' => $recQty,
            'unit' => (string) $prodRow['unit'],
            'mfgDate' => $today,
            'unitCost' => $unitCost,
            'sourceGrnNo' => $grnNo,
            'status' => 'Active',
        ];
        if ($expiryDate !== '') {
            $newBatch['expiryDate'] = $expiryDate;
        }
        array_unshift($batches, $newBatch);
        $erpState['stockBatches'] = $batches;

        $tasks = is_array($erpState['warehouseTasks'] ?? null) ? $erpState['warehouseTasks'] : [];
        $putawayTask = [
            'id' => 'wt-put-' . $grnId,
            'taskNo' => 'WT-' . (count($tasks) + 101),
            'type' => 'Putaway',
            'date' => $today,
            'productId' => $productId,
            'productName' => (string) $prodRow['name'],
            'qty' => $recQty,
            'unit' => (string) $prodRow['unit'],
            'fromBin' => 'RCV-DOCK',
            'toBin' => $binCode,
            'locationId' => $targetLoc,
            'referenceDoc' => $grnNo,
            'status' => 'Pending',
            'note' => sprintf('Move received stock from %s to %s', (string) ($po['poNumber'] ?? $poId), $binCode),
        ];
        array_unshift($tasks, $putawayTask);
        $erpState['warehouseTasks'] = $tasks;

        $nextRecQty = from_milli($prevRecMilli + $recMilli);
        $po['receivedQty'] = $nextRecQty;
        $po['status'] = ($prevRecMilli + $recMilli >= $orderedMilli) ? 'GRN Completed' : 'Partial GRN';
        $po['grnNumber'] = $grnNo;
        $orders[$poIdx] = $po;
        $erpState['purchaseOrders'] = $orders;
        save_app_setting_json($pdo, 'erp_state', $erpState);

        record_admin_audit_log(
            $pdo,
            'grn',
            $grnId,
            'CONFIRM_GRN',
            (string) $auth['username'],
            sprintf('%s for %s: +%.3g %s to %s (₹%.2f, due ₹%.2f)', $grnNo, (string) ($po['poNumber'] ?? $poId), $recQty, (string) $prodRow['unit'], $isDirectShop ? $targetLoc : 'HQ', $grossBill, $due),
            ['centralStock' => (float) $prodRow['central_stock'], 'vendorBalanceDue' => (float) $vendorRow['balance_due']],
            ['centralStock' => $nextCentral, 'vendorBalanceDue' => $nextBalanceDue]
        );

        $grnScope = $isDirectShop ? $targetLoc : '__hq__';
        $grnEvents = [
            ['entityType' => 'purchases', 'entityId' => $purId, 'shopId' => $grnScope, 'actionType' => 'confirm_grn', 'actor' => (string) $auth['username']],
            ['entityType' => 'products', 'entityId' => $pid, 'shopId' => $grnScope, 'actionType' => 'confirm_grn', 'actor' => (string) $auth['username']],
            ['entityType' => 'vendors', 'entityId' => $vendorId, 'shopId' => '', 'actionType' => 'confirm_grn', 'actor' => (string) $auth['username']],
        ];
        if ($isDirectShop) {
            $grnEvents[] = ['entityType' => 'shopStockBalances', 'entityId' => "{$targetLoc}:{$pid}", 'shopId' => $targetLoc, 'actionType' => 'confirm_grn', 'actor' => (string) $auth['username']];
        }
        $rev = bump_store_revision($pdo, $grnEvents);
        $receiptResult = [
            'grnId' => $grnId,
            'grnNo' => $grnNo,
            'centralStock' => $nextCentral,
            'currentStock' => $nextAllShop,
            'vendorBalanceDue' => $nextBalanceDue,
            'purchaseOrder' => $po,
            'batch' => $newBatch,
            'warehouseTask' => $putawayTask,
            'storeRevision' => $rev,
        ];
        record_sync_operation_receipt($pdo, $opStoreScope, $opId, 'confirm_grn', $opFingerprint, $grnId, $receiptResult);
        $pdo->commit();
    } catch (ForbiddenException $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        release_operation_mutex($pdo, $grnMutex);
        release_operation_mutex($pdo, $opMutex);
        $grnMutex = '';
        $opMutex = '';
        json_error($e->getMessage(), 403);
    } catch (DomainException $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        release_operation_mutex($pdo, $grnMutex);
        release_operation_mutex($pdo, $opMutex);
        $grnMutex = '';
        $opMutex = '';
        json_error($e->getMessage(), 409);
    } catch (InvalidArgumentException $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        release_operation_mutex($pdo, $grnMutex);
        release_operation_mutex($pdo, $opMutex);
        $grnMutex = '';
        $opMutex = '';
        json_error($e->getMessage(), 422);
    } catch (PDOException $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        if ((int) ($e->errorInfo[1] ?? 0) === 1062) {
            try {
                $wonReceipt = read_sync_operation_receipt_readonly($pdo, $opStoreScope, $opId, 'confirm_grn', $opFingerprint);
                if ($wonReceipt !== null) {
                    release_operation_mutex($pdo, $grnMutex);
                    release_operation_mutex($pdo, $opMutex);
                    $grnMutex = '';
                    $opMutex = '';
                    json_ok(array_merge(['action' => 'confirm_grn', 'idempotent' => true, 'operationId' => $opId, 'receipt' => $wonReceipt], $wonReceipt['result']));
                }
            } catch (DomainException $de) {
                release_operation_mutex($pdo, $grnMutex);
                release_operation_mutex($pdo, $opMutex);
                $grnMutex = '';
                $opMutex = '';
                json_error($de->getMessage(), 409);
            }
        }
        release_operation_mutex($pdo, $grnMutex);
        release_operation_mutex($pdo, $opMutex);
        $grnMutex = '';
        $opMutex = '';
        error_log('Barakah confirm_grn PDO error: ' . $e->getMessage());
        json_error('Failed to confirm goods receipt.', 500);
    } catch (Throwable $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        release_operation_mutex($pdo, $grnMutex);
        release_operation_mutex($pdo, $opMutex);
        $grnMutex = '';
        $opMutex = '';
        error_log('Barakah confirm_grn error: ' . $e->getMessage());
        json_error('Failed to confirm goods receipt.', 500);
    } finally {
        release_operation_mutex($pdo, $grnMutex);
        release_operation_mutex($pdo, $opMutex);
    }
    $canViewCosts = can_view_financial_costs_for_auth($pdo, $auth);
    $safeReceiptResult = redact_financial_costs_recursive($receiptResult, $canViewCosts);
    json_ok(array_merge(['action' => 'confirm_grn', 'operationId' => $opId], $safeReceiptResult));
}

if ($method === 'POST' && $action === 'upsert_shop_rent_config') {
    json_ok(upsert_shop_rent_config_transaction($pdo, $auth, read_json_body()));
}

if ($method === 'POST' && $action === 'pay_shop_rent') {
    json_ok(pay_shop_rent_transaction($pdo, $auth, read_json_body()));
}

if ($method === 'POST' && $action === 'upsert_eb_config') {
    json_ok(upsert_eb_config_transaction($pdo, $auth, read_json_body()));
}

if ($method === 'POST' && $action === 'record_eb_bill') {
    json_ok(record_eb_bill_transaction($pdo, $auth, read_json_body()));
}

if ($method === 'POST' && $action === 'pay_eb_bill') {
    json_ok(pay_eb_bill_transaction($pdo, $auth, read_json_body()));
}

if ($method === 'POST' && $action === 'reverse_expense') {
    json_ok(reverse_expense_transaction($pdo, $auth, read_json_body()));
}

if ($method === 'POST' && $action === 'upsert_staff_allocation') {
    json_ok(upsert_staff_allocation_transaction($pdo, $auth, read_json_body()));
}

if ($method === 'POST' && $action === 'settle_staff_salary') {
    json_ok(settle_staff_salary_transaction($pdo, $auth, read_json_body()));
}

json_error('Unsupported delta route.', 404);
