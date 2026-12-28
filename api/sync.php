<?php
declare(strict_types=1);

require_once __DIR__ . '/db.php';

$pdo = get_pdo();
$auth = require_auth($pdo);

$method = $_SERVER['REQUEST_METHOD'] ?? 'GET';
$action = api_str($_GET['action'] ?? '', 'Action', 64);

if ($method === 'GET' && $action === 'catalog') {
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
        if (!empty($r['tax_slab_id'])) {
            $p['taxSlabId'] = $r['tax_slab_id'];
        }
        if (!empty($meta['baseUnitId'])) {
            $p['baseUnitId'] = $meta['baseUnitId'];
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
    $staff = fetch_all_staff_with_biometrics($pdo, $auth['level'] === 'Administrator');
    $attendanceLogs = fetch_all_attendance_logs($pdo);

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

if ($method === 'POST') {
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
        $pdo->beginTransaction();
        foreach ($bills as $b) {
            if (!is_array($b) || empty($b['id']) || empty($b['billNo'])) {
                continue;
            }
            $bOpId = extract_operation_id($b);
            $bGen = isset($b['syncGeneration']) && is_numeric($b['syncGeneration']) ? (int) $b['syncGeneration'] : 0;
            $bHash = isset($b['payloadHash']) && is_string($b['payloadHash']) ? trim($b['payloadHash']) : '';
            $reqShopId = isset($b['shopId']) ? trim((string) $b['shopId']) : '';
            $resolvedBillShopId = (($auth['level'] ?? '') === 'Administrator' && $reqShopId !== '')
                ? $reqShopId
                : (string) ($auth['shopId'] ?? '');
            if ($bOpId !== '') {
                $fpBody = $b;
                unset($fpBody['operationId'], $fpBody['opId'], $fpBody['syncGeneration'], $fpBody['payloadHash'], $fpBody['ownerUsername'], $fpBody['ownerLevel'], $fpBody['ownerShopId']);
                $bFp = compute_request_fingerprint('pos_bill', $fpBody);
                $existingRec = check_sync_operation_receipt($pdo, $opStoreKey, $bOpId, 'pos_bill', $bFp);
                if ($existingRec !== null) {
                    $syncedBillIds[] = (string) $b['id'];
                    $syncedOperations[] = [
                        'id' => (string) $b['id'],
                        'operationId' => $bOpId,
                        'generation' => $bGen,
                        'payloadHash' => $bHash,
                    ];
                    continue;
                }
                $res = upsert_pos_bill_record($pdo, $b, $auth);
                $finalStoreRevision = (int) ($res['storeRevision'] ?? $finalStoreRevision);
                $respPayload = [
                    'billNo' => (string) $b['billNo'],
                    'shopId' => $resolvedBillShopId,
                    'storeRevision' => $finalStoreRevision,
                    'unchangedRetry' => !empty($res['unchangedRetry']),
                    'editCount' => (int) ($res['editCount'] ?? 0),
                ];
                record_sync_operation_receipt($pdo, $opStoreKey, $bOpId, 'pos_bill', $bFp, (string) $b['id'], $respPayload);
                $syncedBillIds[] = (string) $b['id'];
                $syncedOperations[] = [
                    'id' => (string) $b['id'],
                    'operationId' => $bOpId,
                    'generation' => $bGen,
                    'payloadHash' => $bHash,
                ];
                continue;
            }
            $res = upsert_pos_bill_record($pdo, $b, $auth);
            $finalStoreRevision = (int) ($res['storeRevision'] ?? $finalStoreRevision);
            $syncedBillIds[] = (string) $b['id'];
            $syncedOperations[] = [
                'id' => (string) $b['id'],
                'operationId' => '',
                'generation' => $bGen,
                'payloadHash' => $bHash,
            ];
        }
        if (empty($syncedBillIds)) {
            $finalStoreRevision = get_store_revision($pdo);
        }

        $pdo->commit();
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
