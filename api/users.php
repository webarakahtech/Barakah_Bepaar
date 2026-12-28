<?php
declare(strict_types=1);

require_once __DIR__ . '/db.php';

$pdo = get_pdo();
$auth = require_auth($pdo, true);

$method = $_SERVER['REQUEST_METHOD'] ?? 'GET';
$action = api_str($_GET['action'] ?? '', 'Action', 64);

if ($method === 'GET') {
    $rows = $pdo->query('SELECT username, level, shop_id, is_active FROM users ORDER BY id ASC')->fetchAll();
    $permRows = $pdo->query('SELECT username, permissions_json FROM user_permissions')->fetchAll();
    $permMap = [];
    foreach ($permRows as $pr) {
        $decoded = json_decode((string) $pr['permissions_json'], true);
        if (is_array($decoded)) {
            $base = default_permission_map(false);
            $filtered = array_intersect_key($decoded, $base);
            $permMap[strtoupper((string) $pr['username'])] = array_merge($base, array_map(static fn($v) => (bool) $v, $filtered));
        }
    }

    $users = array_map(static function (array $u): array {
        return [
            'username' => $u['username'],
            'level' => $u['level'],
            'shopId' => $u['level'] === 'Administrator' ? null : ($u['shop_id'] ?: 'shop-1'),
            'isActive' => (int) $u['is_active'] === 1,
        ];
    }, $rows);

    json_ok(['users' => $users, 'permissions' => $permMap]);
}

