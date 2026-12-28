<?php
declare(strict_types=1);

require_once __DIR__ . '/db.php';

try {
    $pdo = get_pdo();
    $token = extract_bearer_token();
    $isAdminAuthed = false;
    if ($token !== null && $token !== '') {
        $tokenHash = hash_session_token($token);
        $stmtSess = $pdo->prepare(
            'SELECT u.level, u.is_active
             FROM user_sessions s
             JOIN users u ON UPPER(u.username) = UPPER(s.username)
             WHERE s.token = ? AND s.expires_at > NOW()
             LIMIT 1'
        );
        $stmtSess->execute([$tokenHash]);
        $sessRow = $stmtSess->fetch();
        $isAdminAuthed = $sessRow && (int) ($sessRow['is_active'] ?? 0) === 1 && ($sessRow['level'] ?? '') === 'Administrator';
    }

    $payload = [
        'service' => 'Barakah Bepaar PHP API',
        'dbConnected' => true,
    ];

    if ($isAdminAuthed) {
        $payload['phpVersion'] = PHP_VERSION;
        $payload['counts'] = [
            'users' => (int) $pdo->query('SELECT COUNT(*) FROM users')->fetchColumn(),
            'shops' => (int) $pdo->query('SELECT COUNT(*) FROM shops')->fetchColumn(),
            'products' => (int) $pdo->query('SELECT COUNT(*) FROM products')->fetchColumn(),
        ];
    }

    json_ok($payload);
} catch (Throwable $e) {
    error_log('Barakah health error: ' . $e->getMessage());
    json_error('Service temporarily unavailable.', 503);
}
