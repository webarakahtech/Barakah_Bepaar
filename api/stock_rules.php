<?php
declare(strict_types=1);

/**
 * Pure business logic helpers for 3-decimal stock math, product meta/shopRates,
 * and server-side HQ base price floor enforcement.
 * Kept DB-free so CI can unit-test it directly under PHP CLI.
 */

function json_object_or_empty(mixed $val): mixed
{
    if (is_array($val) && !empty($val)) {
        return $val;
    }
    return new stdClass();
}

function to_milli(float|int|string $qty): int
{
    return (int) round(((float) $qty) * 1000);
}

function from_milli(int $milli): float
{
    return round($milli / 1000, 3);
}

function sum_shop_stocks(array $shopStocks): float
{
    $totalMilli = 0;
    foreach ($shopStocks as $qty) {
        $totalMilli += max(0, to_milli((float) $qty));
    }
    return from_milli($totalMilli);
}

function encode_product_meta_payload(array $p): string
{
    $extraRates = is_array($p['extraRates'] ?? null) ? $p['extraRates'] : [];
    $variants = is_array($p['variants'] ?? null) ? $p['variants'] : [];
    $shopRates = is_array($p['shopRates'] ?? null) ? $p['shopRates'] : [];
    $hsnCode = trim((string) ($p['hsnCode'] ?? ''));

    if (!empty($variants) || $hsnCode !== '' || !empty($shopRates)) {
        $payload = ['extraRates' => $extraRates, 'variants' => $variants];
        if ($hsnCode !== '') {
            $payload['hsnCode'] = $hsnCode;
        }
        if (!empty($shopRates)) {
            $payload['shopRates'] = $shopRates;
        }
        return json_encode($payload, JSON_UNESCAPED_UNICODE);
    }
    return json_encode($extraRates, JSON_UNESCAPED_UNICODE);
}

function decode_product_meta_payload(?string $raw): array
{
    $empty = ['extraRates' => [], 'variants' => [], 'hsnCode' => '', 'shopRates' => []];
    if (!is_string($raw) || $raw === '') {
        return $empty;
    }
    $decoded = json_decode($raw, true);
    if (!is_array($decoded)) {
        return $empty;
    }
    if (
        array_key_exists('extraRates', $decoded)
        || array_key_exists('variants', $decoded)
        || array_key_exists('hsnCode', $decoded)
        || array_key_exists('shopRates', $decoded)
    ) {
        return [
            'extraRates' => is_array($decoded['extraRates'] ?? null) ? $decoded['extraRates'] : [],
            'variants' => is_array($decoded['variants'] ?? null) ? $decoded['variants'] : [],
            'hsnCode' => (string) ($decoded['hsnCode'] ?? ''),
            'shopRates' => is_array($decoded['shopRates'] ?? null) ? $decoded['shopRates'] : [],
        ];
    }
    return ['extraRates' => $decoded, 'variants' => [], 'hsnCode' => '', 'shopRates' => []];
}

function get_submaster_hq_rate(array $prod, array $meta, string $subMasterId = '__base__'): float
{
    $baseRate = (float) ($prod['rate'] ?? 0);
    if ($subMasterId === '' || $subMasterId === '__base__') {
        return $baseRate;
    }
    foreach ($meta['variants'] ?? [] as $v) {
        if (is_array($v) && (string) ($v['id'] ?? '') === $subMasterId) {
            return (float) ($v['rate'] ?? $baseRate);
        }
    }
    return $baseRate;
}

/**
 * Returns the lowest positive Admin-configured POS tier rate (Rate 1 / Rate 2 / Rate 3)
 * for a Sub-Master (or legacy base product) so POS F5 Wholesale/Branch tiers work
 * legitimately while blocking manual cashier undercutting below Admin rates.
 */
function get_submaster_pos_floor_rate(array $prod, array $meta, string $subMasterId = '__base__'): float
{
    $pickMin = static function (array $row): float {
        $vals = array_values(array_filter([
            isset($row['rate']) ? (float) $row['rate'] : 0.0,
            isset($row['branchRate']) ? (float) $row['branchRate'] : (isset($row['branch_rate']) ? (float) $row['branch_rate'] : 0.0),
            isset($row['wholesaleRate']) ? (float) $row['wholesaleRate'] : (isset($row['wholesale_rate']) ? (float) $row['wholesale_rate'] : 0.0),
        ], static fn(float $n): bool => $n > 0.0));
        return !empty($vals) ? (float) min($vals) : 0.0;
    };

    if ($subMasterId !== '' && $subMasterId !== '__base__') {
        foreach ($meta['variants'] ?? [] as $v) {
            if (is_array($v) && (string) ($v['id'] ?? '') === $subMasterId) {
                $minSub = $pickMin($v);
                if ($minSub > 0.0) {
                    return $minSub;
                }
            }
        }
    }
    $minBase = $pickMin($prod);
    return $minBase > 0.0 ? $minBase : (float) ($prod['rate'] ?? 0);
}

function validate_shop_rates_against_base(array $p): void
{
    $shopRates = $p['shopRates'] ?? null;
    if (!is_array($shopRates)) {
        return;
    }
    $meta = ['variants' => is_array($p['variants'] ?? null) ? $p['variants'] : []];
    foreach ($shopRates as $shopId => $subMap) {
        if (!is_array($subMap)) {
            continue;
        }
        foreach ($subMap as $subId => $rateVal) {
            $floor = get_submaster_hq_rate($p, $meta, (string) $subId);
            if ((float) $rateVal < ($floor - 0.001)) {
                throw new InvalidArgumentException(
                    sprintf('Shop price %.2f for %s (%s) cannot be below HQ base price %.2f.', (float) $rateVal, (string) $subId, (string) $shopId, $floor)
                );
            }
        }
    }
}

