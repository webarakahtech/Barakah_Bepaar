<?php
declare(strict_types=1);

/**
 * Isolated Real MySQL QA Fixture Seeder & Database Verifier.
 * Reads connection via api/db.php (api/config.php). NEVER point at production.
 */

require_once __DIR__ . '/../api/db.php';

$pdo = get_pdo();
$mode = $argv[1] ?? 'seed';

if ($mode === 'schema') {
    $pdo->exec("SET SESSION sql_mode = 'STRICT_TRANS_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION'");
    $sql = file_get_contents(__DIR__ . '/../database/schema.sql');
    if ($sql === false) {
        fwrite(STDERR, "Failed to read database/schema.sql\n");
        exit(1);
    }
    $lines = preg_split('/\r?\n/', $sql);
    $cleanSql = implode("\n", array_filter($lines, static fn(string $ln): bool => !preg_match('/^\s*--/', $ln)));
    $stmts = array_filter(array_map('trim', preg_split('/;\s*(?:\r?\n|$)/', $cleanSql) ?: []));
    $executed = 0;
    foreach ($stmts as $stmtSql) {
        $pdo->exec($stmtSql);
        $executed++;
    }
    echo json_encode(['ok' => true, 'schemaStatementsExecuted' => $executed]) . "\n";
    exit(0);
}

