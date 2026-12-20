<?php
declare(strict_types=1);

/**
 * Pure business logic helpers for 3-decimal stock math, product meta/shopRates,
 * and server-side HQ base price floor enforcement.
 * Kept DB-free so CI can unit-test it directly under PHP CLI.
 */

const MAX_SCHEMA_STOCK_QTY = 999999999.999;
const MAX_SCHEMA_STOCK_MILLI = 999999999999;

function json_object_or_empty(mixed $val): mixed
{
    if (is_array($val) && !empty($val)) {
        return $val;
    }
    return new stdClass();
}

function resolve_uom_semantic_php(string $unit, array $baseUnits = [], ?string $baseUnitId = null): array
{
    $norm = strtolower(trim($unit));
    if (!empty($baseUnits)) {
        $found = null;
        if ($baseUnitId !== null && $baseUnitId !== '') {
            foreach ($baseUnits as $bu) {
                if (is_array($bu) && (string) ($bu['id'] ?? '') === $baseUnitId) {
                    $found = $bu;
                    break;
                }
            }
        }
        if ($found === null && $norm !== '') {
            foreach ($baseUnits as $bu) {
                if (is_array($bu) && strtolower(trim((string) ($bu['name'] ?? ''))) === $norm) {
                    $found = $bu;
                    break;
                }
            }
        }
        if ($found !== null) {
            $sem = (string) ($found['semanticType'] ?? '');
            $canon = strtolower(trim((string) ($found['canonicalCode'] ?? '')));
            if ($sem !== '' || $canon !== '') {
                return ['semanticType' => $sem !== '' ? $sem : 'count', 'canonicalToken' => $canon !== '' ? $canon : $norm];
            }
        }
    }
    if ($norm === 'kg' || $norm === 'kgs' || $norm === 'kilo' || $norm === 'kilogram' || $norm === 'kilograms') {
        return ['semanticType' => 'weight', 'canonicalToken' => 'kg'];
    }
    if ($norm === 'g' || $norm === 'gm' || $norm === 'gms' || $norm === 'gram' || $norm === 'grams') {
        return ['semanticType' => 'weight', 'canonicalToken' => 'g'];
    }
    if ($norm === 'l' || $norm === 'lt' || $norm === 'ltr' || $norm === 'ltrs' || $norm === 'litre' || $norm === 'liter' || $norm === 'litres' || $norm === 'liters') {
        return ['semanticType' => 'volume', 'canonicalToken' => 'l'];
    }
    if ($norm === 'ml' || $norm === 'millilitre' || $norm === 'milliliter') {
        return ['semanticType' => 'volume', 'canonicalToken' => 'ml'];
    }
    return ['semanticType' => 'count', 'canonicalToken' => $norm];
}

function get_uom_family(string $unit, array $baseUnits = [], ?string $baseUnitId = null): string
{
    $sem = resolve_uom_semantic_php($unit, $baseUnits, $baseUnitId)['semanticType'];
    if ($sem === 'weight') {
        return 'weight';
    }
    if ($sem === 'volume') {
        return 'volume';
    }
    return 'count';
}

function is_discrete_selling_unit(string $unit, array $baseUnits = [], ?string $baseUnitId = null): bool
{
    return get_uom_family($unit, $baseUnits, $baseUnitId) === 'count';
}

function validate_selling_quantity_for_unit(
    float $soldQty,
    string $unit,
    string $label = 'Cart item quantity',
    array $baseUnits = [],
    ?string $baseUnitId = null
): void {
    if (!is_finite($soldQty) || $soldQty <= 0.0) {
        throw new InvalidArgumentException("{$label} must be greater than zero.");
    }
    $cleanUnit = trim($unit) !== '' ? trim($unit) : 'Nos';
    if (is_discrete_selling_unit($cleanUnit, $baseUnits, $baseUnitId) && abs($soldQty - round($soldQty)) > 1e-6) {
        throw new InvalidArgumentException("{$label} for discrete unit '{$cleanUnit}' must be a whole number.");
    }
}

