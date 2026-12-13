<?php
declare(strict_types=1);

require_once __DIR__ . '/db.php';

$pdo = get_pdo();
ensure_default_users_seeded($pdo);
$auth = require_auth($pdo, true);

$method = $_SERVER['REQUEST_METHOD'];
$action = $_GET['action'] ?? '';

if ($method === 'GET') {
    $rows = $pdo->query('SELECT username, level, shop_id, is_active FROM users ORDER BY id ASC')->fetchAll();
    $permRows = $pdo->query('SELECT username, permissions_json FROM user_permissions')->fetchAll();
    $permMap = [];
    foreach ($permRows as $pr) {
        $decoded = json_decode((string) $pr['permissions_json'], true);
        if (is_array($decoded)) {
            $permMap[strtoupper((string) $pr['username'])] = array_merge(default_permission_map(false), $decoded);
        }
    }

    $users = array_map(static function (array $u): array {
        return [
            'username' => $u['username'],
            'level' => $u['level'],
            'shopId' => $u['shop_id'] ?: 'shop-1',
            'isActive' => (int) $u['is_active'] === 1,
        ];
    }, $rows);

    json_ok(['users' => $users, 'permissions' => $permMap]);
}

if ($method === 'POST') {
    $body = read_json_body();

    if ($action === 'update_password') {
        $uname = strtoupper(trim((string) ($body['username'] ?? '')));
        $newPass = trim((string) ($body['password'] ?? ''));
        if ($uname === '' || $newPass === '') {
            json_error('Username and new password are required.', 400);
        }
        $pdo->beginTransaction();
        try {
            $stmt = $pdo->prepare('UPDATE users SET password_hash = ? WHERE UPPER(username) = ?');
            $stmt->execute([password_hash($newPass, PASSWORD_BCRYPT), $uname]);
            if ($stmt->rowCount() === 0) {
                $pdo->rollBack();
                json_error('User not found.', 404);
            }
            $pdo->prepare('DELETE FROM user_sessions WHERE UPPER(username) = ?')->execute([$uname]);
            $pdo->commit();
        } catch (Throwable $e) {
            if ($pdo->inTransaction()) {
                $pdo->rollBack();
            }
            error_log('Barakah password update error: ' . $e->getMessage());
            json_error('Failed to update password.', 500);
        }
        json_ok(['updated' => $uname]);
    }

    if ($action === 'save_permissions') {
        $uname = strtoupper(trim((string) ($body['username'] ?? '')));
        $perms = $body['permissions'] ?? null;
        if ($uname === '' || !is_array($perms)) {
            json_error('Username and permissions object are required.', 400);
        }
        $cleanPerms = array_merge(default_permission_map(false), array_map(static fn($v) => (bool) $v, $perms));
        $stmt = $pdo->prepare(
            'INSERT INTO user_permissions (username, permissions_json) VALUES (?, ?)
             ON DUPLICATE KEY UPDATE permissions_json = VALUES(permissions_json)'
        );
        $stmt->execute([$uname, json_encode($cleanPerms)]);
        json_ok(['username' => $uname, 'permissions' => $cleanPerms]);
    }

    // Create new user (or update level)
    $uname = strtoupper(trim((string) ($body['username'] ?? '')));
    $pass = trim((string) ($body['password'] ?? ''));
    $level = ($body['level'] ?? 'User') === 'Administrator' ? 'Administrator' : 'User';
    $shopId = trim((string) ($body['shopId'] ?? 'shop-1')) ?: 'shop-1';

    if ($uname === '' || $pass === '') {
        json_error('Username and password are required.', 400);
    }

    $check = $pdo->prepare('SELECT COUNT(*) FROM users WHERE UPPER(username) = ?');
    $check->execute([$uname]);
    if ((int) $check->fetchColumn() > 0) {
        json_error("Account \"{$uname}\" already exists.", 409);
    }

    $pdo->beginTransaction();
    try {
        $ins = $pdo->prepare('INSERT INTO users (username, password_hash, level, shop_id) VALUES (?, ?, ?, ?)');
        $ins->execute([$uname, password_hash($pass, PASSWORD_BCRYPT), $level, $level === 'Administrator' ? null : $shopId]);

        $perms = default_permission_map($level === 'Administrator');
        $insPerm = $pdo->prepare(
            'INSERT INTO user_permissions (username, permissions_json) VALUES (?, ?)
             ON DUPLICATE KEY UPDATE permissions_json = VALUES(permissions_json)'
        );
        $insPerm->execute([$uname, json_encode($perms)]);
        $pdo->commit();
    } catch (Throwable $e) {
        $pdo->rollBack();
        error_log('Barakah users create error: ' . $e->getMessage());
        json_error('Failed to create user.', 500);
    }

    json_ok([
        'user' => [
            'username' => $uname,
            'level' => $level,
            'shopId' => $shopId,
            'isActive' => true,
        ],
        'permissions' => $perms,
    ], 201);
}

if ($method === 'DELETE') {
    $uname = strtoupper(trim((string) ($_GET['username'] ?? '')));
    if ($uname === '' || $uname === 'ADMIN' || $uname === strtoupper($auth['username'])) {
        json_error('Cannot delete the primary ADMIN or active session account.', 400);
    }
    $pdo->beginTransaction();
    try {
        $pdo->prepare('DELETE FROM user_sessions WHERE UPPER(username) = ?')->execute([$uname]);
        $pdo->prepare('DELETE FROM user_permissions WHERE UPPER(username) = ?')->execute([$uname]);
        $pdo->prepare('DELETE FROM users WHERE UPPER(username) = ?')->execute([$uname]);
        $pdo->commit();
    } catch (Throwable $e) {
        if ($pdo->inTransaction()) {
            $pdo->rollBack();
        }
        error_log('Barakah user delete error: ' . $e->getMessage());
        json_error('Failed to delete user.', 500);
    }
    json_ok(['deleted' => $uname]);
}

json_error('Unsupported users route.', 405);
