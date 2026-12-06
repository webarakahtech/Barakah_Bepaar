<?php
declare(strict_types=1);

require_once __DIR__ . '/db.php';

$pdo = get_pdo();
ensure_default_users_seeded($pdo);

$method = $_SERVER['REQUEST_METHOD'];
$action = $_GET['action'] ?? '';

if ($method === 'POST' && $action === 'login') {
    $body = read_json_body();
    $rawUser = trim((string) ($body['username'] ?? ''));
    $password = trim((string) ($body['password'] ?? ''));
    $loginMode = trim((string) ($body['loginMode'] ?? ''));

    if (strtolower($rawUser) === 'admin@barakahbepaar.in') {
        $rawUser = 'ADMIN';
    }
    $username = strtoupper($rawUser);

    if ($username === '' || $password === '') {
        json_error('Username and password are required.', 400);
    }

    $stmt = $pdo->prepare('SELECT username, password_hash, level, shop_id, is_active FROM users WHERE UPPER(username) = ? LIMIT 1');
    $stmt->execute([$username]);
    $user = $stmt->fetch();

    if (!$user || !password_verify($password, (string) $user['password_hash'])) {
        json_error('Invalid credentials.', 401);
    }

    if ((int) $user['is_active'] !== 1) {
        json_error('This account is disabled. Contact HQ Admin.', 403);
    }

    if ($loginMode === 'admin' && $user['level'] !== 'Administrator') {
        json_error('This is a Shop/Staff account. Please use the "Shop / Staff" tab to open POS.', 403);
    }
    if ($loginMode === 'shop' && $user['level'] === 'Administrator') {
        json_error('This is an Admin account. Please use the "Admin" tab to access HQ Dashboard.', 403);
    }

    // Clean up expired sessions periodically
    $pdo->exec('DELETE FROM user_sessions WHERE expires_at <= NOW()');

    $cfg = load_app_config();
    $ttlHours = max(1, (int) ($cfg['session_ttl_hours'] ?? 24));
    $token = bin2hex(random_bytes(32));
    $expiresAt = (new DateTimeImmutable("+{$ttlHours} hours"))->format('Y-m-d H:i:s');

    $ins = $pdo->prepare('INSERT INTO user_sessions (token, username, level, expires_at) VALUES (?, ?, ?, ?)');
    $ins->execute([$token, $user['username'], $user['level'], $expiresAt]);

    $perms = get_user_permissions($pdo, (string) $user['username'], (string) $user['level']);

    json_ok([
        'token' => $token,
        'expiresAt' => $expiresAt,
        'user' => [
            'username' => $user['username'],
            'role' => $user['level'],
            'shopId' => $user['shop_id'] ?: 'shop-1',
        ],
        'permissions' => $perms,
    ]);
}

if ($method === 'GET' && $action === 'me') {
    $auth = require_auth($pdo);
    $perms = get_user_permissions($pdo, $auth['username'], $auth['level']);
    json_ok([
        'user' => [
            'username' => $auth['username'],
            'role' => $auth['level'],
            'shopId' => $auth['shopId'],
        ],
        'permissions' => $perms,
    ]);
}

if ($method === 'POST' && $action === 'logout') {
    $token = extract_bearer_token();
    if ($token !== null) {
        $stmt = $pdo->prepare('DELETE FROM user_sessions WHERE token = ?');
        $stmt->execute([$token]);
    }
    json_ok(['loggedOut' => true]);
}

json_error('Unsupported auth route.', 404);