if ($method === 'POST') {
    $body = read_json_body();

    if ($action === 'update_password') {
        try {
            $uname = strtoupper(api_str($body['username'] ?? '', 'Username', 64));
            $newPass = api_str($body['password'] ?? '', 'Password', 256);
        } catch (InvalidArgumentException $e) {
            json_error($e->getMessage(), 400);
        }
        if ($uname === '' || $newPass === '') {
            json_error('Username and new password are required.', 400);
        }
        $pdo->beginTransaction();
        try {
            $sel = $pdo->prepare('SELECT username FROM users WHERE UPPER(username) = ? LIMIT 1 FOR UPDATE');
            $sel->execute([$uname]);
            if (!$sel->fetchColumn()) {
                $pdo->rollBack();
                json_error('User not found.', 404);
            }
            $stmt = $pdo->prepare('UPDATE users SET password_hash = ? WHERE UPPER(username) = ?');
            $stmt->execute([password_hash($newPass, PASSWORD_BCRYPT), $uname]);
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

    if ($action === 'update_status') {
        try {
            $uname = strtoupper(api_str($body['username'] ?? '', 'Username', 64));
        } catch (InvalidArgumentException $e) {
            json_error($e->getMessage(), 400);
        }
        if ($uname === '' || !array_key_exists('isActive', $body)) {
            json_error('Username and isActive flag are required.', 400);
        }
        $activeFlag = !empty($body['isActive']) ? 1 : 0;
        if ($activeFlag === 0 && ($uname === 'ADMIN' || $uname === strtoupper((string) $auth['username']))) {
            json_error('Cannot disable primary ADMIN or current active administrator session.', 400);
        }
        $pdo->beginTransaction();
        try {
            $sel = $pdo->prepare('SELECT username FROM users WHERE UPPER(username) = ? LIMIT 1 FOR UPDATE');
            $sel->execute([$uname]);
            if (!$sel->fetchColumn()) {
                $pdo->rollBack();
                json_error('User not found.', 404);
            }
            $pdo->prepare('UPDATE users SET is_active = ? WHERE UPPER(username) = ?')->execute([$activeFlag, $uname]);
            if ($activeFlag === 0) {
                $pdo->prepare('DELETE FROM user_sessions WHERE UPPER(username) = ?')->execute([$uname]);
            }
            $pdo->commit();
        } catch (Throwable $e) {
            if ($pdo->inTransaction()) {
                $pdo->rollBack();
            }
            error_log('Barakah user status update error: ' . $e->getMessage());
            json_error('Failed to update account status.', 500);
        }
        json_ok(['username' => $uname, 'isActive' => $activeFlag === 1]);
    }

    if ($action === 'save_permissions') {
        try {
            $uname = strtoupper(api_str($body['username'] ?? '', 'Username', 64));
        } catch (InvalidArgumentException $e) {
            json_error($e->getMessage(), 400);
        }
        $perms = $body['permissions'] ?? null;
        if ($uname === '' || !is_array($perms)) {
            json_error('Username and permissions object are required.', 400);
        }
        $basePerms = default_permission_map(false);
        $allowedPerms = array_intersect_key($perms, $basePerms);
        $cleanPerms = array_merge($basePerms, array_map(static fn($v) => (bool) $v, $allowedPerms));
        $pdo->beginTransaction();
        try {
            $sel = $pdo->prepare('SELECT username FROM users WHERE UPPER(username) = ? LIMIT 1 FOR UPDATE');
            $sel->execute([$uname]);
            if (!$sel->fetchColumn()) {
                $pdo->rollBack();
                json_error('User not found.', 404);
            }
            $stmt = $pdo->prepare(
                'INSERT INTO user_permissions (username, permissions_json) VALUES (?, ?)
                 ON DUPLICATE KEY UPDATE permissions_json = VALUES(permissions_json)'
            );
            $stmt->execute([$uname, json_encode($cleanPerms)]);
            $pdo->commit();
        } catch (Throwable $e) {
            if ($pdo->inTransaction()) {
                $pdo->rollBack();
            }
            error_log('Barakah permissions update error: ' . $e->getMessage());
            json_error('Failed to save permissions.', 500);
        }
        json_ok(['username' => $uname, 'permissions' => $cleanPerms]);
    }

    // Create new user
    try {
        $uname = strtoupper(api_str($body['username'] ?? '', 'Username', 64));
        $pass = api_str($body['password'] ?? '', 'Password', 256);
        $rawLevel = api_str($body['level'] ?? 'User', 'Level', 32, 'User');
        $shopId = api_str($body['shopId'] ?? 'shop-1', 'Shop ID', 64, 'shop-1') ?: 'shop-1';
    } catch (InvalidArgumentException $e) {
        json_error($e->getMessage(), 400);
    }

    if ($uname === '' || $pass === '') {
        json_error('Username and password are required.', 400);
    }
    if (!preg_match('/^[A-Z0-9_.-]{2,64}$/', $uname)) {
        json_error('Username must be 2-64 alphanumeric characters (._- allowed).', 422);
    }
    if (!in_array($rawLevel, ['Administrator', 'User'], true)) {
        json_error('Invalid account role level.', 422);
    }
    $level = $rawLevel;

    $pdo->beginTransaction();
    try {
        if ($level === 'User') {
            $shopCount = (int) $pdo->query('SELECT COUNT(*) FROM shops')->fetchColumn();
            if ($shopCount > 0) {
                $chkShop = $pdo->prepare('SELECT status FROM shops WHERE id = ? LIMIT 1');
                $chkShop->execute([$shopId]);
                $shopStatus = $chkShop->fetchColumn();
                if ($shopStatus === false) {
                    $pdo->rollBack();
                    json_error("Assigned shop '{$shopId}' does not exist.", 422);
                }
            }
        }

        $check = $pdo->prepare('SELECT COUNT(*) FROM users WHERE UPPER(username) = ? FOR UPDATE');
        $check->execute([$uname]);
        if ((int) $check->fetchColumn() > 0) {
            $pdo->rollBack();
            json_error("Account \"{$uname}\" already exists.", 409);
        }

        $assignedShop = $level === 'Administrator' ? null : $shopId;
        $ins = $pdo->prepare('INSERT INTO users (username, password_hash, level, shop_id) VALUES (?, ?, ?, ?)');
        $ins->execute([$uname, password_hash($pass, PASSWORD_BCRYPT), $level, $assignedShop]);

        $perms = default_permission_map($level === 'Administrator');
        $insPerm = $pdo->prepare(
            'INSERT INTO user_permissions (username, permissions_json) VALUES (?, ?)
             ON DUPLICATE KEY UPDATE permissions_json = VALUES(permissions_json)'
        );
        $insPerm->execute([$uname, json_encode($perms)]);
        $pdo->commit();
    } catch (Throwable $e) {
        if ($pdo->inTransaction()) {
            $pdo->rollBack();
        }
        error_log('Barakah users create error: ' . $e->getMessage());
        json_error('Failed to create user.', 500);
    }

    json_ok([
        'user' => [
            'username' => $uname,
            'level' => $level,
            'shopId' => $assignedShop,
            'isActive' => true,
        ],
        'permissions' => $perms,
    ], 201);
}

if ($method === 'DELETE') {
    try {
        $uname = strtoupper(api_str($_GET['username'] ?? '', 'Username', 64));
    } catch (InvalidArgumentException $e) {
        json_error($e->getMessage(), 400);
    }
    if ($uname === '' || $uname === 'ADMIN' || $uname === strtoupper((string) $auth['username'])) {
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