/**
 * Mirrors frontend getUnitFactorRatio() so server-side stock deduction cannot be spoofed
 * via manipulated client baseQty / factorToBase values.
 */
function get_unit_factor_ratio_php(
    string $selectedUnit,
    string $baseUnit,
    float $boxSize = 1.0,
    array $baseUnits = [],
    ?string $baseUnitId = null
): array {
    $sel = resolve_uom_semantic_php($selectedUnit, $baseUnits)['canonicalToken'];
    $base = resolve_uom_semantic_php($baseUnit, $baseUnits, $baseUnitId)['canonicalToken'];
    $pack = max(1.0, $boxSize);

    if ($sel === $base || $sel === '') {
        return ['num' => 1.0, 'den' => 1.0];
    }
    if ($sel === 'bag' || $sel === 'box') {
        $num = ($base === 'bag' || $base === 'box') ? 1.0 : $pack;
        return ['num' => $num, 'den' => 1.0];
    }
    if ($sel === 'pack') {
        if ($base === 'box' || $base === 'bag') {
            return ['num' => 1.0, 'den' => $pack];
        }
        return ['num' => 1.0, 'den' => 1.0];
    }
    if ($sel === 'dozen') {
        if ($base === 'bag' || $base === 'box') {
            return ['num' => 12.0, 'den' => $pack];
        }
        return ['num' => 12.0, 'den' => 1.0];
    }
    if ($base === 'kg' && ($sel === 'g' || $sel === 'gram' || $sel === 'grams')) {
        return ['num' => 1.0, 'den' => 1000.0];
    }
    if (($base === 'g' || $base === 'gram' || $base === 'grams') && $sel === 'kg') {
        return ['num' => 1000.0, 'den' => 1.0];
    }
    if (($base === 'l' || $base === 'ltr' || $base === 'litre' || $base === 'liter') && $sel === 'ml') {
        return ['num' => 1.0, 'den' => 1000.0];
    }
    if ($base === 'ml' && ($sel === 'l' || $sel === 'ltr' || $sel === 'litre' || $sel === 'liter')) {
        return ['num' => 1000.0, 'den' => 1.0];
    }
    if ($base === 'dozen' && ($sel === 'nos' || $sel === 'pack')) {
        return ['num' => 1.0, 'den' => 12.0];
    }
    if (($base === 'bag' || $base === 'box') && ($sel === 'kg' || $sel === 'nos' || $sel === 'l')) {
        return ['num' => 1.0, 'den' => $pack];
    }
    if (($base === 'bag' || $base === 'box') && ($sel === 'g' || $sel === 'ml')) {
        return ['num' => 1.0, 'den' => $pack * 1000.0];
    }
    return ['num' => 1.0, 'den' => 1.0];
}

function resolve_trusted_bill_base_milli(
    float $soldQty,
    string $sellingUnit,
    string $baseUnit,
    float $boxSize,
    mixed $clientBaseQtyRaw = null,
    ?float $subMasterFactorToBase = null,
    array $baseUnits = [],
    ?string $baseUnitId = null
): int {
    $ratio = get_unit_factor_ratio_php($sellingUnit, $baseUnit, $boxSize, $baseUnits, $baseUnitId);
    $expectedBase = ($subMasterFactorToBase !== null && $subMasterFactorToBase > 0.0)
        ? ($soldQty * $subMasterFactorToBase)
        : (($soldQty * $ratio['num']) / $ratio['den']);

    if (!is_finite($expectedBase) || $expectedBase < 0.001 - 1e-9) {
        throw new InvalidArgumentException("Normalized base stock quantity must be at least 0.001 {$baseUnit}.");
    }
    $scaled = $expectedBase * 1000.0;
    $rounded = round($scaled);
    if (abs($scaled - $rounded) > 0.001) {
        throw new InvalidArgumentException("Quantity {$soldQty} {$sellingUnit} cannot be represented exactly in 3-decimal {$baseUnit} inventory precision.");
    }
    $expectedMilli = (int) $rounded;
    if ($expectedMilli > MAX_SCHEMA_STOCK_MILLI) {
        throw new InvalidArgumentException('Normalized base stock quantity exceeds supported limit.');
    }

    if ($clientBaseQtyRaw !== null && $clientBaseQtyRaw !== '') {
        $clientMilli = parse_supported_stock_milli($clientBaseQtyRaw, 'Cart item base quantity', false);
        if (abs($clientMilli - $expectedMilli) > 1) {
            throw new InvalidArgumentException('Cart item base quantity does not match product unit conversion.');
        }
    }

    return $expectedMilli;
}

