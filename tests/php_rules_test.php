<?php
declare(strict_types=1);

require_once __DIR__ . '/../api/stock_rules.php';
require_once __DIR__ . '/../api/db.php';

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

// 5. 3-rate Sub-Master POS floor allows Wholesale (Rate 3) & Branch (Rate 2) while rejecting lower
$soapProd = [
    'code' => '612',
    'rate' => 24,
    'branchRate' => 23,
    'wholesaleRate' => 22,
];
$soapMeta = [
    'variants' => [
        ['id' => 'sm-box', 'code' => '612-S1', 'label' => 'SOAP BOX', 'rate' => 560, 'branchRate' => 540, 'wholesaleRate' => 520],
        ['id' => 'sm-pc', 'code' => '612-S2', 'label' => 'SOAP PIECE', 'rate' => 24, 'branchRate' => 23, 'wholesaleRate' => 22],
    ],
];
$boxFloor = get_submaster_pos_floor_rate($soapProd, $soapMeta, 'sm-box');
assert_true($boxFloor === 520.0, "Expected 3-rate POS floor for SOAP BOX to be 520.0, got {$boxFloor}");
assert_true((validate_pos_line_rate(520.0, $boxFloor, false)['ok'] ?? false) === true, 'Wholesale tier 520 on SOAP BOX must be accepted');
assert_true((validate_pos_line_rate(510.0, $boxFloor, false)['ok'] ?? true) === false, 'Rate 510 below lowest Sub-Master tier 520 must be rejected');

// 6. Legacy DB snake_case Rate 2/3 floor, UOM-scaled floor, Sub-Master offer floor cap & empty JSON object serialization
$legacySnakeRow = ['code' => '1', 'category' => 'Spices', 'rate' => 180, 'branch_rate' => 170, 'wholesale_rate' => 165];
$legacyFloor = get_submaster_pos_floor_rate($legacySnakeRow, ['variants' => []], '__base__');
assert_true($legacyFloor === 165.0, "Legacy snake_case DB row must resolve Rate 3 floor 165.0, got {$legacyFloor}");
assert_true((validate_pos_line_rate(165.0, $legacyFloor, false)['ok'] ?? false) === true, 'Legacy Wholesale Rate 165 must be accepted');

$scaledGramsFloor = compute_pos_line_unit_scaled_floor(
    $legacySnakeRow,
    ['variants' => []],
    ['qty' => 250, 'baseQtyDeducted' => 0.25, 'variantId' => '__base__'],
    $legacyFloor
);
assert_true(abs($scaledGramsFloor - 0.17) <= 0.01, "250g UOM switch on ₹165/Kg base must scale per-gram floor (~0.17), got {$scaledGramsFloor}");

$boxScaledFloor = compute_pos_line_unit_scaled_floor(
    $legacySnakeRow,
    ['variants' => []],
    ['qty' => 1, 'baseQtyDeducted' => 24.0, 'variantId' => '__base__'],
    $legacyFloor
);
assert_true($boxScaledFloor === 3960.0, "Bulk 24-unit Box UOM switch must scale floor to 3960.0 (not 165), got {$boxScaledFloor}");

$schemes = [
    ['id' => 'sch-1', 'name' => 'Soap Buy 2 Get 1', 'type' => 'BUY_X_GET_Y', 'productCode' => '612', 'buyQty' => 2, 'freeQty' => 1, 'active' => true],
    ['id' => 'sch-2', 'name' => '10% Spices Promo', 'type' => 'CATEGORY_PCT', 'category' => 'Spices', 'discountPct' => 10, 'active' => true],
];
$subLine = ['code' => '612-S2', 'qty' => 3, 'rate' => 16.0, 'total' => 48.0];
assert_true(has_active_offer_for_line($schemes, $soapProd, $subLine) === true, 'Parent BUY_X_GET_Y offer must match Sub-Master line');
$offerCap = compute_offer_adjusted_floor($schemes, $soapProd, $subLine, 22.0);
assert_true(abs($offerCap['floor'] - 14.67) <= 0.02, "Buy 2 Get 1 cap on ₹22 must equal ~14.67, got {$offerCap['floor']}");
assert_true((validate_pos_line_rate(16.0, (float) $offerCap['floor'], false)['ok'] ?? false) === true, 'Offer-discounted rate 16.0 >= 14.67 must pass');
assert_true((validate_pos_line_rate(1.0, (float) $offerCap['floor'], false)['ok'] ?? true) === false, 'Deeply undercut ₹1 below offer floor must fail');

assert_true(json_encode(json_object_or_empty([])) === '{}', 'Empty array must encode to JSON object {}');

// 7. Allocation target shop guard & silent audit change detection
$shopsMap = ['shop-1' => 'Active', 'shop-2' => 'Inactive'];
validate_allocation_target_shop($shopsMap, 'shop-1');

$badShopThrown = false;
try {
    validate_allocation_target_shop($shopsMap, 'shop-999');
} catch (InvalidArgumentException $e) {
    $badShopThrown = true;
}
assert_true($badShopThrown, 'Unknown shop ID must be rejected');

$inactiveThrown = false;
try {
    validate_allocation_target_shop($shopsMap, 'shop-2');
} catch (InvalidArgumentException $e) {
    $inactiveThrown = true;
}
assert_true($inactiveThrown, 'Inactive shop ID must be rejected');

$auditNoChange = detect_product_audit_changes([
    'central_stock' => 600,
    'purchase_price' => 25,
    'mrp' => 30,
    'rate' => 28,
    'wholesale_rate' => 26,
    'branch_rate' => 27,
    'extra_rates_json' => encode_product_meta_payload([
        'variants' => [['id' => 'v1', 'label' => 'Box', 'mrp' => 1650, 'rate' => 1600]],
        'shopRates' => ['shop-1' => ['v1' => 1610]],
    ]),
], [
    'centralStock' => 600,
    'purchasePrice' => 25,
    'mrp' => 30,
    'rate' => 28,
    'wholesaleRate' => 26,
    'branchRate' => 27,
    'variants' => [['id' => 'v1', 'label' => 'Box', 'mrp' => 1650, 'rate' => 1600]],
    'shopRates' => ['shop-1' => ['v1' => 1610]],
]);
assert_true($auditNoChange['hqChanged'] === false && empty($auditNoChange['priceChanges']), 'Unchanged product must emit no audit diffs');

$auditChanged = detect_product_audit_changes([
    'central_stock' => 600,
    'purchase_price' => 25,
    'mrp' => 30,
    'rate' => 28,
    'wholesale_rate' => 26,
    'branch_rate' => 27,
    'extra_rates_json' => encode_product_meta_payload([
        'variants' => [['id' => 'v1', 'label' => 'Box', 'mrp' => 1650, 'rate' => 1600]],
        'shopRates' => [],
    ]),
], [
    'centralStock' => 540,
    'purchasePrice' => 25,
    'mrp' => 30,
    'rate' => 28,
    'wholesaleRate' => 26,
    'branchRate' => 27,
    'variants' => [['id' => 'v1', 'label' => 'Box', 'mrp' => 1650, 'rate' => 1650]],
    'shopRates' => ['shop-1' => ['v1' => 1680]],
]);
assert_true($auditChanged['hqChanged'] === true && $auditChanged['oldHq'] === 600.0 && $auditChanged['newHq'] === 540.0, 'HQ stock delta must be detected');
assert_true(isset($auditChanged['priceChanges']['sub:v1:rate']) && isset($auditChanged['priceChanges']['shopRates']), 'Sub-Master & shopRates price edits must be detected');

// 8. 1-paisa IEEE-754 delta, PDO string/NULL row columns, new/removed Sub-Masters, and empty shopRates normalization
$auditPaisaAndSub = detect_product_audit_changes([
    'central_stock' => '600.000',
    'purchase_price' => '10.02',
    'mrp' => null,
    'rate' => '10.02',
    'wholesale_rate' => '10.00',
    'branch_rate' => '10.01',
    'extra_rates_json' => encode_product_meta_payload([
        'variants' => [
            ['id' => 'v1', 'label' => 'Box', 'mrp' => 100, 'rate' => 90, 'factorToBase' => 10],
            ['id' => 'v-old', 'label' => 'Old', 'mrp' => 50, 'rate' => 45, 'factorToBase' => 5],
        ],
        'shopRates' => ['shop-1' => []],
    ]),
], [
    'centralStock' => 600,
    'purchasePrice' => 10.02,
    'mrp' => 0,
    'rate' => 10.03,
    'wholesaleRate' => 10.00,
    'branchRate' => 10.01,
    'variants' => [
        ['id' => 'v1', 'label' => 'Box', 'mrp' => 100, 'rate' => 90, 'factorToBase' => 10, 'archived' => true],
        ['id' => 'v-new', 'label' => 'New Pack', 'mrp' => 200, 'rate' => 180, 'factorToBase' => 20],
    ],
    'shopRates' => [],
]);
assert_true($auditPaisaAndSub['hqChanged'] === false, 'PDO string "600.000" equal to 600 must not log HQ_CORRECTION');
assert_true(isset($auditPaisaAndSub['priceChanges']['rate']), 'Exact 1-paisa price change (10.02 -> 10.03) must be detected');
assert_true(isset($auditPaisaAndSub['priceChanges']['sub:v1:archived']), 'Sub-Master archive toggle must be detected');
assert_true(isset($auditPaisaAndSub['priceChanges']['sub_added:v-new']), 'Newly added Sub-Master must be logged');
assert_true(isset($auditPaisaAndSub['priceChanges']['sub_removed:v-old']), 'Removed Sub-Master must be logged');
assert_true(!isset($auditPaisaAndSub['priceChanges']['shopRates']), 'Empty sub-map shopRates vs [] must not emit false diff');

