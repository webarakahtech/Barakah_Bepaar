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

if ($method === 'POST' && $action === 'allocate_stock') {
    if ($auth['level'] !== 'Administrator') {
        json_error('Administrator permission required', 403);
    }
    $body = read_json_body();
    $productId = (string) ($body['productId'] ?? '');
    $alloc = $body['allocation'] ?? null;
    if ($productId === '' || !is_array($alloc)) {
        json_error('Invalid allocation payload.', 400);
    }

    $pdo->beginTransaction();
    try {
        $upd = $pdo->prepare('UPDATE products SET central_stock = ?, current_stock = ?, shop_stocks_json = ? WHERE id = ?');
        $upd->execute([
            (float) ($body['centralStock'] ?? 0),
            (float) ($body['currentStock'] ?? 0),
            json_encode($body['shopStocks'] ?? new stdClass(), JSON_UNESCAPED_UNICODE),
            $productId,
        ]);

        $ins = $pdo->prepare(
            'INSERT INTO stock_allocations (id, date, from_location, to_shop_id, to_shop_name, product_id, product_name, qty, unit_label, note)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE qty = VALUES(qty), note = VALUES(note)'
        );
        $ins->execute([
            (string) ($alloc['id'] ?? ('alloc-' . time())),
            (string) ($alloc['date'] ?? date('Y-m-d')),
            (string) ($alloc['fromLocation'] ?? 'Central Warehouse'),
            (string) ($alloc['toShopId'] ?? 'shop-1'),
            (string) ($alloc['toShopName'] ?? ''),
            $productId,
            (string) ($alloc['productName'] ?? ''),
            (float) ($alloc['qty'] ?? 0),
            (string) ($alloc['unitLabel'] ?? ''),
            (string) ($alloc['note'] ?? ''),
        ]);
        $pdo->commit();
    } catch (Throwable $e) {
        $pdo->rollBack();
        json_error('Failed to allocate stock: ' . $e->getMessage(), 500);
    }
    json_ok(['action' => 'allocate_stock']);
}

if ($method === 'POST' && $action === 'upsert_product') {
    if ($auth['level'] !== 'Administrator') {
        json_error('Administrator permission required', 403);
    }
    $body = read_json_body();
    $p = $body['product'] ?? null;
    if (!is_array($p) || empty($p['id'])) {
        json_error('Invalid product payload.', 400);
    }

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
            tax_slab_id = VALUES(tax_slab_id)'
    );
    $stmt->execute([
        (string) $p['id'], (string) ($p['code'] ?? ''), (string) ($p['name'] ?? ''), (string) ($p['tamilName'] ?? ''),
        (string) ($p['category'] ?? 'Groceries'), (string) ($p['unit'] ?? 'Nos'), (float) ($p['boxSize'] ?? 1),
        (float) ($p['purchasePrice'] ?? 0), (float) ($p['mrp'] ?? 0), (float) ($p['rate'] ?? 0),
        (float) ($p['wholesaleRate'] ?? 0), (float) ($p['branchRate'] ?? 0),
        json_encode($p['extraRates'] ?? [], JSON_UNESCAPED_UNICODE),
        (float) ($p['currentStock'] ?? 0), (float) ($p['lowStockThreshold'] ?? 10), (float) ($p['centralStock'] ?? 0),
        json_encode($p['shopStocks'] ?? new stdClass(), JSON_UNESCAPED_UNICODE),
        (string) ($p['barcode'] ?? ''), $p['taxSlabId'] ?? null, (int) ($p['lastSoldDaysAgo'] ?? 0),
    ]);
    json_ok(['action' => 'upsert_product', 'id' => $p['id']]);
}

