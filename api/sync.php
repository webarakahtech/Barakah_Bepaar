<?php
declare(strict_types=1);

require_once __DIR__ . '/db.php';

$pdo = get_pdo();
$auth = require_auth($pdo);

$method = $_SERVER['REQUEST_METHOD'] ?? 'GET';
$action = api_str($_GET['action'] ?? '', 'Action', 64);

if ($method === 'GET' && $action === 'catalog') {
    ensure_all_runtime_tables($pdo);
    $pdo->exec('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    $pdo->exec('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY');
    try {
    $catalogRevision = get_store_revision($pdo);
    $shops = fetch_all_shops_with_biometrics($pdo);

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

    $products = array_map(static function (array $r): array {
        $meta = decode_product_meta($r['extra_rates_json'] ?? null);
        $shopStocks = json_decode((string) ($r['shop_stocks_json'] ?? '{}'), true);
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
            'shopStocks' => json_object_or_empty($shopStocks),
            'barcode' => $r['barcode'],
            'lastSoldDaysAgo' => (int) $r['last_sold_days_ago'],
        ];
        attach_product_meta_fields_php($p, $meta);
        if (!empty($r['tax_slab_id'])) {
            $p['taxSlabId'] = $r['tax_slab_id'];
        }
        return $p;
    }, $pdo->query('SELECT * FROM products')->fetchAll());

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

    $companyRow = $pdo->query("SELECT setting_value FROM app_settings WHERE setting_key = 'company' LIMIT 1")->fetchColumn();
    $companyCfg = is_string($companyRow) ? json_decode($companyRow, true) : null;
    $ownerWaRow = $pdo->query("SELECT setting_value FROM app_settings WHERE setting_key = 'ownerWhatsapp' LIMIT 1")->fetchColumn();
    $erpState = load_app_setting_json($pdo, 'erp_state');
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
    $shopTransfers = fetch_all_shop_transfers($pdo);
    $shifts = fetch_all_shifts($pdo);
    $staff = fetch_all_staff_with_biometrics($pdo, true);
    $attendanceLogs = fetch_all_attendance_logs($pdo);
    $expenses = fetch_all_expenses_hydrated($pdo);
    $staffAdvances = fetch_all_staff_advances_hydrated($pdo);
    $cr03Cols = fetch_cr03_collections($pdo);

    $catalogPayload = [
        'shops' => $shops,
        'categories' => $categories,
        'taxSlabs' => $taxSlabs,
        'products' => $products,
        'customers' => $customers,
        'vendors' => $vendors,
        'shopTransfers' => $shopTransfers,
        'shifts' => $shifts,
        'staff' => $staff,
        'attendanceLogs' => $attendanceLogs,
        'expenses' => $expenses,
        'staffAdvances' => $staffAdvances,
        'shopRentConfigs' => $cr03Cols['shopRentConfigs'],
        'shopRentPayments' => $cr03Cols['shopRentPayments'],
        'ebConfigs' => $cr03Cols['ebConfigs'],
        'ebBills' => $cr03Cols['ebBills'],
        'staffAllocations' => $cr03Cols['staffAllocations'],
        'staffSalarySettlements' => $cr03Cols['staffSalarySettlements'],
        'ownerWhatsapp' => is_string($ownerWaRow) ? $ownerWaRow : '',
        ...(is_array($companyCfg) ? ['company' => $companyCfg] : []),
    ];
    if (isset($erpState['stockBatches']) && is_array($erpState['stockBatches'])) {
        $catalogPayload['stockBatches'] = $erpState['stockBatches'];
    }
    if (isset($erpState['schemes']) && is_array($erpState['schemes'])) {
        $catalogPayload['schemes'] = $erpState['schemes'];
    }
    if (isset($erpState['baseUnits']) && is_array($erpState['baseUnits'])) {
        $catalogPayload['baseUnits'] = $erpState['baseUnits'];
    }
    if (isset($erpState['ledgerGroups']) && is_array($erpState['ledgerGroups'])) {
        $catalogPayload['ledgerGroups'] = $erpState['ledgerGroups'];
    }
    if (isset($erpState['ledgers']) && is_array($erpState['ledgers'])) {
        $catalogPayload['ledgers'] = $erpState['ledgers'];
    }
    if (isset($erpState['vouchers']) && is_array($erpState['vouchers'])) {
        $catalogPayload['vouchers'] = $erpState['vouchers'];
    }
    if (isset($erpState['stockConversions']) && is_array($erpState['stockConversions'])) {
        $catalogPayload['stockConversions'] = $erpState['stockConversions'];
    }
    if (isset($erpState['categoryPoints']) && is_array($erpState['categoryPoints'])) {
        $catalogPayload['categoryPoints'] = $erpState['categoryPoints'];
    }
    if (isset($erpState['loyaltyEarnPer100'])) {
        $catalogPayload['loyaltyEarnPer100'] = (float) $erpState['loyaltyEarnPer100'];
    }
    if (isset($erpState['posFinancialConfig']) && is_array($erpState['posFinancialConfig'])) {
        $catalogPayload['posFinancialConfig'] = $erpState['posFinancialConfig'];
    }
    $pdo->exec('COMMIT');
    } catch (Throwable $e) {
        if ($pdo->inTransaction()) {
            $pdo->exec('ROLLBACK');
        }
        error_log('Barakah sync catalog GET error: ' . $e->getMessage());
        json_error('Failed to load catalog.', 500);
    }

    $canViewFinancialCosts = can_view_financial_costs_for_auth($pdo, $auth);
    $catalogPayload = scope_store_payload_for_auth($pdo, $auth, $catalogPayload);

    json_ok([
        'serverTime' => gmdate('c'),
        'storeRevision' => $catalogRevision,
        'canViewFinancialCosts' => $canViewFinancialCosts,
        'catalog' => $catalogPayload,
    ]);
}

function sync_classify_validation_error(string $message): string
{
    $lower = strtolower($message);
    if (str_contains($lower, 'insufficient') || str_contains($lower, 'exceeds available') || str_contains($lower, 'allocate stock to shop first')) {
        return 'INSUFFICIENT_STOCK';
    }
    if (str_contains($lower, 'below hq base') || str_contains($lower, 'hq base minimum') || str_contains($lower, 'price')) {
        return 'PRICE_FLOOR_VIOLATION';
    }
    if (str_contains($lower, 'fractional') || str_contains($lower, '3-decimal') || str_contains($lower, 'quantity')) {
        return 'INVALID_QUANTITY';
    }
    if (str_contains($lower, 'tax slab') || str_contains($lower, 'taxclassification')) {
        return 'INVALID_TAX_SLAB';
    }
    return 'VALIDATION_ERROR';
}