// 9. INV-01 schema quantity limits & overflow rejection (DECIMAL(12,3))
assert_true(parse_supported_stock_milli('999999999.999') === 999999999999, 'Exact max schema qty 999999999.999 must parse to 999999999999 milli');
assert_true(parse_supported_stock_milli(0, 'Opening', true) === 0, 'Zero must be allowed only when allowZero = true');

foreach (['99999999999999999999', '1000000000', '1.0001', '-5', '1e5', '0x10', 'abc', '0'] as $badQty) {
    $rejected = false;
    try {
        parse_supported_stock_milli($badQty);
    } catch (InvalidArgumentException $e) {
        $rejected = true;
    }
    assert_true($rejected, "Invalid or overflowing quantity '{$badQty}' must be rejected");
}

// 10. Tightened float micro-decimal tolerance + strict parse_supported_decimal type-juggling guards
$tinyRejected = false;
try {
    parse_supported_stock_milli(0.0000005, 'Tiny', true);
} catch (InvalidArgumentException $e) {
    $tinyRejected = true;
}
assert_true($tinyRejected, '7-decimal float 0.0000005 must not silently truncate to 0');

foreach ([['x'], true, '1e20', -1.5, '99999999999.99'] as $badDec) {
    $decRejected = false;
    try {
        parse_supported_decimal($badDec, 'TestDecimal');
    } catch (InvalidArgumentException $e) {
        $decRejected = true;
    }
    assert_true($decRejected, 'Array/bool/scientific/negative/overflow decimal input must be rejected');
}
assert_true(parse_supported_decimal('183.50', 'Price', 2) === 183.5, 'Valid 2-decimal string must parse cleanly');

// 11. POS-02 Sub-paise weighted UOM floor precision (₹1/Kg, ₹5/Kg, ₹35/Kg, ₹165/Kg) & bypass guard
$kombuRow = ['id' => 'p-kombu', 'code' => '144', 'category' => 'Spices', 'unit' => 'Kg', 'rate' => 1.0, 'wholesale_rate' => 1.0, 'branch_rate' => 1.0];
$kombuGramFloor = compute_pos_line_unit_scaled_floor(
    $kombuRow,
    ['variants' => []],
    ['qty' => 250, 'unit' => 'g', 'baseQtyDeducted' => 0.25, 'variantId' => '__base__'],
    1.0
);
assert_true(abs($kombuGramFloor - 0.001) < 0.000001, "₹1/Kg switched to grams must return exact 0.001 floor (never 0.00), got {$kombuGramFloor}");
assert_true((validate_pos_line_rate(0.0, $kombuGramFloor, false)['ok'] ?? true) === false, 'Sub-paise ₹0.00 bypass against 0.001 floor must be rejected');
assert_true((validate_pos_line_rate(0.001, $kombuGramFloor, false)['ok'] ?? false) === true, 'Valid sub-paise rate 0.001 against 0.001 floor must pass');

foreach ([5.0 => 0.005, 35.0 => 0.035, 165.0 => 0.165] as $kgRate => $expectedGramRate) {
    $row = ['code' => 'W', 'category' => 'Spices', 'unit' => 'Kg', 'rate' => $kgRate, 'wholesale_rate' => $kgRate, 'branch_rate' => $kgRate];
    $gFloor = compute_pos_line_unit_scaled_floor($row, ['variants' => []], ['qty' => 500, 'unit' => 'g', 'baseQtyDeducted' => 0.5, 'variantId' => '__base__'], (float) $kgRate);
    assert_true(abs($gFloor - $expectedGramRate) < 0.000001, "₹{$kgRate}/Kg in g must scale floor to {$expectedGramRate}, got {$gFloor}");
}

// 12. Weighted BUY_X_GET_Y scheme must not fire on 250g (< 3 Kg) when base unit is Kg
$weightedSchemes = [
    ['id' => 'sch-wt', 'name' => 'Buy 2 Kg Get 1 Kg', 'type' => 'BUY_X_GET_Y', 'productCode' => '144', 'buyQty' => 2, 'freeQty' => 1, 'active' => true, 'validFrom' => '2026-01-01', 'validTo' => '2027-12-31'],
];
assert_true(
    find_matching_active_offer($weightedSchemes, $kombuRow, ['code' => '144', 'unit' => 'g', 'qty' => 250, 'baseQtyDeducted' => 0.25], '2026-12-20') === null,
    '250g (0.25 Kg) must NOT satisfy Buy 2 Kg Get 1 Kg free'
);
assert_true(
    find_matching_active_offer($weightedSchemes, $kombuRow, ['code' => '144', 'unit' => 'g', 'qty' => 3000, 'baseQtyDeducted' => 3.0], '2026-12-20') !== null,
    '3000g (3.0 Kg) MUST satisfy Buy 2 Kg Get 1 Kg free'
);

// 13. POS-03 & STK-01 Discrete unit and 3-decimal base-unit validation
assert_true(is_discrete_selling_unit('Nos') === true, 'Nos must be discrete');
assert_true(is_discrete_selling_unit('Box') === true, 'Box must be discrete');
assert_true(is_discrete_selling_unit('Kg') === false, 'Kg must be continuous');
assert_true(is_discrete_selling_unit('ml') === false, 'ml must be continuous');

foreach ([['Nos', 1.5], ['Nos', 0.5], ['Box', 0.25]] as [$u, $q]) {
    $threw = false;
    try {
        validate_selling_quantity_for_unit($q, $u, 'Cart item quantity');
    } catch (InvalidArgumentException $e) {
        $threw = true;
    }
    assert_true($threw, "Fractional {$q} {$u} must be rejected");
}

assert_true(resolve_trusted_bill_base_milli(1.0, 'Nos', 'Box', 20.0, 0.05, null) === 50, '1 Nos from Box(20) must resolve to 50 milli');
assert_true(resolve_trusted_bill_base_milli(125.0, 'g', 'Kg', 1.0, 0.125, null) === 125, '125g must resolve to 125 milli');
$stkThrew = false;
try {
    resolve_trusted_bill_base_milli(0.1255, 'Kg', 'Kg', 1.0, 0.1255, null);
} catch (InvalidArgumentException $e) {
    $stkThrew = true;
}
assert_true($stkThrew, '0.1255 Kg must be rejected under 3-decimal stock precision');

// 14. Phase 0: Renamed Base Units preserve semanticType & canonicalCode
$renamedUnits = [
    ['id' => 'u-kg', 'code' => 'U-01', 'name' => 'Kilogram', 'semanticType' => 'weight', 'canonicalCode' => 'KG'],
    ['id' => 'u-pcs', 'code' => 'U-05', 'name' => 'Tin', 'semanticType' => 'count', 'canonicalCode' => 'NOS', 'isDefaultCount' => true],
];
assert_true(get_uom_family('Kilogram', $renamedUnits, 'u-kg') === 'weight', 'Renamed Kg -> Kilogram must stay weight');
assert_true(is_discrete_selling_unit('Kilogram', $renamedUnits, 'u-kg') === false, 'Kilogram must accept fractional weight');
assert_true(is_discrete_selling_unit('Tin', $renamedUnits, 'u-pcs') === true, 'Renamed count unit Tin must stay discrete');
assert_true(resolve_trusted_bill_base_milli(250.0, 'g', 'Kilogram', 1.0, 0.25, null, $renamedUnits, 'u-kg') === 250, '250g -> Kilogram must resolve to 250 milli');

