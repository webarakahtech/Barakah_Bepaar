<?php
declare(strict_types=1);

require_once __DIR__ . '/db.php';

$pdo = get_pdo();
ensure_default_users_seeded($pdo);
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

ensure_relational_stock_tables($pdo);
$pdo->beginTransaction();
try {
    upsert_pos_bill_record($pdo, $b, $auth);
    $pdo->commit();
} catch (InvalidArgumentException $e) {
    if ($pdo->inTransaction()) $pdo->rollBack();
    json_error($e->getMessage(), 422);
} catch (Throwable $e) {
    if ($pdo->inTransaction()) $pdo->rollBack();
    error_log('Barakah POS bill error: ' . $e->getMessage());
    json_error('Failed to commit POS bill.', 500);
}

json_ok(['billNo' => $b['billNo']], 201);
