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

function infer_uom_from_token_or_code_php(string $norm, string $code = ''): array
{
    $upperCode = strtoupper(trim($code));
    if ($upperCode === 'U-01') return ['semanticType' => 'weight', 'canonicalToken' => 'kg'];
    if ($upperCode === 'U-02') return ['semanticType' => 'weight', 'canonicalToken' => 'g'];
    if ($upperCode === 'U-03') return ['semanticType' => 'volume', 'canonicalToken' => 'l'];
    if ($upperCode === 'U-04') return ['semanticType' => 'volume', 'canonicalToken' => 'ml'];
    if ($upperCode === 'U-05') return ['semanticType' => 'count', 'canonicalToken' => 'nos'];
    if ($upperCode === 'U-06') return ['semanticType' => 'pack', 'canonicalToken' => 'box'];
    if ($upperCode === 'U-07') return ['semanticType' => 'pack', 'canonicalToken' => 'bag'];
    if ($upperCode === 'U-08') return ['semanticType' => 'pack', 'canonicalToken' => 'pack'];
    if ($upperCode === 'U-09') return ['semanticType' => 'pack', 'canonicalToken' => 'dozen'];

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
    if ($norm === 'nos' || $norm === 'no' || $norm === 'pcs' || $norm === 'pc' || $norm === 'piece' || $norm === 'pieces') {
        return ['semanticType' => 'count', 'canonicalToken' => 'nos'];
    }
    if ($norm === 'box' || $norm === 'boxes') {
        return ['semanticType' => 'pack', 'canonicalToken' => 'box'];
    }
    if ($norm === 'bag' || $norm === 'bags') {
        return ['semanticType' => 'pack', 'canonicalToken' => 'bag'];
    }
    if ($norm === 'pack' || $norm === 'packs' || $norm === 'pkt') {
        return ['semanticType' => 'pack', 'canonicalToken' => 'pack'];
    }
    if ($norm === 'dozen' || $norm === 'doz') {
        return ['semanticType' => 'pack', 'canonicalToken' => 'dozen'];
    }
    if (in_array($norm, ['tin', 'tins', 'can', 'cans', 'carton', 'cartons', 'tray', 'trays', 'bottle', 'bottles', 'jar', 'jars', 'crate', 'crates', 'bundle', 'bundles', 'sack', 'sacks'], true)) {
        return ['semanticType' => 'pack', 'canonicalToken' => rtrim($norm, 's') ?: $norm];
    }
    return ['semanticType' => 'count', 'canonicalToken' => $norm !== '' ? $norm : 'nos'];
}

function is_pack_container_token_php(string $canonToken, string $semanticType = ''): bool
{
    $sem = strtolower(trim($semanticType));
    if ($sem !== '') {
        return $sem === 'pack';
    }
    return in_array(strtolower(trim($canonToken)), ['box', 'bag', 'pack', 'dozen', 'tin', 'can', 'carton', 'tray', 'bottle', 'jar', 'crate', 'bundle', 'sack'], true);
}

function resolve_uom_semantic_php(
    string $unit,
    array $baseUnits = [],
    ?string $baseUnitId = null,
    ?string $productBaseUnit = null
): array {
    $norm = strtolower(trim($unit));
    $prodNorm = $productBaseUnit !== null ? strtolower(trim($productBaseUnit)) : null;
    $allowById = ($baseUnitId !== null && $baseUnitId !== '')
        && ($prodNorm === null || $norm === '' || $norm === $prodNorm);

    if (!empty($baseUnits)) {
        $found = null;
        if ($allowById) {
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
            $sem = strtolower(trim((string) ($found['semanticType'] ?? '')));
            $canon = strtolower(trim((string) ($found['canonicalCode'] ?? '')));
            if ($sem !== '' || $canon !== '') {
                $inferred = infer_uom_from_token_or_code_php($norm, (string) ($found['code'] ?? ''));
                return [
                    'semanticType' => $sem !== '' ? $sem : $inferred['semanticType'],
                    'canonicalToken' => $canon !== '' ? $canon : $inferred['canonicalToken'],
                ];
            }
            return infer_uom_from_token_or_code_php($norm, (string) ($found['code'] ?? ''));
        }
    }
    return infer_uom_from_token_or_code_php($norm);
}

function get_uom_family(string $unit, array $baseUnits = [], ?string $baseUnitId = null, ?string $productBaseUnit = null): string
{
    $sem = resolve_uom_semantic_php($unit, $baseUnits, $baseUnitId, $productBaseUnit)['semanticType'];
    if ($sem === 'weight') {
        return 'weight';
    }
    if ($sem === 'volume') {
        return 'volume';
    }
    return 'count';
}

function is_discrete_selling_unit(string $unit, array $baseUnits = [], ?string $baseUnitId = null, ?string $productBaseUnit = null): bool
{
    return get_uom_family($unit, $baseUnits, $baseUnitId, $productBaseUnit) === 'count';
}