// 15. v1.20.5 Root-Cause Closure: Sub-Master UOM on weighted Master, strict tax slabs, and prepended edit history
assert_true(
    is_discrete_selling_unit('Box', $renamedUnits, 'u-kg', 'Kilogram') === true,
    'Box Sub-Master on a Kilogram Master must remain discrete and never inherit weight'
);
$weightedBagUnits = [
    ['id' => 'u-bag-wt', 'code' => 'U-07', 'name' => 'Bag', 'semanticType' => 'weight', 'canonicalCode' => 'KG'],
];
assert_true(
    is_discrete_selling_unit('Bag', $weightedBagUnits, 'u-bag-wt', 'Bag') === false,
    'Weighted Bag Master sold in Bag must accept fractional weights'
);
$customWeightUnits = [
    ['id' => 'u-custom-wt', 'code' => 'U-99', 'name' => 'OilTin', 'semanticType' => 'weight'],
    ['id' => 'u-custom-cnt', 'code' => 'U-98', 'name' => 'Bottle', 'semanticType' => 'count'],
];
$wtRatio = get_unit_factor_ratio_php('g', 'OilTin', 1.0, $customWeightUnits, 'u-custom-wt');
assert_true($wtRatio['num'] === 1.0 && $wtRatio['den'] === 1000.0, 'Custom weight unit without canonicalCode converts g at 1/1000');
$cntRatio = get_unit_factor_ratio_php('Bottle', 'Box', 12.0, $customWeightUnits);
assert_true($cntRatio['num'] === 1.0 && $cntRatio['den'] === 12.0, 'Custom count unit splitting from Box converts at 1/pack');

$taxSlabsMap = [
    'TAX-0' => ['id' => 'TAX-0', 'name' => 'Exempt 0%', 'cgst' => 0.0, 'sgst' => 0.0, 'cess' => 0.0, 'taxClassification' => 'EXEMPT'],
    'TAX-NIL' => ['id' => 'TAX-NIL', 'name' => 'Unrelated Display Label', 'cgst' => 0.0, 'sgst' => 0.0, 'cess' => 0.0, 'taxClassification' => 'NIL_RATED'],
    'TAX-ZERO' => ['id' => 'TAX-ZERO', 'name' => 'Custom 0%', 'cgst' => 0.0, 'sgst' => 0.0, 'cess' => 0.0, 'taxClassification' => 'ZERO_RATED'],
    'TAX-CESS-40' => ['id' => 'TAX-CESS-40', 'name' => 'GST 28% + 12% Cess', 'cgst' => 14.0, 'sgst' => 14.0, 'cess' => 12.0, 'taxClassification' => 'TAXABLE'],
    'TAX-NO-CLASS' => ['id' => 'TAX-NO-CLASS', 'name' => 'Nil Rated Without Column', 'cgst' => 0.0, 'sgst' => 0.0, 'cess' => 0.0],
];
$unknownTaxRes = resolve_pos_tax_slab_php('DELETED-SLAB-99', $taxSlabsMap, true);
assert_true($unknownTaxRes['valid'] === false, 'Unknown/deleted GST tax slab must be rejected on GST bills');
$deletedStdRes = resolve_pos_tax_slab_php('TAX-5', $taxSlabsMap, true);
assert_true($deletedStdRes['valid'] === false, 'Deleted standard slab missing from configured tax_slabs must be rejected on GST bills');
$missingEmptyRes = resolve_pos_tax_slab_php('', $taxSlabsMap, true);
assert_true($missingEmptyRes['valid'] === false, 'Missing empty taxSlabId must be rejected on GST bills when tax_slabs are configured');
assert_true(resolve_pos_tax_slab_php('', [], true)['valid'] === false, 'Empty taxSlabId must be rejected even when tax_slabs catalog is empty');
assert_true(resolve_pos_tax_slab_php('TAX-5', [], true)['valid'] === false, 'Predefined fallback TAX-5 must be rejected when tax_slabs catalog is empty');
assert_true(resolve_pos_tax_slab_php('TAX-NO-CLASS', $taxSlabsMap, true)['valid'] === false, '0% slab missing explicit taxClassification must be rejected (never inferred from name)');
assert_true(resolve_tax_classification_php('Nil Label', 0.0, true) === null, 'Invalid display-name string is rejected rather than inferred');
assert_true(resolve_pos_tax_slab_php('TAX-NIL', $taxSlabsMap, true)['taxClassification'] === 'NIL_RATED', 'Persisted NIL_RATED classification honored regardless of slab name');
assert_true(resolve_pos_tax_slab_php('TAX-ZERO', $taxSlabsMap, true)['taxClassification'] === 'ZERO_RATED', 'Persisted ZERO_RATED classification honored regardless of slab name');
assert_true(compute_bill_summary_tax_classification_php([['taxClassification' => 'TAXABLE'], ['taxClassification' => 'EXEMPT']], true) === 'MIXED', 'Mixed-classification bill summary must be MIXED');
$nonGstRes = resolve_pos_tax_slab_php('DELETED-SLAB-99', $taxSlabsMap, false);
assert_true($nonGstRes['valid'] === true && $nonGstRes['totalPct'] === 0.0 && $nonGstRes['taxClassification'] === 'NON_GST', 'Non-GST bill skips GST tax calculation with NON_GST classification');
assert_true(resolve_tax_classification_php('NIL_RATED', 0.0, true) === 'NIL_RATED', 'Explicit NIL_RATED classification preserved');
assert_true(resolve_tax_classification_php('ZERO_RATED', 0.0, true) === 'ZERO_RATED', 'Explicit ZERO_RATED classification preserved');
$cessSlabRes = resolve_pos_tax_slab_php('TAX-CESS-40', $taxSlabsMap, true);
$cessCalc = compute_inclusive_line_tax_php(140.0, $cessSlabRes);
assert_true($cessCalc['cgstAmount'] === 14.0 && $cessCalc['sgstAmount'] === 14.0 && $cessCalc['cessAmount'] === 12.0, 'Inclusive CGST+SGST+Cess breakdown must be exact');
$discAppRes = apportion_bill_discount_and_tax_php([
    ['total' => 105.0, 'cgstRate' => 2.5, 'sgstRate' => 2.5, 'cessRate' => 0.0, 'taxClassification' => 'TAXABLE'],
], 5.0, 0.0, true);
assert_true($discAppRes['taxAmount'] === 4.76 && $discAppRes['items'][0]['cgstAmount'] === 2.38 && $discAppRes['items'][0]['sgstAmount'] === 2.38, 'Bill discount apportionment must compute GST on net ₹100 (₹4.76)');

$canonBase = canonicalize_pos_bill_snapshot(
    ['customerCode' => 'F1', 'customerName' => 'CASH', 'netAmount' => 15, 'paidAmount' => 15, 'pendingAmount' => 0, 'paymentMode' => 'CASH', 'grossAmount' => 15, 'discountAmount' => 0],
    [['productId' => 'p1', 'code' => '101', 'name' => 'Item A', 'unit' => 'Pcs', 'qty' => 1, 'rate' => 15, 'total' => 15]],
    ['isGstBill' => true]
);
$canonRetry = canonicalize_pos_bill_snapshot(
    ['customerCode' => 'F1', 'customerName' => 'CASH', 'netAmount' => 15, 'paidAmount' => 15, 'pendingAmount' => 0, 'paymentMode' => 'CASH', 'grossAmount' => 15, 'discountAmount' => 0],
    [['productId' => 'p1', 'code' => '101', 'name' => 'Item A', 'unit' => 'Pcs', 'qty' => 1.000, 'rate' => 15.0, 'total' => 15.00]],
    ['isGstBill' => true]
);
$retryRev = reconcile_pos_bill_edit_revision(['isEdited' => false, 'editCount' => 0, 'editHistory' => []], $canonBase, $canonRetry, ['isEdited' => true, 'editHistory' => [['editedAt' => '2026-12-21T10:00:00Z', 'summary' => 'Bogus retry']]], 'ADMIN', '2026-12-21T10:00:01Z');
assert_true($retryRev['isUnchangedRetry'] === true && $retryRev['editCount'] === 0, 'Unchanged retry must never increment editCount');

$canonEdit1 = canonicalize_pos_bill_snapshot(
    ['customerCode' => 'F1', 'customerName' => 'CASH', 'netAmount' => 30, 'paidAmount' => 30, 'pendingAmount' => 0, 'paymentMode' => 'CASH', 'grossAmount' => 30, 'discountAmount' => 0],
    [['productId' => 'p1', 'code' => '101', 'name' => 'Item A', 'unit' => 'Pcs', 'qty' => 2, 'rate' => 15, 'total' => 30]],
    ['isGstBill' => true]
);
$e1 = ['editedAt' => '2026-12-21T10:01:00Z', 'editedBy' => 'SHOP1', 'previousNet' => 15, 'newNet' => 30, 'previousPayment' => 'CASH', 'newPayment' => 'CASH', 'summary' => 'Item A qty 1 -> 2'];
$rev1 = reconcile_pos_bill_edit_revision(['isEdited' => false, 'editCount' => 0, 'editHistory' => []], $canonBase, $canonEdit1, ['isEdited' => true, 'editHistory' => [$e1]], 'ADMIN', '2026-12-21T10:01:00Z');
assert_true($rev1['editCount'] === 1 && count($rev1['editHistory']) === 1 && $rev1['editHistory'][0]['revision'] === 1, 'First edit must record revision 1');