function to_milli(float|int|string $qty): int
{
    $f = (float) $qty;
    if (!is_finite($f)) {
        return 0;
    }
    if ($f > MAX_SCHEMA_STOCK_QTY) {
        return MAX_SCHEMA_STOCK_MILLI;
    }
    if ($f < -MAX_SCHEMA_STOCK_QTY) {
        return -MAX_SCHEMA_STOCK_MILLI;
    }
    return (int) round($f * 1000);
}

/**
 * Strictly validates an incoming positive stock quantity against DECIMAL(12,3) schema limits
 * and up to 3 decimal places without unsafe floating-point conversion.
 */
function parse_supported_stock_milli(mixed $raw, string $label = 'Quantity', bool $allowZero = false): int
{
    if (is_string($raw)) {
        $trimmed = trim($raw);
        if (!preg_match('/^\d+(\.\d{1,3})?$/', $trimmed)) {
            throw new InvalidArgumentException("{$label} must be a valid non-negative number with up to 3 decimal places.");
        }
        $parts = explode('.', $trimmed, 2);
        $wholeTrimmed = ltrim($parts[0], '0');
        if ($wholeTrimmed === '') {
            $wholeTrimmed = '0';
        }
        if (strlen($wholeTrimmed) > 9) {
            throw new InvalidArgumentException("{$label} exceeds the supported limit (max 999,999,999.999).");
        }
        $fracPadded = str_pad($parts[1] ?? '', 3, '0', STR_PAD_RIGHT);
        $milli = ((int) $wholeTrimmed * 1000) + (int) $fracPadded;
    } elseif (is_int($raw) || is_float($raw)) {
        $f = (float) $raw;
        if (!is_finite($f) || $f < 0.0) {
            throw new InvalidArgumentException("{$label} must be a valid non-negative number.");
        }
        if ($f > MAX_SCHEMA_STOCK_QTY) {
            throw new InvalidArgumentException("{$label} exceeds the supported limit (max 999,999,999.999).");
        }
        $scaled = $f * 1000.0;
        $rounded = round($scaled);
        if (abs($scaled - $rounded) > 0.000001) {
            throw new InvalidArgumentException("{$label} supports at most 3 decimal places.");
        }
        $milli = (int) $rounded;
    } else {
        throw new InvalidArgumentException("{$label} must be numeric.");
    }

    if (!$allowZero && $milli <= 0) {
        throw new InvalidArgumentException("{$label} must be greater than zero.");
    }
    if ($milli > MAX_SCHEMA_STOCK_MILLI) {
        throw new InvalidArgumentException("{$label} exceeds the supported limit (max 999,999,999.999).");
    }
    return $milli;
}

/**
 * Strictly validates non-negative monetary/factor/rate inputs against MySQL DECIMAL limits,
 * rejecting arrays, booleans, scientific notation, negatives, and out-of-range numbers with HTTP 422.
 */