function validate_selling_quantity_for_unit(
    float $soldQty,
    string $unit,
    string $label = 'Cart item quantity',
    array $baseUnits = [],
    ?string $baseUnitId = null,
    ?string $productBaseUnit = null
): void {
    if (!is_finite($soldQty) || $soldQty <= 0.0) {
        throw new InvalidArgumentException("{$label} must be greater than zero.");
    }
    $cleanUnit = trim($unit) !== '' ? trim($unit) : 'Nos';
    if (is_discrete_selling_unit($cleanUnit, $baseUnits, $baseUnitId, $productBaseUnit) && abs($soldQty - round($soldQty)) > 1e-6) {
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
    ?string $baseUnitId = null,
    ?string $packContentUnit = null
): array {
    $selInfo = resolve_uom_semantic_php($selectedUnit, $baseUnits, $baseUnitId, $baseUnit);
    $baseInfo = resolve_uom_semantic_php($baseUnit, $baseUnits, $baseUnitId, $baseUnit);
    $sel = $selInfo['canonicalToken'];
    $base = $baseInfo['canonicalToken'];
    $selSemantic = $selInfo['semanticType'];
    $baseSemantic = $baseInfo['semanticType'];
    $pack = max(1.0, $boxSize);

    if ($sel === $base || $sel === '') {
        return ['num' => 1.0, 'den' => 1.0];
    }

    // Universal Pack Content Conversion (e.g. 1 Bag = 10 Kg, 1 Can = 5 L, 1 Box = 60 Pcs)
    $contentRaw = trim((string) ($packContentUnit ?? ''));
    if ($contentRaw !== '' && is_pack_container_token_php($base, $baseSemantic)) {
        $contentInfo = resolve_uom_semantic_php($contentRaw, $baseUnits, null, null);
        $contentToken = $contentInfo['canonicalToken'];
        $contentSem = $contentInfo['semanticType'];
        if ($sel === $contentToken) {
            return ['num' => 1.0, 'den' => $pack];
        }
        if ($contentSem === 'weight') {
            if ($contentToken === 'kg' && ($sel === 'g' || $sel === 'gram' || $sel === 'grams')) {
                return ['num' => 1.0, 'den' => $pack * 1000.0];
            }
            if (($contentToken === 'g' || $contentToken === 'gram' || $contentToken === 'grams') && $sel === 'kg') {
                return ['num' => 1000.0, 'den' => $pack];
            }
        }
        if ($contentSem === 'volume') {
            if ($contentToken === 'l' && $sel === 'ml') {
                return ['num' => 1.0, 'den' => $pack * 1000.0];
            }
            if ($contentToken === 'ml' && $sel === 'l') {
                return ['num' => 1000.0, 'den' => $pack];
            }
        }
        if ($contentSem === 'count' && ($sel === 'dozen' || $sel === 'doz')) {
            return ['num' => 12.0, 'den' => $pack];
        }
        if ($sel === 'nos' && $contentSem === 'count') {
            return ['num' => 1.0, 'den' => $pack];
        }
    }

    if (is_pack_container_token_php($sel, $selSemantic)) {
        if ($sel === 'pack') {
            return is_pack_container_token_php($base, $baseSemantic) ? ['num' => 1.0, 'den' => $pack] : ['num' => 1.0, 'den' => 1.0];
        }
        if ($sel === 'dozen') {
            return is_pack_container_token_php($base, $baseSemantic) ? ['num' => 12.0, 'den' => $pack] : ['num' => 12.0, 'den' => 1.0];
        }
        $num = is_pack_container_token_php($base, $baseSemantic) ? 1.0 : $pack;
        return ['num' => $num, 'den' => 1.0];
    }
    if (
        ($base === 'kg' || ($baseSemantic === 'weight' && $base !== 'g' && $base !== 'gram' && $base !== 'grams' && $base !== 'bag')) &&
        ($sel === 'g' || $sel === 'gram' || $sel === 'grams')
    ) {
        return ['num' => 1.0, 'den' => 1000.0];
    }
    if (($base === 'g' || $base === 'gram' || $base === 'grams') && $sel === 'kg') {
        return ['num' => 1000.0, 'den' => 1.0];
    }
    if (
        ($base === 'l' || $base === 'ltr' || $base === 'litre' || $base === 'liter' || ($baseSemantic === 'volume' && $base !== 'ml')) &&
        $sel === 'ml'
    ) {
        return ['num' => 1.0, 'den' => 1000.0];
    }
    if ($base === 'ml' && ($sel === 'l' || $sel === 'ltr' || $sel === 'litre' || $sel === 'liter')) {
        return ['num' => 1000.0, 'den' => 1.0];
    }
    $isCountSel = ($sel === 'nos' || $sel === 'pack' || $selSemantic === 'count');
    if ($base === 'dozen' && $isCountSel) {
        return ['num' => 1.0, 'den' => 12.0];
    }
    if (is_pack_container_token_php($base, $baseSemantic) && ($sel === 'kg' || $sel === 'l' || $isCountSel)) {
        return ['num' => 1.0, 'den' => $pack];
    }
    if (is_pack_container_token_php($base, $baseSemantic) && ($sel === 'g' || $sel === 'ml')) {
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
    ?string $baseUnitId = null,
    ?string $packContentUnit = null
): int {
    $ratio = get_unit_factor_ratio_php($sellingUnit, $baseUnit, $boxSize, $baseUnits, $baseUnitId, $packContentUnit);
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

function to_paise(float|int|string $amount): int
{
    if (is_string($amount)) {
        $trim = trim($amount);
        if (preg_match('/^(-?)(\d+)(?:\.(\d+))?$/', $trim, $m)) {
            $sign = $m[1] === '-' ? -1 : 1;
            $whole = (int) $m[2];
            $frac = $m[3] ?? '';
            $two = str_pad(substr($frac, 0, 2), 2, '0', STR_PAD_RIGHT);
            $third = isset($frac[2]) ? (int) $frac[2] : 0;
            $paise = ($whole * 100) + (int) $two + ($third >= 5 ? 1 : 0);
            return $sign * $paise;
        }
    }
    return (int) round(((float) $amount) * 100.0, 0, PHP_ROUND_HALF_UP);
}

function from_paise(int $paise): float
{
    return round($paise / 100.0, 2);
}

/**
 * Authoritative FIN-01 invoice rounding in integer paise:
 * - Preserves paise precision below ₹1.00 (1..99 paise) with 0 roundOff
 * - Rounds amounts >= ₹1.00 (>= 100 paise) once to the nearest rupee (HALF_UP)
 */
function compute_invoice_round_off_paise(int $rawPaise): array
{
    if ($rawPaise <= 0) {
        return ['netPaise' => 0, 'roundOffPaise' => 0];
    }
    if ($rawPaise < 100) {
        return ['netPaise' => $rawPaise, 'roundOffPaise' => 0];
    }
    $rem = $rawPaise % 100;
    $roundedRupees = intdiv($rawPaise, 100) + ($rem >= 50 ? 1 : 0);
    $netPaise = $roundedRupees * 100;
    return [
        'netPaise' => $netPaise,
        'roundOffPaise' => $netPaise - $rawPaise,
    ];
}

/**
 * Authoritative FIN-01-A Card surcharge computation preserving the commercial policy:
 * surcharge % applies to the post-round pre-surcharge net amount, is added to the
 * pre-round pre-surcharge raw total, and the grand total is rounded once.
 */
function compute_card_surcharge_paise(int $preSurchargeRawPaise, float $surchargePercent): array
{
    $preRound = compute_invoice_round_off_paise($preSurchargeRawPaise);
    if ($surchargePercent <= 0.0 || $preSurchargeRawPaise <= 0) {
        return [
            'preSurchargeNetPaise' => $preRound['netPaise'],
            'surchargePaise' => 0,
            'netPaise' => $preRound['netPaise'],
            'roundOffPaise' => $preRound['roundOffPaise'],
        ];
    }
    $surchargePaise = (int) round(($preRound['netPaise'] * $surchargePercent) / 100.0, 0, PHP_ROUND_HALF_UP);
    $finalRound = compute_invoice_round_off_paise($preSurchargeRawPaise + $surchargePaise);
    return [
        'preSurchargeNetPaise' => $preRound['netPaise'],
        'surchargePaise' => $surchargePaise,
        'netPaise' => $finalRound['netPaise'],
        'roundOffPaise' => $finalRound['roundOffPaise'],
    ];
}

/**
 * FIN-01-A-R1: Authoritative validation & historical protection for bill financial inputs
 * (discounts, configured card surcharges, charges, and loyalty point redemptions).
 */
function validate_and_resolve_pos_financial_inputs(
    array $b,
    array $erpState,
    array $auth,
    bool $isNewBill,
    array $existingRow,
    array $oldMeta,
    int $itemsSumPaise,
    float $customerAvailablePoints,
    bool $customerExists
): array {
    $isAdmin = (($auth['level'] ?? '') === 'Administrator');
    $custCode = strtoupper(trim((string) ($b['customerCode'] ?? 'F1')));
    $paymentModeClean = strtoupper(trim((string) ($b['paymentMode'] ?? 'CASH')));

    $discountAmount = round(parse_supported_decimal($b['discountAmount'] ?? 0, 'Discount amount', 2, 9999999999.99, true), 2);
    $pointsRedeemed = round(parse_supported_decimal($b['pointsRedeemed'] ?? 0, 'Points redeemed', 2, 9999999999.99, true), 2);
    $deliveryCharge = round(parse_supported_decimal($b['deliveryCharge'] ?? 0, 'Delivery charge', 2, 9999999999.99, true), 2);
    $miscAmount = round(parse_supported_decimal($b['miscAmount'] ?? 0, 'Misc amount', 2, 9999999999.99, true), 2);
    $cardSurchargePercent = isset($b['cardSurchargePercent']) && $b['cardSurchargePercent'] !== ''
        ? parse_supported_decimal($b['cardSurchargePercent'], 'Card surcharge percent', 4, 100.0, true)
        : 0.0;
    $cardSurchargeAmountSubmitted = (array_key_exists('cardSurchargeAmount', $b) && $b['cardSurchargeAmount'] !== null && $b['cardSurchargeAmount'] !== '')
        ? round(parse_supported_decimal($b['cardSurchargeAmount'], 'Card surcharge amount', 2, 9999999999.99, true), 2)
        : null;

    $discPaise = to_paise($discountAmount);
    $ptsPaise = to_paise($pointsRedeemed);
    $delivPaise = to_paise($deliveryCharge);
    $miscPaise = to_paise($miscAmount);

    if (($discPaise + $ptsPaise) > $itemsSumPaise) {
        throw new InvalidArgumentException('Discount and loyalty points redeemed cannot exceed cart items gross total.');
    }

    if (($cardSurchargePercent > 0.0 || ($cardSurchargeAmountSubmitted ?? 0.0) > 0.0)) {
        if (!in_array($paymentModeClean, ['CARD', 'SPLIT'], true)) {
            throw new InvalidArgumentException('Card surcharge percent is only permitted on CARD or SPLIT card payments.');
        }
        if ($paymentModeClean === 'SPLIT') {
            $pb = is_array($b['paymentBreakdown'] ?? null) ? $b['paymentBreakdown'] : [];
            $pbCardPaise = to_paise(parse_supported_decimal($pb['cardAmount'] ?? 0, 'SPLIT cardAmount', 2, 9999999999.99, true));
            if ($pbCardPaise <= 0) {
                throw new InvalidArgumentException('Card surcharge on SPLIT payment requires cardAmount greater than zero.');
            }
        }
    }

    $oldDiscPaise = $isNewBill ? 0 : to_paise($existingRow['discount_amount'] ?? 0);
    $oldPtsPaise = $isNewBill ? 0 : to_paise($oldMeta['pointsRedeemed'] ?? 0);
    $oldDelivPaise = $isNewBill ? 0 : to_paise($oldMeta['deliveryCharge'] ?? 0);
    $oldMiscPaise = $isNewBill ? 0 : to_paise($oldMeta['miscAmount'] ?? 0);
    $oldSurchargePct = $isNewBill ? 0.0 : round((float) ($oldMeta['cardSurchargePercent'] ?? 0), 4);
    $oldPaymentMode = $isNewBill ? '' : strtoupper(trim((string) ($existingRow['payment_mode'] ?? 'CASH')));

    $finCfg = is_array($erpState['posFinancialConfig'] ?? null) ? $erpState['posFinancialConfig'] : [];

    // Discount cap check (only for new bills or non-Admin increases beyond historical recorded discount)
    if (
        isset($finCfg['maxDiscountPercent']) &&
        $finCfg['maxDiscountPercent'] !== '' &&
        is_numeric($finCfg['maxDiscountPercent']) &&
        !$isAdmin &&
        ($isNewBill || $discPaise > $oldDiscPaise)
    ) {
        $maxDiscPct = max(0.0, min(100.0, (float) $finCfg['maxDiscountPercent']));
        $maxDiscPaise = (int) round(($itemsSumPaise * $maxDiscPct) / 100.0, 0, PHP_ROUND_HALF_UP) + 1;
        if ($discPaise > $maxDiscPaise) {
            throw new InvalidArgumentException(sprintf(
                'Bill discount ₹%.2f exceeds configured cashier maximum %.2f%%.',
                $discountAmount,
                $maxDiscPct
            ));
        }
    }

    // Delivery / Misc charge bounds (only for new bills or non-Admin increases beyond historical recorded charges)
    if (
        isset($finCfg['maxDeliveryCharge']) &&
        $finCfg['maxDeliveryCharge'] !== '' &&
        is_numeric($finCfg['maxDeliveryCharge']) &&
        !$isAdmin &&
        ($isNewBill || $delivPaise > $oldDelivPaise)
    ) {
        $maxDeliv = max(0.0, (float) $finCfg['maxDeliveryCharge']);
        if ($delivPaise > to_paise($maxDeliv)) {
            throw new InvalidArgumentException(sprintf('Delivery charge ₹%.2f exceeds configured maximum ₹%.2f.', $deliveryCharge, $maxDeliv));
        }
    }
    if (
        isset($finCfg['maxMiscAmount']) &&
        $finCfg['maxMiscAmount'] !== '' &&
        is_numeric($finCfg['maxMiscAmount']) &&
        !$isAdmin &&
        ($isNewBill || $miscPaise > $oldMiscPaise)
    ) {
        $maxMisc = max(0.0, (float) $finCfg['maxMiscAmount']);
        if ($miscPaise > to_paise($maxMisc)) {
            throw new InvalidArgumentException(sprintf('Misc charge ₹%.2f exceeds configured maximum ₹%.2f.', $miscAmount, $maxMisc));
        }
    }

    // Configured Card Surcharge Authority (preserves historical invoice surcharge % if unchanged)
    $surchargeChangedOrNewCard = $isNewBill
        || abs($cardSurchargePercent - $oldSurchargePct) > 0.0001
        || ($paymentModeClean === 'CARD' && $oldPaymentMode !== 'CARD');
    if ($surchargeChangedOrNewCard) {
        if (
            !empty($finCfg['lockCardSurcharge']) &&
            isset($finCfg['cardSurchargePercent']) &&
            $finCfg['cardSurchargePercent'] !== '' &&
            is_numeric($finCfg['cardSurchargePercent']) &&
            !$isAdmin &&
            $paymentModeClean === 'CARD'
        ) {
            $expectedPct = round(max(0.0, (float) $finCfg['cardSurchargePercent']), 4);
            if (abs($cardSurchargePercent - $expectedPct) > 0.0001) {
                throw new InvalidArgumentException(sprintf(
                    'Card surcharge %.2f%% does not match configured terminal surcharge %.2f%%.',
                    $cardSurchargePercent,
                    $expectedPct
                ));
            }
        }
        if (
            isset($finCfg['maxCardSurchargePercent']) &&
            $finCfg['maxCardSurchargePercent'] !== '' &&
            is_numeric($finCfg['maxCardSurchargePercent']) &&
            !$isAdmin
        ) {
            $maxSurPct = max(0.0, min(100.0, (float) $finCfg['maxCardSurchargePercent']));
            if ($cardSurchargePercent > $maxSurPct + 0.0001) {
                throw new InvalidArgumentException(sprintf(
                    'Card surcharge %.2f%% exceeds configured maximum %.2f%%.',
                    $cardSurchargePercent,
                    $maxSurPct
                ));
            }
        }
    }

    // Loyalty Points Authority (preserves historical invoice points if unchanged or decreased)
    $pointValue = isset($finCfg['loyaltyPointValue']) && is_numeric($finCfg['loyaltyPointValue']) && (float) $finCfg['loyaltyPointValue'] > 0
        ? (float) $finCfg['loyaltyPointValue']
        : 1.0;
    $newPointsNeeded = $pointsRedeemed > 0 ? round($pointsRedeemed / $pointValue, 2) : 0.0;
    $oldPtsVal = from_paise($oldPtsPaise);
    $oldPointsNeeded = $oldPtsVal > 0 ? round($oldPtsVal / $pointValue, 2) : 0.0;
    $additionalPointsNeeded = round($newPointsNeeded - $oldPointsNeeded, 2);

    if ($pointsRedeemed > 0 && ($isNewBill || $ptsPaise > $oldPtsPaise)) {
        if ($custCode === '' || $custCode === 'F1') {
            throw new InvalidArgumentException('Walk-In customer (F1) cannot redeem loyalty points.');
        }
        if (!$customerExists) {
            throw new InvalidArgumentException(sprintf("Customer '%s' not found for loyalty point redemption.", $custCode));
        }
        if (array_key_exists('loyaltyEnabled', $finCfg) && $finCfg['loyaltyEnabled'] === false) {
            throw new InvalidArgumentException('Loyalty point redemption is currently disabled by Admin settings.');
        }
        $availPtsCent = (int) round(max(0.0, $customerAvailablePoints) * 100.0);
        $reqPtsCent = (int) round(max(0.0, $additionalPointsNeeded) * 100.0);
        if ($reqPtsCent > $availPtsCent) {
            throw new InvalidArgumentException(sprintf(
                'Loyalty points redeemed (%.2f pts) exceed customer available balance (%.2f pts).',
                $additionalPointsNeeded,
                $customerAvailablePoints
            ));
        }
    }

    return [
        'discountAmount' => $discountAmount,
        'pointsRedeemed' => $pointsRedeemed,
        'deliveryCharge' => $deliveryCharge,
        'miscAmount' => $miscAmount,
        'cardSurchargePercent' => $cardSurchargePercent,
        'cardSurchargeAmountSubmitted' => $cardSurchargeAmountSubmitted,
        'pointsDeltaUsed' => $isNewBill ? $newPointsNeeded : $additionalPointsNeeded,
    ];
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
    $defaultVendorId = trim((string) ($p['defaultVendorId'] ?? ''));
    $defaultVendorName = trim((string) ($p['defaultVendorName'] ?? ''));
    $packContentQty = isset($p['packContentQty']) && is_numeric($p['packContentQty']) && (float) $p['packContentQty'] > 0
        ? (float) $p['packContentQty']
        : null;
    $packContentUnit = trim((string) ($p['packContentUnit'] ?? ''));
    $packContentUnitId = trim((string) ($p['packContentUnitId'] ?? ''));
    $uomConfigStatus = trim((string) ($p['uomConfigStatus'] ?? ''));
    $uomConfigNote = trim((string) ($p['uomConfigNote'] ?? ''));

    $cleanShopRates = [];
    foreach ($shopRates as $sid => $subMap) {
        if (!is_array($subMap) || empty($subMap)) {
            continue;
        }
        $cleanShopRates[(string) $sid] = $subMap;
    }

    if (
        !empty($variants)
        || $hsnCode !== ''
        || $baseUnitId !== ''
        || !empty($cleanShopRates)
        || $defaultVendorId !== ''
        || $defaultVendorName !== ''
        || $packContentQty !== null
        || $packContentUnit !== ''
        || $packContentUnitId !== ''
        || $uomConfigStatus !== ''
        || $uomConfigNote !== ''
    ) {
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
        if ($defaultVendorId !== '') {
            $payload['defaultVendorId'] = $defaultVendorId;
        }
        if ($defaultVendorName !== '') {
            $payload['defaultVendorName'] = $defaultVendorName;
        }
        if ($packContentQty !== null) {
            $payload['packContentQty'] = $packContentQty;
        }
        if ($packContentUnit !== '') {
            $payload['packContentUnit'] = $packContentUnit;
        }
        if ($packContentUnitId !== '') {
            $payload['packContentUnitId'] = $packContentUnitId;
        }
        if ($uomConfigStatus !== '') {
            $payload['uomConfigStatus'] = $uomConfigStatus;
        }
        if ($uomConfigNote !== '') {
            $payload['uomConfigNote'] = $uomConfigNote;
        }
        return json_encode($payload, JSON_UNESCAPED_UNICODE);
    }
    return json_encode($extraRates, JSON_UNESCAPED_UNICODE);
}

function decode_product_meta_payload(?string $raw): array
{
    $empty = [
        'extraRates' => [],
        'variants' => [],
        'hsnCode' => '',
        'baseUnitId' => '',
        'shopRates' => [],
        'defaultVendorId' => '',
        'defaultVendorName' => '',
        'packContentQty' => null,
        'packContentUnit' => '',
        'packContentUnitId' => '',
        'uomConfigStatus' => '',
        'uomConfigNote' => '',
    ];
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
        || array_key_exists('defaultVendorId', $decoded)
        || array_key_exists('defaultVendorName', $decoded)
        || array_key_exists('packContentUnit', $decoded)
        || array_key_exists('packContentQty', $decoded)
        || array_key_exists('uomConfigStatus', $decoded)
    ) {
        return [
            'extraRates' => is_array($decoded['extraRates'] ?? null) ? $decoded['extraRates'] : [],
            'variants' => is_array($decoded['variants'] ?? null) ? $decoded['variants'] : [],
            'hsnCode' => (string) ($decoded['hsnCode'] ?? ''),
            'baseUnitId' => (string) ($decoded['baseUnitId'] ?? ''),
            'shopRates' => is_array($decoded['shopRates'] ?? null) ? $decoded['shopRates'] : [],
            'defaultVendorId' => (string) ($decoded['defaultVendorId'] ?? ''),
            'defaultVendorName' => (string) ($decoded['defaultVendorName'] ?? ''),
            'packContentQty' => isset($decoded['packContentQty']) && is_numeric($decoded['packContentQty']) ? (float) $decoded['packContentQty'] : null,
            'packContentUnit' => (string) ($decoded['packContentUnit'] ?? ''),
            'packContentUnitId' => (string) ($decoded['packContentUnitId'] ?? ''),
            'uomConfigStatus' => (string) ($decoded['uomConfigStatus'] ?? ''),
            'uomConfigNote' => (string) ($decoded['uomConfigNote'] ?? ''),
        ];
    }
    return ['extraRates' => $decoded, 'variants' => [], 'hsnCode' => '', 'baseUnitId' => '', 'shopRates' => [], 'defaultVendorId' => '', 'defaultVendorName' => '', 'packContentQty' => null, 'packContentUnit' => '', 'packContentUnitId' => '', 'uomConfigStatus' => '', 'uomConfigNote' => ''];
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

/**
/**
 * P0-TAX-01 / TAX-CLASS-01: Validates and resolves explicit persisted tax classifications
 * (never infers classification from display names, and forbids implicit predefined tax fallbacks).
 */
function normalize_explicit_tax_classification_php(?string $explicitClass, float $totalPct): ?string
{
    $cleanExplicit = strtoupper(trim((string) $explicitClass));
    if ($totalPct > 0.0001) {
        if ($cleanExplicit !== '' && $cleanExplicit !== 'TAXABLE') {
            return null;
        }
        return 'TAXABLE';
    }
    if (in_array($cleanExplicit, ['EXEMPT', 'NIL_RATED', 'ZERO_RATED', 'NON_GST'], true)) {
        return $cleanExplicit;
    }
    return null;
}

function normalize_stored_tax_classification_php(?string $explicitClass, float $totalPct): ?string
{
    $cleanExplicit = strtoupper(trim((string) $explicitClass));
    if ($cleanExplicit === 'REQUIRES_REVIEW') {
        $cleanExplicit = 'UNCLASSIFIED';
    }
    if ($totalPct > 0.0001) {
        if ($cleanExplicit !== '' && $cleanExplicit !== 'TAXABLE' && $cleanExplicit !== 'UNCLASSIFIED') {
            return null;
        }
        return 'TAXABLE';
    }
    if (in_array($cleanExplicit, ['EXEMPT', 'NIL_RATED', 'ZERO_RATED', 'NON_GST', 'UNCLASSIFIED'], true)) {
        return $cleanExplicit;
    }
    if ($cleanExplicit === '') {
        return 'UNCLASSIFIED';
    }
    return null;
}

function resolve_tax_classification_php(?string $explicitClass, float $totalPct, bool $isGstBill): ?string
{
    if (!$isGstBill) {
        return 'NON_GST';
    }
    return normalize_explicit_tax_classification_php($explicitClass, $totalPct);
}

function resolve_pos_tax_slab_php(?string $taxSlabId, array $taxSlabsById, bool $isGstBill): array
{
    if (!$isGstBill) {
        return [
            'valid' => true,
            'slabId' => trim((string) $taxSlabId),
            'cgst' => 0.0,
            'sgst' => 0.0,
            'cess' => 0.0,
            'totalPct' => 0.0,
            'taxClassification' => 'NON_GST',
        ];
    }
    $clean = trim((string) $taxSlabId);
    if ($clean === '') {
        return [
            'valid' => false,
            'error' => 'Missing GST tax slab configuration on invoice item. Assign a valid tax slab in Masters or switch to Non-GST billing.',
        ];
    }
    if (empty($taxSlabsById)) {
        return [
            'valid' => false,
            'error' => "GST tax slab catalog is empty; configured slab '{$clean}' cannot be verified.",
        ];
    }
    $upper = strtoupper($clean);
    if (!isset($taxSlabsById[$upper])) {
        return ['valid' => false, 'error' => "Unknown or deleted GST tax slab '{$clean}' cannot be billed on a GST invoice."];
    }
    $s = $taxSlabsById[$upper];
    $cgst = round(max(0.0, (float) ($s['cgst'] ?? 0)), 4);
    $sgst = round(max(0.0, (float) ($s['sgst'] ?? 0)), 4);
    $cess = round(max(0.0, (float) ($s['cess'] ?? 0)), 4);
    $totalPct = round($cgst + $sgst + $cess, 4);
    $cls = normalize_explicit_tax_classification_php(isset($s['taxClassification']) ? (string) $s['taxClassification'] : null, $totalPct);
    if ($cls === null) {
        return [
            'valid' => false,
            'error' => "GST tax slab '{$clean}' does not have a valid explicit taxClassification persisted.",
        ];
    }
    return [
        'valid' => true,
        'slabId' => (string) ($s['id'] ?? $clean),
        'name' => (string) ($s['name'] ?? ''),
        'cgst' => $cgst,
        'sgst' => $sgst,
        'cess' => $cess,
        'totalPct' => $totalPct,
        'taxClassification' => $cls,
    ];
}

function compute_bill_summary_tax_classification_php(array $items, bool $isGstBill): string
{
    if (!$isGstBill) {
        return 'NON_GST';
    }
    if (empty($items)) {
        return 'UNRESOLVED';
    }
    $seen = [];
    foreach ($items as $it) {
        if (!is_array($it)) {
            return 'UNRESOLVED';
        }
        $cls = strtoupper(trim((string) ($it['taxClassification'] ?? '')));
        if ($cls === '' || $cls === 'UNCLASSIFIED' || $cls === 'UNRESOLVED') {
            return 'UNRESOLVED';
        }
        $seen[$cls] = true;
    }
    $keys = array_keys($seen);
    if (count($keys) > 1) {
        return 'MIXED';
    }
    return $keys[0];
}

function compute_inclusive_line_tax_php(float $lineTotal, array $slabInfo): array
{
    $totalPct = (float) ($slabInfo['totalPct'] ?? 0.0);
    $rawCls = strtoupper(trim((string) ($slabInfo['taxClassification'] ?? '')));
    $cls = $rawCls !== '' ? $rawCls : ($totalPct > 0.0001 ? 'TAXABLE' : '');
    if ($lineTotal <= 0.0 || $totalPct <= 0.0) {
        return [
            'taxable' => round(max(0.0, $lineTotal), 2),
            'cgstAmount' => 0.0,
            'sgstAmount' => 0.0,
            'cessAmount' => 0.0,
            'totalTax' => 0.0,
            'taxClassification' => $cls,
        ];
    }
    $taxable = $lineTotal / (1.0 + $totalPct / 100.0);
    $cgstAmt = round($taxable * ((float) ($slabInfo['cgst'] ?? 0.0) / 100.0), 2);
    $sgstAmt = round($taxable * ((float) ($slabInfo['sgst'] ?? 0.0) / 100.0), 2);
    $cessAmt = round($taxable * ((float) ($slabInfo['cess'] ?? 0.0) / 100.0), 2);
    return [
        'taxable' => round($lineTotal - ($cgstAmt + $sgstAmt + $cessAmt), 2),
        'cgstAmount' => $cgstAmt,
        'sgstAmount' => $sgstAmt,
        'cessAmount' => $cessAmt,
        'totalTax' => round($cgstAmt + $sgstAmt + $cessAmt, 2),
        'taxClassification' => $cls,
    ];
}

function apportion_bill_discount_and_tax_php(array $items, float $discountAmount, float $pointsRedeemed, bool $isGstBill): array
{
    if (!$isGstBill) {
        $billTax = 0.0;
        $billCess = 0.0;
        foreach ($items as &$it) {
            $it['taxPercent'] = 0.0;
            $it['cgstRate'] = 0.0;
            $it['sgstRate'] = 0.0;
            $it['cessRate'] = 0.0;
            $it['taxRate'] = 0.0;
            $it['cgstAmount'] = 0.0;
            $it['sgstAmount'] = 0.0;
            $it['cessPercent'] = 0.0;
            $it['cessAmount'] = 0.0;
            $it['taxClassification'] = 'NON_GST';
        }
        unset($it);
        return ['items' => $items, 'taxAmount' => $billTax, 'cessAmount' => $billCess];
    }

    $grossSum = 0.0;
    foreach ($items as $it) {
        $grossSum += max(0.0, (float) ($it['total'] ?? 0.0));
    }
    $totalDiscount = min($grossSum, max(0.0, round($discountAmount + $pointsRedeemed, 2)));
    $discountRatio = $grossSum > 0.0001 ? max(0.0, ($grossSum - $totalDiscount) / $grossSum) : 1.0;

    $billTax = 0.0;
    $billCess = 0.0;
    foreach ($items as &$it) {
        $hasTaxMeta =
            isset($it['cgstRate']) ||
            isset($it['sgstRate']) ||
            isset($it['cessRate']) ||
            isset($it['taxRate']) ||
            isset($it['taxPercent']) ||
            isset($it['cgstAmount']) ||
            isset($it['sgstAmount']) ||
            isset($it['cessAmount']) ||
            trim((string) ($it['taxClassification'] ?? '')) !== '';
        if (!$hasTaxMeta) {
            // Preserve unattributed legacy items without manufacturing EXEMPT or zero tax components
            continue;
        }
        $lineGross = max(0.0, (float) ($it['total'] ?? 0.0));
        $netLine = round($lineGross * $discountRatio, 2);
        $cgstRate = (float) ($it['cgstRate'] ?? (((float) ($it['taxPercent'] ?? 0.0)) / 2.0));
        $sgstRate = (float) ($it['sgstRate'] ?? (((float) ($it['taxPercent'] ?? 0.0)) / 2.0));
        $cessRate = (float) ($it['cessRate'] ?? ($it['cessPercent'] ?? 0.0));
        $totalPct = $cgstRate + $sgstRate + $cessRate;

        if ($totalDiscount > 0.005 || isset($it['cgstRate'])) {
            $comp = compute_inclusive_line_tax_php($netLine, [
                'cgst' => $cgstRate,
                'sgst' => $sgstRate,
                'cess' => $cessRate,
                'totalPct' => $totalPct,
                'taxClassification' => $it['taxClassification'] ?? null,
            ]);
            $it['cgstAmount'] = $comp['cgstAmount'];
            $it['sgstAmount'] = $comp['sgstAmount'];
            $it['cessAmount'] = $comp['cessAmount'];
        }
        $billTax += (float) ($it['cgstAmount'] ?? 0.0) + (float) ($it['sgstAmount'] ?? 0.0) + (float) ($it['cessAmount'] ?? 0.0);
        $billCess += (float) ($it['cessAmount'] ?? 0.0);
    }
    unset($it);

    return [
        'items' => $items,
        'taxAmount' => round($billTax, 2),
        'cessAmount' => round($billCess, 2),
    ];
}

/**
 * P0-APP-01: Canonical invoice snapshot & prepend-safe server-authoritative revision reconciliation.
 */
function canonicalize_pos_bill_snapshot(array $header, array $items, array $meta): array
{
    $pb = is_array($meta['paymentBreakdown'] ?? null) ? $meta['paymentBreakdown'] : null;
    $normItems = [];
    foreach ($items as $it) {
        if (!is_array($it)) continue;
        $rawId = trim((string) ($it['productId'] ?? ''));
        $masterId = trim((string) ($it['baseProductId'] ?? ''));
        if ($masterId === '' && str_contains($rawId, '__')) {
            $masterId = explode('__', $rawId, 2)[0];
        } elseif ($masterId === '') {
            $masterId = $rawId;
        }
        $qty = round((float) ($it['qty'] ?? 0), 4);
        $rate = round((float) ($it['rate'] ?? 0), 6);
        $tot = isset($it['total']) ? round((float) $it['total'], 2) : round($qty * $rate, 2);
        $normItems[] = [
            'masterId' => $masterId,
            'productId' => $rawId,
            'code' => trim((string) ($it['code'] ?? '')),
            'name' => trim((string) ($it['name'] ?? '')),
            'variantId' => trim((string) ($it['variantId'] ?? '')),
            'unit' => trim((string) ($it['unit'] ?? '')),
            'qtyMilli' => to_milli($qty),
            'rate' => number_format($rate, 6, '.', ''),
            'total' => number_format($tot, 2, '.', ''),
            'taxSlabId' => trim((string) ($it['taxSlabId'] ?? '')),
            'taxClassification' => strtoupper(trim((string) ($it['taxClassification'] ?? ''))),
            'cgstRate' => isset($it['cgstRate']) ? number_format(round((float) $it['cgstRate'], 4), 4, '.', '') : '',
            'sgstRate' => isset($it['sgstRate']) ? number_format(round((float) $it['sgstRate'], 4), 4, '.', '') : '',
            'cessRate' => isset($it['cessRate']) ? number_format(round((float) $it['cessRate'], 4), 4, '.', '') : '',
        ];
    }
    return [
        'customerCode' => strtoupper(trim((string) ($header['customerCode'] ?? 'F1'))),
        'customerName' => trim((string) ($header['customerName'] ?? 'CASH')),
        'customerPhone' => trim((string) ($header['customerPhone'] ?? '')),
        'saleType' => in_array(($header['saleType'] ?? 'Retail'), ['Retail', 'Wholesale'], true) ? $header['saleType'] : 'Retail',
        'status' => trim((string) ($header['status'] ?? 'Completed')),
        'grossAmount' => number_format(round((float) ($header['grossAmount'] ?? 0), 2), 2, '.', ''),
        'discountAmount' => number_format(round((float) ($header['discountAmount'] ?? 0), 2), 2, '.', ''),
        'deliveryCharge' => number_format(round((float) ($meta['deliveryCharge'] ?? 0), 2), 2, '.', ''),
        'miscAmount' => number_format(round((float) ($meta['miscAmount'] ?? 0), 2), 2, '.', ''),
        'pointsRedeemed' => number_format(round((float) ($meta['pointsRedeemed'] ?? 0), 2), 2, '.', ''),
        'isGstBill' => array_key_exists('isGstBill', $meta) ? (bool) $meta['isGstBill'] : true,
        'roundOff' => number_format(round((float) ($meta['roundOff'] ?? 0), 2), 2, '.', ''),
        'netAmount' => number_format(round((float) ($header['netAmount'] ?? 0), 2), 2, '.', ''),
        'paidAmount' => number_format(round((float) ($header['paidAmount'] ?? 0), 2), 2, '.', ''),
        'pendingAmount' => number_format(round((float) ($header['pendingAmount'] ?? 0), 2), 2, '.', ''),
        'paymentMode' => strtoupper(trim((string) ($header['paymentMode'] ?? 'CASH'))),
        'upiSlot' => trim((string) ($meta['upiSlot'] ?? '')),
        'upiLabel' => trim((string) ($meta['upiLabel'] ?? '')),
        'notes' => trim((string) ($meta['notes'] ?? '')),
        'paymentBreakdown' => $pb !== null ? [
            'cashAmount' => number_format(round((float) ($pb['cashAmount'] ?? 0), 2), 2, '.', ''),
            'upiAmount' => number_format(round((float) ($pb['upiAmount'] ?? 0), 2), 2, '.', ''),
            'cardAmount' => number_format(round((float) ($pb['cardAmount'] ?? 0), 2), 2, '.', ''),
            'creditAmount' => number_format(round((float) ($pb['creditAmount'] ?? 0), 2), 2, '.', ''),
            'upiSlot' => trim((string) ($pb['upiSlot'] ?? '')),
        ] : null,
        'items' => $normItems,
    ];
}

function bill_edit_entry_fingerprint(array $entry): string
{
    $payload = [
        'editedAt' => trim((string) ($entry['editedAt'] ?? '')),
        'previousNet' => number_format(round((float) ($entry['previousNet'] ?? 0), 2), 2, '.', ''),
        'newNet' => number_format(round((float) ($entry['newNet'] ?? 0), 2), 2, '.', ''),
        'previousPayment' => strtoupper(trim((string) ($entry['previousPayment'] ?? ''))),
        'newPayment' => strtoupper(trim((string) ($entry['newPayment'] ?? ''))),
        'summary' => trim((string) ($entry['summary'] ?? '')),
    ];
    return hash('sha256', (string) json_encode($payload, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES));
}

function build_server_bill_edit_summary(array $oldCanon, array $newCanon): string
{
    $parts = [];
    $oldMap = [];
    foreach ($oldCanon['items'] as $it) {
        $key = $it['productId'] . '::' . $it['variantId'] . '::' . strtolower($it['unit']);
        $oldMap[$key] = $it;
    }
    $newMap = [];
    foreach ($newCanon['items'] as $it) {
        $key = $it['productId'] . '::' . $it['variantId'] . '::' . strtolower($it['unit']);
        $newMap[$key] = $it;
    }
    foreach ($newMap as $k => $nit) {
        if (!isset($oldMap[$k])) {
            $parts[] = sprintf('+ %s (%.3g %s @ ₹%s)', $nit['name'] ?: $nit['code'], $nit['qtyMilli'] / 1000.0, $nit['unit'], rtrim(rtrim($nit['rate'], '0'), '.'));
        } else {
            $oit = $oldMap[$k];
            if ($oit['qtyMilli'] !== $nit['qtyMilli']) {
                $parts[] = sprintf('%s qty %.3g → %.3g %s', $nit['name'] ?: $nit['code'], $oit['qtyMilli'] / 1000.0, $nit['qtyMilli'] / 1000.0, $nit['unit']);
            }
            if ($oit['rate'] !== $nit['rate']) {
                $parts[] = sprintf('%s rate ₹%s → ₹%s', $nit['name'] ?: $nit['code'], rtrim(rtrim($oit['rate'], '0'), '.'), rtrim(rtrim($nit['rate'], '0'), '.'));
            }
        }
    }
    foreach ($oldMap as $k => $oit) {
        if (!isset($newMap[$k])) {
            $parts[] = sprintf('- %s (removed)', $oit['name'] ?: $oit['code']);
        }
    }
    if ($oldCanon['customerCode'] !== $newCanon['customerCode'] || $oldCanon['customerName'] !== $newCanon['customerName']) {
        $parts[] = sprintf('Customer %s → %s', $oldCanon['customerName'], $newCanon['customerName']);
    }
    if ($oldCanon['paymentMode'] !== $newCanon['paymentMode'] || $oldCanon['upiSlot'] !== $newCanon['upiSlot']) {
        $parts[] = sprintf('Payment %s → %s', $oldCanon['paymentMode'], $newCanon['paymentMode']);
    } elseif ($oldCanon['paymentBreakdown'] !== $newCanon['paymentBreakdown']) {
        $parts[] = 'Split tender updated';
    }
    if ($oldCanon['discountAmount'] !== $newCanon['discountAmount']) {
        $parts[] = sprintf('Discount ₹%s → ₹%s', $oldCanon['discountAmount'], $newCanon['discountAmount']);
    }
    if ($oldCanon['netAmount'] !== $newCanon['netAmount']) {
        $parts[] = sprintf('Net ₹%s → ₹%s', $oldCanon['netAmount'], $newCanon['netAmount']);
    }
    return !empty($parts) ? implode('; ', array_slice($parts, 0, 5)) : 'Bill details updated';
}

function reconcile_pos_bill_edit_revision(
    array $oldMeta,
    array $oldCanon,
    array $newCanon,
    array $incomingBill,
    string $actor,
    string $nowIso
): array {
    $oldEditCount = max(0, (int) ($oldMeta['editCount'] ?? 0));
    $oldHistory = is_array($oldMeta['editHistory'] ?? null) ? $oldMeta['editHistory'] : [];
    $incomingHistory = (!empty($incomingBill['isEdited']) && is_array($incomingBill['editHistory'] ?? null))
        ? $incomingBill['editHistory']
        : [];

    $knownHashes = [];
    foreach ($oldHistory as $oe) {
        if (!is_array($oe)) continue;
        $knownHashes[bill_edit_entry_fingerprint($oe)] = true;
        if (!empty($oe['clientHash']) && is_string($oe['clientHash'])) {
            $knownHashes[$oe['clientHash']] = true;
        }
    }

    $unseenClientEntries = [];
    $seenInIncoming = [];
    foreach ($incomingHistory as $ie) {
        if (!is_array($ie)) continue;
        $rawFp = !empty($ie['clientHash']) && is_string($ie['clientHash'])
            ? $ie['clientHash']
            : bill_edit_entry_fingerprint($ie);
        if (isset($knownHashes[$rawFp]) || isset($seenInIncoming[$rawFp])) {
            continue;
        }
        $seenInIncoming[$rawFp] = true;
        $unseenClientEntries[] = ['entry' => $ie, 'rawFp' => $rawFp];
    }

    $contentChanged = ($oldCanon !== $newCanon);
    if (!$contentChanged) {
        return [
            'isUnchangedRetry' => true,
            'isEdited' => !empty($oldMeta['isEdited']),
            'editCount' => $oldEditCount,
            'editHistory' => $oldHistory,
            'lastEditedAt' => $oldMeta['lastEditedAt'] ?? null,
            'lastEditedBy' => $oldMeta['lastEditedBy'] ?? null,
        ];
    }

    $serverSummary = build_server_bill_edit_summary($oldCanon, $newCanon);
    if (!empty($unseenClientEntries)) {
        // Order unseen entries newest-first (whether client prepended [v2, v1] or appended [v1, v2])
        if (count($unseenClientEntries) > 1) {
            usort($unseenClientEntries, static fn(array $a, array $b): int => strcmp(
                (string) ($b['entry']['editedAt'] ?? ''),
                (string) ($a['entry']['editedAt'] ?? '')
            ));
        }
        $nextEditCount = $oldEditCount + count($unseenClientEntries);
        $revCursor = $nextEditCount;
        $normalizedNew = [];
        foreach ($unseenClientEntries as $item) {
            $ce = $item['entry'];
            $clientSum = trim((string) ($ce['summary'] ?? ''));
            $finalSum = ($clientSum === '' || $clientSum === 'Bill details updated') && $serverSummary !== ''
                ? $serverSummary
                : ($clientSum !== '' ? $clientSum : $serverSummary);
            $normalizedNew[] = [
                'revision' => $revCursor--,
                'editedAt' => trim((string) ($ce['editedAt'] ?? '')) ?: $nowIso,
                'editedBy' => $actor,
                'previousNet' => round((float) ($ce['previousNet'] ?? $oldCanon['netAmount']), 2),
                'newNet' => round((float) ($ce['newNet'] ?? $newCanon['netAmount']), 2),
                'previousPayment' => (string) ($ce['previousPayment'] ?? $oldCanon['paymentMode']),
                'newPayment' => (string) ($ce['newPayment'] ?? $newCanon['paymentMode']),
                'summary' => $finalSum,
                'clientHash' => $item['rawFp'],
            ];
        }
        $mergedHistory = array_merge($normalizedNew, $oldHistory);
    } else {
        $nextEditCount = $oldEditCount + 1;
        $synth = [
            'revision' => $nextEditCount,
            'editedAt' => $nowIso,
            'editedBy' => $actor,
            'previousNet' => (float) $oldCanon['netAmount'],
            'newNet' => (float) $newCanon['netAmount'],
            'previousPayment' => (string) $oldCanon['paymentMode'],
            'newPayment' => (string) $newCanon['paymentMode'],
            'summary' => $serverSummary,
        ];
        $mergedHistory = array_merge([$synth], $oldHistory);
    }

    return [
        'isUnchangedRetry' => false,
        'isEdited' => true,
        'editCount' => $nextEditCount,
        'editHistory' => $mergedHistory,
        'lastEditedAt' => $nowIso,
        'lastEditedBy' => $actor,
    ];
}

/**
 * Authoritative server calculation for supplier stock receiving (CR-01).
 * Distinguishes costPerSelectedUnit vs normalized base-unit purchase cost and rejects overpayment / precision corruption.
 */
function compute_purchase_receiving_totals(array $params): array
{
    $baseUnit = trim((string) ($params['baseUnit'] ?? 'Nos')) ?: 'Nos';
    $baseUnitId = isset($params['baseUnitId']) && $params['baseUnitId'] !== '' ? (string) $params['baseUnitId'] : null;
    $baseUnits = is_array($params['baseUnits'] ?? null) ? $params['baseUnits'] : [];
    $boxSize = max(1.0, (float) ($params['boxSize'] ?? 1.0));
    $packCountRaw = $params['packCount'] ?? ($params['qty'] ?? 0);
    $packCountMilli = parse_supported_stock_milli($packCountRaw, 'Purchase quantity', false);
    $packCount = from_milli($packCountMilli);

    $selectedUnit = trim((string) ($params['selectedUnit'] ?? ''));
    $packType = trim((string) ($params['packType'] ?? ''));
    if ($selectedUnit === '') {
        $selectedUnit = ($packType === 'Box' || $packType === 'Bag') ? $packType : $baseUnit;
    }

    $variants = is_array($params['variants'] ?? null) ? $params['variants'] : [];
    $variantId = trim((string) ($params['variantId'] ?? ''));
    $ratioNum = 1.0;
    $ratioDen = 1.0;
    $matchedVariant = false;
    if ($variantId !== '') {
        foreach ($variants as $v) {
            if (is_array($v) && (string) ($v['id'] ?? '') === $variantId) {
                $vFactor = (float) ($v['factorToBase'] ?? 1.0);
                if ($vFactor <= 0) {
                    throw new InvalidArgumentException('Selected variant conversion factor must be positive.');
                }
                $ratioNum = $vFactor;
                $ratioDen = 1.0;
                $selectedUnit = trim((string) ($v['unit'] ?? $selectedUnit)) ?: $selectedUnit;
                $matchedVariant = true;
                break;
            }
        }
    }
    if (!$matchedVariant) {
        $packContentUnit = isset($params['packContentUnit']) && trim((string) $params['packContentUnit']) !== ''
            ? trim((string) $params['packContentUnit'])
            : null;
        $ratio = get_unit_factor_ratio_php($selectedUnit, $baseUnit, $boxSize, $baseUnits, $baseUnitId, $packContentUnit);
        $ratioNum = (float) $ratio['num'];
        $ratioDen = max(1.0, (float) $ratio['den']);
        if ($ratioNum === 1.0 && $ratioDen === 1.0 && isset($params['unitsPerPack']) && is_numeric($params['unitsPerPack'])) {
            $upp = (float) $params['unitsPerPack'];
            if (
                $upp > 0
                && ($packType === 'Box' || $packType === 'Bag' || strtolower($selectedUnit) === 'box' || strtolower($selectedUnit) === 'bag')
                && abs($upp - $boxSize) < 0.0001
            ) {
                $ratioNum = $upp;
                $ratioDen = 1.0;
            }
        }
    }

    $unitsPerPack = round($ratioNum / $ratioDen, 6);
    if ($unitsPerPack <= 0) {
        throw new InvalidArgumentException('Unit conversion factor must be greater than 0.');
    }

    $rawAdded = ($packCountMilli * $ratioNum) / $ratioDen;
    $addedBaseMilli = (int) round($rawAdded);
    if (abs($rawAdded - (float) $addedBaseMilli) > 0.0001) {
        throw new InvalidArgumentException('Normalized base stock quantity exceeds supported 3-decimal precision.');
    }
    if ($addedBaseMilli <= 0 || $addedBaseMilli > MAX_SCHEMA_STOCK_MILLI) {
        throw new InvalidArgumentException('Normalized stock quantity must be between 0.001 and 999,999,999.999.');
    }

    $baseInfo = resolve_uom_semantic_php($baseUnit, $baseUnits, $baseUnitId, $baseUnit);
    if (($baseInfo['semanticType'] ?? 'count') === 'count' && ($addedBaseMilli % 1000) !== 0) {
        throw new InvalidArgumentException(sprintf('Fractional count stock (%.3f %s) is not allowed for discrete inventory.', from_milli($addedBaseMilli), $baseUnit));
    }

    $totalUnitsAdded = from_milli($addedBaseMilli);

    $hasSelectedUnitCost = array_key_exists('costPerSelectedUnit', $params) && $params['costPerSelectedUnit'] !== null && $params['costPerSelectedUnit'] !== '';
    if ($hasSelectedUnitCost) {
        $selectedUnitCost = round(parse_supported_decimal($params['costPerSelectedUnit'], 'Purchase price per unit', 6, 9999999999.99, true), 6);
        $subtotalPaise = to_paise(round($packCount * $selectedUnitCost, 2));
        $normalizedBaseCost = $totalUnitsAdded > 0 ? round(($packCount * $selectedUnitCost) / $totalUnitsAdded, 6) : 0.0;
    } else {
        $legacyBaseCost = round(parse_supported_decimal($params['costPerUnit'] ?? 0, 'Cost per base unit', 6, 9999999999.99, true), 6);
        $normalizedBaseCost = $legacyBaseCost;
        $selectedUnitCost = round($legacyBaseCost * $unitsPerPack, 6);
        $subtotalPaise = to_paise(round($totalUnitsAdded * $legacyBaseCost, 2));
    }

    $taxPaise = to_paise(round(parse_supported_decimal($params['taxAmount'] ?? 0, 'Purchase tax', 2, 9999999999.99, true), 2));
    $chargesPaise = to_paise(round(parse_supported_decimal($params['otherCharges'] ?? 0, 'Other charges', 2, 9999999999.99, true), 2));
    $totalPaise = $subtotalPaise + $taxPaise + $chargesPaise;
    if ($totalPaise > to_paise(9999999999.99)) {
        throw new InvalidArgumentException('Total purchase amount exceeds maximum supported value.');
    }

    $paidPaise = to_paise(round(parse_supported_decimal($params['paidAmount'] ?? 0, 'Paid amount', 2, 9999999999.99, true), 2));
    if ($paidPaise > $totalPaise) {
        throw new InvalidArgumentException(sprintf('Paid amount ₹%.2f cannot exceed total purchase ₹%.2f.', from_paise($paidPaise), from_paise($totalPaise)));
    }
    $duePaise = $totalPaise - $paidPaise;
    $paymentStatus = $duePaise === 0 ? 'PAID' : ($paidPaise > 0 ? 'PARTIAL' : 'CREDIT');

    return [
        'selectedUnit' => $selectedUnit,
        'packCount' => $packCount,
        'unitsPerPack' => $unitsPerPack,
        'addedBaseMilli' => $addedBaseMilli,
        'totalUnitsAdded' => $totalUnitsAdded,
        'selectedUnitCost' => $selectedUnitCost,
        'costPerUnit' => $normalizedBaseCost,
        'subtotalPaise' => $subtotalPaise,
        'subtotalAmount' => from_paise($subtotalPaise),
        'taxPaise' => $taxPaise,
        'taxAmount' => from_paise($taxPaise),
        'chargesPaise' => $chargesPaise,
        'otherCharges' => from_paise($chargesPaise),
        'totalPaise' => $totalPaise,
        'totalAmount' => from_paise($totalPaise),
        'paidPaise' => $paidPaise,
        'paidAmount' => from_paise($paidPaise),
        'duePaise' => $duePaise,
        'dueAmount' => from_paise($duePaise),
        'paymentStatus' => $paymentStatus,
    ];
}

/**
 * Resolves canonical parent/master product ID from an invoice line item.
 */
function resolve_bill_line_master_id_php(array $it): string
{
    $baseId = trim((string) ($it['baseProductId'] ?? ''));
    if ($baseId !== '') {
        return $baseId;
    }
    $rawId = trim((string) ($it['productId'] ?? ''));
    if ($rawId !== '' && str_contains($rawId, '__')) {
        return explode('__', $rawId, 2)[0];
    }
    return $rawId;
}

/**
 * Matches an incoming invoice edit line to at most one persisted historical line
 * using trustworthy persisted identity (product, variant, unit, code, qty, rate),
 * preventing array-position drift or duplicate-line cost/tax cross-contamination.
 *
 * @return array{item: ?array, index: ?int}
 */
function match_historical_bill_item_php(
    array $incomingItem,
    int $incomingIdx,
    array $oldRestoreItems,
    array &$consumedIndices,
    string $sellingUnit,
    float $soldQty,
    float $soldRate
): array {
    $masterProdId = resolve_bill_line_master_id_php($incomingItem);
    $resolveSubId = static function (array $row): string {
        $v = trim((string) ($row['variantId'] ?? ''));
        if ($v !== '') {
            return $v;
        }
        $rawId = trim((string) ($row['productId'] ?? ''));
        if ($rawId !== '' && str_contains($rawId, '__')) {
            return trim(explode('__', $rawId, 2)[1]) ?: '__base__';
        }
        return '__base__';
    };
    $normSubId = $resolveSubId($incomingItem);
    $itemCode = trim((string) ($incomingItem['code'] ?? ''));
    $bestIdx = null;
    $bestScore = -1;

    foreach ($oldRestoreItems as $candIdx => $cand) {
        if (isset($consumedIndices[$candIdx]) || !is_array($cand)) {
            continue;
        }
        if (resolve_bill_line_master_id_php($cand) !== $masterProdId) {
            continue;
        }
        $candSub = $resolveSubId($cand);
        if ($candSub !== $normSubId) {
            continue;
        }
        $candUnit = trim((string) ($cand['unit'] ?? ''));
        if ($candUnit !== '' && $sellingUnit !== '' && strcasecmp($candUnit, $sellingUnit) !== 0) {
            continue;
        }

        $score = ($candUnit !== '' && strcasecmp($candUnit, $sellingUnit) === 0) ? 16 : 8;
        $candCode = trim((string) ($cand['code'] ?? ''));
        if ($candCode !== '' && $itemCode !== '' && strcasecmp($candCode, $itemCode) === 0) {
            $score += 8;
        }
        if (abs((float) ($cand['qty'] ?? 0.0) - $soldQty) <= 0.0001) {
            $score += 4;
        }
        if (abs((float) ($cand['rate'] ?? 0.0) - $soldRate) <= 0.005) {
            $score += 2;
        }
        if ((int) $candIdx === $incomingIdx) {
            $score += 1;
        }
        if ($score > $bestScore) {
            $bestScore = $score;
            $bestIdx = (int) $candIdx;
        }
    }

    if ($bestIdx === null) {
        return ['item' => null, 'index' => null];
    }
    $consumedIndices[$bestIdx] = true;
    return ['item' => $oldRestoreItems[$bestIdx], 'index' => $bestIdx];
}

/**
 * Precomputes invoice-wide 1-to-1 historical line matches across all incoming lines
 * using multi-tier global best-pair reservation so added/prepended duplicate lines never
 * steal exact historical matches regardless of array position.
 *
 * Tier 1: Exact (product, variant, unit, qty, rate) pairs across the entire invoice.
 * Tier 2: Exact (product, variant, unit, qty) pairs (rate/code edited).
 * Tier 3: Remaining compatible (product, variant, unit) pairs (changed qty/rate, weighted by closeness).
 *
 * @param array<int, array> $incomingItems Normalized incoming lines (with resolved 'unit')
 * @param array<int, array> $oldRestoreItems Persisted historical lines
 * @return array<int, ?array> Map of incoming array key => matched historical line (or null)
 */
function match_historical_bill_items_invoice_wide_php(
    array $incomingItems,
    array $oldRestoreItems
): array {
    $resolveSubId = static function (array $row): string {
        $v = trim((string) ($row['variantId'] ?? ''));
        if ($v !== '') {
            return $v;
        }
        $rawId = trim((string) ($row['productId'] ?? ''));
        if ($rawId !== '' && str_contains($rawId, '__')) {
            return trim(explode('__', $rawId, 2)[1]) ?: '__base__';
        }
        return '__base__';
    };

    $normIn = [];
    $matchedByIncomingIdx = [];
    foreach ($incomingItems as $inIdx => $inRow) {
        $matchedByIncomingIdx[$inIdx] = null;
        if (!is_array($inRow)) {
            continue;
        }
        $normIn[$inIdx] = [
            'idx' => (int) $inIdx,
            'masterId' => resolve_bill_line_master_id_php($inRow),
            'subId' => $resolveSubId($inRow),
            'unit' => strtolower(trim((string) ($inRow['unit'] ?? ''))),
            'code' => strtolower(trim((string) ($inRow['code'] ?? ''))),
            'qty' => (float) ($inRow['qty'] ?? 0.0),
            'rate' => (float) ($inRow['rate'] ?? 0.0),
        ];
    }

    $normOld = [];
    foreach ($oldRestoreItems as $oldIdx => $oldRow) {
        if (!is_array($oldRow)) {
            continue;
        }
        $normOld[$oldIdx] = [
            'idx' => (int) $oldIdx,
            'masterId' => resolve_bill_line_master_id_php($oldRow),
            'subId' => $resolveSubId($oldRow),
            'unit' => strtolower(trim((string) ($oldRow['unit'] ?? ''))),
            'code' => strtolower(trim((string) ($oldRow['code'] ?? ''))),
            'qty' => (float) ($oldRow['qty'] ?? 0.0),
            'rate' => (float) ($oldRow['rate'] ?? 0.0),
        ];
    }

    $consumedOld = [];
    $runTier = static function (int $tier) use (
        &$matchedByIncomingIdx,
        &$consumedOld,
        $normIn,
        $normOld,
        $oldRestoreItems
    ): void {
        $pairs = [];
        foreach ($normIn as $inIdx => $in) {
            if ($matchedByIncomingIdx[$inIdx] !== null || $in['masterId'] === '') {
                continue;
            }
            foreach ($normOld as $oldIdx => $old) {
                if (isset($consumedOld[$oldIdx])) {
                    continue;
                }
                if ($in['masterId'] !== $old['masterId'] || $in['subId'] !== $old['subId']) {
                    continue;
                }
                // Explicit non-empty unit mismatch (e.g. Kg vs g) is incompatible to prevent 1000x/pack cost distortion
                if ($in['unit'] !== '' && $old['unit'] !== '' && $in['unit'] !== $old['unit']) {
                    continue;
                }
                $qtyDiff = abs($in['qty'] - $old['qty']);
                $rateDiff = abs($in['rate'] - $old['rate']);
                $qtyExact = $qtyDiff <= 0.0001;
                $rateExact = $rateDiff <= 0.0001;
                if ($tier === 1 && (!$qtyExact || !$rateExact)) {
                    continue;
                }
                if ($tier === 2 && !$qtyExact) {
                    continue;
                }
                $unitExact = ($in['unit'] !== '' && $in['unit'] === $old['unit']) ? 1 : 0;
                $codeExact = ($in['code'] !== '' && $in['code'] === $old['code']) ? 1 : 0;
                $pairs[] = [
                    'inIdx' => (int) $inIdx,
                    'oldIdx' => (int) $oldIdx,
                    'unitExact' => $unitExact,
                    'codeExact' => $codeExact,
                    'rateExact' => $rateExact ? 1 : 0,
                    'rateDiff' => $rateDiff,
                    'qtyDiff' => $qtyDiff,
                    'sameIdx' => ((int) $inIdx === (int) $oldIdx) ? 1 : 0,
                ];
            }
        }
        if (empty($pairs)) {
            return;
        }
        usort($pairs, static function (array $a, array $b): int {
            if ($a['unitExact'] !== $b['unitExact']) {
                return $b['unitExact'] <=> $a['unitExact'];
            }
            if ($a['codeExact'] !== $b['codeExact']) {
                return $b['codeExact'] <=> $a['codeExact'];
            }
            if ($a['rateExact'] !== $b['rateExact']) {
                return $b['rateExact'] <=> $a['rateExact'];
            }
            if (abs($a['rateDiff'] - $b['rateDiff']) > 0.00001) {
                return $a['rateDiff'] <=> $b['rateDiff'];
            }
            if (abs($a['qtyDiff'] - $b['qtyDiff']) > 0.00001) {
                return $a['qtyDiff'] <=> $b['qtyDiff'];
            }
            if ($a['sameIdx'] !== $b['sameIdx']) {
                return $b['sameIdx'] <=> $a['sameIdx'];
            }
            if ($a['inIdx'] !== $b['inIdx']) {
                return $a['inIdx'] <=> $b['inIdx'];
            }
            return $a['oldIdx'] <=> $b['oldIdx'];
        });
        foreach ($pairs as $pair) {
            $iIdx = $pair['inIdx'];
            $oIdx = $pair['oldIdx'];
            if ($matchedByIncomingIdx[$iIdx] !== null || isset($consumedOld[$oIdx])) {
                continue;
            }
            $matchedByIncomingIdx[$iIdx] = $oldRestoreItems[$oIdx];
            $consumedOld[$oIdx] = true;
        }
    };

    $runTier(1);
    $runTier(2);
    $runTier(3);
    return $matchedByIncomingIdx;
}

/**
 * Historical invoice cost policy (CR01-COST-01):
 * - New invoices and newly added lines receive authoritative current catalog purchase_price scaled to line unit (6 decimals).
 * - Unchanged historical lines preserve their persisted transaction-time unit cost (including legitimate 0.0),
 *   never inheriting subsequent catalog purchase_price changes or client-submitted cost overrides.
 * - Quantity decreases retain the original transaction-time unit cost on remaining units (costTotal scales proportionally).
 * - Quantity increases preserve persisted cost on the original quantity and apply current authoritative catalog cost
 *   to the incremental delta quantity (weighted-average 6-decimal unit cost).
 */
function resolve_bill_line_authoritative_cost_php(
    bool $isNewBill,
    ?array $matchedOldItem,
    ?array $productRow,
    float $soldQty,
    float $lineBaseQty,
    float $fallbackCost = 0.0
): float {
    $unitCostFactor = $soldQty > 0 ? ($lineBaseQty / $soldQty) : 1.0;
    $currentUnitCost = $productRow !== null
        ? round(max(0.0, (float) ($productRow['purchase_price'] ?? 0.0)) * $unitCostFactor, 6)
        : round(max(0.0, $fallbackCost), 6);

    if ($isNewBill || $matchedOldItem === null) {
        return $currentUnitCost;
    }

    $rawPersistedCost = array_key_exists('persistedCost', $matchedOldItem) && $matchedOldItem['persistedCost'] !== null
        ? (float) $matchedOldItem['persistedCost']
        : (float) ($matchedOldItem['cost'] ?? 0.0);
    $oldUnitCost = round(max(0.0, $rawPersistedCost), 6);
    $oldSoldQty = max(0.0, (float) ($matchedOldItem['qty'] ?? 0.0));

    if ($oldSoldQty <= 0.0) {
        return $currentUnitCost;
    }
    if ($soldQty <= ($oldSoldQty + 0.0001)) {
        return $oldUnitCost;
    }
    $deltaQty = $soldQty - $oldSoldQty;
    return round((($oldSoldQty * $oldUnitCost) + ($deltaQty * $currentUnitCost)) / $soldQty, 6);
}

/**
 * Returns only verified, unambiguous legacy GST slab ID remappings (never guesses uncertain/0%/empty slabs).
 * Maps:
 *   'T1' -> 'TAX-5'  (only if 'T1' is NOT in $taxSlabsByUpper and 'TAX-5' exists as 5% TAXABLE)
 *   'T4' -> 'TAX-18' (only if 'T4' is NOT in $taxSlabsByUpper and 'TAX-18' exists as 18% TAXABLE)
 */
function resolve_confirmed_legacy_gst_slab_map(array $taxSlabsByUpper): array
{
    $candidates = [
        'T1' => ['targetUpper' => 'TAX-5', 'expectedTotalPct' => 5.0],
        'T4' => ['targetUpper' => 'TAX-18', 'expectedTotalPct' => 18.0],
    ];
    $confirmed = [];
    foreach ($candidates as $legacyUpper => $spec) {
        if (isset($taxSlabsByUpper[$legacyUpper])) {
            continue;
        }
        $targetUpper = $spec['targetUpper'];
        if (!isset($taxSlabsByUpper[$targetUpper])) {
            continue;
        }
        $target = $taxSlabsByUpper[$targetUpper];
        $cgst = (float) ($target['cgst'] ?? 0.0);
        $sgst = (float) ($target['sgst'] ?? 0.0);
        $cess = (float) ($target['cess'] ?? 0.0);
        $totalPct = round($cgst + $sgst + $cess, 4);
        $cls = strtoupper(trim((string) ($target['taxClassification'] ?? $target['tax_classification'] ?? '')));
        if (abs($totalPct - $spec['expectedTotalPct']) < 0.001 && $cls === 'TAXABLE') {
            $targetId = trim((string) ($target['id'] ?? $targetUpper));
            if ($targetId !== '') {
                $confirmed[$legacyUpper] = $targetId;
            }
        }
    }
    return $confirmed;
}

/**
 * Applies confirmed legacy GST slab mappings to a Sub-Master variant array without guessing
 * missing/empty or non-legacy slabs.
 */
function apply_legacy_gst_mapping_to_variants(array $variants, array $confirmedMap): array
{
    $updated = [];
    $changes = [];
    foreach ($variants as $v) {
        if (!is_array($v)) {
            $updated[] = $v;
            continue;
        }
        $rawSlab = trim((string) ($v['taxSlabId'] ?? ''));
        $upperSlab = strtoupper($rawSlab);
        if ($upperSlab !== '' && isset($confirmedMap[$upperSlab]) && $rawSlab !== $confirmedMap[$upperSlab]) {
            $v['taxSlabId'] = $confirmedMap[$upperSlab];
            $changes[] = [
                'variantId' => (string) ($v['id'] ?? ''),
                'code' => (string) ($v['code'] ?? ''),
                'from' => $rawSlab,
                'to' => $confirmedMap[$upperSlab],
            ];
        }
        $updated[] = $v;
    }
    return [
        'variants' => $updated,
        'changedCount' => count($changes),
        'changes' => $changes,
    ];
}
