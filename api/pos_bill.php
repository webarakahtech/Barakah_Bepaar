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

$reqShopId = isset($b['shopId']) ? trim((string) $b['shopId']) : '';
if (($auth['level'] ?? '') !== 'Administrator' && $reqShopId !== '' && $reqShopId !== (string) ($auth['shopId'] ?? '')) {
    json_error('Cannot create or modify a bill for another shop.', 403);
}
$resolvedShopId = (($auth['level'] ?? '') === 'Administrator' && $reqShopId !== '')
    ? $reqShopId
    : (string) ($auth['shopId'] ?? '');

$operationId = extract_operation_id($b);
$opStoreKey = resolve_authenticated_store_scope($auth);
$fpBody = $b;
unset($fpBody['operationId'], $fpBody['opId'], $fpBody['ownerUsername'], $fpBody['ownerLevel'], $fpBody['ownerShopId']);
$fingerprint = compute_request_fingerprint('pos_bill', $fpBody);
$opMutex = '';
if ($operationId !== '') {
    $opMutex = acquire_operation_mutex($pdo, "pos_bill:{$opStoreKey}:{$operationId}");
}

ensure_relational_stock_tables($pdo);
$billWriteRes = ['storeRevision' => get_store_revision($pdo), 'unchangedRetry' => false, 'editCount' => 0];
$replayed = null;
$pdo->beginTransaction();
try {
    if ($operationId !== '') {
        $replayed = check_sync_operation_receipt($pdo, $opStoreKey, $operationId, 'pos_bill', $fingerprint);
    }
    if ($replayed !== null) {
        $curRev = get_store_revision($pdo);
        $pdo->commit();
        release_operation_mutex($pdo, $opMutex);
        $canViewCosts = can_view_financial_costs_for_auth($pdo, $auth);
        $replayData = is_array($replayed['result'] ?? null) ? redact_financial_costs_recursive($replayed['result'], $canViewCosts) : [];
        $replayData['idempotent'] = true;
        $replayData['storeRevision'] = (int) ($replayData['storeRevision'] ?? $curRev);
        json_ok($replayData, 201);
    }

    $billWriteRes = upsert_pos_bill_record($pdo, $b, $auth);
    $responsePayload = [
        'billNo' => $b['billNo'],
        'shopId' => $resolvedShopId,
        'storeRevision' => (int) ($billWriteRes['storeRevision'] ?? 1),
        'unchangedRetry' => !empty($billWriteRes['unchangedRetry']),
        'editCount' => (int) ($billWriteRes['editCount'] ?? 0),
    ];
    if ($operationId !== '') {
        record_sync_operation_receipt($pdo, $opStoreKey, $operationId, 'pos_bill', $fingerprint, (string) $b['id'], $responsePayload);
    }
    $pdo->commit();
} catch (ForbiddenException $e) {
    if ($pdo->inTransaction()) $pdo->rollBack();
    release_operation_mutex($pdo, $opMutex);
    json_error($e->getMessage(), 403);
} catch (DomainException $e) {
    if ($pdo->inTransaction()) $pdo->rollBack();
    release_operation_mutex($pdo, $opMutex);
    json_error($e->getMessage(), 409);
} catch (PDOException $e) {
    if ($pdo->inTransaction()) $pdo->rollBack();
    if ($operationId !== '' && (int) ($e->errorInfo[1] ?? 0) === 1062) {
        try {
            $existingReceipt = read_sync_operation_receipt_readonly($pdo, $opStoreKey, $operationId, 'pos_bill', $fingerprint);
            release_operation_mutex($pdo, $opMutex);
            if ($existingReceipt !== null) {
                $replayData = is_array($existingReceipt['result'] ?? null) ? redact_financial_costs_recursive($existingReceipt['result'], can_view_financial_costs_for_auth($pdo, $auth)) : ['billNo' => $b['billNo']];
                $replayData['idempotent'] = true;
                json_ok($replayData, 201);
            }
        } catch (DomainException $de) {
            release_operation_mutex($pdo, $opMutex);
            json_error($de->getMessage(), 409);
        }
    }
    release_operation_mutex($pdo, $opMutex);
    error_log('Barakah POS bill PDO error: ' . $e->getMessage());
    json_error('Failed to commit POS bill.', 500);
} catch (InvalidArgumentException $e) {
    if ($pdo->inTransaction()) $pdo->rollBack();
    release_operation_mutex($pdo, $opMutex);
    json_error($e->getMessage(), 422);
} catch (Throwable $e) {
    if ($pdo->inTransaction()) $pdo->rollBack();
    release_operation_mutex($pdo, $opMutex);
    error_log('Barakah POS bill error: ' . $e->getMessage());
    json_error('Failed to commit POS bill.', 500);
}
release_operation_mutex($pdo, $opMutex);

json_ok([
    'billNo' => $b['billNo'],
    'storeRevision' => (int) ($billWriteRes['storeRevision'] ?? 1),
    'unchangedRetry' => !empty($billWriteRes['unchangedRetry']),
    'editCount' => (int) ($billWriteRes['editCount'] ?? 0),
], 201);