function parse_supported_decimal(
    mixed $raw,
    string $label = 'Value',
    int $maxDecimals = 2,
    float $maxVal = 9999999999.99,
    bool $allowZero = true
): float {
    if (is_string($raw)) {
        $trimmed = trim($raw);
        $pattern = $maxDecimals > 0
            ? '/^\d+(\.\d{1,' . $maxDecimals . '})?$/'
            : '/^\d+$/';
        if (!preg_match($pattern, $trimmed)) {
            throw new InvalidArgumentException("{$label} must be a valid non-negative number with up to {$maxDecimals} decimal places.");
        }
        $f = (float) $trimmed;
    } elseif (is_int($raw) || is_float($raw)) {
        $f = (float) $raw;
        if (!is_finite($f) || $f < 0.0) {
            throw new InvalidArgumentException("{$label} must be a valid non-negative number.");
        }
        $factor = 10 ** $maxDecimals;
        $scaled = $f * $factor;
        if ($scaled <= 9e12 && abs($scaled - round($scaled)) > 0.0001) {
            throw new InvalidArgumentException("{$label} supports at most {$maxDecimals} decimal places.");
        }
    } else {
        throw new InvalidArgumentException("{$label} must be numeric.");
    }

    if (!is_finite($f) || $f > $maxVal) {
        throw new InvalidArgumentException("{$label} exceeds the supported limit.");
    }
    if (!$allowZero && $f <= 0.0) {
        throw new InvalidArgumentException("{$label} must be greater than zero.");
    }
    return round($f, $maxDecimals);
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
    $baseUnitId = trim((string) ($p['baseUnitId'] ?? ''));

    $cleanShopRates = [];
    foreach ($shopRates as $sid => $subMap) {
        if (!is_array($subMap) || empty($subMap)) {
            continue;
        }
        $cleanShopRates[(string) $sid] = $subMap;
    }

    if (!empty($variants) || $hsnCode !== '' || $baseUnitId !== '' || !empty($cleanShopRates)) {
        $payload = ['extraRates' => $extraRates, 'variants' => $variants];
        if ($hsnCode !== '') {
            $payload['hsnCode'] = $hsnCode;
        }
        if ($baseUnitId !== '') {
            $payload['baseUnitId'] = $baseUnitId;
        }
        if (!empty($cleanShopRates)) {
            $payload['shopRates'] = $cleanShopRates;
        }
        return json_encode($payload, JSON_UNESCAPED_UNICODE);
    }
    return json_encode($extraRates, JSON_UNESCAPED_UNICODE);
}

function decode_product_meta_payload(?string $raw): array
{
    $empty = ['extraRates' => [], 'variants' => [], 'hsnCode' => '', 'baseUnitId' => '', 'shopRates' => []];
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
        || array_key_exists('baseUnitId', $decoded)
        || array_key_exists('shopRates', $decoded)
    ) {
        return [
            'extraRates' => is_array($decoded['extraRates'] ?? null) ? $decoded['extraRates'] : [],
            'variants' => is_array($decoded['variants'] ?? null) ? $decoded['variants'] : [],
            'hsnCode' => (string) ($decoded['hsnCode'] ?? ''),
            'baseUnitId' => (string) ($decoded['baseUnitId'] ?? ''),
            'shopRates' => is_array($decoded['shopRates'] ?? null) ? $decoded['shopRates'] : [],
        ];
    }
    return ['extraRates' => $decoded, 'variants' => [], 'hsnCode' => '', 'baseUnitId' => '', 'shopRates' => []];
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
            $parsedRate = parse_supported_decimal($rateVal, 'Shop price', 4, 9999999999.99, true);
            $floor = get_submaster_hq_rate($p, $meta, (string) $subId);
            if ($parsedRate < ($floor - 0.001)) {
                throw new InvalidArgumentException(
                    sprintf('Shop price %.2f for %s (%s) cannot be below HQ base price %.2f.', $parsedRate, (string) $subId, (string) $shopId, $floor)
                );
            }
        }
    }
}

