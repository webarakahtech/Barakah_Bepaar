<?php
declare(strict_types=1);

require_once __DIR__ . '/db.php';

$pdo = get_pdo();
ensure_bill_metadata_table($pdo);
$auth = require_auth($pdo);
require_permission($pdo, $auth, 'salesInformation');

if ($_SERVER['REQUEST_METHOD'] !== 'POST') {
    json_error('Method not allowed.', 405);
}

$b = read_json_body();
if (empty($b['id']) || empty($b['billNo'])) {
    json_error('Invalid bill payload.', 400);
}

try {
    $payload = pos_bill_transaction($pdo, $auth, $b);
} catch (ForbiddenException $e) {
    json_error($e->getMessage(), 403);
} catch (DomainException $e) {
    json_error($e->getMessage(), 409);
} catch (InvalidArgumentException $e) {
    json_error($e->getMessage(), 422);
} catch (PDOException $e) {
    error_log('Barakah POS bill PDO error: ' . $e->getMessage());
    json_error('Failed to commit POS bill.', 500);
} catch (Throwable $e) {
    error_log('Barakah POS bill error: ' . $e->getMessage());
    json_error('Failed to commit POS bill.', 500);
}

json_ok($payload, 201);