// Frontend prepends v2 in front of v1: [e2, e1], AND swaps item keeping identical ₹30 total!
$canonEdit2SameTotal = canonicalize_pos_bill_snapshot(
    ['customerCode' => 'F1', 'customerName' => 'CASH', 'netAmount' => 30, 'paidAmount' => 30, 'pendingAmount' => 0, 'paymentMode' => 'CASH', 'grossAmount' => 30, 'discountAmount' => 0],
    [['productId' => 'p2', 'code' => '102', 'name' => 'Item B', 'unit' => 'Kilogram', 'qty' => 0.300, 'rate' => 100, 'total' => 30]],
    ['isGstBill' => true]
);
$e2 = ['editedAt' => '2026-12-21T10:02:00Z', 'editedBy' => 'SHOP1', 'previousNet' => 30, 'newNet' => 30, 'previousPayment' => 'CASH', 'newPayment' => 'CASH', 'summary' => 'Swapped Item A -> Item B'];
$rev2 = reconcile_pos_bill_edit_revision($rev1, $canonEdit1, $canonEdit2SameTotal, ['isEdited' => true, 'editHistory' => [$e2, $e1]], 'ADMIN', '2026-12-21T10:02:00Z');
assert_true(
    $rev2['editCount'] === 2
    && count($rev2['editHistory']) === 2
    && $rev2['editHistory'][0]['revision'] === 2
    && $rev2['editHistory'][0]['summary'] === 'Swapped Item A -> Item B'
    && $rev2['editHistory'][1]['revision'] === 1
    && $rev2['editHistory'][1]['summary'] === 'Item A qty 1 -> 2',
    'Prepended [v2, v1] equal-total edit must preserve newest-first [rev 2, rev 1] without duplicating v1'
);

// P0-TAX-01-R2-A & TAX-CLASS-01-A rules checks
assert_true(compute_bill_summary_tax_classification_php([], true) === 'UNRESOLVED', 'Empty GST items summary must be UNRESOLVED, never EXEMPT');
assert_true(compute_bill_summary_tax_classification_php([['total' => 100]], true) === 'UNRESOLVED', 'Missing item classification on GST invoice must be UNRESOLVED, never EXEMPT');
assert_true(compute_bill_summary_tax_classification_php([['taxClassification' => 'TAXABLE'], ['total' => 50]], true) === 'UNRESOLVED', 'Mixed invoice containing unattributed item must be UNRESOLVED');
$legacyApportion = apportion_bill_discount_and_tax_php([['total' => 100, 'qty' => 1, 'rate' => 100]], 0.0, 0.0, true);
assert_true(!array_key_exists('taxClassification', $legacyApportion['items'][0]) && !array_key_exists('cgstAmount', $legacyApportion['items'][0]), 'apportion_bill_discount_and_tax_php must never fabricate EXEMPT or zero tax components onto unattributed legacy item');
assert_true(normalize_stored_tax_classification_php('UNCLASSIFIED', 0.0) === 'UNCLASSIFIED', 'Stored 0% slab accepts UNCLASSIFIED awaiting review');
assert_true(normalize_stored_tax_classification_php('REQUIRES_REVIEW', 0.0) === 'UNCLASSIFIED', 'REQUIRES_REVIEW normalizes to UNCLASSIFIED for stored slabs');
assert_true(normalize_explicit_tax_classification_php('UNCLASSIFIED', 0.0) === null, 'Strict POS/upsert explicit classification rejects UNCLASSIFIED');

// Phase 2 Closure: FIN-01-A integer-paisa rounding & commercial Card surcharge boundaries
assert_true(to_paise('100.30') === 10030, 'to_paise string exactness for 100.30');
assert_true(to_paise(100.01) > to_paise(100.00), 'CON-01-A: to_paise must reject 1 paisa overpayment strictly');
assert_true(from_paise(10030) === 100.30, 'from_paise round-trip');
assert_true(compute_invoice_round_off_paise(25) === ['netPaise' => 25, 'roundOffPaise' => 0], 'FIN-01-A: ₹0.25 retains paise precision');
assert_true(compute_invoice_round_off_paise(99) === ['netPaise' => 99, 'roundOffPaise' => 0], 'FIN-01-A: ₹0.99 retains paise precision');
assert_true(compute_invoice_round_off_paise(100) === ['netPaise' => 100, 'roundOffPaise' => 0], 'FIN-01-A: ₹1.00 is exact');
assert_true(compute_invoice_round_off_paise(2249) === ['netPaise' => 2200, 'roundOffPaise' => -49], 'FIN-01-A: ₹22.49 -> ₹22 (-0.49)');
assert_true(compute_invoice_round_off_paise(2250) === ['netPaise' => 2300, 'roundOffPaise' => 50], 'FIN-01-A: ₹22.50 -> ₹23 (+0.50)');
assert_true(compute_invoice_round_off_paise(2251) === ['netPaise' => 2300, 'roundOffPaise' => 49], 'FIN-01-A: ₹22.51 -> ₹23 (+0.49)');
assert_true(
    compute_card_surcharge_paise(3950, 2.5) === ['preSurchargeNetPaise' => 4000, 'surchargePaise' => 100, 'netPaise' => 4100, 'roundOffPaise' => 50],
    'FIN-01-A: ₹39.50 + 2.5% (post-round base ₹40 -> ₹1.00 surcharge) -> ₹41 (+0.50)'
);
assert_true(
    compute_card_surcharge_paise(4049, 2.5) === ['preSurchargeNetPaise' => 4000, 'surchargePaise' => 100, 'netPaise' => 4100, 'roundOffPaise' => -49],
    'FIN-01-A: ₹40.49 + 2.5% (post-round base ₹40 -> ₹1.00 surcharge) -> ₹41 (-0.49)'
);
assert_true(
    compute_card_surcharge_paise(10030, 2.5) === ['preSurchargeNetPaise' => 10000, 'surchargePaise' => 250, 'netPaise' => 10300, 'roundOffPaise' => 20],
    'FIN-01-A: ₹100.30 + 2.5% -> ₹103 (+0.20, zero double rounding)'
);

// CR-01 (v1.20.7): Purchase pack->base normalized cost, overpayment rejection, and defaultVendorId metadata
$crProd = [
    'id' => 'p-cr01',
    'defaultVendorId' => 'ven-1',
    'defaultVendorName' => 'Ameer Spices',
    'hsnCode' => '0904',
];
$crDecodedMeta = decode_product_meta_payload(encode_product_meta_payload($crProd));
assert_true($crDecodedMeta['defaultVendorId'] === 'ven-1' && $crDecodedMeta['defaultVendorName'] === 'Ameer Spices', 'CR-01: defaultVendorId/Name preserved in product meta');

$crBoxCalc = compute_purchase_receiving_totals([
    'baseUnit' => 'Nos',
    'boxSize' => 20,
    'packCount' => 2,
    'selectedUnit' => 'Box',
    'costPerSelectedUnit' => 240,
    'taxAmount' => 0,
    'otherCharges' => 0,
    'paidAmount' => 200,
]);
assert_true($crBoxCalc['totalUnitsAdded'] === 40.0, 'CR-01: 2 Box (20/Box) = 40 Nos');
assert_true($crBoxCalc['costPerUnit'] === 12.0 && $crBoxCalc['selectedUnitCost'] === 240.0, 'CR-01: distinguishes ₹240/Box vs ₹12/Nos normalized cost');
assert_true($crBoxCalc['totalAmount'] === 480.0 && $crBoxCalc['dueAmount'] === 280.0 && $crBoxCalc['paymentStatus'] === 'PARTIAL', 'CR-01: server computes exact due & partial status');

$crOverpayCaught = false;
try {
    compute_purchase_receiving_totals([
        'baseUnit' => 'Kg',
        'packCount' => 50,
        'selectedUnit' => 'Kg',
        'costPerSelectedUnit' => 150,
        'paidAmount' => 7500.01,
    ]);
} catch (InvalidArgumentException $e) {
    $crOverpayCaught = true;
}
assert_true($crOverpayCaught, 'CR-01: overpayment rejected strictly');

$crFracCountCaught = false;
try {
    compute_purchase_receiving_totals([
        'baseUnit' => 'Nos',
        'packCount' => 1.5,
        'selectedUnit' => 'Nos',
        'costPerSelectedUnit' => 12,
        'paidAmount' => 0,
    ]);
} catch (InvalidArgumentException $e) {
    $crFracCountCaught = true;
}
assert_true($crFracCountCaught, 'CR-01: fractional discrete stock receipt rejected');

// FIN-01-A-R1: Financial-input authority & historical invoice protection
$finCfgTest = [
    'posFinancialConfig' => [
        'cardSurchargePercent' => 2.5,
        'lockCardSurcharge' => true,
        'maxDiscountPercent' => 15,
        'maxDeliveryCharge' => 100,
        'maxMiscAmount' => 50,
        'loyaltyEnabled' => true,
        'loyaltyPointValue' => 1.0,
    ],
];
$shopAuth = ['level' => 'User', 'username' => 'SHOP1', 'shopId' => 'shop-1'];
$adminAuth = ['level' => 'Administrator', 'username' => 'ADMIN'];