function sync_fetch_receipt_for_response(
    PDO $pdo,
    string $storeId,
    string $operationId,
    string $fallbackOpType,
    string $fallbackEntityId,
    array $fallbackResult,
    int $fallbackRevision,
    bool $canViewCosts
): array {
    $stmt = $pdo->prepare(
        'SELECT operation_id, operation_type, entity_id, result_json, committed_at
         FROM sync_operation_receipts
         WHERE store_id = ? AND operation_id = ?
         LIMIT 1'
    );
    $stmt->execute([$storeId, $operationId]);
    $row = $stmt->fetch();
    if ($row) {
        $decoded = is_string($row['result_json'] ?? null) ? json_decode($row['result_json'], true) : [];
        $decodedArr = is_array($decoded) ? $decoded : $fallbackResult;
        $redacted = redact_financial_costs_recursive($decodedArr, $canViewCosts);
        return [
            'operationId' => (string) $row['operation_id'],
            'operationType' => (string) $row['operation_type'],
            'entityId' => (string) $row['entity_id'],
            'storeRevision' => (int) ($redacted['storeRevision'] ?? $fallbackRevision),
            'committedAt' => (string) $row['committed_at'],
            'result' => $redacted,
        ];
    }
    $redactedFallback = redact_financial_costs_recursive($fallbackResult, $canViewCosts);
    return [
        'operationId' => $operationId,
        'operationType' => $fallbackOpType,
        'entityId' => $fallbackEntityId,
        'storeRevision' => (int) ($redactedFallback['storeRevision'] ?? $fallbackRevision),
        'committedAt' => gmdate('Y-m-d H:i:s'),
        'result' => $redactedFallback,
    ];
}

