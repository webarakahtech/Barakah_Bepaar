<?php
declare(strict_types=1);

require_once __DIR__ . '/db.php';

$pdo = get_pdo();
ensure_default_users_seeded($pdo);

$method = $_SERVER['REQUEST_METHOD'] ?? 'GET';
$action = api_str($_GET['action'] ?? '', 'Action', 64);

const DUMMY_BCRYPT_HASH = '$2y$10$abcdefghijklmnopqrstuvABCDEFGHIJKLMNOPQRSTUVWXYZ01234';

if ($method === 'POST' && $action === 'login') {
    $body = read_json_body();
    try {
        $username = strtoupper(api_str($body['username'] ?? '', 'Username', 64));
        $password = api_str($body['password'] ?? '', 'Password', 256);
        $loginMode = api_str($body['loginMode'] ?? '', 'Login mode', 16);
    } catch (InvalidArgumentException $e) {
        json_error($e->getMessage(), 400);
    }

    if ($username === '' || $password === '') {
        json_error('Username and password are required.', 400);
    }

    $remoteIp = api_str($_SERVER['REMOTE_ADDR'] ?? 'unknown', 'IP', 64, 'unknown');
    $rateKey = hash('sha256', ($username . '|' . $remoteIp));
    $ipRateKey = hash('sha256', ('ip|' . $remoteIp));
    $nowTs = time();
    $outcome = null;

    try {
        run_with_deadlock_retry($pdo, static function () use (
            $pdo,
            $username,
            $password,
            $loginMode,
            $rateKey,
            $ipRateKey,
            $nowTs,
            &$outcome
        ): void {
            $outcome = null;
            $pdo->beginTransaction();
            $rawRate = lock_app_setting_row_for_update($pdo, 'login_rate_limits', '{}');
            $rateLimits = is_string($rawRate) ? (json_decode($rawRate, true) ?: []) : [];
            if (!is_array($rateLimits)) {
                $rateLimits = [];
            }

            foreach ($rateLimits as $rk => $rv) {
                if (!is_array($rv) || ($nowTs - (int) ($rv['firstAt'] ?? 0)) > 900) {
                    unset($rateLimits[$rk]);
                }
            }
            if (count($rateLimits) > 1000) {
                $rateLimits = array_slice($rateLimits, -500, null, true);
            }

            $entry = is_array($rateLimits[$rateKey] ?? null) ? $rateLimits[$rateKey] : ['count' => 0, 'firstAt' => $nowTs];
            $ipEntry = is_array($rateLimits[$ipRateKey] ?? null) ? $rateLimits[$ipRateKey] : ['count' => 0, 'firstAt' => $nowTs];
            if (
                ((int) ($entry['count'] ?? 0) >= 5 && ($nowTs - (int) ($entry['firstAt'] ?? $nowTs)) <= 900) ||
                ((int) ($ipEntry['count'] ?? 0) >= 25 && ($nowTs - (int) ($ipEntry['firstAt'] ?? $nowTs)) <= 900)
            ) {
                $pdo->commit();
                $outcome = [
                    'ok' => false,
                    'status' => 429,
                    'error' => 'Too many failed login attempts. Please wait 15 minutes before retrying.',
                ];
                return;
            }

            $stmt = $pdo->prepare('SELECT username, password_hash, level, shop_id, is_active FROM users WHERE UPPER(username) = ? LIMIT 1');
            $stmt->execute([$username]);
            $user = $stmt->fetch();

            $hashToCheck = $user ? (string) $user['password_hash'] : DUMMY_BCRYPT_HASH;
            $passOk = password_verify($password, $hashToCheck);
            if (!$user || !$passOk) {
                $rateLimits[$rateKey] = [
                    'count' => ((int) ($entry['count'] ?? 0)) + 1,
                    'firstAt' => (int) ($entry['firstAt'] ?? $nowTs),
                ];
                $rateLimits[$ipRateKey] = [
                    'count' => ((int) ($ipEntry['count'] ?? 0)) + 1,
                    'firstAt' => (int) ($ipEntry['firstAt'] ?? $nowTs),
                ];
                save_app_setting_json($pdo, 'login_rate_limits', $rateLimits);
                $pdo->commit();
                $outcome = [
                    'ok' => false,
                    'status' => 401,
                    'error' => 'Invalid credentials.',
                ];
                return;
            }

            if (isset($rateLimits[$rateKey])) {
                unset($rateLimits[$rateKey]);
                save_app_setting_json($pdo, 'login_rate_limits', $rateLimits);
            }

            if ((int) $user['is_active'] !== 1) {
                $pdo->commit();
                $outcome = [
                    'ok' => false,
                    'status' => 403,
                    'error' => 'This account is disabled. Contact HQ Admin.',
                ];
                return;
            }

            if ($loginMode === 'admin' && $user['level'] !== 'Administrator') {
                $pdo->commit();
                $outcome = [
                    'ok' => false,
                    'status' => 403,
                    'error' => 'This is a Shop/Staff account. Please use the "Shop / Staff" tab to open POS.',
                ];
                return;
            }
            if ($loginMode === 'shop' && $user['level'] === 'Administrator') {
                $pdo->commit();
                $outcome = [
                    'ok' => false,
                    'status' => 403,
                    'error' => 'This is an Admin account. Please use the "Admin" tab to access HQ Dashboard.',
                ];
                return;
            }

            $assignedShopId = trim((string) ($user['shop_id'] ?? ''));
            if ($user['level'] !== 'Administrator' && $assignedShopId === '') {
                $pdo->commit();
                $outcome = [
                    'ok' => false,
                    'status' => 403,
                    'error' => 'Account has no assigned branch scope. Contact HQ Admin.',
                ];
                return;
            }

            // Clean up expired sessions periodically and insert using MySQL NOW() clock consistency
            $pdo->exec('DELETE FROM user_sessions WHERE expires_at <= NOW()');

            $cfg = load_app_config();
            $ttlHours = max(1, min(720, (int) ($cfg['session_ttl_hours'] ?? 24)));
            $token = bin2hex(random_bytes(32));

            $ins = $pdo->prepare(
                "INSERT INTO user_sessions (token, username, level, expires_at)
                 VALUES (?, ?, ?, DATE_ADD(NOW(), INTERVAL {$ttlHours} HOUR))"
            );
            $ins->execute([hash_session_token($token), $user['username'], $user['level']]);

            $selExp = $pdo->prepare('SELECT expires_at FROM user_sessions WHERE token = ? LIMIT 1');
            $selExp->execute([hash_session_token($token)]);
            $expiresAt = (string) ($selExp->fetchColumn() ?: gmdate('Y-m-d H:i:s', time() + $ttlHours * 3600));

            $pdo->commit();
            $outcome = [
                'ok' => true,
                'user' => $user,
                'assignedShopId' => $assignedShopId,
                'token' => $token,
                'expiresAt' => $expiresAt,
            ];
        });
    } catch (Throwable $e) {
        if ($pdo->inTransaction()) {
            $pdo->rollBack();
        }
        error_log('Barakah login error: ' . $e->getMessage());
        json_error('Authentication failed. Please try again.', 500);
    }

    if (!is_array($outcome) || empty($outcome['ok'])) {
        json_error(
            (string) ($outcome['error'] ?? 'Authentication failed. Please try again.'),
            (int) ($outcome['status'] ?? 500)
        );
    }

    $user = $outcome['user'];
    $assignedShopId = (string) $outcome['assignedShopId'];
    $token = (string) $outcome['token'];
    $expiresAt = (string) $outcome['expiresAt'];

    $perms = get_user_permissions($pdo, (string) $user['username'], (string) $user['level']);
    $canViewCosts = can_view_financial_costs_for_auth($pdo, [
        'username' => (string) $user['username'],
        'level' => (string) $user['level'],
    ]);
    $effectiveShopId = $assignedShopId !== '' ? $assignedShopId : 'shop-1';
    $signedGrantBundle = build_signed_offline_grant_payload(
        $pdo,
        (string) $user['username'],
        (string) $user['level'],
        $effectiveShopId,
        $perms,
        $canViewCosts
    );

    json_ok(array_merge([
        'token' => $token,
        'expiresAt' => $expiresAt,
        'user' => [
            'username' => $user['username'],
            'role' => $user['level'],
            'shopId' => $effectiveShopId,
        ],
        'permissions' => $perms,
        'canViewFinancialCosts' => $canViewCosts,
    ], $signedGrantBundle));
}

if ($method === 'GET' && $action === 'me') {
    $auth = require_auth($pdo);
    $perms = get_user_permissions($pdo, $auth['username'], $auth['level']);
    $canViewCosts = can_view_financial_costs_for_auth($pdo, $auth);
    $effectiveShopId = trim((string) ($auth['shopId'] ?? '')) ?: 'shop-1';
    $signedGrantBundle = build_signed_offline_grant_payload(
        $pdo,
        (string) $auth['username'],
        (string) $auth['level'],
        $effectiveShopId,
        $perms,
        $canViewCosts
    );
    json_ok(array_merge([
        'user' => [
            'username' => $auth['username'],
            'role' => $auth['level'],
            'shopId' => $effectiveShopId,
        ],
        'permissions' => $perms,
        'canViewFinancialCosts' => $canViewCosts,
    ], $signedGrantBundle));
}

if ($method === 'POST' && $action === 'logout') {
    $token = extract_bearer_token();
    if ($token !== null) {
        $stmt = $pdo->prepare('DELETE FROM user_sessions WHERE token = ?');
        $stmt->execute([hash_session_token($token)]);
    }
    json_ok(['loggedOut' => true]);
}

json_error('Unsupported auth route.', 404);
