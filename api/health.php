<?php
declare(strict_types=1);

require_once __DIR__ . '/db.php';

$pdo = get_pdo();
ensure_default_users_seeded($pdo);

$token = get_bearer_token();
$authed = false;
if ($token !== null && $token !== '') {
    $stmtSess = $pdo->prepare('SELECT username FROM user_sessions WHERE token = ? AND expires_at > UTC_TIMESTAMP() LIMIT 1');
    $stmtSess->execute([$token]);
    $authed = (bool) $stmtSess->fetchColumn();
}

$payload = [
    'service' => 'Barakah Bepaar PHP API',
    'dbConnected' => true,
];

if ($authed) {
    $payload['phpVersion'] = PHP_VERSION;
    $payload['counts'] = [
        'users' => (int) $pdo->query('SELECT COUNT(*) FROM users')->fetchColumn(),
        'shops' => (int) $pdo->query('SELECT COUNT(*) FROM shops')->fetchColumn(),
        'products' => (int) $pdo->query('SELECT COUNT(*) FROM products')->fetchColumn(),
    ];
}

json_ok($payload);
