<?php
declare(strict_types=1);

require_once __DIR__ . '/db.php';

$pdo = get_pdo();
ensure_default_users_seeded($pdo);
$auth = require_auth($pdo);

if ($_SERVER['REQUEST_METHOD'] !== 'POST') {
    json_error('Method not allowed.', 405);
}

$b = read_json_body();
if (empty($b['id']) || empty($b['billNo'])) {
    json_error('Invalid bill payload.', 400);
}

$pdo->beginTransaction();
try {
    $checkExisting = $pdo->prepare('SELECT id FROM bills WHERE id = ? LIMIT 1');
    $checkExisting->execute([(string) $b['id']]);
    $isNewBill = !$checkExisting->fetchColumn();

    if ($isNewBill) {
        // Shift sort order of existing bills down so latest bill sits at top
        $pdo->exec('UPDATE bills SET sort_order = sort_order + 1');
    }

    $shopId = ($auth['level'] === 'Administrator' && !empty($b['shopId']))
        ? (string) $b['shopId']
        : (string) $auth['shopId'];

    $stmtBill = $pdo->prepare(
        'INSERT INTO bills (id, bill_no, shop_id, shop_name, date, time, customer_code, customer_name, customer_phone, cashier, items_count, total_qty, category_summary, gross_amount, discount_amount, cost_total, net_amount, paid_amount, pending_amount, payment_mode, status, sale_type, sort_order)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
         ON DUPLICATE KEY UPDATE
            paid_amount = VALUES(paid_amount),
            pending_amount = VALUES(pending_amount),
            status = VALUES(status)'
    );
    $stmtBill->execute([
        $b['id'], $b['billNo'], $shopId, $b['shopName'] ?? 'Barakah Main Store',
        $b['date'] ?? date('Y-m-d'), $b['time'] ?? date('h:i A'),
        $b['customerCode'] ?? 'F1', $b['customerName'] ?? 'CASH', $b['customerPhone'] ?? null,
        $b['cashier'] ?? $auth['username'], $b['itemsCount'] ?? 0, $b['totalQty'] ?? 0,
        $b['categorySummary'] ?? '', $b['grossAmount'] ?? 0, $b['discountAmount'] ?? 0,
        $b['costTotal'] ?? 0, $b['netAmount'] ?? 0, $b['paidAmount'] ?? 0, $b['pendingAmount'] ?? 0,
        $b['paymentMode'] ?? 'CASH', $b['status'] ?? 'Completed', $b['saleType'] ?? 'Retail',
    ]);

    $pdo->prepare('DELETE FROM bill_items WHERE bill_id = ?')->execute([(string) $b['id']]);
    $stmtItem = $pdo->prepare(
        'INSERT INTO bill_items (bill_id, product_id, code, name, qty, rate, cost, total) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    );

    foreach ($b['items'] ?? [] as $it) {
        $stmtItem->execute([
            $b['id'], $it['productId'] ?? '', $it['code'] ?? '', $it['name'] ?? '',
            $it['qty'] ?? 0, $it['rate'] ?? 0, $it['cost'] ?? 0, $it['total'] ?? 0,
        ]);

        if ($isNewBill && is_array($it)) {
            apply_bill_item_stock_deduction($pdo, $it, $shopId);
        }
    }

    $pendingAmt = (float) ($b['pendingAmount'] ?? 0);
    $custCode = (string) ($b['customerCode'] ?? 'F1');
    if ($isNewBill && $pendingAmt > 0 && strtoupper($custCode) !== 'F1') {
        $updCust = $pdo->prepare(
            'UPDATE customers
             SET balance = balance + ?, total_orders = total_orders + 1, total_spent = total_spent + ?, previous_purchase = ?
             WHERE code = ?'
        );
        $updCust->execute([$pendingAmt, (float) ($b['netAmount'] ?? 0), $b['date'] ?? date('Y-m-d'), $custCode]);
    }

    $pdo->commit();
} catch (Throwable $e) {
    $pdo->rollBack();
    json_error('Failed to commit POS bill: ' . $e->getMessage(), 500);
}

json_ok(['billNo' => $b['billNo']], 201);
