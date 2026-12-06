<?php
declare(strict_types=1);

require_once __DIR__ . '/db.php';

$pdo = get_pdo();
ensure_default_users_seeded($pdo);
$auth = require_auth($pdo);

$method = $_SERVER['REQUEST_METHOD'];
$action = $_GET['action'] ?? '';

if ($method === 'GET' && $action === 'catalog') {
    $shops = array_map(static fn(array $r) => [
        'id' => $r['id'],
        'code' => $r['code'],
        'name' => $r['name'],
        'location' => $r['location'],
        'phone' => $r['phone'],
        'gstin' => $r['gstin'],
        'cashierUsername' => $r['cashier_username'],
        'status' => $r['status'],
        'createdAt' => $r['created_at'],
    ], $pdo->query('SELECT * FROM shops ORDER BY code ASC')->fetchAll());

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
    ], $pdo->query('SELECT * FROM tax_slabs')->fetchAll());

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

    json_ok([
        'serverTime' => gmdate('c'),
        'catalog' => [
            'shops' => $shops,
            'categories' => $categories,
            'taxSlabs' => $taxSlabs,
            'products' => $products,
            'customers' => $customers,
        ],
    ]);
}

if ($method === 'POST') {
    $body = read_json_body();
    $bills = $body['bills'] ?? [];
    if (!is_array($bills)) {
        json_error('Invalid bills array.', 400);
    }

    $syncedBillIds = [];
    $pdo->beginTransaction();
    try {
        $checkExisting = $pdo->prepare('SELECT id FROM bills WHERE id = ? LIMIT 1');
        $upsertBill = $pdo->prepare(
            'INSERT INTO bills (
                id, bill_no, shop_id, shop_name, date, time, customer_code, customer_name,
                customer_phone, cashier, items_count, total_qty, category_summary,
                gross_amount, discount_amount, cost_total, net_amount, paid_amount,
                pending_amount, payment_mode, status, sale_type, sort_order
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
            ON DUPLICATE KEY UPDATE
                bill_no = VALUES(bill_no),
                shop_id = VALUES(shop_id),
                shop_name = VALUES(shop_name),
                paid_amount = VALUES(paid_amount),
                pending_amount = VALUES(pending_amount),
                payment_mode = VALUES(payment_mode),
                status = VALUES(status)'
        );
        $deleteItems = $pdo->prepare('DELETE FROM bill_items WHERE bill_id = ?');
        $insertItem = $pdo->prepare(
            'INSERT INTO bill_items (bill_id, product_id, code, name, qty, rate, cost, total)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
        );
        $selProd = $pdo->prepare('SELECT current_stock, shop_stocks_json FROM products WHERE id = ? FOR UPDATE');
        $updProd = $pdo->prepare('UPDATE products SET current_stock = ?, shop_stocks_json = ?, last_sold_days_ago = 0 WHERE id = ?');
        $updCust = $pdo->prepare(
            'UPDATE customers
             SET balance = balance + ?, total_orders = total_orders + 1, total_spent = total_spent + ?, previous_purchase = ?
             WHERE code = ?'
        );

        foreach ($bills as $b) {
            if (!is_array($b) || empty($b['id']) || empty($b['billNo'])) {
                continue;
            }
            $billId = (string) $b['id'];
            // Enforce shop_id for non-admin cashiers
            $shopId = ($auth['level'] === 'Administrator' && !empty($b['shopId']))
                ? (string) $b['shopId']
                : (string) $auth['shopId'];

            $checkExisting->execute([$billId]);
            $isNewBill = !$checkExisting->fetchColumn();

            if ($isNewBill) {
                $pdo->exec('UPDATE bills SET sort_order = sort_order + 1');
            }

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
            ]);

            $deleteItems->execute([$billId]);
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

                // Deduct stock ONLY on first arrival of this bill ID
                $soldQty = (float) ($it['qty'] ?? 0);
                if ($isNewBill && $soldQty > 0 && !empty($it['productId'])) {
                    $selProd->execute([(string) $it['productId']]);
                    $prodRow = $selProd->fetch();
                    if ($prodRow) {
                        $newStock = max(0.0, round((float) $prodRow['current_stock'] - $soldQty, 3));
                        $shopStocks = json_decode((string) $prodRow['shop_stocks_json'], true);
                        if (!is_array($shopStocks)) {
                            $shopStocks = [];
                        }
                        $prevShop = isset($shopStocks[$shopId]) ? (float) $shopStocks[$shopId] : (float) $prodRow['current_stock'];
                        $shopStocks[$shopId] = max(0.0, round($prevShop - $soldQty, 3));
                        $updProd->execute([$newStock, json_encode($shopStocks), (string) $it['productId']]);
                    }
                }
            }

            if ($isNewBill) {
                $pendingAmt = (float) ($b['pendingAmount'] ?? 0);
                $custCode = (string) ($b['customerCode'] ?? 'F1');
                if ($pendingAmt > 0 && strtoupper($custCode) !== 'F1') {
                    $updCust->execute([
                        $pendingAmt,
                        (float) ($b['netAmount'] ?? 0),
                        (string) ($b['date'] ?? date('Y-m-d')),
                        $custCode,
                    ]);
                }
            }

            $syncedBillIds[] = $billId;
        }

        $pdo->commit();
    } catch (Throwable $e) {
        $pdo->rollBack();
        json_error('Bulk sync failed: ' . $e->getMessage(), 500);
    }

    json_ok([
        'syncedBillIds' => $syncedBillIds,
        'serverTime' => gmdate('c'),
    ]);
}

json_error('Unsupported sync route.', 405);