function sync_fetch_bills_by_ids(PDO $pdo, array $billIds, bool $fetchAll): array
{
    if (!$fetchAll && empty($billIds)) {
        return [];
    }
    if ($fetchAll) {
        $billRows = $pdo->query('SELECT * FROM bills ORDER BY sort_order ASC, date DESC')->fetchAll();
        $itemRows = $pdo->query('SELECT * FROM bill_items ORDER BY id ASC')->fetchAll();
        $billMetaMap = load_all_bill_metadata($pdo);
    } else {
        $placeholders = implode(',', array_fill(0, count($billIds), '?'));
        $stmtB = $pdo->prepare("SELECT * FROM bills WHERE id IN ({$placeholders}) ORDER BY sort_order ASC, date DESC");
        $stmtB->execute($billIds);
        $billRows = $stmtB->fetchAll();

        $stmtI = $pdo->prepare("SELECT * FROM bill_items WHERE bill_id IN ({$placeholders}) ORDER BY id ASC");
        $stmtI->execute($billIds);
        $itemRows = $stmtI->fetchAll();

        ensure_bill_metadata_table($pdo);
        $billMetaMap = [];
        $stmtM = $pdo->prepare("SELECT bill_id, meta_json FROM bill_metadata WHERE bill_id IN ({$placeholders})");
        $stmtM->execute($billIds);
        foreach ($stmtM->fetchAll() as $mr) {
            $dec = json_decode((string) ($mr['meta_json'] ?? ''), true);
            if (is_array($dec)) {
                $billMetaMap[(string) $mr['bill_id']] = $dec;
            }
        }
    }

    $itemsByBill = [];
    foreach ($itemRows as $it) {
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

    return array_map(static function (array $r) use ($itemsByBill, $billMetaMap): array {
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
    }, $billRows);
}

if ($method === 'GET' && $action === 'pull_changes') {
    $rawSince = $_GET['sinceRevision'] ?? '0';
    if (!is_scalar($rawSince) || !preg_match('/^\d+$/', trim((string) $rawSince))) {
        json_error('Invalid sinceRevision parameter.', 400);
    }
    $sinceRevision = (int) trim((string) $rawSince);
    $rawDeviceId = trim((string) ($_GET['deviceId'] ?? ''));
    $deviceId = '';
    if ($rawDeviceId !== '') {
        try {
            $deviceId = validate_device_id_or_throw($rawDeviceId);
        } catch (InvalidArgumentException $e) {
            json_error($e->getMessage(), 400);
        }
    }
    $forceResetRaw = strtolower(trim((string) ($_GET['forceReset'] ?? '')));
    $forceReset = in_array($forceResetRaw, ['1', 'true', 'yes'], true);

    ensure_all_runtime_tables($pdo);
    ensure_sync_hybrid_tables($pdo);

    $isAdmin = (($auth['level'] ?? '') === 'Administrator');
    $branchShopId = (string) ($auth['shopId'] ?? '');
    $opStoreScope = resolve_authenticated_store_scope($auth);

    $currentRevision = 1;
    $minAvailableRevision = 1;
    $resetRequired = false;
    $changes = [];
    $deletedByEntity = [];
    $originalKeys = [];

    $pdo->exec('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    $pdo->exec('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY');
    try {
        $currentRevision = get_store_revision($pdo);
        $statsRow = $pdo->query('SELECT MIN(store_revision) AS min_rev, COUNT(*) AS cnt FROM sync_change_log')->fetch() ?: [];
        $totalLogRows = (int) ($statsRow['cnt'] ?? 0);
        $minLoggedRev = isset($statsRow['min_rev']) && $statsRow['min_rev'] !== null ? (int) $statsRow['min_rev'] : null;
        $lastFullResetRaw = $pdo->query("SELECT MAX(store_revision) FROM sync_change_log WHERE entity_type = 'full_reset'")->fetchColumn();
        $lastFullResetRev = $lastFullResetRaw !== false && $lastFullResetRaw !== null ? (int) $lastFullResetRaw : null;

        if ($lastFullResetRev !== null) {
            $postResetStmt = $pdo->prepare('SELECT MIN(store_revision) AS min_rev, COUNT(*) AS cnt FROM sync_change_log WHERE store_revision > ?');
            $postResetStmt->execute([$lastFullResetRev]);
            $postResetRow = $postResetStmt->fetch() ?: [];
            $postResetCount = (int) ($postResetRow['cnt'] ?? 0);
            $postResetMinRev = isset($postResetRow['min_rev']) && $postResetRow['min_rev'] !== null ? (int) $postResetRow['min_rev'] : null;

            if ($postResetCount > 0 && $postResetMinRev !== null) {
                $minAvailableRevision = max($lastFullResetRev, max(1, $postResetMinRev - 1));
            } elseif ($currentRevision > $lastFullResetRev) {
                $minAvailableRevision = $currentRevision;
            } else {
                $minAvailableRevision = $lastFullResetRev;
            }
        } elseif ($totalLogRows > 0 && $minLoggedRev !== null) {
            $minAvailableRevision = max(1, $minLoggedRev - 1);
        } else {
            $minAvailableRevision = $currentRevision;
        }

        if (
            $forceReset ||
            $sinceRevision <= 0 ||
            $sinceRevision > $currentRevision ||
            ($lastFullResetRev !== null && $sinceRevision < $lastFullResetRev) ||
            ($currentRevision > $sinceRevision && ($totalLogRows === 0 || $sinceRevision < $minAvailableRevision))
        ) {
            $resetRequired = true;
        }

        if (!$resetRequired && $currentRevision > $sinceRevision) {
            if ($isAdmin) {
                $stmtLog = $pdo->prepare(
                    'SELECT store_revision, entity_type, entity_id, shop_id, action_type
                     FROM sync_change_log
                     WHERE store_revision > ?
                     ORDER BY id ASC'
                );
                $stmtLog->execute([$sinceRevision]);
            } else {
                $stmtLog = $pdo->prepare(
                    "SELECT store_revision, entity_type, entity_id, shop_id, action_type
                     FROM sync_change_log
                     WHERE store_revision > ?
                       AND (shop_id = '' OR shop_id = '__hq__' OR shop_id = 'Central' OR shop_id = ?)
                     ORDER BY id ASC"
                );
                $stmtLog->execute([$sinceRevision, $branchShopId]);
            }

            $idsByType = [];
            $fullByType = [];
            foreach ($stmtLog->fetchAll() as $logRow) {
                $eType = (string) ($logRow['entity_type'] ?? '');
                $eId = trim((string) ($logRow['entity_id'] ?? ''));
                $aType = (string) ($logRow['action_type'] ?? '');
                if ($eType === '' || $eType === 'full_reset') {
                    continue;
                }
                if ($eId === '' || $eId === '*') {
                    $fullByType[$eType] = true;
                } else {
                    $idsByType[$eType][$eId] = true;
                }
                if (str_starts_with($aType, 'delete_') && $eId !== '' && $eId !== '*') {
                    $deletedByEntity[$eType][$eId] = true;
                }
            }

            $allChangedTypes = array_unique(array_merge(array_keys($idsByType), array_keys($fullByType)));
            foreach ($allChangedTypes as $eType) {
                $fetchAllForType = !empty($fullByType[$eType]);
                $idList = array_keys($idsByType[$eType] ?? []);
                $idSet = $idsByType[$eType] ?? [];

                if ($eType === 'products') {
                    $allProds = fetch_all_products_hydrated($pdo);
                    $changes['products'] = $fetchAllForType
                        ? $allProds
                        : array_values(array_filter($allProds, static fn(array $p): bool => isset($idSet[(string) $p['id']])));
                } elseif ($eType === 'shopStockBalances') {
                    $balStmt = $isAdmin
                        ? $pdo->query('SELECT shop_id, product_id, qty FROM shop_stock_balances ORDER BY shop_id ASC, product_id ASC')
                        : (function () use ($pdo, $branchShopId) {
                            $st = $pdo->prepare('SELECT shop_id, product_id, qty FROM shop_stock_balances WHERE shop_id = ? ORDER BY product_id ASC');
                            $st->execute([$branchShopId]);
                            return $st;
                        })();
                    $balRows = [];
                    foreach ($balStmt->fetchAll() as $br) {
                        $pairKey = "{$br['shop_id']}:{$br['product_id']}";
                        if ($fetchAllForType || isset($idSet[$pairKey]) || isset($idSet[(string) $br['product_id']])) {
                            $balRows[] = [
                                'shopId' => (string) $br['shop_id'],
                                'productId' => (string) $br['product_id'],
                                'qty' => (float) $br['qty'],
                            ];
                        }
                    }
                    $changes['shopStockBalances'] = $balRows;
                } elseif ($eType === 'customers') {
                    $custRows = $pdo->query('SELECT * FROM customers')->fetchAll();
                    $upperSet = [];
                    foreach ($idList as $cid) {
                        $upperSet[strtoupper($cid)] = true;
                    }
                    $mapped = [];
                    foreach ($custRows as $r) {
                        $codeUpper = strtoupper((string) $r['code']);
                        if (!$fetchAllForType && !isset($upperSet[$codeUpper]) && !isset($idSet[(string) $r['code']])) {
                            continue;
                        }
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
                        if (!empty($r['phone2'])) $c['phone2'] = $r['phone2'];
                        if (!empty($r['previous_purchase'])) $c['previousPurchase'] = $r['previous_purchase'];
                        $mapped[] = $c;
                    }
                    $changes['customers'] = $mapped;
                } elseif ($eType === 'bills') {
                    $changes['bills'] = sync_fetch_bills_by_ids($pdo, $idList, $fetchAllForType);
                } elseif ($eType === 'vendors') {
                    $allV = array_map(static fn(array $r) => [
                        'id' => $r['id'],
                        'code' => $r['code'],
                        'name' => $r['name'],
                        'phone' => $r['phone'],
                        'category' => $r['category'],
                        'totalPurchased' => (float) $r['total_purchased'],
                        'totalPaid' => (float) $r['total_paid'],
                        'balanceDue' => (float) $r['balance_due'],
                    ], $pdo->query('SELECT * FROM vendors')->fetchAll());
                    $changes['vendors'] = $fetchAllForType
                        ? $allV
                        : array_values(array_filter($allV, static fn(array $v): bool => isset($idSet[(string) $v['id']])));
                } elseif ($eType === 'purchases') {
                    $allP = fetch_all_purchases_hydrated($pdo);
                    $changes['purchases'] = $fetchAllForType
                        ? $allP
                        : array_values(array_filter($allP, static fn(array $p): bool => isset($idSet[(string) $p['id']])));
                } elseif ($eType === 'shopTransfers') {
                    $allT = fetch_all_shop_transfers($pdo);
                    $changes['shopTransfers'] = $fetchAllForType
                        ? $allT
                        : array_values(array_filter($allT, static fn(array $t): bool => isset($idSet[(string) $t['id']])));
                } elseif ($eType === 'salesReturns') {
                    $allSR = array_map(static fn(array $r) => [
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
                    $changes['salesReturns'] = $fetchAllForType
                        ? $allSR
                        : array_values(array_filter($allSR, static fn(array $sr): bool => isset($idSet[(string) $sr['id']])));
                } elseif ($eType === 'customerPayments') {
                    $allCP = array_map(static function (array $r): array {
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
                        if (!empty($r['shop_id'])) $row['shopId'] = (string) $r['shop_id'];
                        if (!empty($r['receipt_phase'])) $row['receiptPhase'] = (string) $r['receipt_phase'];
                        if (!empty($r['received_by'])) $row['receivedBy'] = (string) $r['received_by'];
                        if (!empty($r['operation_id'])) $row['operationId'] = (string) $r['operation_id'];
                        return $row;
                    }, $pdo->query('SELECT * FROM customer_payments ORDER BY date DESC')->fetchAll());
                    $changes['customerPayments'] = $fetchAllForType
                        ? $allCP
                        : array_values(array_filter($allCP, static fn(array $cp): bool => isset($idSet[(string) $cp['id']])));
                } elseif ($eType === 'expenses') {
                    $allExp = fetch_all_expenses_hydrated($pdo);
                    $changes['expenses'] = $fetchAllForType
                        ? $allExp
                        : array_values(array_filter($allExp, static fn(array $e): bool => isset($idSet[(string) $e['id']])));
                } elseif (in_array($eType, ['shopRentConfigs', 'shopRentPayments', 'ebConfigs', 'ebBills', 'staffAllocations', 'staffSalarySettlements'], true)) {
                    $cr03Pull = fetch_cr03_collections($pdo);
                    $allCr = $cr03Pull[$eType] ?? [];
                    $changes[$eType] = $fetchAllForType
                        ? $allCr
                        : array_values(array_filter($allCr, static fn(array $r): bool => isset($idSet[(string) ($r['id'] ?? '')])));
                } elseif ($eType === 'shifts') {
                    $changes['shifts'] = fetch_all_shifts($pdo);
                } elseif ($eType === 'staff') {
                    $changes['staff'] = fetch_all_staff_with_biometrics($pdo, true);
                } elseif ($eType === 'staffAdvances') {
                    $changes['staffAdvances'] = fetch_all_staff_advances_hydrated($pdo);
                } elseif ($eType === 'denominationLogs') {
                    $allDen = array_map(static function (array $r): array {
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
                        if (!empty($r['shop_id'])) $row['shopId'] = (string) $r['shop_id'];
                        return $row;
                    }, $pdo->query('SELECT * FROM denomination_logs ORDER BY date DESC')->fetchAll());
                    $changes['denominationLogs'] = $fetchAllForType
                        ? $allDen
                        : array_values(array_filter($allDen, static fn(array $d): bool => isset($idSet[(string) $d['id']])));
                } elseif ($eType === 'vendorPayments') {
                    $allVP = fetch_all_vendor_payments_hydrated($pdo);
                    $changes['vendorPayments'] = $fetchAllForType
                        ? $allVP
                        : array_values(array_filter($allVP, static fn(array $vp): bool => isset($idSet[(string) $vp['id']])));
                } elseif ($eType === 'purchaseReturns') {
                    $allPR = array_map(static fn(array $r) => [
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
                    $changes['purchaseReturns'] = $fetchAllForType
                        ? $allPR
                        : array_values(array_filter($allPR, static fn(array $pr): bool => isset($idSet[(string) $pr['id']])));
                } elseif ($eType === 'allocations') {
                    $allAl = array_map(static fn(array $r) => [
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
                    $changes['allocations'] = $fetchAllForType
                        ? $allAl
                        : array_values(array_filter($allAl, static fn(array $al): bool => isset($idSet[(string) $al['id']])));
                } elseif ($eType === 'taxSlabs') {
                    $changes['taxSlabs'] = array_map(static fn(array $r) => [
                        'id' => $r['id'],
                        'name' => $r['name'],
                        'cgst' => (float) $r['cgst'],
                        'sgst' => (float) $r['sgst'],
                        'cess' => (float) $r['cess'],
                        'taxClassification' => (string) ($r['tax_classification'] ?? (((float) $r['cgst'] + (float) $r['sgst'] + (float) $r['cess']) > 0 ? 'TAXABLE' : '')),
                    ], $pdo->query('SELECT * FROM tax_slabs')->fetchAll());
                } elseif ($eType === 'categories') {
                    $changes['categories'] = array_map(static fn(array $r) => [
                        'id' => $r['id'],
                        'code' => $r['code'],
                        'name' => $r['name'],
                        'tamilName' => $r['tamil_name'],
                        'description' => $r['description'],
                    ], $pdo->query('SELECT * FROM categories ORDER BY code ASC')->fetchAll());
                } elseif ($eType === 'shops') {
                    $changes['shops'] = fetch_all_shops_with_biometrics($pdo);
                } elseif (in_array($eType, ['schemes', 'baseUnits', 'posFinancialConfig'], true)) {
                    $erpState = load_app_setting_json($pdo, 'erp_state');
                    if (isset($erpState[$eType]) && is_array($erpState[$eType])) {
                        $changes[$eType] = $erpState[$eType];
                    }
                }
            }
            $originalKeys = array_keys($changes);
        }
        $pdo->exec('COMMIT');
    } catch (Throwable $e) {
        if ($pdo->inTransaction()) {
            $pdo->exec('ROLLBACK');
        }
        error_log('Barakah sync pull_changes GET error: ' . $e->getMessage());
        json_error('Failed to pull incremental changes.', 500);
    }

    $canViewFinancialCosts = can_view_financial_costs_for_auth($pdo, $auth);
    if (!empty($changes)) {
        $scoped = scope_store_payload_for_auth($pdo, $auth, $changes);
        $changes = array_intersect_key($scoped, array_flip($originalKeys));
        $changes = redact_financial_costs_recursive($changes, $canViewFinancialCosts);
    }
    $changedEntities = array_values(array_keys($changes));
    $cleanDeleted = [];
    foreach ($deletedByEntity as $dType => $dIdsMap) {
        $cleanDeleted[$dType] = array_values(array_keys($dIdsMap));
    }

    $checkpoint = null;
    if ($deviceId !== '') {
        $checkpoint = upsert_sync_device_checkpoint($pdo, $deviceId, $opStoreScope, (string) $auth['username'], 0, $currentRevision);
    }

    json_ok([
        'fromRevision' => $sinceRevision,
        'storeRevision' => $currentRevision,
        'minAvailableRevision' => $minAvailableRevision,
        'resetRequired' => $resetRequired,
        'changedEntities' => $changedEntities,
        'changes' => !empty($changes) ? $changes : new stdClass(),
        ...(!empty($cleanDeleted) ? ['deleted' => $cleanDeleted] : []),
        'checkpoint' => $checkpoint,
        'canViewFinancialCosts' => $canViewFinancialCosts,
        'serverTime' => gmdate('c'),
    ]);
}

if ($method === 'POST' && $action === 'reconcile_operations') {
    ensure_all_runtime_tables($pdo);
    ensure_sync_hybrid_tables($pdo);
    $body = read_json_body();
    $rawIds = $body['operationIds'] ?? null;
    if (!is_array($rawIds) || empty($rawIds)) {
        json_error('operationIds must be a non-empty array.', 400);
    }
    if (count($rawIds) > 200) {
        json_error('operationIds exceeds maximum batch size of 200.', 400);
    }

    $opStoreScope = resolve_authenticated_store_scope($auth);
    $isAdmin = (($auth['level'] ?? '') === 'Administrator');
    $reqShopId = trim((string) ($body['shopId'] ?? ''));
    if (!$isAdmin && $reqShopId !== '' && $reqShopId !== $opStoreScope) {
        json_error('Forbidden: cannot reconcile operation receipts for another branch.', 403);
    }

    $opIds = [];
    foreach ($rawIds as $rawId) {
        if (!is_scalar($rawId)) {
            json_error('Each operationId must be a scalar string.', 400);
        }
        $cleanId = trim((string) $rawId);
        if ($cleanId === '' || strlen($cleanId) > 64) {
            json_error('Invalid operationId (must be 1..64 characters).', 400);
        }
        $opIds[$cleanId] = true;
    }
    $uniqueOpIds = array_keys($opIds);
    $placeholders = implode(',', array_fill(0, count($uniqueOpIds), '?'));

    $rowsByOpId = [];
    if ($isAdmin && $reqShopId === '') {
        $stmt = $pdo->prepare(
            "SELECT store_id, operation_id, operation_type, entity_id, result_json, committed_at
             FROM sync_operation_receipts
             WHERE operation_id IN ({$placeholders})"
        );
        $stmt->execute($uniqueOpIds);
        foreach ($stmt->fetchAll() as $row) {
            $oid = (string) $row['operation_id'];
            if (!isset($rowsByOpId[$oid]) || (string) $row['store_id'] === $opStoreScope) {
                $rowsByOpId[$oid] = $row;
            }
        }
    } else {
        $targetStore = $isAdmin && $reqShopId !== '' ? $reqShopId : $opStoreScope;
        $stmt = $pdo->prepare(
            "SELECT store_id, operation_id, operation_type, entity_id, result_json, committed_at
             FROM sync_operation_receipts
             WHERE store_id = ? AND operation_id IN ({$placeholders})"
        );
        $stmt->execute(array_merge([$targetStore], $uniqueOpIds));
        foreach ($stmt->fetchAll() as $row) {
            $rowsByOpId[(string) $row['operation_id']] = $row;
        }
    }

    $currentStoreRev = get_store_revision($pdo);
    $canViewCosts = can_view_financial_costs_for_auth($pdo, $auth);
    $receiptsMap = [];
    foreach ($uniqueOpIds as $oid) {
        if (!isset($rowsByOpId[$oid])) {
            $receiptsMap[$oid] = [
                'found' => false,
                'operationId' => $oid,
            ];
            continue;
        }
        $row = $rowsByOpId[$oid];
        $decoded = is_string($row['result_json'] ?? null) ? json_decode($row['result_json'], true) : [];
        $decodedArr = is_array($decoded) ? $decoded : [];
        authorize_operation_receipt_access($pdo, $auth, (string) $row['operation_type'], $decodedArr, (string) $row['store_id']);
        $redacted = redact_financial_costs_recursive($decodedArr, $canViewCosts);
        $receiptsMap[$oid] = [
            'found' => true,
            'operationId' => (string) $row['operation_id'],
            'operationType' => (string) $row['operation_type'],
            'entityId' => (string) $row['entity_id'],
            'storeRevision' => (int) ($redacted['storeRevision'] ?? $currentStoreRev),
            'committedAt' => (string) $row['committed_at'],
            'result' => $redacted,
        ];
    }

    json_ok([
        'storeRevision' => $currentStoreRev,
        'receipts' => !empty($receiptsMap) ? $receiptsMap : new stdClass(),
        'serverTime' => gmdate('c'),
    ]);
}

if ($method === 'POST' && $action === 'push_operations') {
    ensure_all_runtime_tables($pdo);
    ensure_sync_hybrid_tables($pdo);
    $rawBodyJson = null;
    $body = read_json_body($rawBodyJson);
    $rawBodyObj = is_string($rawBodyJson) && $rawBodyJson !== '' ? json_decode($rawBodyJson, false) : null;
    $rawObjOps = ($rawBodyObj instanceof stdClass && isset($rawBodyObj->operations) && is_array($rawBodyObj->operations))
        ? $rawBodyObj->operations
        : [];

    $contractVersion = trim((string) ($body['contractVersion'] ?? ''));
    if ($contractVersion !== '1.0') {
        json_error('Unsupported or missing contractVersion (expected "1.0").', 400);
    }
    try {
        $deviceId = validate_device_id_or_throw((string) ($body['deviceId'] ?? ''));
    } catch (InvalidArgumentException $e) {
        json_error($e->getMessage(), 400);
    }

    $rawOps = $body['operations'] ?? null;
    if (!is_array($rawOps) || empty($rawOps)) {
        json_error('operations must be a non-empty array.', 400);
    }
    if (count($rawOps) > 200) {
        json_error('operations exceeds maximum batch size of 200.', 400);
    }

    $supportedOpTypes = [
        'pos_bill', 'purchase_inward', 'allocate_stock', 'return_to_hq',
        'shop_transfer', 'collect_udhar', 'cancel_return_bill', 'vendor_payment',
        'record_pos_event', 'upsert_customer', 'upsert_product', 'upsert_shop_rates', 'stock_adjust',
        'upsert_eb_config', 'record_eb_bill', 'pay_eb_bill', 'upsert_staff_allocation',
    ];

    $indexedOps = [];
    foreach ($rawOps as $idx => $op) {
        if (!is_array($op)) {
            json_error("Invalid operation entry at index {$idx}.", 400);
        }
        $opId = trim((string) ($op['operationId'] ?? ''));
        if ($opId === '' || strlen($opId) > 64) {
            json_error("Invalid operationId at index {$idx}.", 400);
        }
        $opType = trim((string) ($op['opType'] ?? ''));
        if (!in_array($opType, $supportedOpTypes, true)) {
            json_error("Unsupported opType '{$opType}' at index {$idx}.", 400);
        }
        $rawSeq = $op['localSeq'] ?? null;
        if (!is_int($rawSeq) && !(is_string($rawSeq) && preg_match('/^\d+$/', $rawSeq))) {
            json_error("Invalid localSeq at index {$idx} (must be positive integer).", 400);
        }
        $localSeq = (int) $rawSeq;
        if ($localSeq <= 0) {
            json_error("Invalid localSeq at index {$idx} (must be > 0).", 400);
        }
        $opDev = trim((string) ($op['deviceId'] ?? $deviceId));
        if ($opDev !== $deviceId) {
            json_error("Operation deviceId '{$opDev}' at index {$idx} does not match batch deviceId '{$deviceId}'.", 400);
        }
        if (!isset($op['payload']) || !is_array($op['payload'])) {
            json_error("Operation payload at index {$idx} must be an object.", 400);
        }
        $rawOpObj = $rawObjOps[$idx] ?? null;
        $fpPayload = ($rawOpObj instanceof stdClass && isset($rawOpObj->payload) && ($rawOpObj->payload instanceof stdClass || is_array($rawOpObj->payload)))
            ? $rawOpObj->payload
            : $op['payload'];
        $indexedOps[] = [
            'idx' => $idx,
            'operationId' => $opId,
            'opType' => $opType,
            'localSeq' => $localSeq,
            'fingerprint' => isset($op['fingerprint']) && is_string($op['fingerprint']) ? trim($op['fingerprint']) : '',
            'payload' => $op['payload'],
            'fpPayload' => $fpPayload,
        ];
    }

    usort($indexedOps, static function (array $a, array $b): int {
        $cmp = $a['localSeq'] <=> $b['localSeq'];
        return $cmp !== 0 ? $cmp : ($a['idx'] <=> $b['idx']);
    });

    $opStoreScope = resolve_authenticated_store_scope($auth);
    $canViewCosts = can_view_financial_costs_for_auth($pdo, $auth);
    $latestRevision = get_store_revision($pdo);
    $maxCommittedSeq = 0;
    $results = [];

    foreach ($indexedOps as $op) {
        $opId = $op['operationId'];
        $opType = $op['opType'];
        $localSeq = $op['localSeq'];
        $submittedFp = strtolower($op['fingerprint']);
        $payload = $op['payload'];
        $fpPayload = $op['fpPayload'];

        try {
            if (isset($payload['operationId']) && trim((string) $payload['operationId']) !== '' && trim((string) $payload['operationId']) !== $opId) {
                throw new InvalidArgumentException('Payload operationId does not match operation envelope operationId.');
            }
            if ($submittedFp !== '') {
                if (!preg_match('/^[a-f0-9]{64}$/', $submittedFp)) {
                    throw new InvalidArgumentException('Operation fingerprint must be a 64-char lowercase SHA-256 hex digest.');
                }
                $contractFp = compute_contract_fingerprint($opType, $fpPayload);
                $srvFp = compute_request_fingerprint($opType, $fpPayload);
                $matchedFp = hash_equals($contractFp, $submittedFp) || hash_equals($srvFp, $submittedFp);
                if (!$matchedFp && $opType === 'record_pos_event') {
                    $evTypeFp = compute_request_fingerprint('record_pos_event:' . (string) ($payload['type'] ?? ''), $fpPayload);
                    $matchedFp = hash_equals($evTypeFp, $submittedFp);
                }
                if (!$matchedFp) {
                    throw new ApiHttpException('Operation payload does not match submitted SHA-256 fingerprint.', 409, 'PAYLOAD_FINGERPRINT_MISMATCH');
                }
            }

            $payload['operationId'] = $opId;
            unset($payload['opId']);

            $okHttp = 200;
            $fallbackEntityId = $opId;
            $txRes = [];

            if ($opType === 'pos_bill') {
                check_permission_or_throw($pdo, $auth, 'salesInformation');
                $okHttp = 201;
                $fallbackEntityId = (string) ($payload['id'] ?? $opId);
                $txRes = pos_bill_transaction($pdo, $auth, $payload);
            } elseif ($opType === 'purchase_inward') {
                check_permission_or_throw($pdo, $auth, 'purchaseInformation');
                $fallbackEntityId = (string) ($payload['purchase']['id'] ?? $opId);
                $txRes = purchase_inward_transaction($pdo, $auth, $payload, null, true);
            } elseif ($opType === 'allocate_stock') {
                if (($auth['level'] ?? '') !== 'Administrator') {
                    throw new ForbiddenException('Administrator permission required');
                }
                $fallbackEntityId = (string) ($payload['productId'] ?? $opId);
                $txRes = allocate_stock_transaction($pdo, $auth, $payload, null, true);
            } elseif ($opType === 'return_to_hq') {
                $txRes = return_to_hq_transaction($pdo, $auth, $payload, true);
            } elseif ($opType === 'shop_transfer') {
                $fallbackEntityId = (string) ($payload['transfer']['id'] ?? $opId);
                $txRes = shop_transfer_transaction($pdo, $auth, $payload, true);
            } elseif ($opType === 'collect_udhar') {
                $fallbackEntityId = (string) ($payload['payment']['id'] ?? $opId);
                $txRes = collect_udhar_transaction($pdo, $auth, $payload, true);
            } elseif ($opType === 'cancel_return_bill') {
                $fallbackEntityId = (string) ($payload['billId'] ?? $opId);
                $txRes = cancel_return_bill_transaction($pdo, $auth, $payload, true);
            } elseif ($opType === 'vendor_payment') {
                $fallbackEntityId = (string) ($payload['payment']['id'] ?? $opId);
                $txRes = vendor_payment_transaction($pdo, $auth, $payload, true);
            } elseif ($opType === 'record_pos_event') {
                $fallbackEntityId = (string) ($payload['data']['id'] ?? $opId);
                $txRes = record_pos_event_transaction($pdo, $auth, $payload, true);
            } elseif ($opType === 'upsert_customer') {
                $fallbackEntityId = strtoupper((string) ($payload['customer']['code'] ?? $opId));
                $txRes = upsert_customer_transaction($pdo, $auth, $payload, true);
            } elseif ($opType === 'upsert_product') {
                $fallbackEntityId = (string) ($payload['product']['id'] ?? $opId);
                $txRes = upsert_product_transaction($pdo, $auth, $payload, true);
            } elseif ($opType === 'upsert_shop_rates') {
                $fallbackEntityId = (string) ($payload['productId'] ?? $opId);
                $txRes = upsert_shop_rates_transaction($pdo, $auth, $payload, true);
            } elseif ($opType === 'stock_adjust') {
                $fallbackEntityId = (string) ($payload['productId'] ?? $opId);
                $txRes = stock_adjust_transaction($pdo, $auth, $payload, true);
            } elseif ($opType === 'upsert_eb_config') {
                $fallbackEntityId = (string) ($payload['config']['id'] ?? $opId);
                $txRes = upsert_eb_config_transaction($pdo, $auth, $payload, true);
            } elseif ($opType === 'record_eb_bill') {
                $fallbackEntityId = (string) ($payload['ebBill']['id'] ?? $opId);
                $txRes = record_eb_bill_transaction($pdo, $auth, $payload, true);
            } elseif ($opType === 'pay_eb_bill') {
                $fallbackEntityId = (string) ($payload['ebBill']['id'] ?? $opId);
                $txRes = pay_eb_bill_transaction($pdo, $auth, $payload, true);
            } elseif ($opType === 'upsert_staff_allocation') {
                $fallbackEntityId = (string) ($payload['allocation']['id'] ?? $opId);
                $txRes = upsert_staff_allocation_transaction($pdo, $auth, $payload, true);
            }

            $isDuplicate = !empty($txRes['idempotent']) || !empty($txRes['duplicate']) || !empty($txRes['alreadyCancelled']);
            $opRev = (int) ($txRes['storeRevision'] ?? $latestRevision);
            $receiptObj = sync_fetch_receipt_for_response(
                $pdo,
                $opStoreScope,
                $opId,
                $opType,
                $fallbackEntityId,
                $txRes,
                $opRev,
                $canViewCosts
            );
            $receiptRev = (int) ($receiptObj['storeRevision'] ?? $opRev);
            $latestRevision = max($latestRevision, $receiptRev);
            $maxCommittedSeq = max($maxCommittedSeq, $localSeq);

            $results[] = [
                'operationId' => $opId,
                'localSeq' => $localSeq,
                'opType' => $opType,
                'status' => $isDuplicate ? 'duplicate' : 'committed',
                'httpStatus' => $isDuplicate ? 200 : $okHttp,
                'receipt' => $receiptObj,
            ];
        } catch (ForbiddenException $e) {
            if ($pdo->inTransaction()) $pdo->rollBack();
            $results[] = [
                'operationId' => $opId,
                'localSeq' => $localSeq,
                'opType' => $opType,
                'status' => 'rejected',
                'httpStatus' => 403,
                'errorCode' => 'FORBIDDEN',
                'error' => $e->getMessage(),
            ];
        } catch (DomainException $e) {
            if ($pdo->inTransaction()) $pdo->rollBack();
            $msg = $e->getMessage();
            $errCode = (str_contains($msg, 'different payload') || str_contains(strtolower($msg), 'fingerprint'))
                ? 'PAYLOAD_FINGERPRINT_MISMATCH'
                : 'CONFLICT';
            $results[] = [
                'operationId' => $opId,
                'localSeq' => $localSeq,
                'opType' => $opType,
                'status' => 'conflict',
                'httpStatus' => 409,
                'errorCode' => $errCode,
                'error' => $msg,
            ];
        } catch (InvalidArgumentException $e) {
            if ($pdo->inTransaction()) $pdo->rollBack();
            $msg = $e->getMessage();
            $results[] = [
                'operationId' => $opId,
                'localSeq' => $localSeq,
                'opType' => $opType,
                'status' => 'rejected',
                'httpStatus' => 422,
                'errorCode' => sync_classify_validation_error($msg),
                'error' => $msg,
            ];
        } catch (ApiHttpException $e) {
            if ($pdo->inTransaction()) $pdo->rollBack();
            $statusStr = $e->httpStatus === 409 ? 'conflict' : 'rejected';
            $results[] = [
                'operationId' => $opId,
                'localSeq' => $localSeq,
                'opType' => $opType,
                'status' => $statusStr,
                'httpStatus' => $e->httpStatus,
                'errorCode' => $e->errorCode !== '' ? $e->errorCode : ($e->httpStatus === 409 ? 'CONFLICT' : 'VALIDATION_ERROR'),
                'error' => $e->getMessage(),
            ];
        } catch (Throwable $e) {
            if ($pdo->inTransaction()) $pdo->rollBack();
            error_log("Barakah push_operations error ({$opType}/{$opId}): " . $e->getMessage());
            $results[] = [
                'operationId' => $opId,
                'localSeq' => $localSeq,
                'opType' => $opType,
                'status' => 'rejected',
                'httpStatus' => 500,
                'errorCode' => 'INTERNAL_ERROR',
                'error' => 'Failed to process operation.',
            ];
        }
    }

    $latestRevision = max($latestRevision, get_store_revision($pdo));
    $checkpoint = upsert_sync_device_checkpoint(
        $pdo,
        $deviceId,
        $opStoreScope,
        (string) $auth['username'],
        $maxCommittedSeq,
        $latestRevision
    );

    json_ok([
        'storeRevision' => $latestRevision,
        'serverTime' => gmdate('c'),
        'checkpoint' => $checkpoint,
        'results' => $results,
    ]);
}

if ($method === 'POST' && ($action === '' || $action === 'batch')) {
    require_permission($pdo, $auth, 'salesInformation');
    ensure_bill_metadata_table($pdo);
    $body = read_json_body();
    $bills = $body['bills'] ?? [];
    if (!is_array($bills)) {
        json_error('Invalid bills array.', 400);
    }

    $syncedBillIds = [];
    $syncedOperations = [];
    $finalStoreRevision = get_store_revision($pdo);
    ensure_relational_stock_tables($pdo);
    ensure_sync_operation_receipts_table($pdo);
    $opStoreKey = resolve_authenticated_store_scope($auth);
    $mutexKeys = [];
    foreach ($bills as $b) {
        if (!is_array($b) || empty($b['id']) || empty($b['billNo'])) {
            continue;
        }
        $bOpId = extract_operation_id($b);
        if ($bOpId !== '') {
            $mutexKeys[$bOpId] = "pos_bill:{$opStoreKey}:{$bOpId}";
        }
    }
    ksort($mutexKeys, SORT_STRING);
    $acquiredMutexes = [];
    try {
        foreach ($mutexKeys as $mKey) {
            $acquired = acquire_operation_mutex($pdo, $mKey);
            if ($acquired !== '') {
                $acquiredMutexes[] = $acquired;
            }
        }
        $preparedReceiptMeta = [];
        foreach ($bills as $b) {
            if (!is_array($b) || empty($b['id']) || empty($b['billNo'])) {
                continue;
            }
            $bOpId = extract_operation_id($b);
            if ($bOpId === '') {
                continue;
            }
            $fpBody = $b;
            unset($fpBody['operationId'], $fpBody['opId'], $fpBody['syncGeneration'], $fpBody['payloadHash'], $fpBody['ownerUsername'], $fpBody['ownerLevel'], $fpBody['ownerShopId']);
            $preparedReceiptMeta[(string) $b['id']] = [
                'opId' => $bOpId,
                'fingerprint' => compute_request_fingerprint('pos_bill', $fpBody),
            ];
        }

        $commitPending = false;
        try {
            run_with_deadlock_retry($pdo, static function () use (
                $pdo,
                $auth,
                $bills,
                $opStoreKey,
                $preparedReceiptMeta,
                &$syncedBillIds,
                &$syncedOperations,
                &$finalStoreRevision,
                &$commitPending
            ): void {
                $syncedBillIds = [];
                $syncedOperations = [];
                $pendingReceiptWrites = [];
                $batchChangeEvents = [];
                $mutatedBatch = false;
                $pdo->beginTransaction();

                // Check all receipts upfront in canonical sorted operation_id order before acquiring business table locks
                $existingRecByBillId = [];
                $checkQueue = [];
                foreach ($bills as $b) {
                    if (!is_array($b) || empty($b['id']) || empty($b['billNo'])) {
                        continue;
                    }
                    $bid = (string) $b['id'];
                    if (isset($preparedReceiptMeta[$bid])) {
                        $checkQueue[$bid] = $preparedReceiptMeta[$bid];
                    }
                }
                uasort($checkQueue, static fn(array $a, array $b): int => strcmp($a['opId'], $b['opId']));
                foreach ($checkQueue as $bid => $meta) {
                    $existingRecByBillId[$bid] = check_sync_operation_receipt($pdo, $opStoreKey, $meta['opId'], 'pos_bill', $meta['fingerprint']);
                }

                foreach ($bills as $b) {
                    if (!is_array($b) || empty($b['id']) || empty($b['billNo'])) {
                        continue;
                    }
                    $bid = (string) $b['id'];
                    $bCopy = $b;
                    $bOpId = extract_operation_id($bCopy);
                    $bGen = isset($bCopy['syncGeneration']) && is_numeric($bCopy['syncGeneration']) ? (int) $bCopy['syncGeneration'] : 0;
                    $bHash = isset($bCopy['payloadHash']) && is_string($bCopy['payloadHash']) ? trim($bCopy['payloadHash']) : '';
                    $reqShopId = isset($bCopy['shopId']) ? trim((string) $bCopy['shopId']) : '';
                    $resolvedBillShopId = (($auth['level'] ?? '') === 'Administrator' && $reqShopId !== '')
                        ? $reqShopId
                        : (string) ($auth['shopId'] ?? '');

                    if ($bOpId !== '' && isset($existingRecByBillId[$bid]) && $existingRecByBillId[$bid] !== null) {
                        $syncedBillIds[] = $bid;
                        $syncedOperations[] = [
                            'id' => $bid,
                            'operationId' => $bOpId,
                            'generation' => $bGen,
                            'payloadHash' => $bHash,
                        ];
                        continue;
                    }

                    $res = upsert_pos_bill_record($pdo, $bCopy, $auth, false);
                    $mutatedBatch = $mutatedBatch || empty($res['unchangedRetry']);
                    if (empty($res['unchangedRetry']) && is_array($res['changeEvents'] ?? null)) {
                        foreach ($res['changeEvents'] as $cev) {
                            $batchChangeEvents[] = $cev;
                        }
                    }
                    if ($bOpId !== '') {
                        $pendingReceiptWrites[] = [
                            'opId' => $bOpId,
                            'fingerprint' => $preparedReceiptMeta[$bid]['fingerprint'],
                            'entityId' => $bid,
                            'payload' => [
                                'billNo' => (string) $bCopy['billNo'],
                                'shopId' => $resolvedBillShopId,
                                'unchangedRetry' => !empty($res['unchangedRetry']),
                                'editCount' => (int) ($res['editCount'] ?? 0),
                            ],
                        ];
                    }
                    $syncedBillIds[] = $bid;
                    $syncedOperations[] = [
                        'id' => $bid,
                        'operationId' => $bOpId,
                        'generation' => $bGen,
                        'payloadHash' => $bHash,
                    ];
                }

                $finalStoreRevision = $mutatedBatch ? bump_store_revision($pdo, $batchChangeEvents) : get_store_revision($pdo);
                usort($pendingReceiptWrites, static fn(array $a, array $b): int => strcmp($a['opId'], $b['opId']));
                foreach ($pendingReceiptWrites as $rw) {
                    $rwPayload = $rw['payload'];
                    $rwPayload['storeRevision'] = $finalStoreRevision;
                    record_sync_operation_receipt($pdo, $opStoreKey, $rw['opId'], 'pos_bill', $rw['fingerprint'], $rw['entityId'], $rwPayload);
                }

                $commitPending = true;
                $pdo->commit();
                $commitPending = false;
            }, 4, $commitPending);
        } catch (PDOException $e) {
            if (($commitPending || is_unknown_commit_outcome_pdo_exception($e) || (int) ($e->errorInfo[1] ?? 0) === 1062) && !empty($preparedReceiptMeta)) {
                $lookupPdo = $pdo;
                if (is_unknown_commit_outcome_pdo_exception($e)) {
                    try {
                        $lookupPdo = get_pdo();
                    } catch (Throwable) {
                        $lookupPdo = $pdo;
                    }
                }
                $recoveredBillIds = [];
                $recoveredOps = [];
                $recoveredRev = get_store_revision($lookupPdo);
                $allFound = true;
                foreach ($bills as $b) {
                    if (!is_array($b) || empty($b['id']) || empty($b['billNo'])) {
                        continue;
                    }
                    $bid = (string) $b['id'];
                    if (!isset($preparedReceiptMeta[$bid])) {
                        $allFound = false;
                        break;
                    }
                    $meta = $preparedReceiptMeta[$bid];
                    $existing = read_sync_operation_receipt_readonly($lookupPdo, $opStoreKey, $meta['opId'], 'pos_bill', $meta['fingerprint']);
                    if ($existing === null) {
                        $allFound = false;
                        break;
                    }
                    $bGen = isset($b['syncGeneration']) && is_numeric($b['syncGeneration']) ? (int) $b['syncGeneration'] : 0;
                    $bHash = isset($b['payloadHash']) && is_string($b['payloadHash']) ? trim($b['payloadHash']) : '';
                    $recoveredBillIds[] = $bid;
                    $recoveredOps[] = [
                        'id' => $bid,
                        'operationId' => $meta['opId'],
                        'generation' => $bGen,
                        'payloadHash' => $bHash,
                    ];
                    $recoveredRev = max($recoveredRev, (int) ($existing['result']['storeRevision'] ?? $recoveredRev));
                }
                if ($allFound && !empty($recoveredBillIds)) {
                    $syncedBillIds = $recoveredBillIds;
                    $syncedOperations = $recoveredOps;
                    $finalStoreRevision = $recoveredRev;
                } else {
                    throw $e;
                }
            } else {
                throw $e;
            }
        }
    } catch (ForbiddenException $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        json_error($e->getMessage(), 403);
    } catch (DomainException $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        json_error($e->getMessage(), 409);
    } catch (InvalidArgumentException $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        json_error($e->getMessage(), 422);
    } catch (Throwable $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        error_log('Barakah sync error: ' . $e->getMessage());
        json_error('Bulk sync failed.', 500);
    } finally {
        foreach (array_reverse($acquiredMutexes) as $mKey) {
            release_operation_mutex($pdo, $mKey);
        }
    }

    json_ok([
        'syncedBillIds' => $syncedBillIds,
        'syncedOperations' => $syncedOperations,
        'storeRevision' => $finalStoreRevision,
        'serverTime' => gmdate('c'),
    ]);
}

json_error('Unsupported sync route.', 405);