function format_pos_inr(float $val): string
{
    $rounded2 = round($val, 2);
    if (abs($val - $rounded2) < 0.0000001) {
        return number_format($rounded2, 2, '.', '');
    }
    $trimmed = rtrim(number_format($val, 6, '.', ''), '0');
    $parts = explode('.', $trimmed, 2);
    $frac = $parts[1] ?? '';
    if (strlen($frac) < 2) {
        return $parts[0] . '.' . str_pad($frac, 2, '0');
    }
    return $trimmed;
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
    if (abs($qtyFactor - $expectedSubFactor) < 0.00005) {
        return $subFloor;
    }

    $parentFloor = get_submaster_pos_floor_rate($prod, $meta, '__base__');
    $perBaseFloor = $parentFloor > 0.0 ? $parentFloor : ($subFloor / $expectedSubFactor);
    return round($perBaseFloor * $qtyFactor, 6);
}

function find_matching_active_offer(array $schemes, array $prod, array $item, ?string $todayIso = null): ?array
{
    $prodCode = strtoupper(trim((string) ($prod['code'] ?? '')));
    $itemCode = strtoupper(trim((string) ($item['code'] ?? '')));
    $codes = array_filter([$prodCode, $itemCode], static fn(string $c): bool => $c !== '');
    $prodCat = strtolower(trim((string) ($prod['category'] ?? '')));
    $qty = (float) ($item['qty'] ?? 0);
    $prodUnit = strtolower(trim((string) ($prod['unit'] ?? '')));
    $itemUnit = strtolower(trim((string) ($item['unit'] ?? '')));
    $baseQty = isset($item['baseQtyDeducted'])
        ? (float) $item['baseQtyDeducted']
        : (isset($item['baseQty'])
            ? (float) $item['baseQty']
            : (isset($item['milliUnits'])
                ? ((float) $item['milliUnits'] / 1000.0)
                : ($qty * (float) ($item['factorToBase'] ?? 1.0))));
    $today = $todayIso ?: (new DateTimeImmutable('now', new DateTimeZone('Asia/Kolkata')))->format('Y-m-d');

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
        $targetsParentOnly = ($prodCode !== '' && $schemeCode === $prodCode && $itemCode !== $prodCode);
        $switchedSubUnit = ($prodUnit !== '' && $itemUnit !== '' && $itemUnit !== $prodUnit && empty($item['variantId']));
        $schemeQty = ($targetsParentOnly || $switchedSubUnit) && $baseQty > 0.0 ? $baseQty : $qty;
        if ($type === 'BUY_X_GET_Y' && $schemeCode !== '' && in_array($schemeCode, $codes, true)) {
            $buy = max(1.0, (float) ($s['buyQty'] ?? 2));
            $free = max(1.0, (float) ($s['freeQty'] ?? 1));
            if ($schemeQty + 1e-9 >= ($buy + $free)) {
                return $s;
            }
        } elseif ($type === 'MIN_QTY_DISCOUNT' && $schemeCode !== '' && in_array($schemeCode, $codes, true)) {
            if ($schemeQty >= max(1.0, (float) ($s['buyQty'] ?? 2))) {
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
    $qty = max(0.0001, (float) ($item['qty'] ?? 1));
    if ($type === 'BUY_X_GET_Y') {
        $buy = max(1.0, (float) ($s['buyQty'] ?? 2));
        $free = max(1.0, (float) ($s['freeQty'] ?? 1));
        $prodCode = strtoupper(trim((string) ($prod['code'] ?? '')));
        $itemCode = strtoupper(trim((string) ($item['code'] ?? '')));
        $schemeCode = strtoupper(trim((string) ($s['productCode'] ?? '')));
        $prodUnit = strtolower(trim((string) ($prod['unit'] ?? '')));
        $itemUnit = strtolower(trim((string) ($item['unit'] ?? '')));
        $baseQty = isset($item['baseQtyDeducted'])
            ? (float) $item['baseQtyDeducted']
            : (isset($item['baseQty'])
                ? (float) $item['baseQty']
                : ($qty * (float) ($item['factorToBase'] ?? 1.0)));
        $targetsParentOnly = ($prodCode !== '' && $schemeCode === $prodCode && $itemCode !== $prodCode);
        $switchedSubUnit = ($prodUnit !== '' && $itemUnit !== '' && $itemUnit !== $prodUnit && empty($item['variantId']));
        $useBase = ($targetsParentOnly || $switchedSubUnit) && $baseQty > 0.0;
        $schemeQty = $useBase ? $baseQty : $qty;
        $freePackCount = floor(($schemeQty + 1e-9) / ($buy + $free)) * $free;
        $unitFactor = $useBase ? ($baseQty / $qty) : 1.0;
        $freeInSoldUnit = $useBase && $unitFactor > 0.0 ? ($freePackCount / $unitFactor) : $freePackCount;
        $factor = max(0.0, ($qty - $freeInSoldUnit) / $qty);
        return ['floor' => round($baseFloor * $factor, 6), 'hasOffer' => true];
    }
    $pct = max(0.0, min(100.0, (float) ($s['discountPct'] ?? 0)));
    return ['floor' => round($baseFloor * (1.0 - $pct / 100.0), 6), 'hasOffer' => true];
}

function validate_pos_line_rate(float $soldRate, float $hqBaseRate, bool $hasActiveOffer = false): array
{
    if ($hasActiveOffer || $hqBaseRate <= 0) {
        return ['ok' => true];
    }
    $tolerance = $hqBaseRate < 1.0 ? min(0.00001, $hqBaseRate * 0.001) : 0.009;
    if ($soldRate + $tolerance < $hqBaseRate) {
        return [
            'ok' => false,
            'error' => sprintf('Line rate ₹%s cannot be lower than HQ base price ₹%s (unless Admin offer applies).', format_pos_inr($soldRate), format_pos_inr($hqBaseRate)),
        ];
    }
    return ['ok' => true];
}

/**
 * Ensures HQ -> Shop allocation targets a real, active branch rather than silently falling back to shop-1.
 */
function validate_allocation_target_shop(array $shopsById, string $shopId): void
{
    $cleanId = trim($shopId);
    if ($cleanId === '' || !array_key_exists($cleanId, $shopsById)) {
        throw new InvalidArgumentException(sprintf('Unknown target shop "%s".', $shopId));
    }
    $status = strtolower(trim((string) ($shopsById[$cleanId] ?? 'Active')));
    if ($status === 'inactive') {
        throw new InvalidArgumentException(sprintf('Target shop "%s" is inactive.', $cleanId));
    }
}

/**
 * Compares a persisted product row against an incoming Master upsert to detect silent owner-audit changes
 * (HQ stock edits and any Master/Sub-Master/Shop price changes).
 */
function detect_product_audit_changes(array $oldRow, array $newProd): array
{
    $oldHq = from_milli(to_milli((float) ($oldRow['central_stock'] ?? $oldRow['centralStock'] ?? 0)));
    $newHq = from_milli(to_milli((float) ($newProd['centralStock'] ?? 0)));
    $hqChanged = to_milli($oldHq) !== to_milli($newHq);

    $toPaise = static fn(float $v): int => (int) round($v * 100);

    $priceChanges = [];
    $fieldPairs = [
        'purchasePrice' => ['purchase_price', 'purchasePrice'],
        'mrp' => ['mrp', 'mrp'],
        'rate' => ['rate', 'rate'],
        'wholesaleRate' => ['wholesale_rate', 'wholesaleRate'],
        'branchRate' => ['branch_rate', 'branchRate'],
    ];
    foreach ($fieldPairs as $label => [$dbCol, $camelKey]) {
        $oldVal = round((float) ($oldRow[$dbCol] ?? $oldRow[$camelKey] ?? 0), 2);
        $newVal = round((float) ($newProd[$camelKey] ?? 0), 2);
        if ($toPaise($oldVal) !== $toPaise($newVal)) {
            $priceChanges[$label] = ['old' => $oldVal, 'new' => $newVal];
        }
    }

    $oldMeta = isset($oldRow['extra_rates_json'])
        ? decode_product_meta_payload((string) $oldRow['extra_rates_json'])
        : ['variants' => $oldRow['variants'] ?? [], 'shopRates' => $oldRow['shopRates'] ?? []];

    $oldVarsById = [];
    foreach ($oldMeta['variants'] ?? [] as $v) {
        if (is_array($v) && !empty($v['id'])) {
            $oldVarsById[(string) $v['id']] = $v;
        }
    }
    $newVarsById = [];
    foreach ($newProd['variants'] ?? [] as $v) {
        if (!is_array($v) || empty($v['id'])) {
            continue;
        }
        $vid = (string) $v['id'];
        $newVarsById[$vid] = $v;
        $prevV = $oldVarsById[$vid] ?? null;
        if (!$prevV) {
            $priceChanges["sub_added:{$vid}"] = [
                'label' => (string) ($v['label'] ?? $vid),
                'old' => null,
                'new' => [
                    'mrp' => round((float) ($v['mrp'] ?? 0), 2),
                    'rate' => round((float) ($v['rate'] ?? 0), 2),
                    'wholesaleRate' => round((float) ($v['wholesaleRate'] ?? 0), 2),
                    'branchRate' => round((float) ($v['branchRate'] ?? 0), 2),
                    'factorToBase' => (float) ($v['factorToBase'] ?? 1),
                ],
            ];
            continue;
        }
        foreach (['mrp', 'rate', 'wholesaleRate', 'branchRate'] as $k) {
            $ov = round((float) ($prevV[$k] ?? 0), 2);
            $nv = round((float) ($v[$k] ?? 0), 2);
            if ($toPaise($ov) !== $toPaise($nv)) {
                $priceChanges["sub:{$vid}:{$k}"] = ['label' => (string) ($v['label'] ?? $vid), 'old' => $ov, 'new' => $nv];
            }
        }
        $oldArchived = !empty($prevV['archived']);
        $newArchived = !empty($v['archived']);
        if ($oldArchived !== $newArchived) {
            $priceChanges["sub:{$vid}:archived"] = ['label' => (string) ($v['label'] ?? $vid), 'old' => $oldArchived, 'new' => $newArchived];
        }
        $oldFactor = round((float) ($prevV['factorToBase'] ?? 1), 6);
        $newFactor = round((float) ($v['factorToBase'] ?? 1), 6);
        if (abs($oldFactor - $newFactor) >= 0.00001) {
            $priceChanges["sub:{$vid}:factorToBase"] = ['label' => (string) ($v['label'] ?? $vid), 'old' => $oldFactor, 'new' => $newFactor];
        }
    }
    foreach ($oldVarsById as $vid => $prevV) {
        if (!isset($newVarsById[$vid])) {
            $priceChanges["sub_removed:{$vid}"] = [
                'label' => (string) ($prevV['label'] ?? $vid),
                'old' => [
                    'mrp' => round((float) ($prevV['mrp'] ?? 0), 2),
                    'rate' => round((float) ($prevV['rate'] ?? 0), 2),
                ],
                'new' => null,
            ];
        }
    }

    $normalizeShopRates = static function (mixed $raw): array {
        if (!is_array($raw)) {
            return [];
        }
        $out = [];
        foreach ($raw as $sid => $subMap) {
            if (!is_array($subMap) || empty($subMap)) {
                continue;
            }
            $out[(string) $sid] = [];
            foreach ($subMap as $subId => $rVal) {
                $out[(string) $sid][(string) $subId] = round((float) $rVal, 2);
            }
        }
        return $out;
    };
    $oldShopRates = $normalizeShopRates($oldMeta['shopRates'] ?? []);
    $newShopRates = $normalizeShopRates($newProd['shopRates'] ?? []);
    if ($oldShopRates != $newShopRates) {
        $priceChanges['shopRates'] = ['old' => $oldShopRates, 'new' => $newShopRates];
    }

    return [
        'hqChanged' => $hqChanged,
        'oldHq' => $oldHq,
        'newHq' => $newHq,
        'priceChanges' => $priceChanges,
    ];
}
