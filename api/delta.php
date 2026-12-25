<?php
declare(strict_types=1);

require_once __DIR__ . '/db.php';

$pdo = get_pdo();
ensure_default_users_seeded($pdo);
$auth = require_auth($pdo);

$method = $_SERVER['REQUEST_METHOD'];
$action = $_GET['action'] ?? '';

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

    $expenses = array_map(static fn(array $r) => [
        'id' => $r['id'],
        'date' => $r['date'],
        'title' => $r['title'],
        'category' => $r['category'],
        'shopId' => $r['shop_id'],
        'amount' => (float) $r['amount'],
    ], $pdo->query('SELECT * FROM expenses ORDER BY date DESC')->fetchAll());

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

    $staffAdvances = array_map(static fn(array $r) => [
        'id' => $r['id'],
        'date' => $r['date'],
        'staffId' => $r['staff_id'],
        'staffName' => $r['staff_name'],
        'amount' => (float) $r['amount'],
        'method' => $r['method'],
        'note' => $r['note'],
    ], $pdo->query('SELECT * FROM staff_advances ORDER BY date DESC')->fetchAll());

    $shopTransfers = fetch_all_shop_transfers($pdo);
    $shops = fetch_all_shops_with_biometrics($pdo);
    $shifts = fetch_all_shifts($pdo);
    $staff = fetch_all_staff_with_biometrics($pdo, false);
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
    $pdo->exec('COMMIT');
    } catch (Throwable $e) {
        if ($pdo->inTransaction()) {
            $pdo->exec('ROLLBACK');
        }
        throw $e;
    }

    json_ok(['storeRevision' => $liveRevision, 'live' => $livePayload]);
}