$finValidRes = validate_and_resolve_pos_financial_inputs(
    ['customerCode' => 'C10', 'discountAmount' => 10, 'pointsRedeemed' => 20, 'deliveryCharge' => 25, 'miscAmount' => 5, 'paymentMode' => 'CARD', 'cardSurchargePercent' => 2.5, 'cardSurchargeAmount' => 2.5],
    $finCfgTest, $shopAuth, true, [], [], 10000, 30.0, true
);
assert_true($finValidRes['pointsDeltaUsed'] === 20.0 && $finValidRes['discountAmount'] === 10.0, 'FIN-01-A-R1: valid authorized bill financial inputs accepted');

$threwWalkInPts = false;
try {
    validate_and_resolve_pos_financial_inputs(
        ['customerCode' => 'F1', 'discountAmount' => 0, 'pointsRedeemed' => 5, 'paymentMode' => 'CASH'],
        $finCfgTest, $shopAuth, true, [], [], 10000, 100.0, false
    );
} catch (InvalidArgumentException) { $threwWalkInPts = true; }
assert_true($threwWalkInPts, 'FIN-01-A-R1: Walk-In F1 loyalty redemption must reject');

$threwInsuffPts = false;
try {
    validate_and_resolve_pos_financial_inputs(
        ['customerCode' => 'C10', 'discountAmount' => 0, 'pointsRedeemed' => 35, 'paymentMode' => 'CASH'],
        $finCfgTest, $shopAuth, true, [], [], 10000, 30.0, true
    );
} catch (InvalidArgumentException) { $threwInsuffPts = true; }
assert_true($threwInsuffPts, 'FIN-01-A-R1: Loyalty redemption > customer available points must reject');

$threwSurchargeSpoof = false;
try {
    validate_and_resolve_pos_financial_inputs(
        ['customerCode' => 'F1', 'discountAmount' => 0, 'paymentMode' => 'CARD', 'cardSurchargePercent' => 0],
        $finCfgTest, $shopAuth, true, [], [], 10000, 0.0, false
    );
} catch (InvalidArgumentException) { $threwSurchargeSpoof = true; }
assert_true($threwSurchargeSpoof, 'FIN-01-A-R1: Non-Admin waiving locked card surcharge must reject');

$threwSplitZeroCard = false;
try {
    validate_and_resolve_pos_financial_inputs(
        ['customerCode' => 'F1', 'discountAmount' => 0, 'paymentMode' => 'SPLIT', 'cardSurchargePercent' => 2.5, 'paymentBreakdown' => ['cashAmount' => 50, 'upiAmount' => 50, 'cardAmount' => 0, 'creditAmount' => 0]],
        $finCfgTest, $shopAuth, true, [], [], 10000, 0.0, false
    );
} catch (InvalidArgumentException) { $threwSplitZeroCard = true; }
assert_true($threwSplitZeroCard, 'FIN-01-A-R1: SPLIT surcharge with cardAmount 0 must reject');

$threwDiscCap = false;
try {
    validate_and_resolve_pos_financial_inputs(
        ['customerCode' => 'F1', 'discountAmount' => 20, 'paymentMode' => 'CASH'],
        $finCfgTest, $shopAuth, true, [], [], 10000, 0.0, false
    );
} catch (InvalidArgumentException) { $threwDiscCap = true; }
assert_true($threwDiscCap, 'FIN-01-A-R1: Non-Admin discount > maxDiscountPercent must reject');

$histPreservedRes = validate_and_resolve_pos_financial_inputs(
    ['customerCode' => 'C10', 'discountAmount' => 25, 'pointsRedeemed' => 40, 'deliveryCharge' => 150, 'miscAmount' => 0, 'paymentMode' => 'CARD', 'cardSurchargePercent' => 1.5],
    $finCfgTest,
    $shopAuth,
    false,
    ['discount_amount' => 25, 'payment_mode' => 'CARD'],
    ['pointsRedeemed' => 40, 'deliveryCharge' => 150, 'miscAmount' => 0, 'cardSurchargePercent' => 1.5],
    10000,
    0.0,
    true
);
assert_true($histPreservedRes['cardSurchargePercent'] === 1.5 && $histPreservedRes['pointsDeltaUsed'] === 0.0, 'FIN-01-A-R1: Historical invoice preserves prior discount/points/charges/surcharge after config changes');

// CR01-COST-01: Historical invoice line matching & transaction-time cost preservation
$oldHistLines = [
    ['productId' => 'p-cost-1', 'variantId' => '__base__', 'code' => 'C1', 'unit' => 'Nos', 'qty' => 1.0, 'rate' => 180.0, 'cost' => 100.0, 'persistedCost' => 100.0],
    ['productId' => 'p-zero-1', 'variantId' => '__base__', 'code' => 'Z1', 'unit' => 'Nos', 'qty' => 2.0, 'rate' => 50.0, 'cost' => 0.0, 'persistedCost' => 0.0],
    ['productId' => 'p-wt-1', 'variantId' => 'v-250g', 'code' => 'W1', 'unit' => 'g', 'qty' => 250.0, 'rate' => 0.3, 'cost' => 0.1, 'persistedCost' => 0.1],
];
$consumedTest = [];
$pCostRowAfterCatalogRise = ['purchase_price' => 150.0];
$mUnchanged = match_historical_bill_item_php(
    ['productId' => 'p-cost-1', 'variantId' => '__base__', 'code' => 'C1'],
    0, $oldHistLines, $consumedTest, 'Nos', 1.0, 180.0
);
assert_true($mUnchanged['item'] !== null, 'CR01-COST-01: historical ₹100 line matched');
assert_true(
    resolve_bill_line_authoritative_cost_php(false, $mUnchanged['item'], $pCostRowAfterCatalogRise, 1.0, 1.0, 999.0) === 100.0,
    'CR01-COST-01: unrelated edit preserves ₹100 historical cost when catalog rises to ₹150 and ignores client 999'
);

$mZero = match_historical_bill_item_php(
    ['productId' => 'p-zero-1', 'variantId' => '__base__', 'code' => 'Z1'],
    1, $oldHistLines, $consumedTest, 'Nos', 2.0, 50.0
);
assert_true(
    resolve_bill_line_authoritative_cost_php(false, $mZero['item'], $pCostRowAfterCatalogRise, 2.0, 2.0, 150.0) === 0.0,
    'CR01-COST-01: historical zero cost remains 0.0 despite catalog price ₹150'
);

$mWeighted = match_historical_bill_item_php(
    ['productId' => 'p-wt-1', 'variantId' => 'v-250g', 'code' => 'W1'],
    2, $oldHistLines, $consumedTest, 'g', 250.0, 0.3
);
assert_true(
    resolve_bill_line_authoritative_cost_php(false, $mWeighted['item'], $pCostRowAfterCatalogRise, 250.0, 0.25, 0.5) === 0.1,
    'CR01-COST-01: weighted historical 250g item preserves ₹0.1/g when catalog becomes ₹150/Kg'
);

$mDupNew = match_historical_bill_item_php(
    ['productId' => 'p-cost-1', 'variantId' => '__base__', 'code' => 'C1'],
    3, $oldHistLines, $consumedTest, 'Nos', 1.0, 180.0
);
assert_true($mDupNew['item'] === null, 'CR01-COST-01: newly added duplicate product line must not reuse already-consumed historical line');
assert_true(
    resolve_bill_line_authoritative_cost_php(false, $mDupNew['item'], $pCostRowAfterCatalogRise, 1.0, 1.0, 5.0) === 150.0,
    'CR01-COST-01: newly added duplicate line uses authoritative current catalog ₹150'
);

// Quantity changes: decrease keeps ₹100/unit, increase blends original 1*100 + added 1*150 = 125/unit
assert_true(
    resolve_bill_line_authoritative_cost_php(false, ['qty' => 2.0, 'cost' => 100.0, 'persistedCost' => 100.0], $pCostRowAfterCatalogRise, 1.0, 1.0, 0.0) === 100.0,
    'CR01-COST-01: qty decrease keeps historical ₹100/unit cost basis'
);
assert_true(
    resolve_bill_line_authoritative_cost_php(false, ['qty' => 1.0, 'cost' => 100.0, 'persistedCost' => 100.0], $pCostRowAfterCatalogRise, 2.0, 2.0, 0.0) === 125.0,
    'CR01-COST-01: qty increase 1->2 blends persisted ₹100 + incremental ₹150 to ₹125/unit'
);

