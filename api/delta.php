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

    $bills = array_map(static function (array $r) use ($itemsByBill): array {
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
        return $b;
    }, $pdo->query('SELECT * FROM bills ORDER BY sort_order ASC, date DESC')->fetchAll());

    $products = array_map(static function (array $r): array {
        $extra = json_decode((string) ($r['extra_rates_json'] ?? '[]'), true);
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
            'extraRates' => is_array($extra) ? $extra : [],
            'currentStock' => (float) $r['current_stock'],
            'lowStockThreshold' => (float) $r['low_stock_threshold'],
            'centralStock' => (float) $r['central_stock'],
            'shopStocks' => is_array($shopStocks) ? $shopStocks : [],
            'barcode' => $r['barcode'],
            'lastSoldDaysAgo' => (int) $r['last_sold_days_ago'],
        ];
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

    $customerPayments = array_map(static fn(array $r) => [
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
    ], $pdo->query('SELECT * FROM customer_payments ORDER BY date DESC')->fetchAll());

    $denominationLogs = array_map(static fn(array $r) => [
        'id' => $r['id'],
        'date' => $r['date'],
        'cashier' => $r['cashier'],
        'notesTotal' => (float) $r['notes_total'],
        'paidIn' => (float) $r['paid_in'],
        'paidOut' => (float) $r['paid_out'],
        'closingNet' => (float) $r['closing_net'],
        'note' => $r['note'],
    ], $pdo->query('SELECT * FROM denomination_logs ORDER BY date DESC')->fetchAll());

    json_ok([
        'live' => [
            'bills' => $bills,
            'products' => $products,
            'customers' => $customers,
            'expenses' => $expenses,
            'salesReturns' => $salesReturns,
            'customerPayments' => $customerPayments,
            'denominationLogs' => $denominationLogs,
        ],
    ]);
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

    $pdo->beginTransaction();
    try {
        if ($type === 'sales_return') {
            $stmt = $pdo->prepare(
                'INSERT INTO sales_returns (id, return_no, original_bill_no, date, shop_id, shop_name, customer_name, amount, reason)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE amount = VALUES(amount), reason = VALUES(reason)'
            );
            $stmt->execute([
                (string) ($data['id'] ?? ('sr-' . time())),
                (string) ($data['returnNo'] ?? 'SR'),
                (string) ($data['originalBillNo'] ?? ''),
                (string) ($data['date'] ?? date('Y-m-d')),
                $shopId,
                (string) ($data['shopName'] ?? 'Barakah Main Store'),
                (string) ($data['customerName'] ?? 'CASH'),
                (float) ($data['amount'] ?? 0),
                (string) ($data['reason'] ?? 'POS Sales Return'),
            ]);
        } elseif ($type === 'expense') {
            $stmt = $pdo->prepare(
                'INSERT INTO expenses (id, date, title, category, shop_id, amount)
                 VALUES (?, ?, ?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE amount = VALUES(amount), title = VALUES(title)'
            );
            $stmt->execute([
                (string) ($data['id'] ?? ('exp-' . time())),
                (string) ($data['date'] ?? date('Y-m-d')),
                (string) ($data['title'] ?? 'POS Expense'),
                (string) ($data['category'] ?? 'POS'),
                $shopId,
                (float) ($data['amount'] ?? 0),
            ]);
        } elseif ($type === 'denomination') {
            $stmt = $pdo->prepare(
                'INSERT INTO denomination_logs (id, date, cashier, notes_total, paid_in, paid_out, closing_net, note)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE notes_total = VALUES(notes_total), closing_net = VALUES(closing_net)'
            );
            $stmt->execute([
                (string) ($data['id'] ?? ('denom-' . time())),
                (string) ($data['date'] ?? date('Y-m-d')),
                (string) ($data['cashier'] ?? $auth['username']),
                (float) ($data['notesTotal'] ?? 0),
                (float) ($data['paidIn'] ?? 0),
                (float) ($data['paidOut'] ?? 0),
                (float) ($data['closingNet'] ?? 0),
                (string) ($data['note'] ?? ''),
            ]);
        } elseif ($type === 'customer_receipt') {
            $custCode = strtoupper(trim((string) ($data['customerCode'] ?? '')));
            $amt = (float) ($data['amount'] ?? 0);
            if ($custCode !== '' && $amt > 0) {
                $sel = $pdo->prepare('SELECT balance, name, phone1 FROM customers WHERE UPPER(code) = ? FOR UPDATE');
                $sel->execute([$custCode]);
                $cust = $sel->fetch();
                $newBal = $cust ? max(0.0, round((float) $cust['balance'] - $amt, 2)) : 0.0;
                if ($cust) {
                    $pdo->prepare('UPDATE customers SET balance = ? WHERE UPPER(code) = ?')->execute([$newBal, $custCode]);
                }
                $ins = $pdo->prepare(
                    'INSERT INTO customer_payments (id, date, time, customer_code, customer_name, customer_phone, bill_no, amount, method, balance_after, note)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                     ON DUPLICATE KEY UPDATE amount = VALUES(amount)'
                );
                $ins->execute([
                    (string) ($data['id'] ?? ('cpay-' . time())),
                    (string) ($data['date'] ?? date('Y-m-d')),
                    (string) ($data['time'] ?? date('h:i A')),
                    $custCode,
                    (string) ($cust['name'] ?? ($data['customerName'] ?? $custCode)),
                    (string) ($cust['phone1'] ?? ''),
                    (string) ($data['billNo'] ?? 'POS Receipt'),
                    $amt,
                    (string) ($data['method'] ?? 'CASH'),
                    $newBal,
                    (string) ($data['note'] ?? 'POS Receipt Entry'),
                ]);
            }
        } else {
            $pdo->rollBack();
            json_error('Unknown POS event type.', 400);
        }

        $pdo->commit();
    } catch (Throwable $e) {
        $pdo->rollBack();
        json_error('Failed to record POS event: ' . $e->getMessage(), 500);
    }

    json_ok(['recorded' => $type]);
}

json_error('Unsupported delta route.', 404);