if ($method === 'POST' && $action === 'record_pos_event') {
    $body = read_json_body();
    $type = (string) ($body['type'] ?? '');
    $data = $body['data'] ?? [];
    if (!is_array($data)) {
        json_error('Invalid event data.', 400);
    }

    $shopId = ($auth['level'] === 'Administrator' && !empty($data['shopId']))
        ? (string) $data['shopId']
        : (string) $auth['shopId'];

    if ($type === 'sales_return') {
        require_permission($pdo, $auth, 'salesReturnInformation');
    } elseif ($type === 'customer_receipt') {
        require_permission($pdo, $auth, 'receiptInformation');
    }

    ensure_relational_stock_tables($pdo);
    $rawEventOpId = extract_operation_id($body);
    $eventIdHint = trim((string) ($data['id'] ?? ''));
    $operationId = $rawEventOpId !== '' ? $rawEventOpId : ($eventIdHint !== '' ? substr($type . ':' . $eventIdHint, 0, 64) : '');
    $opStoreKey = resolve_authenticated_store_scope($auth);
    $fpBody = $body;
    unset($fpBody['operationId'], $fpBody['opId']);
    $fingerprint = compute_request_fingerprint('record_pos_event:' . $type, $fpBody);
    $opMutex = $operationId !== '' ? acquire_operation_mutex($pdo, "delta:{$opStoreKey}:{$operationId}") : '';
    $pdo->beginTransaction();
    try {
        if ($operationId !== '') {
            $replayed = check_sync_operation_receipt($pdo, $opStoreKey, $operationId, 'record_pos_event', $fingerprint);
            if ($replayed !== null) {
                $curRev = get_store_revision($pdo);
                $pdo->commit();
                release_operation_mutex($pdo, $opMutex);
                $replayRes = is_array($replayed['result'] ?? null) ? $replayed['result'] : ['recorded' => $type];
                $replayRes['idempotent'] = true;
                $replayRes['storeRevision'] = (int) ($replayRes['storeRevision'] ?? $curRev);
                json_ok($replayRes);
            }
        }
        if ($type === 'sales_return') {
            $retId = (string) ($data['id'] ?? ('sr-' . time()));
            $selRetExists = $pdo->prepare('SELECT id FROM sales_returns WHERE id = ? LIMIT 1 FOR UPDATE');
            $selRetExists->execute([$retId]);
            $retAlreadyExists = (bool) $selRetExists->fetchColumn();

            $stmt = $pdo->prepare(
                'INSERT INTO sales_returns (id, return_no, original_bill_no, date, shop_id, shop_name, customer_name, amount, reason)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE amount = VALUES(amount), reason = VALUES(reason)'
            );
            $stmt->execute([
                $retId,
                (string) ($data['returnNo'] ?? 'SR'),
                (string) ($data['originalBillNo'] ?? ''),
                (string) ($data['date'] ?? date('Y-m-d')),
                $shopId,
                (string) ($data['shopName'] ?? 'Barakah Main Store'),
                (string) ($data['customerName'] ?? 'CASH'),
                (float) ($data['amount'] ?? 0),
                (string) ($data['reason'] ?? 'POS Sales Return'),
            ]);

            if (!$retAlreadyExists) {
                $restockItems = is_array($data['restockItems'] ?? null) ? $data['restockItems'] : [];
                if (!empty($restockItems)) {
                    ensure_relational_stock_tables($pdo);
                    $erpStateRet = load_app_setting_json($pdo, 'erp_state');
                    $erpBaseUnitsRet = is_array($erpStateRet['baseUnits'] ?? null) ? $erpStateRet['baseUnits'] : [];
                    $selP = $pdo->prepare('SELECT unit, extra_rates_json, shop_stocks_json FROM products WHERE id = ? FOR UPDATE');
                    $updP = $pdo->prepare('UPDATE products SET current_stock = ?, shop_stocks_json = ? WHERE id = ?');
                    foreach ($restockItems as $ri) {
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
                            (string) ($auth['username'] ?? 'POS'),
                            'Sales Return #' . (string) ($data['returnNo'] ?? $retId)
                        );
                    }
                }
                $retCustCode = strtoupper(trim((string) ($data['customerCode'] ?? '')));
                $retAmt = max(0.0, (float) ($data['amount'] ?? 0));
                if ($retCustCode !== '' && $retCustCode !== 'F1' && $retAmt > 0.0) {
                    $pdo->prepare('UPDATE customers SET balance = GREATEST(0, balance - ?) WHERE UPPER(code) = ?')
                        ->execute([$retAmt, $retCustCode]);
                }
            }
        } elseif ($type === 'expense') {
            $expId = trim((string) ($data['id'] ?? ('exp-' . time())));
            if ($expId === '') {
                throw new InvalidArgumentException('Expense ID is required.');
            }
            $expAmt = parse_supported_decimal($data['amount'] ?? 0, 'Expense amount', 2, 9999999999.99, false);
            $stmt = $pdo->prepare(
                'INSERT INTO expenses (id, date, title, category, shop_id, amount)
                 VALUES (?, ?, ?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE amount = VALUES(amount), title = VALUES(title), shop_id = VALUES(shop_id)'
            );
            $stmt->execute([
                $expId,
                (string) ($data['date'] ?? date('Y-m-d')),
                (string) ($data['title'] ?? 'POS Expense'),
                (string) ($data['category'] ?? 'POS'),
                $shopId,
                $expAmt,
            ]);
        } elseif ($type === 'denomination') {
            $denId = trim((string) ($data['id'] ?? ('denom-' . time())));
            if ($denId === '') {
                throw new InvalidArgumentException('Denomination ID is required.');
            }
            $notesTotal = parse_supported_decimal($data['notesTotal'] ?? 0, 'Notes total', 2, 9999999999.99, true);
            $paidIn = parse_supported_decimal($data['paidIn'] ?? 0, 'Paid in', 2, 9999999999.99, true);
            $paidOut = parse_supported_decimal($data['paidOut'] ?? 0, 'Paid out', 2, 9999999999.99, true);
            $closingNet = parse_supported_decimal($data['closingNet'] ?? 0, 'Closing net cash', 2, 9999999999.99, true);
            $denShopId = trim($shopId);
            if ($denShopId === '') {
                throw new InvalidArgumentException('Shop ID is required for cash denomination tally.');
            }
            $stmt = $pdo->prepare(
                'INSERT INTO denomination_logs (id, date, shop_id, cashier, notes_total, paid_in, paid_out, closing_net, note)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE notes_total = VALUES(notes_total), closing_net = VALUES(closing_net), shop_id = VALUES(shop_id)'
            );
            $stmt->execute([
                $denId,
                (string) ($data['date'] ?? date('Y-m-d')),
                $denShopId,
                (string) ($data['cashier'] ?? $auth['username']),
                $notesTotal,
                $paidIn,
                $paidOut,
                $closingNet,
                (string) ($data['note'] ?? ''),
            ]);
        } elseif ($type === 'customer_receipt') {
            $custCode = strtoupper(trim((string) ($data['customerCode'] ?? '')));
            if ($custCode === '' || $custCode === 'F1') {
                throw new InvalidArgumentException('Valid customer code is required for Udhar receipt.');
            }
            $amt = parse_supported_decimal($data['amount'] ?? 0, 'Receipt amount', 2, 9999999999.99, false);
            $payId = trim((string) ($data['id'] ?? ('cpay-' . time())));
            if ($payId === '') {
                throw new InvalidArgumentException('Receipt payment ID is required.');
            }
            $phaseRaw = strtoupper(trim((string) ($data['receiptPhase'] ?? 'RECOVERY')));
            $receiptPhase = in_array($phaseRaw, ['UPFRONT', 'RECOVERY'], true) ? $phaseRaw : 'RECOVERY';

            $sel = $pdo->prepare('SELECT code, balance, name, phone1 FROM customers WHERE UPPER(code) = ? LIMIT 1 FOR UPDATE');
            $sel->execute([$custCode]);
            $cust = $sel->fetch();
            if (!$cust) {
                throw new InvalidArgumentException("Customer '{$custCode}' not found.");
            }

            $selPay = $pdo->prepare('SELECT id FROM customer_payments WHERE id = ? LIMIT 1 FOR UPDATE');
            $selPay->execute([$payId]);
            $alreadyRecorded = (bool) $selPay->fetchColumn();
            if ($alreadyRecorded) {
                throw new DomainException("Duplicate receipt ID '{$payId}' detected.");
            }

            $curBalPaise = to_paise($cust['balance'] ?? 0);
            $amtPaise = to_paise($amt);
            if ($amtPaise > $curBalPaise) {
                throw new InvalidArgumentException(sprintf('Receipt amount ₹%.2f exceeds outstanding Udhar balance ₹%.2f.', from_paise($amtPaise), from_paise($curBalPaise)));
            }
            $newBal = from_paise(max(0, $curBalPaise - $amtPaise));
            $pdo->prepare('UPDATE customers SET balance = ? WHERE code = ?')->execute([$newBal, (string) $cust['code']]);

            // Settle unpaid bills FIFO for this customer so bill pending_amount stays in sync with balance
            $remToSettlePaise = $amtPaise;
            $settledBillNos = [];
            $selBills = $pdo->prepare('SELECT id, bill_no, paid_amount, pending_amount FROM bills WHERE UPPER(customer_code) = ? AND pending_amount > 0 AND status <> \'Cancelled\' ORDER BY date ASC, id ASC FOR UPDATE');
            $selBills->execute([$custCode]);
            $updBillStmt = $pdo->prepare('UPDATE bills SET paid_amount = ?, pending_amount = ?, status = ? WHERE id = ?');
            foreach ($selBills->fetchAll() as $ub) {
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
            $ins = $pdo->prepare(
                'INSERT INTO customer_payments (id, date, time, customer_code, customer_name, customer_phone, bill_no, shop_id, amount, method, balance_after, note, receipt_phase, received_by, operation_id)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
            );
            $ins->execute([
                $payId,
                (string) ($data['date'] ?? date('Y-m-d')),
                (string) ($data['time'] ?? date('h:i A')),
                (string) $cust['code'],
                (string) ($cust['name'] ?? ($data['customerName'] ?? $custCode)),
                (string) ($cust['phone1'] ?? ''),
                $effectiveBillNo,
                $shopId !== '' ? $shopId : null,
                from_paise($amtPaise),
                $methodClean,
                $newBal,
                (string) ($data['note'] ?? 'POS Receipt Entry'),
                $receiptPhase,
                (string) $auth['username'],
                $operationId !== '' ? $operationId : null,
            ]);
        } else {
            if ($pdo->inTransaction()) $pdo->rollBack();
            release_operation_mutex($pdo, $opMutex);
            json_error('Unknown POS event type.', 400);
        }

        $rev = bump_store_revision($pdo);
        $entityId = (string) ($data['id'] ?? ($type . '-' . $opStoreKey));
        if ($operationId !== '') {
            record_sync_operation_receipt($pdo, $opStoreKey, $operationId, 'record_pos_event', $fingerprint, $entityId, ['recorded' => $type, 'storeRevision' => $rev]);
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
    } catch (PDOException $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        release_operation_mutex($pdo, $opMutex);
        if ((int) ($e->errorInfo[1] ?? 0) === 1062) {
            if ($operationId !== '') {
                try {
                    $won = read_sync_operation_receipt_readonly($pdo, $opStoreKey, $operationId, 'record_pos_event', $fingerprint);
                    if ($won !== null) {
                        $replayRes = is_array($won['result'] ?? null) ? $won['result'] : ['recorded' => $type];
                        $replayRes['idempotent'] = true;
                        $replayRes['storeRevision'] = (int) ($replayRes['storeRevision'] ?? get_store_revision($pdo));
                        json_ok($replayRes);
                    }
                } catch (DomainException $de) {
                    json_error($de->getMessage(), 409);
                }
            }
            json_error('Duplicate record ID conflict detected; refresh before retrying.', 409);
        }
        error_log('Barakah POS event PDO error: ' . $e->getMessage());
        json_error('Failed to record POS event.', 500);
    } catch (Throwable $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        release_operation_mutex($pdo, $opMutex);
        error_log('Barakah POS event error: ' . $e->getMessage());
        json_error('Failed to record POS event.', 500);
    }
    release_operation_mutex($pdo, $opMutex);

    json_ok(['recorded' => $type, 'storeRevision' => $rev]);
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
    if ($auth['level'] !== 'Administrator') {
        require_permission($pdo, $auth, 'stockUpdate');
    }
    $body = read_json_body();
    $productId = (string) ($body['productId'] ?? '');
    $shopId = ($auth['level'] === 'Administrator' && !empty($body['shopId']))
        ? (string) $body['shopId']
        : (string) ($auth['shopId'] ?? '');
    if ($productId === '' || $shopId === '') {
        json_error('Invalid Shop → HQ return payload.', 400);
    }

    ensure_all_runtime_tables($pdo);
    $opStoreKey = resolve_authenticated_store_scope($auth);
    $rawOpId = extract_operation_id($body);
    $operationId = $rawOpId;
    $fpPayload = $body;
    unset($fpPayload['operationId'], $fpPayload['opId']);
    $fingerprint = $operationId !== '' ? compute_request_fingerprint('return_to_hq', $fpPayload) : '';
    $opMutex = $operationId !== '' ? acquire_operation_mutex($pdo, "delta:{$opStoreKey}:{$operationId}") : '';

    $pdo->beginTransaction();
    try {
        if ($operationId !== '') {
            $replayed = check_sync_operation_receipt($pdo, $opStoreKey, $operationId, 'return_to_hq', $fingerprint);
            if ($replayed !== null) {
                $curRev = get_store_revision($pdo);
                $pdo->commit();
                release_operation_mutex($pdo, $opMutex);
                $replayRes = is_array($replayed['result'] ?? null) ? $replayed['result'] : ['action' => 'return_to_hq'];
                $replayRes['idempotent'] = true;
                $replayRes['storeRevision'] = (int) ($replayRes['storeRevision'] ?? $curRev);
                json_ok($replayRes);
            }
        }
        $retId = array_key_exists('id', $body) ? trim((string) $body['id']) : '';
        if (array_key_exists('id', $body) && $retId === '') {
            throw new InvalidArgumentException('Return reference ID cannot be empty.');
        }
        if ($retId !== '') {
            $selExistingRet = $pdo->prepare('SELECT id FROM stock_allocations WHERE id = ? LIMIT 1 FOR UPDATE');
            $selExistingRet->execute([$retId]);
            if ($selExistingRet->fetchColumn()) {
                $curRev = get_store_revision($pdo);
                $pdo->commit();
                release_operation_mutex($pdo, $opMutex);
                json_ok(['action' => 'return_to_hq', 'idempotent' => true, 'storeRevision' => $curRev]);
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
            $pdo->rollBack();
            release_operation_mutex($pdo, $opMutex);
            json_error('Product not found.', 404);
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
            $ratio = get_unit_factor_ratio_php($selectedUnit, $baseUnit, max(1.0, (float) ($prodRow['box_size'] ?? 1.0)), $baseUnits, $baseUnitId);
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
        record_stock_movement($pdo, 'SHOP_TO_HQ_RETURN', $productId, $shopId, 'HQ', from_milli($reqMilli), $retId, (string) $auth['username'], $note, $retLotNo, $retDate);

        $rev = bump_store_revision($pdo);
        $resPayload = ['action' => 'return_to_hq', 'centralStock' => $nextCentral, 'currentStock' => $nextAllShop, 'storeRevision' => $rev];
        if ($operationId !== '') {
            record_sync_operation_receipt($pdo, $opStoreKey, $operationId, 'return_to_hq', $fingerprint, $retId, $resPayload);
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
    } catch (PDOException $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        release_operation_mutex($pdo, $opMutex);
        if ($operationId !== '' && (int) ($e->errorInfo[1] ?? 0) === 1062) {
            try {
                $won = read_sync_operation_receipt_readonly($pdo, $opStoreKey, $operationId, 'return_to_hq', $fingerprint);
                if ($won !== null) {
                    $replayRes = is_array($won['result'] ?? null) ? $won['result'] : ['action' => 'return_to_hq'];
                    $replayRes['idempotent'] = true;
                    $replayRes['storeRevision'] = (int) ($replayRes['storeRevision'] ?? get_store_revision($pdo));
                    json_ok($replayRes);
                }
            } catch (DomainException $de) {
                json_error($de->getMessage(), 409);
            }
        }
        error_log('Barakah shop return error: ' . $e->getMessage());
        json_error('Failed to process Shop → HQ return.', 500);
    } catch (Throwable $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        release_operation_mutex($pdo, $opMutex);
        error_log('Barakah shop return error: ' . $e->getMessage());
        json_error('Failed to process Shop → HQ return.', 500);
    }
    release_operation_mutex($pdo, $opMutex);
    json_ok($resPayload);
}

if ($method === 'POST' && $action === 'upsert_product') {
    if ($auth['level'] !== 'Administrator') {
        json_error('Only Administrator can create or edit Product Masters and pricing.', 403);
    }
    $body = read_json_body();
    $p = $body['product'] ?? null;
    if (!is_array($p) || empty($p['id'])) {
        json_error('Invalid product payload.', 400);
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
        json_error($e->getMessage(), 422);
    }

    $opStoreScope = resolve_authenticated_store_scope($auth);
    $opId = extract_operation_id($body);
    $opFingerprint = $opId !== '' ? compute_request_fingerprint('upsert_product', $body) : '';
    ensure_all_runtime_tables($pdo);
    $opMutex = $opId !== '' ? acquire_operation_mutex($pdo, "{$opStoreScope}::{$opId}") : '';
    try {
        $pdo->beginTransaction();
        if ($opId !== '') {
            $existingReceipt = check_sync_operation_receipt($pdo, $opStoreScope, $opId, 'upsert_product', $opFingerprint);
            if ($existingReceipt !== null) {
                $pdo->commit();
                release_operation_mutex($pdo, $opMutex);
                $opMutex = '';
                json_ok(array_merge(['action' => 'upsert_product', 'idempotent' => true, 'operationId' => $opId, 'receipt' => $existingReceipt], $existingReceipt['result']));
            }
        }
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

        if ($existingProdRow) {
            // Amendment #2: Prevent subsequent replenishment via product edit from bypassing purchase/transfer accounting.
            $oldHqMilli = to_milli((float) ($existingProdRow['central_stock'] ?? 0));
            $newHqMilli = to_milli($cleanCentralQty);
            if ($newHqMilli > $oldHqMilli && empty($body['allowHqAuditAdjustment'])) {
                throw new InvalidArgumentException('Use Add Stock / Purchase Receiving or Transfer Stock to add HQ inventory to an existing product.');
            }
            if (empty($body['preserveShopStocks'])) {
                $oldShopMap = json_decode((string) ($existingProdRow['shop_stocks_json'] ?? '{}'), true);
                if (!is_array($oldShopMap)) $oldShopMap = [];
                foreach ($shopStocks as $sid => $sqty) {
                    $newShopMilli = to_milli((float) $sqty);
                    $oldShopMilli = to_milli((float) ($oldShopMap[$sid] ?? 0));
                    if ($newShopMilli > $oldShopMilli) {
                        throw new InvalidArgumentException('Use Purchase Receiving or Transfer Stock to add shop inventory to an existing product.');
                    }
                }
            }
        } else {
            // New Product: validate any initial opening stock locations and discrete precision.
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
        $actor = (string) ($auth['username'] ?? 'SYSTEM');
        $prodName = (string) ($p['name'] ?? $p['id']);
        $unitLbl = $prodBaseUnit;
        if (!$existingProdRow) {
            // Amendment #2: Record explicit OPENING_STOCK movement & audit entry without fabricating purchases or payables.
            $openingDate = trim((string) ($body['openingDate'] ?? '')) ?: date('Y-m-d');
            if (to_milli($cleanCentralQty) > 0) {
                record_stock_movement(
                    $pdo, 'OPENING_STOCK', (string) $p['id'], 'OPENING_BALANCE', 'HQ',
                    $cleanCentralQty, (string) $p['id'], $actor,
                    sprintf('Opening HQ stock %.3g %s', $cleanCentralQty, $unitLbl),
                    null, $openingDate
                );
                record_admin_audit_log(
                    $pdo, 'product', (string) $p['id'], 'OPENING_STOCK', $actor,
                    sprintf('%s: Opening HQ Stock %.3g %s (valuation @ ₹%.2f)', $prodName, $cleanCentralQty, $unitLbl, $cleanPurchasePrice),
                    ['centralStock' => 0], ['centralStock' => $cleanCentralQty, 'purchasePrice' => $cleanPurchasePrice]
                );
            }
            foreach ($shopStocks as $sid => $sqty) {
                if (to_milli((float) $sqty) <= 0) continue;
                record_stock_movement(
                    $pdo, 'OPENING_STOCK', (string) $p['id'], 'OPENING_BALANCE', (string) $sid,
                    (float) $sqty, (string) $p['id'], $actor,
                    sprintf('Opening shop stock at %s: %.3g %s', $sid, (float) $sqty, $unitLbl),
                    null, $openingDate
                );
                record_admin_audit_log(
                    $pdo, 'product', (string) $p['id'], 'OPENING_STOCK', $actor,
                    sprintf('%s: Opening Shop %s Stock %.3g %s (valuation @ ₹%.2f)', $prodName, $sid, (float) $sqty, $unitLbl, $cleanPurchasePrice),
                    ['shopId' => $sid, 'qty' => 0], ['shopId' => $sid, 'qty' => (float) $sqty, 'purchasePrice' => $cleanPurchasePrice]
                );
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
                    $pdo,
                    'HQ_CORRECTION',
                    (string) $p['id'],
                    $fromLoc,
                    $toLoc,
                    $deltaHq,
                    null,
                    $actor,
                    sprintf('HQ Stock changed %.3g -> %.3g %s', $oldHq, $newHq, $unitLbl)
                );
                record_admin_audit_log(
                    $pdo,
                    'product',
                    (string) $p['id'],
                    'HQ_CORRECTION',
                    $actor,
                    sprintf('%s: HQ Stock %.3g -> %.3g %s', $prodName, $oldHq, $newHq, $unitLbl),
                    ['centralStock' => $oldHq],
                    ['centralStock' => $newHq]
                );
            }
            if (!empty($auditDiff['priceChanges'])) {
                record_admin_audit_log(
                    $pdo,
                    'product',
                    (string) $p['id'],
                    'PRICE_CHANGE',
                    $actor,
                    sprintf('%s: Master/Sub-Master price updated (%d field(s))', $prodName, count($auditDiff['priceChanges'])),
                    array_map(static fn(array $c) => $c['old'], $auditDiff['priceChanges']),
                    array_map(static fn(array $c) => $c['new'], $auditDiff['priceChanges'])
                );
            }
        }
        $rev = bump_store_revision($pdo);
        $receiptResult = ['id' => (string) $p['id'], 'storeRevision' => $rev];
        if ($opId !== '') {
            record_sync_operation_receipt($pdo, $opStoreScope, $opId, 'upsert_product', $opFingerprint, (string) $p['id'], $receiptResult);
        }
        $pdo->commit();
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
                $wonReceipt = read_sync_operation_receipt_readonly($pdo, $opStoreScope, $opId, 'upsert_product', $opFingerprint);
                if ($wonReceipt !== null) {
                    release_operation_mutex($pdo, $opMutex);
                    $opMutex = '';
                    json_ok(array_merge(['action' => 'upsert_product', 'idempotent' => true, 'operationId' => $opId, 'receipt' => $wonReceipt], $wonReceipt['result']));
                }
            } catch (DomainException $de) {
                release_operation_mutex($pdo, $opMutex);
                $opMutex = '';
                json_error($de->getMessage(), 409);
            }
        }
        release_operation_mutex($pdo, $opMutex);
        $opMutex = '';
        error_log('Barakah upsert_product PDO error: ' . $e->getMessage());
        json_error('Failed to save product.', 500);
    } catch (Throwable $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        release_operation_mutex($pdo, $opMutex);
        $opMutex = '';
        error_log('Barakah upsert_product error: ' . $e->getMessage());
        json_error('Failed to save product.', 500);
    } finally {
        release_operation_mutex($pdo, $opMutex);
    }
    json_ok(array_merge(['action' => 'upsert_product', 'operationId' => $opId ?: null], $receiptResult));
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
            $shopStocks = is_array($p['shopStocks'] ?? null) ? $p['shopStocks'] : [];
            $allShopStock = sum_shop_stocks($shopStocks);
            $stmtProd->execute([
                (string) $p['id'], (string) ($p['code'] ?? ''), (string) ($p['name'] ?? ''), (string) ($p['tamilName'] ?? ''),
                (string) ($p['category'] ?? 'Groceries'), (string) ($p['unit'] ?? 'Nos'), (float) ($p['boxSize'] ?? 1),
                (float) ($p['purchasePrice'] ?? 0), (float) ($p['mrp'] ?? 0), (float) ($p['rate'] ?? 0),
                (float) ($p['wholesaleRate'] ?? 0), (float) ($p['branchRate'] ?? 0),
                encode_product_meta($p),
                $allShopStock, (float) ($p['lowStockThreshold'] ?? 10), (float) ($p['centralStock'] ?? 0),
                json_encode(json_object_or_empty($shopStocks), JSON_UNESCAPED_UNICODE),
                (string) ($p['barcode'] ?? ''), $p['taxSlabId'] ?? null, (int) ($p['lastSoldDaysAgo'] ?? 0),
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
        $rev = bump_store_revision($pdo);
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
    if ($auth['level'] !== 'Administrator') {
        json_error('Only Administrator can update per-shop selling prices.', 403);
    }
    $body = read_json_body();
    $productId = (string) ($body['productId'] ?? '');
    $incomingRates = $body['shopRates'] ?? null;
    if ($productId === '' || !is_array($incomingRates)) {
        json_error('Invalid shopRates payload.', 400);
    }

    ensure_relational_stock_tables($pdo);
    $pdo->beginTransaction();
    try {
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
                (string) ($auth['username'] ?? 'SYSTEM'),
                sprintf('%s: Per-shop price updated', (string) ($row['name'] ?? $productId)),
                $oldShopRatesSnapshot,
                $mergedShopRates
            );
        }
        $rev = bump_store_revision($pdo);
        $pdo->commit();
    } catch (InvalidArgumentException $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        json_error($e->getMessage(), 422);
    } catch (Throwable $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        error_log('Barakah upsert_shop_rates error: ' . $e->getMessage());
        json_error('Failed to update shop rates.', 500);
    }
    json_ok(['action' => 'upsert_shop_rates', 'productId' => $productId, 'storeRevision' => $rev]);
}

if ($method === 'POST' && $action === 'purchase_inward') {
    require_permission($pdo, $auth, 'purchaseInformation');
    $body = read_json_body();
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
    if ($createProduct && $auth['level'] !== 'Administrator') {
        json_error('Only Administrator can create new shared Master products.', 403);
    }

    ensure_all_runtime_tables($pdo);
    $opStoreKey = resolve_authenticated_store_scope($auth);
    $rawOpId = extract_operation_id($body);
    $operationId = $rawOpId !== ''
        ? $rawOpId
        : ($purId !== '' ? substr('pur:' . $purId, 0, 64) : '');
    $fpPayload = $body;
    unset($fpPayload['operationId'], $fpPayload['opId']);
    $fingerprint = $operationId !== '' ? compute_request_fingerprint('purchase_inward', $fpPayload) : '';
    $opMutex = $operationId !== '' ? acquire_operation_mutex($pdo, "delta:{$opStoreKey}:{$operationId}") : '';

    $pdo->beginTransaction();
    try {
        if ($operationId !== '') {
            $replayed = check_sync_operation_receipt($pdo, $opStoreKey, $operationId, 'purchase_inward', $fingerprint);
            if ($replayed !== null) {
                $curRev = get_store_revision($pdo);
                $pdo->commit();
                release_operation_mutex($pdo, $opMutex);
                $replayRes = is_array($replayed['result'] ?? null) ? $replayed['result'] : ['action' => 'purchase_inward'];
                $replayRes['idempotent'] = true;
                $replayRes['duplicate'] = true;
                $replayRes['storeRevision'] = (int) ($replayRes['storeRevision'] ?? $curRev);
                json_ok($replayRes);
            }
        }

        if ($purId === '') {
            $purId = $operationId !== ''
                ? ('pur-' . substr(hash('sha256', $operationId), 0, 20))
                : ('pur-' . time() . '-' . random_int(100, 999));
        }
        $selExistingPur = $pdo->prepare('SELECT id FROM purchases WHERE id = ? LIMIT 1 FOR UPDATE');
        $selExistingPur->execute([$purId]);
        if ($selExistingPur->fetchColumn()) {
            $curRev = get_store_revision($pdo);
            $pdo->commit();
            release_operation_mutex($pdo, $opMutex);
            json_ok(['action' => 'purchase_inward', 'duplicate' => true, 'idempotent' => true, 'storeRevision' => $curRev]);
        }

        // Validate destination location (HQ / Central or Active Shop)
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
            if ($auth['level'] !== 'Administrator' && $targetLocation !== (string) ($auth['shopId'] ?? '')) {
                $pdo->rollBack();
                release_operation_mutex($pdo, $opMutex);
                json_error('Shop staff can only receive supplier stock into their assigned branch.', 403);
            }
        } elseif ($auth['level'] !== 'Administrator') {
            $pdo->rollBack();
            release_operation_mutex($pdo, $opMutex);
            json_error('Only Administrator can receive supplier stock into HQ Warehouse.', 403);
        }

        // Lock Vendor row first
        $selVen = $pdo->prepare('SELECT id, name, total_purchased, total_paid, balance_due FROM vendors WHERE id = ? LIMIT 1 FOR UPDATE');
        $selVen->execute([$vendorId]);
        $venRow = $selVen->fetch();
        if (!$venRow) {
            throw new InvalidArgumentException(sprintf('Supplier "%s" not found in Supplier Masters.', $vendorId));
        }

        // Optional atomic New Product creation inside same transaction (with zero initial stock before purchase addition)
        if ($createProduct) {
            $selDupProd = $pdo->prepare('SELECT id FROM products WHERE id = ? OR (code <> \'\' AND code = ?) LIMIT 1 FOR UPDATE');
            $selDupProd->execute([$productId, trim((string) ($prod['code'] ?? ''))]);
            if ($selDupProd->fetchColumn()) {
                throw new DomainException("Product ID or code already exists. Use Existing Product mode to receive stock.");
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

        // Lock authoritative Product row
        $selProd = $pdo->prepare(
            'SELECT id, code, name, unit, box_size, purchase_price, extra_rates_json, central_stock, current_stock, shop_stocks_json FROM products WHERE id = ? LIMIT 1 FOR UPDATE'
        );
        $selProd->execute([$productId]);
        $prodRow = $selProd->fetch();
        if (!$prodRow) {
            throw new InvalidArgumentException(sprintf('Product "%s" not found in Product Masters.', $productId));
        }

        $erpState = load_erp_state_for_update($pdo);
        $baseUnits = is_array($erpState['baseUnits'] ?? null) ? $erpState['baseUnits'] : [];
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

        // Update destination balance ONLY (Amendment #4: direct shop receipt leaves HQ unchanged; HQ leaves shop unchanged)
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

        // Update Vendor financial balances using server-authoritative paise math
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
            $purId, $invoiceNo, $purDate, $vendorId, $clip($vendorName, 160),
            $productId, $clip($prodName, 180),
            $packType, $clip($calc['selectedUnit'], 40),
            $calc['packCount'], $calc['unitsPerPack'], $calc['totalUnitsAdded'],
            $calc['costPerUnit'], $calc['selectedUnitCost'],
            $calc['subtotalAmount'], $calc['taxAmount'], $calc['otherCharges'],
            $calc['totalAmount'], $calc['paidAmount'], $paymentMode, $calc['paymentStatus'],
            $targetLocation, $lotNo !== '' ? $lotNo : null, $notes !== '' ? $notes : null,
            $clip($actor, 64), $sourceScreen, $operationId !== '' ? $operationId : null,
        ]);

        // Record UPFRONT vendor payment ledger row if paidAmount > 0 (skipped in erpEngine P&L/GL to avoid double counting)
        $recordedUpfrontVp = null;
        if ($calc['paidPaise'] > 0) {
            $vpId = 'vpay-' . substr(hash('sha256', 'upfront:' . $purId), 0, 16);
            $vpMethod = in_array($paymentMode, ['CASH', 'UPI', 'BANK'], true) ? $paymentMode : 'CASH';
            $vpNote = $clip('Upfront payment against purchase ' . $invoiceNo, 255);
            $pdo->prepare(
                'INSERT INTO vendor_payments (id, date, vendor_id, vendor_name, purchase_id, amount, method, payment_phase, balance_after, note, created_by, operation_id)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
            )->execute([
                $vpId, $purDate, $vendorId, $clip($vendorName, 160),
                $purId, $calc['paidAmount'], $vpMethod, 'UPFRONT', $nextVendorDue, $vpNote, $clip($actor, 64), $operationId !== '' ? $operationId : null,
            ]);
            $recordedUpfrontVp = [
                'id' => $vpId,
                'date' => $purDate,
                'vendorId' => $vendorId,
                'vendorName' => $vendorName,
                'purchaseId' => $purId,
                'amount' => $calc['paidAmount'],
                'method' => $vpMethod,
                'paymentPhase' => 'UPFRONT',
                'balanceAfter' => $nextVendorDue,
                'note' => $vpNote,
                'createdBy' => $actor,
                ...($operationId !== '' ? ['operationId' => $operationId] : []),
            ];
        }

        // Persist Stock Batch / Lot if lotNo provided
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
            $purId,
            $actor,
            $mvNote,
            $lotNo !== '' ? $lotNo : null,
            $purDate
        );
        record_admin_audit_log(
            $pdo,
            'purchase',
            $purId,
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
                'id' => $purId,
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
            record_sync_operation_receipt($pdo, $opStoreKey, $operationId, 'purchase_inward', $fingerprint, $purId, $resPayload);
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
    } catch (PDOException $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        release_operation_mutex($pdo, $opMutex);
        if ($operationId !== '' && (int) ($e->errorInfo[1] ?? 0) === 1062) {
            try {
                $won = read_sync_operation_receipt_readonly($pdo, $opStoreKey, $operationId, 'purchase_inward', $fingerprint);
                if ($won !== null) {
                    $replayRes = is_array($won['result'] ?? null) ? $won['result'] : ['action' => 'purchase_inward'];
                    $replayRes['idempotent'] = true;
                    $replayRes['duplicate'] = true;
                    $replayRes['storeRevision'] = (int) ($replayRes['storeRevision'] ?? get_store_revision($pdo));
                    json_ok($replayRes);
                }
            } catch (DomainException $de) {
                json_error($de->getMessage(), 409);
            }
            json_error("Operation ID '{$operationId}' collided with an existing purchase transaction.", 409);
        }
        error_log('Barakah purchase inward PDO error: ' . $e->getMessage());
        json_error('Failed to record purchase inward.', 500);
    } catch (Throwable $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        release_operation_mutex($pdo, $opMutex);
        error_log('Barakah purchase inward error: ' . $e->getMessage());
        json_error('Failed to record purchase inward.', 500);
    }
    release_operation_mutex($pdo, $opMutex);
    json_ok($resPayload);
}

if ($method === 'POST' && $action === 'collect_udhar') {
    if ($auth['level'] !== 'Administrator') {
        json_error('Administrator permission required', 403);
    }
    $body = read_json_body();
    $custCode = strtoupper(trim((string) ($body['customerCode'] ?? '')));
    $billUpdates = is_array($body['billUpdates'] ?? null) ? $body['billUpdates'] : [];
    $payment = $body['payment'] ?? null;
    if ($custCode === '' || !is_array($payment)) {
        json_error('Invalid Udhar collection payload.', 400);
    }
    $payId = trim((string) ($payment['id'] ?? ''));
    if ($payId === '') {
        json_error('Payment ID is required for idempotent Udhar collection.', 422);
    }

    $rawUdharOpId = extract_operation_id($body);
    $operationId = $rawUdharOpId !== '' ? $rawUdharOpId : substr('udhar:' . $payId, 0, 64);
    $opStoreKey = resolve_authenticated_store_scope($auth);
    $fpPayload = $body;
    unset($fpPayload['operationId'], $fpPayload['opId']);
    $fingerprint = compute_request_fingerprint('collect_udhar', $fpPayload);
    $opMutex = acquire_operation_mutex($pdo, "delta:{$opStoreKey}:{$operationId}");

    $pdo->beginTransaction();
    try {
        $replayed = check_sync_operation_receipt($pdo, $opStoreKey, $operationId, 'collect_udhar', $fingerprint);
        if ($replayed !== null) {
            $curRev = get_store_revision($pdo);
            $pdo->commit();
            release_operation_mutex($pdo, $opMutex);
            $replayRes = is_array($replayed['result'] ?? null) ? $replayed['result'] : ['action' => 'collect_udhar'];
            $replayRes['idempotent'] = true;
            $replayRes['storeRevision'] = (int) ($replayRes['storeRevision'] ?? $curRev);
            json_ok($replayRes);
        }
        $amt = parse_supported_decimal($payment['amount'] ?? 0, 'Payment amount', 2, 9999999999.99, false);
        $amtPaise = to_paise($amt);

        $selExistingUdhar = $pdo->prepare('SELECT id FROM customer_payments WHERE id = ? LIMIT 1 FOR UPDATE');
        $selExistingUdhar->execute([$payId]);
        if ($selExistingUdhar->fetchColumn()) {
            throw new DomainException("Udhar payment ID '{$payId}' already exists with a different request.");
        }

        $selCust = $pdo->prepare('SELECT code, balance, name, phone1 FROM customers WHERE UPPER(code) = ? LIMIT 1 FOR UPDATE');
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
            $newBalance = from_paise(max(0, $currentBalancePaise - $amtPaise));
            $pdo->prepare('UPDATE customers SET balance = ? WHERE code = ?')->execute([$newBalance, (string) $custRow['code']]);
        } else {
            $newBalance = 0.0;
        }

        // Server-authoritative FIFO settlement across locked customer bills (honoring targeted bill order when supplied)
        $singleBillId = trim((string) ($body['billId'] ?? ''));
        if ($isWalkInBillSettlement) {
            $targetBillId = $singleBillId !== '' ? $singleBillId : trim((string) ($billUpdates[0]['id'] ?? ''));
            $selCustBills = $pdo->prepare('SELECT id, bill_no, shop_id, paid_amount, pending_amount, net_amount FROM bills WHERE id = ? AND pending_amount > 0 AND status <> \'Cancelled\' LIMIT 1 FOR UPDATE');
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
            $selCustBills = $pdo->prepare('SELECT id, bill_no, shop_id, paid_amount, pending_amount, net_amount FROM bills WHERE UPPER(customer_code) = ? AND pending_amount > 0 AND status <> \'Cancelled\' ORDER BY date ASC, id ASC FOR UPDATE');
            $selCustBills->execute([$custCode]);
            $openBills = $selCustBills->fetchAll();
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
        $rev = bump_store_revision($pdo);
        record_sync_operation_receipt($pdo, $opStoreKey, $operationId, 'collect_udhar', $fingerprint, $payId, ['action' => 'collect_udhar', 'storeRevision' => $rev]);
        $pdo->commit();
    } catch (DomainException $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        release_operation_mutex($pdo, $opMutex);
        json_error($e->getMessage(), 409);
    } catch (InvalidArgumentException $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        release_operation_mutex($pdo, $opMutex);
        json_error($e->getMessage(), 422);
    } catch (PDOException $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        release_operation_mutex($pdo, $opMutex);
        if ((int) ($e->errorInfo[1] ?? 0) === 1062) {
            try {
                $won = read_sync_operation_receipt_readonly($pdo, $opStoreKey, $operationId, 'collect_udhar', $fingerprint);
                if ($won !== null) {
                    $replayRes = is_array($won['result'] ?? null) ? $won['result'] : ['action' => 'collect_udhar'];
                    $replayRes['idempotent'] = true;
                    $replayRes['storeRevision'] = (int) ($replayRes['storeRevision'] ?? get_store_revision($pdo));
                    json_ok($replayRes);
                }
            } catch (DomainException $de) {
                json_error($de->getMessage(), 409);
            }
            json_error("Udhar payment ID '{$payId}' already exists with a conflicting transaction.", 409);
        }
        error_log('Barakah collect Udhar PDO error: ' . $e->getMessage());
        json_error('Failed to collect Udhar payment.', 500);
    } catch (Throwable $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        release_operation_mutex($pdo, $opMutex);
        error_log('Barakah collect Udhar error: ' . $e->getMessage());
        json_error('Failed to collect Udhar payment.', 500);
    }
    release_operation_mutex($pdo, $opMutex);
    json_ok(['action' => 'collect_udhar', 'storeRevision' => $rev]);
}

if ($method === 'POST' && $action === 'shop_transfer') {
    if ($auth['level'] !== 'Administrator') {
        $perms = get_user_permissions($pdo, (string) $auth['username'], (string) $auth['level']);
        if (empty($perms['stockUpdate']) && empty($perms['salesInformation'])) {
            json_error('Permission required for shop-to-shop transfers.', 403);
        }
    }
    ensure_shop_transfer_meta_table($pdo);
    ensure_relational_stock_tables($pdo);
    $body = read_json_body();
    $tr = $body['transfer'] ?? null;
    if (!is_array($tr) || empty($tr['id'])) {
        json_error('Invalid transfer payload.', 400);
    }

    $op = (string) ($body['operation'] ?? (($tr['status'] ?? '') === 'Received' ? 'receive' : 'dispatch'));
    if (!in_array($op, ['dispatch', 'receive', 'direct'], true)) {
        json_error('Unsupported shop transfer operation.', 422);
    }
    $transferId = trim((string) $tr['id']);
    $fromShopId = trim((string) ($tr['fromShopId'] ?? ''));
    $toShopId = trim((string) ($tr['toShopId'] ?? ''));
    if ($fromShopId === '' || $toShopId === '' || $fromShopId === $toShopId) {
        json_error('Valid distinct source and destination shops are required.', 422);
    }

    if ($op === 'direct' && $auth['level'] !== 'Administrator') {
        json_error('Only Administrator can execute immediate Shop-to-Shop direct transfers.', 403);
    }
    if ($auth['level'] !== 'Administrator') {
        $userShop = (string) ($auth['shopId'] ?? '');
        if ($op === 'dispatch' && $fromShopId !== $userShop) {
            json_error('Shop cashier can only dispatch transfers from their own shop.', 403);
        }
        if ($op === 'receive' && $toShopId !== $userShop) {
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
    $opMutex = $operationId !== '' ? acquire_operation_mutex($pdo, "delta:{$opStoreKey}:{$operationId}") : '';

    $pdo->beginTransaction();
    try {
        if ($operationId !== '') {
            $replayed = check_sync_operation_receipt($pdo, $opStoreKey, $operationId, 'shop_transfer', $fingerprint);
            if ($replayed !== null) {
                $curRev = get_store_revision($pdo);
                $pdo->commit();
                release_operation_mutex($pdo, $opMutex);
                $replayRes = is_array($replayed['result'] ?? null) ? $replayed['result'] : ['action' => 'shop_transfer'];
                $replayRes['idempotent'] = true;
                $replayRes['storeRevision'] = (int) ($replayRes['storeRevision'] ?? $curRev);
                json_ok($replayRes);
            }
        }
        $shopsById = [];
        foreach ($pdo->query('SELECT id, status FROM shops')->fetchAll() as $sr) {
            $shopsById[(string) $sr['id']] = (string) ($sr['status'] ?? 'Active');
        }
        validate_allocation_target_shop($shopsById, $fromShopId);
        validate_allocation_target_shop($shopsById, $toShopId);

        $selExistingTr = $pdo->prepare('SELECT id, from_shop_id, to_shop_id, status FROM shop_transfers WHERE id = ? LIMIT 1 FOR UPDATE');
        $selExistingTr->execute([$transferId]);
        $existingTr = $selExistingTr->fetch();
        if ($existingTr) {
            $dbFrom = (string) ($existingTr['from_shop_id'] ?? '');
            $dbTo = (string) ($existingTr['to_shop_id'] ?? '');
            if ($auth['level'] !== 'Administrator') {
                $userShop = (string) ($auth['shopId'] ?? '');
                if ($op === 'dispatch' && $dbFrom !== $userShop) {
                    $pdo->rollBack();
                    release_operation_mutex($pdo, $opMutex);
                    json_error('Cannot modify another shop transfer.', 403);
                }
                if ($op === 'receive' && $dbTo !== $userShop) {
                    $pdo->rollBack();
                    release_operation_mutex($pdo, $opMutex);
                    json_error('Cannot receive transfer destined to another shop.', 403);
                }
            }
            $dbStatus = (string) ($existingTr['status'] ?? '');
            if (($op === 'receive' || $op === 'direct') && $dbStatus === 'Received') {
                $curRev = get_store_revision($pdo);
                $pdo->commit();
                release_operation_mutex($pdo, $opMutex);
                json_ok(['action' => 'shop_transfer', 'idempotent' => true, 'storeRevision' => $curRev]);
            }
            if ($op === 'dispatch' && ($dbStatus === 'Dispatched' || $dbStatus === 'Received')) {
                $curRev = get_store_revision($pdo);
                $pdo->commit();
                release_operation_mutex($pdo, $opMutex);
                json_ok(['action' => 'shop_transfer', 'idempotent' => true, 'storeRevision' => $curRev]);
            }
        }

        $erpStateForTr = load_erp_state_for_update($pdo);
        $trBaseUnits = is_array($erpStateForTr['baseUnits'] ?? null) ? $erpStateForTr['baseUnits'] : [];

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

        $isImmediateDeductAndCredit = ($op === 'direct') || ($op === 'receive' && !$existingTr);
        $resolvedBaseMilliByProd = [];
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
                    $ratio = get_unit_factor_ratio_php($pln['selectedUnit'], $baseUnit, max(1.0, (float) ($dbProd['box_size'] ?? 1.0)), $trBaseUnits, $baseUnitId);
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
                record_stock_movement($pdo, 'SHOP_TO_SHOP', $ln['productId'], $fromShopId, $toShopId, $lnBaseQty, $transferId, (string) $auth['username'], $trReason, $lnLot, $trDate);
            } else {
                if ($op === 'receive') {
                    transfer_erp_stock_batches($pdo, $ln['productId'], $fromShopId, $toShopId, $lnBaseQty, $lnLot);
                }
                $mvType = $op === 'receive' ? 'TRANSFER_IN' : 'TRANSFER_OUT';
                record_stock_movement($pdo, $mvType, $ln['productId'], $fromShopId, $toShopId, $lnBaseQty, $transferId, (string) $auth['username'], $trReason, $lnLot, $trDate);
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
        save_shop_transfer_meta($pdo, $tr);
        $rev = bump_store_revision($pdo);
        if ($operationId !== '') {
            record_sync_operation_receipt($pdo, $opStoreKey, $operationId, 'shop_transfer', $fingerprint, $transferId, ['action' => 'shop_transfer', 'storeRevision' => $rev]);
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
        error_log('Barakah shop transfer error: ' . $e->getMessage());
        json_error('Failed to save shop transfer.', 500);
    }
    release_operation_mutex($pdo, $opMutex);
    json_ok(['action' => 'shop_transfer', 'storeRevision' => $rev]);
}

if ($method === 'POST' && $action === 'cancel_return_bill') {
    require_permission($pdo, $auth, 'salesReturnInformation');
    $body = read_json_body();
    $billId = trim((string) ($body['billId'] ?? ''));
    $ret = $body['salesReturn'] ?? null;
    if ($billId === '' || !is_array($ret) || empty($ret['id'])) {
        json_error('Invalid bill return payload.', 400);
    }

    ensure_bill_metadata_table($pdo);
    ensure_relational_stock_tables($pdo);
    $rawCancelOpId = extract_operation_id($body);
    $operationId = $rawCancelOpId !== '' ? $rawCancelOpId : substr('cancel:' . $billId, 0, 64);
    $opStoreKey = resolve_authenticated_store_scope($auth);
    $fpCancel = $body;
    unset($fpCancel['operationId'], $fpCancel['opId']);
    $fingerprint = compute_request_fingerprint('cancel_return_bill', $fpCancel);
    $opMutex = acquire_operation_mutex($pdo, "delta:{$opStoreKey}:{$operationId}");

    $pdo->beginTransaction();
    try {
        $replayed = check_sync_operation_receipt($pdo, $opStoreKey, $operationId, 'cancel_return_bill', $fingerprint);
        if ($replayed !== null) {
            $curRev = get_store_revision($pdo);
            $pdo->commit();
            release_operation_mutex($pdo, $opMutex);
            $replayRes = is_array($replayed['result'] ?? null) ? $replayed['result'] : ['action' => 'cancel_return_bill'];
            $replayRes['idempotent'] = true;
            $replayRes['alreadyCancelled'] = true;
            $replayRes['storeRevision'] = (int) ($replayRes['storeRevision'] ?? $curRev);
            json_ok($replayRes);
        }

        // Canonical lock hierarchy: lock customer row BEFORE bill row (matches upsert_pos_bill_record & collect_udhar)
        $selPreCust = $pdo->prepare('SELECT customer_code FROM bills WHERE id = ? LIMIT 1');
        $selPreCust->execute([$billId]);
        $preCustCode = strtoupper(trim((string) ($selPreCust->fetchColumn() ?: '')));
        if ($preCustCode !== '' && $preCustCode !== 'F1') {
            $pdo->prepare('SELECT code FROM customers WHERE UPPER(code) = ? LIMIT 1 FOR UPDATE')->execute([$preCustCode]);
        }

        $selBill = $pdo->prepare('SELECT status, shop_id, customer_code, net_amount, pending_amount FROM bills WHERE id = ? LIMIT 1 FOR UPDATE');
        $selBill->execute([$billId]);
        $existingBill = $selBill->fetch();
        if (!$existingBill) {
            $pdo->rollBack();
            release_operation_mutex($pdo, $opMutex);
            json_error('Original bill not found for return.', 404);
        }
        if (strtolower((string) ($existingBill['status'] ?? '')) === 'cancelled') {
            $curRev = get_store_revision($pdo);
            $pdo->commit();
            release_operation_mutex($pdo, $opMutex);
            json_ok(['action' => 'cancel_return_bill', 'alreadyCancelled' => true, 'storeRevision' => $curRev]);
        }
        if ($auth['level'] !== 'Administrator' && (string) ($existingBill['shop_id'] ?? '') !== (string) ($auth['shopId'] ?? '')) {
            $pdo->rollBack();
            release_operation_mutex($pdo, $opMutex);
            json_error('Cannot return bill belonging to another shop.', 403);
        }

        $selExistingRet = $pdo->prepare('SELECT id FROM sales_returns WHERE id = ? LIMIT 1 FOR UPDATE');
        $selExistingRet->execute([(string) $ret['id']]);
        if ($selExistingRet->fetchColumn()) {
            $curRev = get_store_revision($pdo);
            $pdo->commit();
            release_operation_mutex($pdo, $opMutex);
            json_ok(['action' => 'cancel_return_bill', 'alreadyCancelled' => true, 'storeRevision' => $curRev]);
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
                (string) $auth['username'],
                'Sales Return #' . (string) ($ret['returnNo'] ?? $billId)
            );
        }

        $billCustCode = strtoupper(trim((string) ($existingBill['customer_code'] ?? '')));
        $billPending = max(0.0, (float) ($existingBill['pending_amount'] ?? 0));
        if ($billCustCode !== '' && $billCustCode !== 'F1' && $billPending > 0.0) {
            if ($billCustCode !== $preCustCode) {
                $pdo->prepare('SELECT code FROM customers WHERE UPPER(code) = ? LIMIT 1 FOR UPDATE')->execute([$billCustCode]);
            }
            $pdo->prepare('UPDATE customers SET balance = GREATEST(0, balance - ?) WHERE UPPER(code) = ?')->execute([
                $billPending,
                $billCustCode,
            ]);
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
        $rev = bump_store_revision($pdo);
        record_sync_operation_receipt($pdo, $opStoreKey, $operationId, 'cancel_return_bill', $fingerprint, $billId, ['action' => 'cancel_return_bill', 'storeRevision' => $rev]);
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
        error_log('Barakah sales return error: ' . $e->getMessage());
        json_error('Failed to process sales return.', 500);
    }
    release_operation_mutex($pdo, $opMutex);
    json_ok(['action' => 'cancel_return_bill', 'storeRevision' => $rev]);
}

if ($method === 'POST' && $action === 'staff_attendance') {
    $body = read_json_body();
    $a = $body['attendance'] ?? null;
    if (!is_array($a) || empty($a['id']) || empty($a['staffId'])) {
        json_error('Invalid attendance payload.', 400);
    }

    $shopId = (string) ($a['shopId'] ?? ($auth['shopId'] ?? 'shop-1'));
    if ($auth['level'] !== 'Administrator') {
        $userShop = (string) ($auth['shopId'] ?? '');
        if ($userShop !== '' && $shopId !== $userShop) {
            json_error('Shop counter can only record attendance for staff assigned to this shop.', 403);
        }
    }

    $pdo->beginTransaction();
    try {
        $pdo->prepare(
            'INSERT INTO attendance_logs (id, staff_id, emp_code, staff_name, shop_id, date, check_in, check_out, method, status, late_minutes, overtime_minutes, note)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE
                check_in = VALUES(check_in), check_out = VALUES(check_out),
                method = VALUES(method), status = VALUES(status),
                late_minutes = VALUES(late_minutes), overtime_minutes = VALUES(overtime_minutes),
                note = VALUES(note)'
        )->execute([
            (string) $a['id'], (string) $a['staffId'], (string) ($a['empCode'] ?? ''), (string) ($a['staffName'] ?? ''),
            $shopId, (string) ($a['date'] ?? date('Y-m-d')), $a['checkIn'] ?? null, $a['checkOut'] ?? null,
            (string) ($a['method'] ?? 'Fingerprint'), (string) ($a['status'] ?? 'Present'),
            (int) ($a['lateMinutes'] ?? 0), (int) ($a['overtimeMinutes'] ?? 0), $a['note'] ?? null,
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
    if ($auth['level'] !== 'Administrator') {
        $userShop = (string) ($auth['shopId'] ?? '');
        if ($userShop !== '' && (string) ($st['shopId'] ?? '') !== $userShop) {
            json_error('Permission denied for another shop staff member.', 403);
        }
    }

    $pdo->beginTransaction();
    try {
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
            (string) $st['id'], (string) ($st['empCode'] ?? ''), (string) ($st['deviceUserId'] ?? ''),
            (string) $st['name'], (string) ($st['phone'] ?? ''), (string) ($st['shopId'] ?? 'shop-1'),
            (string) ($st['role'] ?? 'Cashier'), (string) ($st['shiftId'] ?? 'shf-1'),
            (string) ($st['payType'] ?? 'Monthly'), (float) ($st['basePay'] ?? 0),
            !empty($st['fingerEnrolled']) ? 1 : 0, (int) ($st['enrolledFingers'] ?? 0),
            $st['rfidCardNo'] ?? null, $st['pinFallback'] ?? null,
            (string) ($st['status'] ?? 'Active'), (string) ($st['joinedDate'] ?? date('Y-m-d')),
        ]);

        if (!empty($st['biometricCredentialId']) || !empty($st['biometricTemplateHash'])) {
            $pdo->prepare('SELECT setting_value FROM app_settings WHERE setting_key = ? LIMIT 1 FOR UPDATE')->execute(['staff_biometrics']);
            $bioMap = load_app_setting_json($pdo, 'staff_biometrics');
            $existingBio = is_array($bioMap[$st['id']] ?? null) ? $bioMap[$st['id']] : [];
            $bioMap[$st['id']] = array_merge($existingBio, array_filter([
                'biometricCredentialId' => $st['biometricCredentialId'] ?? null,
                'biometricTemplateHash' => $st['biometricTemplateHash'] ?? null,
            ]));
            save_app_setting_json($pdo, 'staff_biometrics', $bioMap);
        }
        $rev = bump_store_revision($pdo);
        $pdo->commit();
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
    $pdo->beginTransaction();
    try {
        $pdo->prepare('DELETE FROM staff WHERE id = ?')->execute([$staffId]);
        $pdo->prepare('SELECT setting_value FROM app_settings WHERE setting_key = ? LIMIT 1 FOR UPDATE')->execute(['staff_biometrics']);
        $bioMap = load_app_setting_json($pdo, 'staff_biometrics');
        if (isset($bioMap[$staffId])) {
            unset($bioMap[$staffId]);
            save_app_setting_json($pdo, 'staff_biometrics', $bioMap);
        }
        $rev = bump_store_revision($pdo);
        $pdo->commit();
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
            'INSERT INTO shifts (id, name, start_time, end_time, grace_minutes, half_day_minutes, overtime_multiplier)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE
                name = VALUES(name), start_time = VALUES(start_time), end_time = VALUES(end_time),
                grace_minutes = VALUES(grace_minutes), half_day_minutes = VALUES(half_day_minutes),
                overtime_multiplier = VALUES(overtime_multiplier)'
        )->execute([
            (string) $sh['id'], (string) $sh['name'], (string) ($sh['startTime'] ?? '09:00'),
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
    $body = read_json_body();
    $shopId = (string) ($body['shopId'] ?? ($auth['shopId'] ?? ''));
    if ($shopId === '') {
        json_error('Missing shopId', 400);
    }
    if ($auth['level'] !== 'Administrator' && $shopId !== (string) ($auth['shopId'] ?? '')) {
        json_error('Cannot modify another shop biometric scanner settings.', 403);
    }
    $pdo->beginTransaction();
    try {
        $pdo->prepare('SELECT setting_value FROM app_settings WHERE setting_key = ? LIMIT 1 FOR UPDATE')->execute(['shop_biometrics']);
        $bioMap = load_app_setting_json($pdo, 'shop_biometrics');
        $bioMap[$shopId] = [
            'biometricDriver' => (string) ($body['biometricDriver'] ?? 'RD_SERVICE'),
            'biometricDeviceUrl' => (string) ($body['biometricDeviceUrl'] ?? ''),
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
        $pdo->prepare(
            'INSERT INTO staff_advances (id, date, staff_id, staff_name, amount, method, note)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE amount = VALUES(amount), note = VALUES(note)'
        )->execute([
            (string) $adv['id'], (string) $adv['date'], (string) $adv['staffId'],
            (string) $adv['staffName'], (float) ($adv['amount'] ?? 0),
            (string) ($adv['method'] ?? 'CASH'), (string) ($adv['note'] ?? ''),
        ]);

        $exp = $body['expense'] ?? null;
        if (is_array($exp) && !empty($exp['id'])) {
            $pdo->prepare(
                'INSERT INTO expenses (id, date, title, category, shop_id, amount)
                 VALUES (?, ?, ?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE amount = VALUES(amount)'
            )->execute([
                (string) $exp['id'], (string) $exp['date'], (string) $exp['title'],
                (string) ($exp['category'] ?? 'Staff Salary / Advance'),
                (string) ($exp['shopId'] ?? 'shop-1'), (float) ($exp['amount'] ?? 0),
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
    $body = read_json_body();
    $staffId = trim((string) ($body['staffId'] ?? ''));
    $pin = trim((string) ($body['pin'] ?? ''));
    if ($staffId === '' || $pin === '') {
        json_error('Staff ID and PIN are required.', 400);
    }
    $stmt = $pdo->prepare('SELECT shop_id, device_user_id, pin_fallback FROM staff WHERE id = ? LIMIT 1');
    $stmt->execute([$staffId]);
    $row = $stmt->fetch();
    if (!$row) {
        json_error('Staff member not found.', 404);
    }
    if ($auth['level'] !== 'Administrator' && (string) ($row['shop_id'] ?? '') !== (string) ($auth['shopId'] ?? '')) {
        json_error('Permission denied for another shop staff member.', 403);
    }
    $expected = trim((string) (!empty($row['pin_fallback']) ? $row['pin_fallback'] : ($row['device_user_id'] ?? '')));
    if ($expected === '' || !hash_equals($expected, $pin)) {
        json_error('Invalid Staff PIN.', 403);
    }
    json_ok(['verified' => true]);
}

if ($method === 'POST' && $action === 'stock_adjust') {
    if ($auth['level'] !== 'Administrator') {
        json_error('Administrator permission required for stock adjustment.', 403);
    }
    $body = read_json_body();
    $prodId = (string) ($body['productId'] ?? '');
    if ($prodId === '') {
        json_error('Invalid product ID.', 400);
    }
    ensure_relational_stock_tables($pdo);
    $pdo->beginTransaction();
    try {
        $sel = $pdo->prepare('SELECT name, current_stock, central_stock, rate, shop_stocks_json FROM products WHERE id = ? FOR UPDATE');
        $sel->execute([$prodId]);
        $row = $sel->fetch();
        if (!$row) {
            $pdo->rollBack();
            json_error('Product not found.', 404);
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
        foreach ($nextShops as $sid => $sqty) {
            sync_relational_shop_balance($pdo, (string) $sid, $prodId, max(0.0, (float) $sqty));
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
                    (string) $auth['username'],
                    (string) ($body['reason'] ?? 'Stock Adjustment')
                );
            }
        }
        $rev = bump_store_revision($pdo);
        $pdo->commit();
    } catch (InvalidArgumentException $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        json_error($e->getMessage(), 422);
    } catch (Throwable $e) {
        if ($pdo->inTransaction()) {
            $pdo->rollBack();
        }
        error_log('Barakah stock adjust error: ' . $e->getMessage());
        json_error('Failed to adjust stock.', 500);
    }
    json_ok(['action' => 'stock_adjust', 'storeRevision' => $rev]);
}

if ($method === 'POST' && $action === 'upsert_customer') {
    require_permission($pdo, $auth, 'addCustomer');
    $body = read_json_body();
    $c = $body['customer'] ?? null;
    if (!is_array($c) || empty($c['code']) || empty($c['name'])) {
        json_error('Invalid customer payload.', 400);
    }
    $isAdm = ($auth['level'] ?? '') === 'Administrator';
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
    $pdo->beginTransaction();
    try {
        $pdo->prepare($sql)->execute([
            strtoupper(trim((string) $c['code'])),
            (string) $c['name'],
            $c['tamilName'] ?? null,
            (string) ($c['phone1'] ?? ''),
            $c['phone2'] ?? null,
            $isAdm ? (float) ($c['balance'] ?? 0) : 0.0,
            $c['previousPurchase'] ?? null,
            $isAdm ? (float) ($c['points'] ?? 0) : 0.0,
            (string) ($c['customerType'] ?? 'Retail'),
            (float) ($c['creditLimit'] ?? 0),
            (int) ($c['totalOrders'] ?? 0),
            (float) ($c['totalSpent'] ?? 0),
        ]);
        $rev = bump_store_revision($pdo);
        $pdo->commit();
    } catch (Throwable $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        error_log('Barakah upsert_customer error: ' . $e->getMessage());
        json_error('Failed to save customer.', 500);
    }
    json_ok(['action' => 'upsert_customer', 'storeRevision' => $rev]);
}

if ($method === 'POST' && $action === 'delete_customer') {
    require_permission($pdo, $auth, 'addCustomer');
    $body = read_json_body();
    $code = strtoupper(trim((string) ($body['code'] ?? '')));
    if ($code === '' || $code === 'F1') {
        json_error('Missing or protected customer code.', 400);
    }
    $pdo->beginTransaction();
    try {
        $pdo->prepare('DELETE FROM customers WHERE UPPER(code) = ?')->execute([$code]);
        $rev = bump_store_revision($pdo);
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
        $rev = bump_store_revision($pdo);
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
        $rev = bump_store_revision($pdo);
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
    require_permission($pdo, $auth, 'paymentInformation');
    $body = read_json_body();
    $vp = $body['payment'] ?? null;
    if (!is_array($vp) || empty($vp['id']) || empty($vp['vendorId'])) {
        json_error('Invalid vendor payment payload.', 400);
    }
    $vpId = trim((string) $vp['id']);
    $vendorId = trim((string) $vp['vendorId']);
    $rawVpOpId = extract_operation_id($body);
    $operationId = $rawVpOpId !== '' ? $rawVpOpId : substr('vp:' . $vpId, 0, 64);
    $opStoreKey = resolve_authenticated_store_scope($auth);
    $fpPayload = $body;
    unset($fpPayload['operationId'], $fpPayload['opId']);
    $fingerprint = compute_request_fingerprint('vendor_payment', $fpPayload);
    $opMutex = acquire_operation_mutex($pdo, "delta:{$opStoreKey}:{$operationId}");

    $pdo->beginTransaction();
    try {
        $replayed = check_sync_operation_receipt($pdo, $opStoreKey, $operationId, 'vendor_payment', $fingerprint);
        if ($replayed !== null) {
            $curRev = get_store_revision($pdo);
            $pdo->commit();
            release_operation_mutex($pdo, $opMutex);
            $replayRes = is_array($replayed['result'] ?? null) ? $replayed['result'] : ['action' => 'vendor_payment'];
            $replayRes['idempotent'] = true;
            $replayRes['storeRevision'] = (int) ($replayRes['storeRevision'] ?? $curRev);
            json_ok($replayRes);
        }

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
            $rev = bump_store_revision($pdo);
            record_sync_operation_receipt($pdo, $opStoreKey, $operationId, 'vendor_payment', $fingerprint, $vpId, ['action' => 'vendor_payment', 'duplicate' => true, 'storeRevision' => $rev]);
            $pdo->commit();
            release_operation_mutex($pdo, $opMutex);
            json_ok(['action' => 'vendor_payment', 'duplicate' => true, 'storeRevision' => $rev]);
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
            (string) ($vp['note'] ?? ''), (string) ($auth['username'] ?? 'SYSTEM'), $operationId,
        ]);
        $rev = bump_store_revision($pdo);
        record_sync_operation_receipt($pdo, $opStoreKey, $operationId, 'vendor_payment', $fingerprint, $vpId, ['action' => 'vendor_payment', 'storeRevision' => $rev]);
        $pdo->commit();
    } catch (DomainException $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        release_operation_mutex($pdo, $opMutex);
        json_error($e->getMessage(), 409);
    } catch (InvalidArgumentException $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        release_operation_mutex($pdo, $opMutex);
        json_error($e->getMessage(), 422);
    } catch (PDOException $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        release_operation_mutex($pdo, $opMutex);
        if ((int) ($e->errorInfo[1] ?? 0) === 1062) {
            try {
                $won = read_sync_operation_receipt_readonly($pdo, $opStoreKey, $operationId, 'vendor_payment', $fingerprint);
                if ($won !== null) {
                    $replayRes = is_array($won['result'] ?? null) ? $won['result'] : ['action' => 'vendor_payment'];
                    $replayRes['idempotent'] = true;
                    $replayRes['storeRevision'] = (int) ($replayRes['storeRevision'] ?? get_store_revision($pdo));
                    json_ok($replayRes);
                }
            } catch (DomainException $de) {
                json_error($de->getMessage(), 409);
            }
            json_error("Vendor payment ID '{$vpId}' already exists with a conflicting transaction.", 409);
        }
        error_log('Barakah vendor payment error: ' . $e->getMessage());
        json_error('Failed to save vendor payment.', 500);
    } catch (Throwable $e) {
        if ($pdo->inTransaction()) {
            $pdo->rollBack();
        }
        release_operation_mutex($pdo, $opMutex);
        error_log('Barakah vendor payment error: ' . $e->getMessage());
        json_error('Failed to save vendor payment.', 500);
    }
    release_operation_mutex($pdo, $opMutex);
    json_ok(['action' => 'vendor_payment', 'storeRevision' => $rev]);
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
        $rev = bump_store_revision($pdo);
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
        $rev = bump_store_revision($pdo);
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
    $code = strtoupper(trim((string) ($body['code'] ?? '')));
    if ($code === '') {
        json_error('Supplier code required.', 400);
    }
    $pdo->beginTransaction();
    try {
        $pdo->prepare('DELETE FROM vendors WHERE UPPER(code) = ?')->execute([$code]);
        $rev = bump_store_revision($pdo);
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
        $rev = bump_store_revision($pdo);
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
        $rev = bump_store_revision($pdo);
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
    $pdo->beginTransaction();
    try {
        $pdo->prepare('SELECT setting_value FROM app_settings WHERE setting_key = ? LIMIT 1 FOR UPDATE')->execute(['erp_state']);
        $erpState = load_app_setting_json($pdo, 'erp_state');
        if (!is_array($erpState)) {
            $erpState = [];
        }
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
    $shopId = trim((string) ($body['shopId'] ?? ($auth['shopId'] ?? '')));
    $vendorCode = strtoupper(trim((string) ($body['vendorCode'] ?? '')));
    $vendorId = trim((string) ($ret['vendorId'] ?? ''));
    $items = is_array($body['items'] ?? null) ? $body['items'] : [];

    ensure_relational_stock_tables($pdo);
    $pdo->beginTransaction();
    try {
        $retId = (string) $ret['id'];
        $selExistingPr = $pdo->prepare('SELECT id FROM purchase_returns WHERE id = ? LIMIT 1 FOR UPDATE');
        $selExistingPr->execute([$retId]);
        if ($selExistingPr->fetchColumn()) {
            $curRev = get_store_revision($pdo);
            $pdo->commit();
            json_ok(['action' => 'purchase_return', 'duplicate' => true, 'storeRevision' => $curRev]);
        }

        $updProd = $pdo->prepare('UPDATE products SET central_stock = ?, current_stock = ?, shop_stocks_json = ? WHERE id = ?');
        foreach ($items as $it) {
            if (!is_array($it) || empty($it['productId'])) continue;
            $pid = (string) $it['productId'];
            $rQty = max(0.0, (float) ($it['qty'] ?? 0));
            if ($rQty <= 0) continue;

            $selP = $pdo->prepare('SELECT central_stock, shop_stocks_json FROM products WHERE id = ? FOR UPDATE');
            $selP->execute([$pid]);
            $pRow = $selP->fetch();
            if ($pRow) {
                $central = (float) $pRow['central_stock'];
                $shops = json_decode((string) ($pRow['shop_stocks_json'] ?? '{}'), true);
                if (!is_array($shops)) $shops = [];
                if ($shopId !== '' && strtolower($shopId) !== 'central') {
                    $shops[$shopId] = from_milli(max(0, to_milli((float) ($shops[$shopId] ?? 0)) - to_milli($rQty)));
                    sync_relational_shop_balance($pdo, $shopId, $pid, (float) $shops[$shopId]);
                    $fromLoc = $shopId;
                } else {
                    $central = from_milli(max(0, to_milli($central) - to_milli($rQty)));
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
                    (string) $ret['id'],
                    (string) $auth['username'],
                    'Purchase Return #' . (string) $ret['returnNo']
                );
            }
        }

        $retAmt = max(0.0, (float) ($ret['amount'] ?? 0));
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
            (string) $ret['id'],
            (string) $ret['returnNo'],
            (string) ($ret['originalInvoiceNo'] ?? ''),
            (string) ($ret['date'] ?? date('Y-m-d')),
            $vendorId !== '' ? $vendorId : $vendorCode,
            (string) ($ret['vendorName'] ?? ''),
            (string) ($ret['productId'] ?? ''),
            (string) ($ret['productName'] ?? ''),
            (float) ($ret['qty'] ?? 0),
            $retAmt,
            (string) ($ret['reason'] ?? 'Purchase Return'),
        ]);
        $rev = bump_store_revision($pdo);
        $pdo->commit();
    } catch (InvalidArgumentException $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        json_error($e->getMessage(), 422);
    } catch (Throwable $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        error_log('Barakah purchase return error: ' . $e->getMessage());
        json_error('Failed to process purchase return.', 500);
    }
    json_ok(['action' => 'purchase_return', 'storeRevision' => $rev]);
}

if ($method === 'POST' && $action === 'convert_stock') {
    require_permission($pdo, $auth, 'stockConvertor');
    $body = read_json_body();
    $conv = $body['conversion'] ?? null;
    if (!is_array($conv) || empty($conv['fromProductId']) || empty($conv['toProductId'])) {
        json_error('Invalid stock conversion payload.', 400);
    }
    $fromPid = (string) $conv['fromProductId'];
    $toPid = (string) $conv['toProductId'];
    try {
        $fromQty = from_milli(parse_supported_stock_milli($conv['fromQty'] ?? 0, 'Source conversion quantity', false));
        $toQty = from_milli(parse_supported_stock_milli($conv['toQty'] ?? 0, 'Target conversion quantity', false));
    } catch (InvalidArgumentException $e) {
        json_error($e->getMessage(), 422);
    }
    $shopId = trim((string) ($body['shopId'] ?? ($auth['shopId'] ?? '')));

    ensure_relational_stock_tables($pdo);
    $pdo->beginTransaction();
    try {
        $erpState = load_app_setting_json($pdo, 'erp_state');
        if (!is_array($erpState)) $erpState = [];
        $existingConvs = is_array($erpState['stockConversions'] ?? null) ? $erpState['stockConversions'] : [];
        $convId = (string) ($conv['id'] ?? '');
        if ($convId !== '' && array_filter($existingConvs, static fn($c) => is_array($c) && (string) ($c['id'] ?? '') === $convId)) {
            $curRev = get_store_revision($pdo);
            $pdo->commit();
            json_ok(['action' => 'convert_stock', 'duplicate' => true, 'storeRevision' => $curRev]);
        }

        $selP = $pdo->prepare('SELECT id, central_stock, shop_stocks_json FROM products WHERE id = ? FOR UPDATE');
        $updP = $pdo->prepare('UPDATE products SET central_stock = ?, current_stock = ?, shop_stocks_json = ? WHERE id = ?');

        $selP->execute([$fromPid]);
        $fromRow = $selP->fetch();
        $selP->execute([$toPid]);
        $toRow = $selP->fetch();
        if (!$fromRow || !$toRow) {
            if ($pdo->inTransaction()) $pdo->rollBack();
            json_error('Source or target product not found.', 404);
        }

        $applyAdjust = static function (array $row, string $pid, float $delta) use ($pdo, $updP, $shopId): string {
            $central = (float) $row['central_stock'];
            $shops = json_decode((string) ($row['shop_stocks_json'] ?? '{}'), true);
            if (!is_array($shops)) $shops = [];
            if ($shopId !== '' && strtolower($shopId) !== 'central') {
                $cur = (float) ($shops[$shopId] ?? 0);
                $shops[$shopId] = from_milli(max(0, to_milli($cur) + to_milli($delta)));
                sync_relational_shop_balance($pdo, $shopId, $pid, (float) $shops[$shopId]);
                $loc = $shopId;
            } else {
                $central = from_milli(max(0, to_milli($central) + to_milli($delta)));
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

        $erpState = load_app_setting_json($pdo, 'erp_state');
        if (!is_array($erpState)) $erpState = [];
        $list = is_array($erpState['stockConversions'] ?? null) ? $erpState['stockConversions'] : [];
        array_unshift($list, $conv);
        $erpState['stockConversions'] = array_slice($list, 0, 200);
        save_app_setting_json($pdo, 'erp_state', $erpState);
        $rev = bump_store_revision($pdo);
        $pdo->commit();
    } catch (InvalidArgumentException $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        json_error($e->getMessage(), 422);
    } catch (Throwable $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        error_log('Barakah convert stock error: ' . $e->getMessage());
        json_error('Failed to convert stock.', 500);
    }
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
            $rev = bump_store_revision($pdo);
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
        $rev = bump_store_revision($pdo);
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
        $rev = bump_store_revision($pdo);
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
        'SELECT operation_id, operation_type, entity_id, result_json, committed_at
         FROM sync_operation_receipts
         WHERE store_id = ? AND operation_id = ?
         LIMIT 1'
    );
    $stmt->execute([$opStoreScope, $opId]);
    $row = $stmt->fetch();
    if (!$row) {
        json_ok(['found' => false, 'operationId' => $opId]);
    }
    $decoded = is_string($row['result_json'] ?? null) ? json_decode($row['result_json'], true) : [];
    json_ok([
        'found' => true,
        'operationId' => (string) $row['operation_id'],
        'operationType' => (string) $row['operation_type'],
        'entityId' => (string) $row['entity_id'],
        'committedAt' => (string) $row['committed_at'],
        'result' => is_array($decoded) ? $decoded : [],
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
                json_ok(array_merge(['action' => 'create_purchase_order', 'idempotent' => true, 'operationId' => $opId, 'receipt' => $existingReceipt], $existingReceipt['result']));
            }
        }
        $orderedQty = from_milli(parse_supported_stock_milli($po['orderedQty'] ?? 0, 'Ordered quantity', false));
        $unitCost = round(parse_supported_decimal($po['unitCost'] ?? 0, 'Unit cost', 4, 9999999999.99, false), 4);
        $taxRatePct = round(parse_supported_decimal($po['taxRatePct'] ?? 0, 'Tax rate %', 2, 100.0, true), 2);
        $targetLocation = trim((string) ($po['targetLocation'] ?? 'Central')) ?: 'Central';
        if ($targetLocation !== 'Central' && $auth['level'] !== 'Administrator') {
            $targetLocation = (string) ($auth['shopId'] ?: 'shop-1');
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
                json_ok(array_merge(['action' => 'create_purchase_order', 'idempotent' => true, 'operationId' => $opId ?: null], $receiptResult));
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
    json_ok(array_merge(['action' => 'create_purchase_order', 'operationId' => $opId ?: null], $receiptResult));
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
            json_ok(array_merge(['action' => 'confirm_grn', 'idempotent' => true, 'operationId' => $opId, 'receipt' => $existingReceipt], $existingReceipt['result']));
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
        $isDirectShop = $targetLoc !== 'Central';
        if ($isDirectShop && $auth['level'] !== 'Administrator') {
            throw new InvalidArgumentException('Only Administrator can receive GRN directly into a shop.');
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
        $paid = min($grossBill, max(0.0, $paidNow));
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

        $rev = bump_store_revision($pdo);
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
    json_ok(array_merge(['action' => 'confirm_grn', 'operationId' => $opId], $receiptResult));
}

json_error('Unsupported delta route.', 404);