// Reordered duplicate product lines match by identity+qty rather than array index alone
$dupOld = [
    ['productId' => 'p-d', 'variantId' => '__base__', 'code' => 'D1', 'unit' => 'Nos', 'qty' => 2.0, 'rate' => 180.0, 'cost' => 100.0, 'persistedCost' => 100.0],
    ['productId' => 'p-d', 'variantId' => '__base__', 'code' => 'D1', 'unit' => 'Nos', 'qty' => 3.0, 'rate' => 200.0, 'cost' => 120.0, 'persistedCost' => 120.0],
];
$dupConsumed = [];
$swap0 = match_historical_bill_item_php(['productId' => 'p-d', 'variantId' => '__base__', 'code' => 'D1'], 0, $dupOld, $dupConsumed, 'Nos', 3.0, 200.0);
$swap1 = match_historical_bill_item_php(['productId' => 'p-d', 'variantId' => '__base__', 'code' => 'D1'], 1, $dupOld, $dupConsumed, 'Nos', 2.0, 180.0);
assert_true(
    (float) ($swap0['item']['cost'] ?? -1) === 120.0 && (float) ($swap1['item']['cost'] ?? -1) === 100.0,
    'CR01-COST-01: reordered duplicate product lines match original qty/rate costs accurately'
);

// COST-01-R1: Invoice-wide historical matching reserves exact matches before changed/added duplicate lines
$histSingleQty2 = [
    ['productId' => 'p-r1', 'variantId' => '__base__', 'code' => 'R1', 'unit' => 'Nos', 'qty' => 2.0, 'rate' => 180.0, 'cost' => 100.0, 'persistedCost' => 100.0],
];
$pR1Catalog = ['purchase_price' => 150.0];

// Arrangement A: Original 2 units, then New 1 unit => 2*100 + 1*150 = 350
$arrA = [
    ['productId' => 'p-r1', 'variantId' => '__base__', 'code' => 'R1', 'unit' => 'Nos', 'qty' => 2.0, 'rate' => 180.0],
    ['productId' => 'p-r1', 'variantId' => '__base__', 'code' => 'R1', 'unit' => 'Nos', 'qty' => 1.0, 'rate' => 180.0],
];
$matchA = match_historical_bill_items_invoice_wide_php($arrA, $histSingleQty2);
$costA0 = resolve_bill_line_authoritative_cost_php(false, $matchA[0], $pR1Catalog, 2.0, 2.0, 999.0);
$costA1 = resolve_bill_line_authoritative_cost_php(false, $matchA[1], $pR1Catalog, 1.0, 1.0, 999.0);
assert_true($costA0 === 100.0 && $costA1 === 150.0 && round($costA0 * 2 + $costA1 * 1, 2) === 350.0, 'COST-01-R1: Arrangement A [orig 2, new 1] total cost === 350');

// Arrangement B: New 1 unit prepended BEFORE Original 2 units => 1*150 + 2*100 = 350 (must NOT steal old qty=2 line!)
$arrB = [
    ['productId' => 'p-r1', 'variantId' => '__base__', 'code' => 'R1', 'unit' => 'Nos', 'qty' => 1.0, 'rate' => 180.0],
    ['productId' => 'p-r1', 'variantId' => '__base__', 'code' => 'R1', 'unit' => 'Nos', 'qty' => 2.0, 'rate' => 180.0],
];
$matchB = match_historical_bill_items_invoice_wide_php($arrB, $histSingleQty2);
$costB0 = resolve_bill_line_authoritative_cost_php(false, $matchB[0], $pR1Catalog, 1.0, 1.0, 999.0);
$costB1 = resolve_bill_line_authoritative_cost_php(false, $matchB[1], $pR1Catalog, 2.0, 2.0, 999.0);
assert_true($costB0 === 150.0 && $costB1 === 100.0 && round($costB0 * 1 + $costB1 * 2, 2) === 350.0, 'COST-01-R1: Arrangement B [new 1, orig 2] total cost === 350');

// Zero-cost & weighted unit safety across invoice-wide matching
$histMixedDup = [
    ['productId' => 'p-wt', 'variantId' => 'v-1', 'code' => 'W1', 'unit' => 'Kg', 'qty' => 0.25, 'rate' => 200.0, 'cost' => 100.0, 'persistedCost' => 100.0],
    ['productId' => 'p-z', 'variantId' => '__base__', 'code' => 'Z1', 'unit' => 'Nos', 'qty' => 2.0, 'rate' => 50.0, 'cost' => 0.0, 'persistedCost' => 0.0],
];
$inMixedDup = [
    ['productId' => 'p-z', 'variantId' => '__base__', 'code' => 'Z1', 'unit' => 'Nos', 'qty' => 1.0, 'rate' => 50.0],
    ['productId' => 'p-wt', 'variantId' => 'v-1', 'code' => 'W1', 'unit' => 'g', 'qty' => 250.0, 'rate' => 0.2],
    ['productId' => 'p-z', 'variantId' => '__base__', 'code' => 'Z1', 'unit' => 'Nos', 'qty' => 2.0, 'rate' => 50.0],
    ['productId' => 'p-wt', 'variantId' => 'v-1', 'code' => 'W1', 'unit' => 'Kg', 'qty' => 0.25, 'rate' => 200.0],
];
$matchMixed = match_historical_bill_items_invoice_wide_php($inMixedDup, $histMixedDup);
assert_true(
    $matchMixed[0] === null &&
    $matchMixed[1] === null &&
    (float) ($matchMixed[2]['cost'] ?? -1) === 0.0 &&
    (float) ($matchMixed[3]['cost'] ?? -1) === 100.0,
    'COST-01-R1: invoice-wide matching preserves zero cost, rejects Kg/g unit mismatch, and prevents prepended lines from stealing exact matches'
);

// Legacy historical item lacking explicit 'unit' still matches invoice-wide without error
$histLegacyNoUnit = [
    ['productId' => 'p-leg', 'variantId' => '__base__', 'code' => 'L1', 'qty' => 2.0, 'rate' => 180.0, 'cost' => 100.0, 'persistedCost' => 100.0],
];
$inLegacyArrB = [
    ['productId' => 'p-leg', 'variantId' => '__base__', 'code' => 'L1', 'unit' => 'Nos', 'qty' => 1.0, 'rate' => 180.0],
    ['productId' => 'p-leg', 'variantId' => '__base__', 'code' => 'L1', 'unit' => 'Nos', 'qty' => 2.0, 'rate' => 180.0],
];
$matchLeg = match_historical_bill_items_invoice_wide_php($inLegacyArrB, $histLegacyNoUnit);
assert_true(
    $matchLeg[0] === null && (float) ($matchLeg[1]['cost'] ?? -1) === 100.0,
    'COST-01-R1: legacy empty-unit historical lines reserve exact qty match without false unit failure'
);

// 7. Phase 3 security helper unit checks
assert_true(api_str('  hello world  ', 'TestField', 5) === 'hello', 'api_str must trim and enforce max length');
$apiStrThrew = false;
try {
    api_str(['nested' => 'bad'], 'BadField', 64);
} catch (InvalidArgumentException $e) {
    $apiStrThrew = true;
}
assert_true($apiStrThrew, 'api_str must reject non-scalar array payloads');

$leastPerms = default_permission_map(false);
$adminPerms = default_permission_map(true);
assert_true(count($leastPerms) === 32 && count($adminPerms) === 32, 'default_permission_map must define all 32 permission keys (including 6 Shop Manager permissions)');
assert_true(!in_array(true, array_values($leastPerms), true), 'default_permission_map(false) must deny all permissions by default');
assert_true(!in_array(false, array_values($adminPerms), true), 'default_permission_map(true) must grant all permissions for Admin');

$sampleSensitive = [
    'id' => 'bill-1',
    'billNo' => 'B-1',
    'costTotal' => 450.25,
    'nested' => ['purchasePrice' => 120, 'unitCost' => 95.5, 'safeName' => 'Rice'],
    'items' => [['code' => '101', 'rate' => 150, 'cost' => 100, 'persistedCost' => 99]],
];
$redacted = redact_financial_costs_recursive($sampleSensitive, false);
assert_true(
    !array_key_exists('costTotal', $redacted)
    && !array_key_exists('purchasePrice', $redacted['nested'])
    && !array_key_exists('unitCost', $redacted['nested'])
    && ($redacted['nested']['safeName'] ?? '') === 'Rice'
    && !array_key_exists('cost', $redacted['items'][0])
    && !array_key_exists('persistedCost', $redacted['items'][0]),
    'redact_financial_costs_recursive(false) must recursively strip cost & valuation keys while preserving non-cost data'
);
$unredacted = redact_financial_costs_recursive($sampleSensitive, true);
assert_true(isset($unredacted['costTotal']) && isset($unredacted['items'][0]['cost']), 'redact_financial_costs_recursive(true) preserves costs for Admin');

$fpA = canonicalize_for_fingerprint(['billNo' => 'SH1-1', 'ownerUsername' => 'QASHOP1', 'ownerShopId' => 'shop-1', 'netAmount' => 100]);
$fpB = canonicalize_for_fingerprint(['netAmount' => 100, 'billNo' => 'SH1-1']);
assert_true(json_encode($fpA) === json_encode($fpB), 'canonicalize_for_fingerprint strips transient owner metadata and normalizes key order');

