<?php
declare(strict_types=1);

/**
 * Built-in PHP server router for Real PHP + Real MySQL QA Integration Testing ONLY.
 * Serves /api/*.php scripts directly and serves compiled web/dist SPA assets.
 * Also hosts QA-only mid-transaction fault injection outside production api/*.php artifacts.
 */
$uriPath = parse_url($_SERVER['REQUEST_URI'] ?? '/', PHP_URL_PATH) ?: '/';
$root = dirname(__DIR__);

if (
    PHP_SAPI === 'cli-server' &&
    $uriPath === '/api/pos_bill.php' &&
    ($_SERVER['REQUEST_METHOD'] ?? '') === 'POST' &&
    getenv('BARAKAH_QA_ALLOW_FAULT_INJECTION') === '1'
) {
    $requestedFault = trim((string) ($_SERVER['HTTP_X_QA_FAULT_INJECT'] ?? ''));
    if (in_array($requestedFault, ['pos_bill_deadlock_once_before_commit', 'pos_bill_ambiguous_after_commit', 'pos_bill_drop_ack_after_commit'], true)) {
        require_once $root . '/api/db.php';
        $pdo = get_pdo();
        ensure_bill_metadata_table($pdo);
        $auth = require_auth($pdo);
        require_permission($pdo, $auth, 'salesInformation');
        $b = read_json_body();
        if (empty($b['id']) || empty($b['billNo'])) {
            json_error('Invalid bill payload.', 400);
        }
        $cb = static function (string $cp, int $attempt) use ($requestedFault): void {
            if ($requestedFault === 'pos_bill_deadlock_once_before_commit' && $cp === 'before_commit' && $attempt === 1) {
                $ex = new PDOException('SQLSTATE[40001]: Serialization failure: 1213 Deadlock found when trying to get lock; try restarting transaction', 40001);
                $ex->errorInfo = ['40001', 1213, 'Deadlock found when trying to get lock; try restarting transaction'];
                throw $ex;
            }
            if ($requestedFault === 'pos_bill_ambiguous_after_commit' && $cp === 'after_commit' && $attempt === 1) {
                $ex = new PDOException('SQLSTATE[08S01]: Communication link failure: 2013 Lost connection to server during query', 2013);
                $ex->errorInfo = ['08S01', 2013, 'Lost connection to server during query'];
                throw $ex;
            }
            if ($requestedFault === 'pos_bill_drop_ack_after_commit' && $cp === 'after_commit' && $attempt === 1) {
                throw new RuntimeException('QA_DROP_ACK_AFTER_COMMIT');
            }
        };
        try {
            $payload = pos_bill_transaction($pdo, $auth, $b, $cb);
            json_ok($payload, 201);
        } catch (ForbiddenException $e) {
            json_error($e->getMessage(), 403);
        } catch (DomainException $e) {
            json_error($e->getMessage(), 409);
        } catch (InvalidArgumentException $e) {
            json_error($e->getMessage(), 422);
        } catch (PDOException $e) {
            error_log('Barakah QA pos_bill PDO error: ' . $e->getMessage());
            json_error('Failed to commit POS bill.', 500);
        } catch (Throwable $e) {
            if ($e->getMessage() === 'QA_DROP_ACK_AFTER_COMMIT') {
                json_error('Simulated network interruption after commit.', 503);
            }
            error_log('Barakah QA pos_bill error: ' . $e->getMessage());
            json_error('Failed to commit POS bill.', 500);
        }
    }
}

if (
    PHP_SAPI === 'cli-server' &&
    $uriPath === '/api/delta.php' &&
    ($_SERVER['REQUEST_METHOD'] ?? '') === 'POST' &&
    in_array(($_GET['action'] ?? ''), ['allocate_stock', 'purchase_inward'], true) &&
    getenv('BARAKAH_QA_ALLOW_FAULT_INJECTION') === '1'
) {
    $requestedFault = trim((string) ($_SERVER['HTTP_X_QA_FAULT_INJECT'] ?? ''));
    $faultMap = [
        'allocate_after_first_mutation' => 'after_first_item',
        'allocate_before_commit' => 'before_commit',
        'purchase_after_write' => 'after_purchase_write',
        'purchase_before_commit' => 'before_commit',
    ];
    if ($requestedFault !== '' && isset($faultMap[$requestedFault])) {
        require_once $root . '/api/db.php';
        $pdo = get_pdo();
        ensure_default_users_seeded($pdo);
        $auth = require_auth($pdo);
        if ($auth['level'] !== 'Administrator') {
            json_error('Administrator permission required', 403);
        }
        $body = read_json_body();
        $targetPoint = $faultMap[$requestedFault];
        $cb = static function (string $cp) use ($targetPoint, $requestedFault): void {
            if (hash_equals($targetPoint, $cp)) {
                throw new RuntimeException("QA fault injected at {$requestedFault}");
            }
        };
        if (($_GET['action'] ?? '') === 'purchase_inward') {
            $res = purchase_inward_transaction($pdo, $auth, $body, $cb);
        } else {
            $res = allocate_stock_transaction($pdo, $auth, $body, $cb);
        }
        json_ok($res);
    }
}

if (str_starts_with($uriPath, '/api/')) {
    $phpFile = $root . $uriPath;
    if (is_file($phpFile) && str_ends_with($phpFile, '.php')) {
        require $phpFile;
        return true;
    }
    http_response_code(404);
    header('Content-Type: application/json');
    echo json_encode(['ok' => false, 'error' => 'Not found']);
    return true;
}

$distDir = $root . '/web/dist';
$staticFile = realpath($distDir . $uriPath);
if ($staticFile !== false && str_starts_with($staticFile, realpath($distDir)) && is_file($staticFile)) {
    $ext = strtolower(pathinfo($staticFile, PATHINFO_EXTENSION));
    $mimeMap = [
        'html' => 'text/html; charset=utf-8',
        'js' => 'application/javascript; charset=utf-8',
        'css' => 'text/css; charset=utf-8',
        'svg' => 'image/svg+xml',
        'png' => 'image/png',
        'webp' => 'image/webp',
        'json' => 'application/json',
    ];
    header('Content-Type: ' . ($mimeMap[$ext] ?? 'application/octet-stream'));
    readfile($staticFile);
    return true;
}

// SPA fallback to web/dist/index.html
header('Content-Type: text/html; charset=utf-8');
readfile($distDir . '/index.html');
return true;