function compute_pos_line_unit_scaled_floor(array $prod, array $meta, array $item, float $subFloor): float
{
    if ($subFloor <= 0.0) {
        return 0.0;
    }
    $soldQty = (float) ($item['qty'] ?? 0);
    if ($soldQty <= 0.0) {
        return $subFloor;
    }
    $hasBaseQty = isset($item['baseQtyDeducted']) || isset($item['baseQty']) || isset($item['milliUnits']) || isset($item['factorToBase']);
    if (!$hasBaseQty) {
        return $subFloor;
    }
    $baseQty = isset($item['baseQtyDeducted'])
        ? (float) $item['baseQtyDeducted']
        : (isset($item['baseQty'])
            ? (float) $item['baseQty']
            : (isset($item['milliUnits']) ? ((float) $item['milliUnits'] / 1000.0) : ($soldQty * (float) $item['factorToBase'])));
    if ($baseQty <= 0.0) {
        return $subFloor;
    }

    $qtyFactor = $baseQty / $soldQty;
    $subId = (string) ($item['variantId'] ?? '__base__');
    $expectedSubFactor = 1.0;
    if ($subId !== '' && $subId !== '__base__') {
        foreach ($meta['variants'] ?? [] as $v) {
            if (is_array($v) && (string) ($v['id'] ?? '') === $subId) {
                $expectedSubFactor = max(0.000001, (float) ($v['factorToBase'] ?? 1.0));
                break;
            }
        }
    }
    if (abs($qtyFactor - $expectedSubFactor) < 0.002) {
        return $subFloor;
    }

    $parentFloor = get_submaster_pos_floor_rate($prod, $meta, '__base__');
    $perBaseFloor = $parentFloor > 0.0 ? $parentFloor : ($subFloor / $expectedSubFactor);
    return round($perBaseFloor * $qtyFactor, 2);
}

function find_matching_active_offer(array $schemes, array $prod, array $item, ?string $todayIso = null): ?array
{
    $prodCode = strtoupper(trim((string) ($prod['code'] ?? '')));
    $itemCode = strtoupper(trim((string) ($item['code'] ?? '')));
    $codes = array_filter([$prodCode, $itemCode], static fn(string $c): bool => $c !== '');
    $prodCat = strtolower(trim((string) ($prod['category'] ?? '')));
    $qty = (float) ($item['qty'] ?? 0);
    $today = $todayIso ?: date('Y-m-d');

    foreach ($schemes as $s) {
        if (!is_array($s) || empty($s['active'])) {
            continue;
        }
        $vFrom = (string) ($s['validFrom'] ?? '');
        $vTo = (string) ($s['validTo'] ?? '');
        if ($vFrom !== '' && $today < $vFrom) {
            continue;
        }
        if ($vTo !== '' && $today > $vTo) {
            continue;
        }
        $type = (string) ($s['type'] ?? '');
        $schemeCode = strtoupper(trim((string) ($s['productCode'] ?? '')));
        if ($type === 'BUY_X_GET_Y' && $schemeCode !== '' && in_array($schemeCode, $codes, true)) {
            $buy = max(1.0, (float) ($s['buyQty'] ?? 2));
            $free = max(1.0, (float) ($s['freeQty'] ?? 1));
            if ($qty >= ($buy + $free)) {
                return $s;
            }
        } elseif ($type === 'MIN_QTY_DISCOUNT' && $schemeCode !== '' && in_array($schemeCode, $codes, true)) {
            if ($qty >= max(1.0, (float) ($s['buyQty'] ?? 2))) {
                return $s;
            }
        } elseif ($type === 'CATEGORY_PCT' && $prodCat !== '' && strtolower(trim((string) ($s['category'] ?? ''))) === $prodCat) {
            return $s;
        }
    }
    return null;
}

function has_active_offer_for_line(array $schemes, array $prod, array $item): bool
{
    return find_matching_active_offer($schemes, $prod, $item) !== null;
}

function compute_offer_adjusted_floor(array $schemes, array $prod, array $item, float $baseFloor): array
{
    if ($baseFloor <= 0.0) {
        return ['floor' => 0.0, 'hasOffer' => false];
    }
    $s = find_matching_active_offer($schemes, $prod, $item);
    if ($s === null) {
        return ['floor' => $baseFloor, 'hasOffer' => false];
    }
    $type = (string) ($s['type'] ?? '');
    $qty = max(1.0, (float) ($item['qty'] ?? 1));
    if ($type === 'BUY_X_GET_Y') {
        $buy = max(1.0, (float) ($s['buyQty'] ?? 2));
        $free = max(1.0, (float) ($s['freeQty'] ?? 1));
        $freeCount = floor($qty / ($buy + $free)) * $free;
        $factor = max(0.0, ($qty - $freeCount) / $qty);
        return ['floor' => round($baseFloor * $factor, 2), 'hasOffer' => true];
    }
    $pct = max(0.0, min(100.0, (float) ($s['discountPct'] ?? 0)));
    return ['floor' => round($baseFloor * (1.0 - $pct / 100.0), 2), 'hasOffer' => true];
}

function validate_pos_line_rate(float $soldRate, float $hqBaseRate, bool $hasActiveOffer = false): array
{
    if ($hasActiveOffer || $hqBaseRate <= 0) {
        return ['ok' => true];
    }
    if ($soldRate + 0.009 < $hqBaseRate) {
        return [
            'ok' => false,
            'error' => sprintf('Line rate ₹%.2f cannot be lower than HQ base price ₹%.2f (unless Admin offer applies).', $soldRate, $hqBaseRate),
        ];
    }
    return ['ok' => true];
}