// 8. Bounded deadlock retry & unknown commit outcome safety helpers (Phase 3 Closure)
$mockClass = new class () extends PDO {
    public int $begins = 0;
    public int $commits = 0;
    public int $rollbacks = 0;
    private bool $inTxFlag = false;
    public function __construct() {}
    public function beginTransaction(): bool { $this->begins++; $this->inTxFlag = true; return true; }
    public function commit(): bool { $this->commits++; $this->inTxFlag = false; return true; }
    public function rollBack(): bool { $this->rollbacks++; $this->inTxFlag = false; return true; }
    public function inTransaction(): bool { return $this->inTxFlag; }
};
$dlPdoMock = $mockClass;

$attemptCounter = 0;
$commitPendingMock = false;
$retryResult = run_with_deadlock_retry($dlPdoMock, static function (int $attempt) use ($dlPdoMock, &$attemptCounter, &$commitPendingMock): string {
    $attemptCounter = $attempt;
    $dlPdoMock->beginTransaction();
    if ($attempt === 1) {
        $e = new PDOException('Deadlock found', 40001);
        $e->errorInfo = ['40001', 1213, 'Deadlock found when trying to get lock'];
        throw $e;
    }
    if ($attempt === 2) {
        $e = new PDOException('Record changed', 1020);
        $e->errorInfo = ['HY000', 1020, 'Record has changed since last read in table customers'];
        throw $e;
    }
    $commitPendingMock = true;
    $dlPdoMock->commit();
    $commitPendingMock = false;
    return 'committed-once';
}, 4, $commitPendingMock);
assert_true($retryResult === 'committed-once' && $attemptCounter === 3 && $dlPdoMock->rollbacks === 2 && $dlPdoMock->commits === 1, 'run_with_deadlock_retry must roll back cleanly on 1213/1020 and commit once on recovery');

// Unknown commit outcome (08S01 / 2013) MUST NEVER blind-retry
$unkAttempts = 0;
$unkPending = false;
$unkThrew = false;
try {
    run_with_deadlock_retry($dlPdoMock, static function () use ($dlPdoMock, &$unkAttempts, &$unkPending): void {
        $unkAttempts++;
        $dlPdoMock->beginTransaction();
        $unkPending = true;
        $e = new PDOException('Lost connection during commit', 2013);
        $e->errorInfo = ['08S01', 2013, 'Lost connection to server during query'];
        throw $e;
    }, 4, $unkPending);
} catch (PDOException $e) {
    $unkThrew = true;
}
assert_true($unkThrew && $unkAttempts === 1, 'Unknown commit outcome (2013/08S01) must never blind-retry as a fresh mutation');

// Non-retryable validation errors (422) fail in 1 attempt
$valAttempts = 0;
$valThrew = false;
try {
    run_with_deadlock_retry($dlPdoMock, static function () use ($dlPdoMock, &$valAttempts): void {
        $valAttempts++;
        $dlPdoMock->beginTransaction();
        throw new InvalidArgumentException('Insufficient loyalty points.');
    }, 4);
} catch (InvalidArgumentException $e) {
    $valThrew = true;
}
assert_true($valThrew && $valAttempts === 1, 'Non-retryable validation error must not retry');

// Exhausted retries propagate cleanly after maxAttempts
$exAttempts = 0;
$exThrew = false;
try {
    run_with_deadlock_retry($dlPdoMock, static function () use ($dlPdoMock, &$exAttempts): void {
        $exAttempts++;
        $dlPdoMock->beginTransaction();
        $e = new PDOException('Persistent deadlock', 40001);
        $e->errorInfo = ['40001', 1213, 'Deadlock found'];
        throw $e;
    }, 3);
} catch (PDOException $e) {
    $exThrew = true;
}
assert_true($exThrew && $exAttempts === 3, 'Deadlock retry loop must be strictly bounded to maxAttempts');

// Clean up any leftover rollback tx state on mock
if ($dlPdoMock->inTransaction()) {
    $dlPdoMock->rollBack();
}

// Verify DER -> P1363 ECDSA helper produces exact 64 bytes when fed synthetic ASN.1 DER
$fakeR = str_repeat("\x11", 32);
$fakeS = str_repeat("\x22", 32);
$fakeDer = "\x30\x44\x02\x20" . $fakeR . "\x02\x20" . $fakeS;
$p1363 = der_ecdsa_p256_to_p1363($fakeDer);
assert_true($p1363 === ($fakeR . $fakeS) && strlen($p1363) === 64, 'der_ecdsa_p256_to_p1363 must convert ASN.1 DER signature to 64-byte raw P1363');

// 9. Canonical contract fingerprint determinism, {} vs [] distinction, Unicode, negatives & 6-decimal precision
$fpEmptyObj = compute_contract_fingerprint('upsert_product', json_decode('{"product":{"shopRates":{}}}', false));
$fpEmptyArr = compute_contract_fingerprint('upsert_product', json_decode('{"product":{"shopRates":[]}}', false));
assert_true($fpEmptyObj !== $fpEmptyArr, 'compute_contract_fingerprint must distinguish empty object {} from empty array []');

$fpOrderedA = compute_contract_fingerprint('pos_bill', json_decode(
    '{"b":12.345678,"a":-12.5,"tamil":"பாசுமதி அரிசி","nested":{"z":{},"a":[]},"operationId":"op-1","localSeq":1,"deviceId":"d1"}',
    false
));
$fpOrderedB = compute_contract_fingerprint('pos_bill', json_decode(
    '{"nested":{"a":[],"z":{}},"tamil":"பாசுமதி அரிசி","a":-12.5,"b":12.345678,"operationId":"op-999","localSeq":99,"deviceId":"d2","contractVersion":"1.0","expectedRevision":42}',
    false
));
assert_true($fpOrderedA === $fpOrderedB && strlen($fpOrderedA) === 64, 'compute_contract_fingerprint must canonicalize nested key order and ignore volatile keys');

$all13OpTypes = [
    'pos_bill', 'purchase_inward', 'allocate_stock', 'return_to_hq',
    'shop_transfer', 'collect_udhar', 'cancel_return_bill', 'vendor_payment',
    'record_pos_event', 'upsert_customer', 'upsert_product', 'upsert_shop_rates', 'stock_adjust',
];
$seenOpHashes = [];
foreach ($all13OpTypes as $opT) {
    $h = compute_contract_fingerprint($opT, json_decode('{"rate":12.345678,"cost":0.000789,"note":"பாசுமதி அரிசி","delta":-12.5,"meta":{},"tags":[]}', false));
    assert_true(preg_match('/^[a-f0-9]{64}$/', $h) === 1, "Fingerprint for {$opT} must be 64-char hex");
    assert_true(!isset($seenOpHashes[$h]), "Distinct opType {$opT} must produce distinct fingerprint");
    $seenOpHashes[$h] = true;
}

// v1.21.3: Confirmed legacy GST slab mapping ('T1' -> 'TAX-5', 'T4' -> 'TAX-18') & uncertain-slab preservation
$prodStyleSlabs = [
    'TAX-0' => ['id' => 'TAX-0', 'cgst' => 0, 'sgst' => 0, 'cess' => 0, 'tax_classification' => 'EXEMPT'],
    'TAX-5' => ['id' => 'TAX-5', 'cgst' => 2.5, 'sgst' => 2.5, 'cess' => 0, 'tax_classification' => 'TAXABLE'],
    'TAX-18' => ['id' => 'TAX-18', 'cgst' => 9, 'sgst' => 9, 'cess' => 0, 'tax_classification' => 'TAXABLE'],
];
$legacyConfirmedMap = resolve_confirmed_legacy_gst_slab_map($prodStyleSlabs);
assert_true($legacyConfirmedMap === ['T1' => 'TAX-5', 'T4' => 'TAX-18'], 'Confirmed legacy map must resolve T1->TAX-5 and T4->TAX-18 when targets match');

$slabsWithActiveT1 = $prodStyleSlabs + ['T1' => ['id' => 'T1', 'cgst' => 2.5, 'sgst' => 2.5, 'cess' => 0, 'tax_classification' => 'TAXABLE']];
assert_true(resolve_confirmed_legacy_gst_slab_map($slabsWithActiveT1) === ['T4' => 'TAX-18'], 'Must NOT overwrite T1 when T1 is an active slab in tax_slabs');

$slabsWrongRate = [
    'TAX-5' => ['id' => 'TAX-5', 'cgst' => 6, 'sgst' => 6, 'cess' => 0, 'tax_classification' => 'TAXABLE'],
    'TAX-18' => ['id' => 'TAX-18', 'cgst' => 14, 'sgst' => 14, 'cess' => 0, 'tax_classification' => 'TAXABLE'],
];
assert_true(resolve_confirmed_legacy_gst_slab_map($slabsWrongRate) === [], 'Must refuse mapping when target TAX-5/TAX-18 rates do not match 5%/18%');

