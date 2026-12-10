<?php
declare(strict_types=1);

require_once __DIR__ . '/../api/stock_rules.php';

function assert_true(bool $cond, string $message): void
{
    if (!$cond) {
        fwrite(STDERR, "FAIL: {$message}\n");
        exit(1);
    }
}

// 1. Billing floor: 179 on base 180 rejected; 183 accepted; active offer allowed
$rej = validate_pos_line_rate(179.0, 180.0, false);
assert_true(($rej['ok'] ?? true) === false, 'POS rate 179 on HQ base 180 must be rejected');

$acc = validate_pos_line_rate(183.0, 180.0, false);
assert_true(($acc['ok'] ?? false) === true, 'POS rate 183 on HQ base 180 must be accepted');

$exact = validate_pos_line_rate(180.0, 180.0, false);
assert_true(($exact['ok'] ?? false) === true, 'POS rate 180 equal to HQ base 180 must be accepted');

$offerOk = validate_pos_line_rate(150.0, 180.0, true);
assert_true(($offerOk['ok'] ?? false) === true, 'POS rate below HQ base with active Admin offer must be accepted');

// 2. Admin-only shop rate override floor validation
$productPayload = [
    'code' => '1',
    'rate' => 180,
    'variants' => [
        ['id' => 'v-250g', 'code' => '101', 'label' => '250g', 'rate' => 45],
    ],
    'shopRates' => [
        'shop-1' => ['__base__' => 179, 'v-250g' => 45],
    ],
];

$threw = false;
try {
    validate_shop_rates_against_base($productPayload);
} catch (InvalidArgumentException $e) {
    $threw = true;
}
assert_true($threw, 'Shop rate 179 below HQ base 180 must throw InvalidArgumentException');

$validPayload = $productPayload;
$validPayload['shopRates']['shop-1']['__base__'] = 183;
validate_shop_rates_against_base($validPayload);

// 3. 3-decimal / milli-unit stock precision without float drift
$s = sum_shop_stocks(['shop-1' => 12.25, 'shop-2' => 5.5, 'shop-3' => 0.25]);
assert_true($s === 18.0, "Expected exact sum 18.0, got {$s}");
assert_true(to_milli(10.0) - to_milli(0.25) === 9750, '10.000 - 0.250 must equal 9750 milli-units');
assert_true(from_milli(9750) === 9.75, 'from_milli(9750) must equal 9.75');

// 4. Meta payload round-trip preserves shopRates and sub-masters
$encoded = encode_product_meta_payload([
    'extraRates' => [],
    'variants' => [['id' => 'v-250g', 'code' => '101', 'label' => '250g', 'rate' => 45]],
    'shopRates' => ['shop-2' => ['v-250g' => 48]],
    'hsnCode' => '0910',
]);
$decoded = decode_product_meta_payload($encoded);
assert_true(($decoded['shopRates']['shop-2']['v-250g'] ?? null) === 48, 'shopRates must survive encode/decode round-trip');
assert_true(($decoded['hsnCode'] ?? '') === '0910', 'hsnCode must survive encode/decode round-trip');

echo "All PHP stock_rules tests passed (7 assertions).\n";
