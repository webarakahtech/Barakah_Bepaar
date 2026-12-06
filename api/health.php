<?php
declare(strict_types=1);

require_once __DIR__ . '/db.php';

$pdo = get_pdo();
ensure_default_users_seeded($pdo);

$userCount = (int) $pdo->query('SELECT COUNT(*) FROM users')->fetchColumn();
$shopCount = (int) $pdo->query('SELECT COUNT(*) FROM shops')->fetchColumn();
$productCount = (int) $pdo->query('SELECT COUNT(*) FROM products')->fetchColumn();

json_ok([
    'service' => 'Barakah Bepaar PHP API',
    'phpVersion' => PHP_VERSION,
    'dbConnected' => true,
    'counts' => [
        'users' => $userCount,
        'shops' => $shopCount,
        'products' => $productCount,
    ],
]);