if ($method === 'POST' && $action === 'purchase_inward') {
    if ($auth['level'] !== 'Administrator') {
        json_error('Administrator permission required', 403);
    }
    $body = read_json_body();
    $prod = $body['product'] ?? null;
    $vendor = $body['vendor'] ?? null;
    $pur = $body['purchase'] ?? null;
    if (!is_array($prod) || !is_array($vendor) || !is_array($pur)) {
        json_error('Invalid purchase inward payload.', 400);
    }

    $pdo->beginTransaction();
    try {
        $pdo->prepare(
            'UPDATE products SET purchase_price = ?, central_stock = ?, current_stock = ?, shop_stocks_json = ? WHERE id = ?'
        )->execute([
            (float) ($prod['purchasePrice'] ?? 0),
            (float) ($prod['centralStock'] ?? 0),
            (float) ($prod['currentStock'] ?? 0),
            json_encode($prod['shopStocks'] ?? new stdClass(), JSON_UNESCAPED_UNICODE),
            (string) $prod['id'],
        ]);

        $pdo->prepare(
            'UPDATE vendors SET total_purchased = ?, total_paid = ?, balance_due = ? WHERE id = ?'
        )->execute([
            (float) ($vendor['totalPurchased'] ?? 0),
            (float) ($vendor['totalPaid'] ?? 0),
            (float) ($vendor['balanceDue'] ?? 0),
            (string) $vendor['id'],
        ]);

        $pdo->prepare(
            'INSERT INTO purchases (id, invoice_no, date, vendor_id, vendor_name, product_id, product_name, pack_type, pack_count, units_per_pack, total_units_added, cost_per_unit, total_amount, paid_amount, target_location)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE paid_amount = VALUES(paid_amount), total_amount = VALUES(total_amount)'
        )->execute([
            (string) $pur['id'], (string) $pur['invoiceNo'], (string) $pur['date'],
            (string) $pur['vendorId'], (string) $pur['vendorName'],
            (string) $pur['productId'], (string) $pur['productName'],
            (string) ($pur['packType'] ?? 'Loose'), (float) ($pur['packCount'] ?? 1),
            (float) ($pur['unitsPerPack'] ?? 1), (float) ($pur['totalUnitsAdded'] ?? 0),
            (float) ($pur['costPerUnit'] ?? 0), (float) ($pur['totalAmount'] ?? 0),
            (float) ($pur['paidAmount'] ?? 0), (string) ($pur['targetLocation'] ?? 'Central'),
        ]);
        $pdo->commit();
    } catch (Throwable $e) {
        $pdo->rollBack();
        json_error('Failed to record purchase inward: ' . $e->getMessage(), 500);
    }
    json_ok(['action' => 'purchase_inward']);
}

if ($method === 'POST' && $action === 'collect_udhar') {
    if ($auth['level'] !== 'Administrator') {
        json_error('Administrator permission required', 403);
    }
    $body = read_json_body();
    $custCode = (string) ($body['customerCode'] ?? '');
    $balance = (float) ($body['balance'] ?? 0);
    $billUpdates = $body['billUpdates'] ?? [];
    $payment = $body['payment'] ?? null;
    if ($custCode === '' || !is_array($payment)) {
        json_error('Invalid Udhar collection payload.', 400);
    }

    $pdo->beginTransaction();
    try {
        $pdo->prepare('UPDATE customers SET balance = ? WHERE code = ?')->execute([$balance, $custCode]);

        $updBill = $pdo->prepare('UPDATE bills SET paid_amount = ?, pending_amount = ?, status = ? WHERE id = ?');
        foreach ($billUpdates as $bu) {
            if (!is_array($bu) || empty($bu['id'])) continue;
            $updBill->execute([
                (float) ($bu['paidAmount'] ?? 0),
                (float) ($bu['pendingAmount'] ?? 0),
                (string) ($bu['status'] ?? 'Completed'),
                (string) $bu['id'],
            ]);
        }

        $pdo->prepare(
            'INSERT INTO customer_payments (id, date, time, customer_code, customer_name, customer_phone, bill_no, amount, method, balance_after, note)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE amount = VALUES(amount)'
        )->execute([
            (string) $payment['id'], (string) $payment['date'], (string) $payment['time'],
            (string) $payment['customerCode'], (string) $payment['customerName'],
            (string) ($payment['customerPhone'] ?? ''), (string) ($payment['billNo'] ?? ''),
            (float) ($payment['amount'] ?? 0), (string) ($payment['method'] ?? 'CASH'),
            (float) ($payment['balanceAfter'] ?? 0), (string) ($payment['note'] ?? ''),
        ]);
        $pdo->commit();
    } catch (Throwable $e) {
        $pdo->rollBack();
        json_error('Failed to collect Udhar payment: ' . $e->getMessage(), 500);
    }
    json_ok(['action' => 'collect_udhar']);
}

json_error('Unsupported delta route.', 404);