$mappedVariantsRes = apply_legacy_gst_mapping_to_variants([
    ['id' => 'v1', 'code' => '1-S1', 'taxSlabId' => 'T1'],
    ['id' => 'v2', 'code' => '2-S1', 'taxSlabId' => 'T4'],
    ['id' => 'v3', 'code' => '613-S1', 'taxSlabId' => ''],
    ['id' => 'v4', 'code' => '611-S1', 'taxSlabId' => 'TAX-0'],
    ['id' => 'v5', 'code' => '99-S1', 'taxSlabId' => 'UNKNOWN-99'],
], $legacyConfirmedMap);
assert_true($mappedVariantsRes['changedCount'] === 2, 'Only T1 and T4 variants must be migrated; empty/TAX-0/unknown left untouched');
assert_true(
    $mappedVariantsRes['variants'][0]['taxSlabId'] === 'TAX-5'
    && $mappedVariantsRes['variants'][1]['taxSlabId'] === 'TAX-18'
    && $mappedVariantsRes['variants'][2]['taxSlabId'] === ''
    && $mappedVariantsRes['variants'][3]['taxSlabId'] === 'TAX-0'
    && $mappedVariantsRes['variants'][4]['taxSlabId'] === 'UNKNOWN-99',
    'Variant legacy GST mapping must rewrite confirmed legacy slabs without guessing uncertain slabs'
);

// CR-03 Universal UOM: Bag = 10 Kg, Can = 5 L, Tin = 15 Kg, meta payload round-trip & EB tariff math
assert_true(is_pack_container_token_php('tin'), 'Custom packaging container "Tin" must be recognized');
assert_true(is_pack_container_token_php('can'), 'Packaging container "Can" must be recognized');

$ratioBagKg = get_unit_factor_ratio_php('Kg', 'Bag', 10.0, [], null, 'Kg');
assert_true(abs(($ratioBagKg['num'] / $ratioBagKg['den']) - 0.1) < 1e-8, '1 Kg inside 10 Kg Bag = 0.1 Bag');
$ratioBagG = get_unit_factor_ratio_php('g', 'Bag', 10.0, [], null, 'Kg');
assert_true(abs(($ratioBagG['num'] / $ratioBagG['den']) - 0.0001) < 1e-9, '1 g inside 10 Kg Bag = 0.0001 Bag (500g = 0.05 Bag)');
$ratioCanMl = get_unit_factor_ratio_php('ml', 'Can', 5.0, [], null, 'L');
assert_true(abs(($ratioCanMl['num'] / $ratioCanMl['den']) - 0.0002) < 1e-9, '1 ml inside 5 L Can = 0.0002 Can (500ml = 0.1 Can)');
$ratioBoxPcs = get_unit_factor_ratio_php('Pcs', 'Box', 60.0, [], null, 'Pcs');
assert_true(abs(($ratioBoxPcs['num'] / $ratioBoxPcs['den']) - (1.0 / 60.0)) < 1e-8, '1 Pcs inside 60 Pcs Box = 1/60 Box');

$metaJson = encode_product_meta_payload([
    'packContentQty' => 10,
    'packContentUnit' => 'Kg',
    'packContentUnitId' => 'U-01',
    'uomConfigStatus' => 'resolved',
    'extraRates' => [],
    'variants' => [],
]);
$metaDecoded = decode_product_meta_payload($metaJson);
assert_true((float) ($metaDecoded['packContentQty'] ?? 0) === 10.0 && ($metaDecoded['packContentUnit'] ?? '') === 'Kg' && ($metaDecoded['packContentUnitId'] ?? '') === 'U-01', 'CR-03 packContent metadata must survive encode/decode round-trip');

require_once __DIR__ . '/../api/db.php';

$ebFlat = cr03_compute_eb_totals_php([
    'tariffType' => 'Flat',
    'flatRatePerUnit' => 7.50,
    'fixedMonthlyCharge' => 100.0,
    'dutyPercent' => 10.0,
    'additionalSurcharge' => 25.0,
], 1200.0, 1400.0);
assert_true((float) $ebFlat['unitsConsumed'] === 200.0 && (float) $ebFlat['energyCharges'] === 1500.0 && (float) $ebFlat['dutyAmount'] === 160.0 && (float) $ebFlat['totalBillAmount'] === 1785.0, 'CR-03 Flat EB calculator must compute exact charges dynamically');

$ebSlab = cr03_compute_eb_totals_php([
    'tariffType' => 'Slab',
    'slabs' => [
        ['fromUnit' => 0, 'toUnit' => 100, 'ratePerUnit' => 4.5],
        ['fromUnit' => 100, 'toUnit' => 300, 'ratePerUnit' => 6.0],
        ['fromUnit' => 300, 'toUnit' => null, 'ratePerUnit' => 8.0],
    ],
    'fixedMonthlyCharge' => 50.0,
    'dutyPercent' => 0.0,
    'additionalSurcharge' => 0.0,
], 1000.0, 1350.0);
// 100*4.5=450 + 200*6=1200 + 50*8=400 = 2050 energy + 50 fixed = 2100
assert_true((float) $ebSlab['unitsConsumed'] === 350.0 && (float) $ebSlab['energyCharges'] === 2050.0 && (float) $ebSlab['totalBillAmount'] === 2100.0, 'CR-03 Multi-Slab EB calculator must bracket units cleanly');

$ebOverlapThrew = false;
try {
    cr03_compute_eb_totals_php([
        'tariffType' => 'Slab',
        'slabs' => [
            ['fromUnit' => 0, 'toUnit' => 150, 'ratePerUnit' => 5.0],
            ['fromUnit' => 100, 'toUnit' => null, 'ratePerUnit' => 7.0],
        ],
    ], 100.0, 200.0);
} catch (InvalidArgumentException $e) {
    $ebOverlapThrew = true;
}
assert_true($ebOverlapThrew, 'CR-03 Overlapping EB slabs must be rejected');

$ebNegThrew = false;
try {
    cr03_compute_eb_totals_php(['tariffType' => 'Flat', 'flatRatePerUnit' => 5.0], 500.0, 400.0);
} catch (InvalidArgumentException $e) {
    $ebNegThrew = true;
}
assert_true($ebNegThrew, 'CR-03 Current meter reading < previous reading must be rejected');

// CR-04 P0 Vimbar (5 Box x 60 Pcs @ ₹1000/Box) purchase normalization & discrete quantity safety
$vimPurchaseCalc = compute_purchase_receiving_totals([
    'baseUnit' => 'Pcs',
    'baseUnitId' => 'U-05',
    'boxSize' => 60,
    'packCount' => 5,
    'selectedUnit' => 'Box',
    'costPerSelectedUnit' => 1000,
    'taxAmount' => 0,
    'otherCharges' => 0,
    'paidAmount' => 5000,
]);
assert_true($vimPurchaseCalc['totalUnitsAdded'] === 300.0, 'CR-04 Vimbar: 5 Box (60 Pcs/Box) = 300 Pcs');
assert_true($vimPurchaseCalc['selectedUnitCost'] === 1000.0 && abs($vimPurchaseCalc['costPerUnit'] - (1000.0 / 60.0)) < 0.01, 'CR-04 Vimbar: cost per normalized Pcs preserved accurately');
assert_true($vimPurchaseCalc['totalAmount'] === 5000.0 && $vimPurchaseCalc['dueAmount'] === 0.0 && $vimPurchaseCalc['paymentStatus'] === 'PAID', 'CR-04 Vimbar: full payment totals exact');

$vimFracPcsCaught = false;
try {
    compute_purchase_receiving_totals([
        'baseUnit' => 'Pcs',
        'boxSize' => 60,
        'packCount' => 0.5,
        'selectedUnit' => 'Pcs',
        'costPerSelectedUnit' => 20,
        'paidAmount' => 0,
    ]);
} catch (InvalidArgumentException $e) {
    $vimFracPcsCaught = true;
}
assert_true($vimFracPcsCaught, 'CR-04 Vimbar: fractional Pcs receipt rejected');

$vimFracBaseBoxCaught = false;
try {
    compute_purchase_receiving_totals([
        'baseUnit' => 'Pcs',
        'boxSize' => 60,
        'packCount' => 0.005,
        'selectedUnit' => 'Box',
        'costPerSelectedUnit' => 1000,
        'paidAmount' => 0,
    ]);
} catch (InvalidArgumentException $e) {
    $vimFracBaseBoxCaught = true;
}
assert_true($vimFracBaseBoxCaught, 'CR-04 Vimbar: Box receipt resulting in fractional Pcs stock (0.005 Box = 0.3 Pcs) rejected');

$vimPosFracBoxCaught = false;
try {
    validate_selling_quantity_for_unit(1.5, 'Box', 'Cart item quantity');
} catch (InvalidArgumentException $e) {
    $vimPosFracBoxCaught = true;
}
assert_true($vimPosFracBoxCaught, 'CR-04 Vimbar: fractional discrete Box (1.5 Box) rejected in POS billing');

echo "All PHP stock_rules & security unit tests passed (CR-04 + CR-03 + regression suite).\n";