if ($mode === 'inspect') {
    $products = [];
    foreach ($pdo->query('SELECT id, central_stock, current_stock, shop_stocks_json FROM products ORDER BY id')->fetchAll() as $r) {
        $r['shop_stocks'] = json_decode((string) $r['shop_stocks_json'], true);
        $products[$r['id']] = [
            'central_stock' => (float) $r['central_stock'],
            'current_stock' => (float) $r['current_stock'],
            'shop_stocks' => $r['shop_stocks'],
        ];
    }
    $balances = [];
    foreach ($pdo->query('SELECT shop_id, product_id, qty FROM shop_stock_balances ORDER BY shop_id, product_id')->fetchAll() as $r) {
        $balances["{$r['shop_id']}:{$r['product_id']}"] = (float) $r['qty'];
    }
    $movements = $pdo->query('SELECT movement_type, product_id, from_location, to_location, qty, reference_id, actor FROM stock_movements ORDER BY created_at ASC, id ASC')->fetchAll();
    $auditLogs = $pdo->query('SELECT entity_type, entity_id, action_type, actor, summary FROM admin_audit_logs ORDER BY created_at ASC, id ASC')->fetchAll();
    $billItemsCount = (int) $pdo->query('SELECT COUNT(*) FROM bill_items')->fetchColumn();
    $bills = $pdo->query('SELECT id, bill_no, customer_code, net_amount, paid_amount, pending_amount, status, items_count FROM bills ORDER BY id')->fetchAll();
    $customers = [];
    foreach ($pdo->query('SELECT code, name, balance, points, total_orders, total_spent FROM customers ORDER BY code')->fetchAll() as $cr) {
        $customers[$cr['code']] = [
            'balance' => (float) $cr['balance'],
            'points' => (float) $cr['points'],
            'total_orders' => (int) $cr['total_orders'],
            'total_spent' => (float) $cr['total_spent'],
        ];
    }
    $vendors = [];
    foreach ($pdo->query('SELECT id, code, name, total_purchased, total_paid, balance_due FROM vendors ORDER BY id')->fetchAll() as $vr) {
        $vendors[$vr['id']] = [
            'total_purchased' => (float) $vr['total_purchased'],
            'total_paid' => (float) $vr['total_paid'],
            'balance_due' => (float) $vr['balance_due'],
        ];
    }
    $receipts = $pdo->query('SELECT store_id, operation_id, operation_type, entity_id FROM sync_operation_receipts ORDER BY committed_at ASC, operation_id ASC')->fetchAll();
    $allocations = $pdo->query('SELECT id, to_shop_id, product_id, qty FROM stock_allocations ORDER BY id')->fetchAll();
    $transfers = $pdo->query('SELECT id, status, qty, from_shop_id, to_shop_id FROM shop_transfers')->fetchAll();
    echo json_encode([
        'ok' => true,
        'store_revision' => get_store_revision($pdo),
        'products' => $products,
        'shop_stock_balances' => $balances,
        'stock_movements' => $movements,
        'admin_audit_logs' => $auditLogs,
        'bill_items_count' => $billItemsCount,
        'bills' => $bills,
        'customers' => $customers,
        'vendors' => $vendors,
        'sync_operation_receipts' => $receipts,
        'stock_allocations' => $allocations,
        'shop_transfers' => $transfers,
    ], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    exit(0);
}

// Strict MySQL mode check & schema reset (QA database ONLY)
$pdo->exec("SET SESSION sql_mode = 'STRICT_TRANS_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION'");
ensure_relational_stock_tables($pdo);
ensure_bill_metadata_table($pdo);
ensure_shop_transfer_meta_table($pdo);

$tables = [
    'bill_items', 'bill_metadata', 'bills', 'sales_returns',
    'shop_transfer_meta', 'shop_transfers', 'stock_allocations',
    'shop_stock_balances', 'stock_movements', 'admin_audit_logs',
    'expenses', 'denomination_logs', 'attendance_logs', 'staff_advances',
    'purchases', 'purchase_returns', 'vendor_payments', 'customer_payments',
    'products', 'categories', 'tax_slabs', 'customers', 'vendors',
    'shops', 'staff', 'shifts', 'user_sessions', 'user_permissions', 'users', 'app_settings',
];
foreach ($tables as $t) {
    $pdo->exec("DELETE FROM `{$t}`");
}

// Seed shops: 3 active + 1 inactive
$insShop = $pdo->prepare('INSERT INTO shops (id, code, name, location, cashier_username, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
$insShop->execute(['shop-1', 'SH1', 'QA Store 1', 'Chennai', 'QASHOP1', 'Active', '2026-01-01']);
$insShop->execute(['shop-2', 'SH2', 'QA Store 2', 'Madurai', 'QASHOP2', 'Active', '2026-01-01']);
$insShop->execute(['shop-3', 'SH3', 'QA Store 3', 'Trichy', 'QASHOP3', 'Active', '2026-01-01']);
$insShop->execute(['shop-4', 'SH4', 'QA Inactive Shop', 'Salem', 'QASHOP4', 'Inactive', '2026-01-01']);

// Seed ephemeral QA credentials (env vars or generated runtime secret stored in gitignored JSON)
$creds = [
    'admin' => getenv('QA_ADMIN_PASS') ?: ('AdmQa!' . bin2hex(random_bytes(4))),
    'shop1' => getenv('QA_SHOP1_PASS') ?: ('Shp1Qa!' . bin2hex(random_bytes(4))),
    'shop2' => getenv('QA_SHOP2_PASS') ?: ('Shp2Qa!' . bin2hex(random_bytes(4))),
    'staff' => getenv('QA_STAFF_PASS') ?: ('StfQa!' . bin2hex(random_bytes(4))),
];

$insUser = $pdo->prepare('INSERT INTO users (username, password_hash, level, shop_id) VALUES (?, ?, ?, ?)');
$insPerm = $pdo->prepare('INSERT INTO user_permissions (username, permissions_json) VALUES (?, ?)');

$adminPerms = default_permission_map(true);
$shopPerms = array_merge(default_permission_map(false), [
    'salesInformation' => true,
    'salesReturnInformation' => true,
    'addCustomer' => true,
    'receiptInformation' => true,
    'stockUpdate' => true,
]);
$staffPerms = default_permission_map(false);

$userDefs = [
    ['QAADMIN', $creds['admin'], 'Administrator', null, $adminPerms],
    ['QASHOP1', $creds['shop1'], 'User', 'shop-1', $shopPerms],
    ['QASHOP2', $creds['shop2'], 'User', 'shop-2', $shopPerms],
    ['QASTAFF', $creds['staff'], 'User', 'shop-1', $staffPerms],
];
foreach ($userDefs as [$u, $p, $lvl, $sid, $perms]) {
    $insUser->execute([$u, password_hash($p, PASSWORD_BCRYPT), $lvl, $sid]);
    $insPerm->execute([$u, json_encode($perms)]);
}

// Seed Categories & Tax Slabs
$pdo->prepare('INSERT INTO categories (id, code, name, tamil_name, description) VALUES (?, ?, ?, ?, ?)')->execute(['cat-1', 'CAT01', 'Groceries', '', 'General groceries']);
$insTaxSlab = $pdo->prepare('INSERT INTO tax_slabs (id, name, cgst, sgst, cess, tax_classification) VALUES (?, ?, ?, ?, ?, ?)');
$insTaxSlab->execute(['tax-0', 'Exempt 0%', 0, 0, 0, 'EXEMPT']);
$insTaxSlab->execute(['TAX-NIL', 'Nil Rated Supply', 0, 0, 0, 'NIL_RATED']);
$insTaxSlab->execute(['TAX-ZERO', 'Zero Rated Export', 0, 0, 0, 'ZERO_RATED']);
$insTaxSlab->execute(['TAX-NONGST', 'Non-GST Supply', 0, 0, 0, 'NON_GST']);
$insTaxSlab->execute(['TAX-5', 'GST 5%', 2.5, 2.5, 0, 'TAXABLE']);
$insTaxSlab->execute(['TAX-12', 'GST 12%', 6, 6, 0, 'TAXABLE']);
$insTaxSlab->execute(['TAX-18', 'GST 18%', 9, 9, 0, 'TAXABLE']);
$insTaxSlab->execute(['TAX-28', 'GST 28%', 14, 14, 0, 'TAXABLE']);

// Seed §8 QA Products
$products = [
    [
        'id' => 'qa-count-60', 'code' => '9101', 'name' => 'QA-COUNT-60', 'unit' => 'Nos', 'boxSize' => 60,
        'purchasePrice' => 22, 'mrp' => 30, 'rate' => 30, 'wholesaleRate' => 27, 'branchRate' => 28,
        'centralStock' => 600, 'lowStockThreshold' => 60, 'barcode' => '890910100001',
        'variants' => [
            ['id' => 'qa-c60-box', 'code' => '9101-S1', 'label' => 'QA-COUNT-60 Box', 'unit' => 'Box', 'factorToBase' => 60, 'mrp' => 1800, 'rate' => 1650, 'wholesaleRate' => 1560, 'branchRate' => 1600, 'barcode' => '890910100011'],
            ['id' => 'qa-c60-pcs', 'code' => '9101-S2', 'label' => 'QA-COUNT-60 PCS', 'unit' => 'Nos', 'factorToBase' => 1, 'mrp' => 30, 'rate' => 30, 'wholesaleRate' => 27, 'branchRate' => 28, 'barcode' => '890910100012'],
        ],
    ],
    [
        'id' => 'qa-count-20', 'code' => '9102', 'name' => 'QA-COUNT-20', 'unit' => 'Nos', 'boxSize' => 20,
        'purchasePrice' => 35, 'mrp' => 45, 'rate' => 44, 'wholesaleRate' => 40, 'branchRate' => 42,
        'centralStock' => 120, 'lowStockThreshold' => 20, 'barcode' => '890910200001',
        'variants' => [
            ['id' => 'qa-c20-box', 'code' => '9102-S1', 'label' => 'QA-COUNT-20 Box', 'unit' => 'Box', 'factorToBase' => 20, 'mrp' => 900, 'rate' => 860, 'wholesaleRate' => 800, 'branchRate' => 830, 'barcode' => '890910200011'],
            ['id' => 'qa-c20-pcs', 'code' => '9102-S2', 'label' => 'QA-COUNT-20 PCS', 'unit' => 'Nos', 'factorToBase' => 1, 'mrp' => 45, 'rate' => 44, 'wholesaleRate' => 40, 'branchRate' => 42, 'barcode' => '890910200012'],
        ],
    ],
    [
        'id' => 'qa-weight-50', 'code' => '9103', 'name' => 'QA-WEIGHT-50', 'unit' => 'Kg', 'boxSize' => 50,
        'purchasePrice' => 140, 'mrp' => 190, 'rate' => 180, 'wholesaleRate' => 170, 'branchRate' => 175,
        'centralStock' => 100, 'lowStockThreshold' => 10, 'barcode' => '890910300001',
        'variants' => [
            ['id' => 'qa-w50-bag', 'code' => '9103-S1', 'label' => 'QA-WEIGHT-50 Bag', 'unit' => 'Bag', 'factorToBase' => 50, 'mrp' => 9500, 'rate' => 8900, 'wholesaleRate' => 8500, 'branchRate' => 8700, 'barcode' => '890910300011'],
            ['id' => 'qa-w50-kg', 'code' => '9103-S2', 'label' => 'QA-WEIGHT-50 Kg', 'unit' => 'Kg', 'factorToBase' => 1, 'mrp' => 190, 'rate' => 180, 'wholesaleRate' => 170, 'branchRate' => 175, 'barcode' => '890910300012'],
        ],
    ],
    [
        'id' => 'qa-weight-25', 'code' => '9104', 'name' => 'QA-WEIGHT-25', 'unit' => 'Bag', 'boxSize' => 25,
        'purchasePrice' => 1200, 'mrp' => 1600, 'rate' => 1500, 'wholesaleRate' => 1420, 'branchRate' => 1460,
        'centralStock' => 10, 'lowStockThreshold' => 2, 'barcode' => '890910400001',
        'variants' => [
            ['id' => 'qa-w25-kg', 'code' => '9104-S1', 'label' => 'QA-WEIGHT-25 Kg', 'unit' => 'Kg', 'factorToBase' => 1, 'mrp' => 65, 'rate' => 62, 'wholesaleRate' => 58, 'branchRate' => 60, 'barcode' => '890910400011'],
        ],
    ],
    [
        'id' => 'qa-legacy-box', 'code' => '9105', 'name' => 'QA-LEGACY-BOX', 'unit' => 'Box', 'boxSize' => 20,
        'purchasePrice' => 500, 'mrp' => 700, 'rate' => 650, 'wholesaleRate' => 610, 'branchRate' => 630,
        'centralStock' => 10, 'lowStockThreshold' => 2, 'barcode' => '890910500001',
        'variants' => [],
    ],
    [
        'id' => 'qa-zero-stock', 'code' => '9106', 'name' => 'QA-ZERO-STOCK', 'unit' => 'Nos', 'boxSize' => 1,
        'purchasePrice' => 40, 'mrp' => 55, 'rate' => 50, 'wholesaleRate' => 46, 'branchRate' => 48,
        'centralStock' => 0, 'lowStockThreshold' => 5, 'barcode' => '890910600001',
        'variants' => [],
    ],
    [
        'id' => 'qa-price-floor', 'code' => '9107', 'name' => 'QA-PRICE-FLOOR', 'unit' => 'Kg', 'boxSize' => 25,
        'purchasePrice' => 140, 'mrp' => 200, 'rate' => 180, 'wholesaleRate' => 180, 'branchRate' => 180,
        'centralStock' => 50, 'shopStocks' => ['shop-1' => 15], 'shopRates' => ['shop-1' => ['__base__' => 185]],
        'lowStockThreshold' => 5, 'barcode' => '890910700001', 'taxSlabId' => 'TAX-5',
        'variants' => [],
    ],
    [
        'id' => 'qa-offer', 'code' => '9108', 'name' => 'QA-OFFER', 'unit' => 'Nos', 'boxSize' => 1,
        'purchasePrice' => 35, 'mrp' => 60, 'rate' => 50, 'wholesaleRate' => 50, 'branchRate' => 50,
        'centralStock' => 40, 'shopStocks' => ['shop-1' => 20],
        'lowStockThreshold' => 5, 'barcode' => '890910800001',
        'variants' => [],
    ],
    [
        'id' => 'qa-manjal-kombu', 'code' => '9109', 'name' => 'QA-MANJAL-KOMBU', 'unit' => 'Kg', 'boxSize' => 50,
        'purchasePrice' => 0.78, 'mrp' => 1.1, 'rate' => 1.0, 'wholesaleRate' => 1.0, 'branchRate' => 1.0,
        'centralStock' => 200, 'shopStocks' => ['shop-1' => 18],
        'lowStockThreshold' => 5, 'barcode' => '890910900001',
        'variants' => [],
    ],
];

$insProd = $pdo->prepare(
    'INSERT INTO products (id, code, name, tamil_name, category, unit, box_size, purchase_price, mrp, rate, wholesale_rate, branch_rate, extra_rates_json, current_stock, low_stock_threshold, central_stock, shop_stocks_json, barcode, tax_slab_id, last_sold_days_ago)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)'
);
foreach ($products as $p) {
    $shopStocks = $p['shopStocks'] ?? [];
    $allShop = sum_shop_stocks($shopStocks);
    $insProd->execute([
        $p['id'], $p['code'], $p['name'], '', 'Groceries', $p['unit'], $p['boxSize'],
        $p['purchasePrice'], $p['mrp'], $p['rate'], $p['wholesaleRate'], $p['branchRate'],
        encode_product_meta($p), $allShop, $p['lowStockThreshold'], $p['centralStock'],
        json_encode(!empty($shopStocks) ? $shopStocks : new stdClass(), JSON_UNESCAPED_UNICODE),
        $p['barcode'], (string) ($p['taxSlabId'] ?? 'tax-0'),
    ]);
    foreach ($shopStocks as $sid => $sq) {
        sync_relational_shop_balance($pdo, (string) $sid, $p['id'], (float) $sq);
    }
}

// Seed QA Customer for Udhaar & return balance assertions
$pdo->prepare('INSERT INTO customers (code, name, phone1, balance, points, customer_type) VALUES (?, ?, ?, ?, ?, ?)')
    ->execute(['QACUST1', 'QA Credit Customer', '9840000001', 100.00, 0, 'Retail']);

// Seed Active Offer Scheme on QA-OFFER (20% off when qty >= 2)
$erpState = [
    'schemes' => [[
        'id' => 'sch-qa-offer',
        'name' => 'QA-OFFER 20% Promo',
        'type' => 'MIN_QTY_DISCOUNT',
        'productCode' => '9108',
        'buyQty' => 2,
        'discountPct' => 20,
        'active' => true,
        'validFrom' => '2026-01-01',
        'validTo' => '2027-12-31',
    ]],
    'counter_perms_v2_migrated' => '1',
];
$pdo->prepare('INSERT INTO app_settings (setting_key, setting_value) VALUES (?, ?)')->execute(['erp_state', json_encode($erpState)]);
$pdo->prepare('INSERT INTO app_settings (setting_key, setting_value) VALUES (?, ?)')->execute(['counter_perms_v2_migrated', '1']);

$credsPath = __DIR__ . '/.qa-php-creds.json';
file_put_contents($credsPath, json_encode($creds, JSON_UNESCAPED_SLASHES));
echo json_encode(['ok' => true, 'seeded' => count($products), 'credsPath' => $credsPath]) . "\n";
