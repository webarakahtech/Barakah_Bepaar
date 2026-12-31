import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
const useSafeLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;
import { Customer, PaymentDetails, PosPaymentMode, UpiSlotId } from '../types';
import { UpiAccountConfig } from '../lib/shopStore';
import {
  buildNextCustomerCode,
  computeCreditAllocationBreakdown,
  computeGPayCashSplitBreakdown,
  findCustomerByPhone,
  normalizePhoneDigits
} from '../lib/posBillingHelpers';
import { isPaymentAuthorizedForCashDrawer, loadHardwareSettings } from '../lib/hardwareBridge';
import { useModalFocusTrap } from '../lib/useModalFocusTrap';
import '../styles/classicTheme.css';

export type WizardStep = 'credit_ask' | 'credit_details' | 'gpay_ask' | 'gpay_details';

export interface EnterWizardSubmitPayload {
  payment: PaymentDetails;
  matchedCustomer?: Customer;
  newCustomerDraft?: {
    code: string;
    name: string;
    phone1: string;
  };
}

interface PosEnterPaymentWizardProps {
  isOpen: boolean;
  netAmount: number;
  customers: Customer[];
  activeCustomer: Customer;
  upiAccounts: UpiAccountConfig[];
  canAddCustomer: boolean;
  isOnline: boolean;
  initialPayment?: PaymentDetails | null;
  onClose: () => void;
  onOpenOtherPaymentModal: () => void;
  onFinalize: (payload: EnterWizardSubmitPayload) => Promise<{ ok: boolean; error?: string }>;
}

export const PosEnterPaymentWizard: React.FC<PosEnterPaymentWizardProps> = ({
  isOpen,
  netAmount,
  customers,
  activeCustomer,
  upiAccounts,
  canAddCustomer,
  isOnline,
  initialPayment,
  onClose,
  onOpenOtherPaymentModal,
  onFinalize
}) => {
  const modalRef = useRef<HTMLDivElement>(null);
  const creditNoBtnRef = useRef<HTMLButtonElement>(null);
  const creditYesBtnRef = useRef<HTMLButtonElement>(null);
  const creditAmtRef = useRef<HTMLInputElement>(null);
  const creditPhoneRef = useRef<HTMLInputElement>(null);
  const creditNameRef = useRef<HTMLInputElement>(null);
  const creditSubmitRef = useRef<HTMLButtonElement>(null);
  const gpayNoBtnRef = useRef<HTMLButtonElement>(null);
  const gpayYesBtnRef = useRef<HTMLButtonElement>(null);
  const gpayAmtRef = useRef<HTMLInputElement>(null);
  const cashAmtRef = useRef<HTMLInputElement>(null);
  const gpaySubmitRef = useRef<HTMLButtonElement>(null);

  const submitLockRef = useRef(false);
  const wasOpenRef = useRef(false);
  const [step, setStep] = useState<WizardStep>('credit_ask');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');

  // Credit popup state (CR-02-05)
  const [creditInput, setCreditInput] = useState(netAmount.toFixed(2));
  const [upfrontMode, setUpfrontMode] = useState<'CASH' | 'UPI' | 'CARD'>('CASH');
  const [upiSlot, setUpiSlot] = useState<UpiSlotId>(upiAccounts[0]?.id || 'UPI_1');
  const [phoneInput, setPhoneInput] = useState('');
  const [nameInput, setNameInput] = useState('');
  const [matchedCustomer, setMatchedCustomer] = useState<Customer | undefined>(undefined);

  // GPay + Cash popup state (CR-02-06)
  const [gpayInput, setGpayInput] = useState(netAmount.toFixed(2));
  const [cashInput, setCashInput] = useState('0.00');
  const [gpaySplitTouched, setGpaySplitTouched] = useState(false);

  // Initialize fresh state strictly on closed -> open transition BEFORE paint so stale steps never flash
  useSafeLayoutEffect(() => {
    if (!isOpen) {
      wasOpenRef.current = false;
      return;
    }
    if (wasOpenRef.current) {
      return;
    }
    wasOpenRef.current = true;
    submitLockRef.current = false;
    setIsSubmitting(false);
    setErrorMsg('');
    setStep('credit_ask');

    const defaultSlot = initialPayment?.upiSlot || upiAccounts[0]?.id || 'UPI_1';
    setUpiSlot(defaultSlot);

    const hasPriorCustomer = activeCustomer && activeCustomer.code.toUpperCase() !== 'F1';
    setMatchedCustomer(hasPriorCustomer ? activeCustomer : undefined);
    setPhoneInput(hasPriorCustomer ? (activeCustomer.phone1 || '') : '');
    setNameInput(hasPriorCustomer ? activeCustomer.name : '');

    const priorCredit =
      initialPayment?.mode === 'CREDIT'
        ? netAmount
        : initialPayment?.split?.creditAmount && initialPayment.split.creditAmount > 0
          ? initialPayment.split.creditAmount
          : netAmount;
    setCreditInput(Math.min(netAmount, priorCredit).toFixed(2));

    if (initialPayment?.split && initialPayment.split.upiAmount > 0) {
      setUpfrontMode('UPI');
    } else if (initialPayment?.split && initialPayment.split.cardAmount > 0) {
      setUpfrontMode('CARD');
    } else {
      setUpfrontMode('CASH');
    }

    if (initialPayment?.mode === 'SPLIT' && initialPayment.split) {
      setGpayInput((initialPayment.split.upiAmount || 0).toFixed(2));
      setCashInput((initialPayment.split.cashAmount || 0).toFixed(2));
    } else {
      setGpayInput(netAmount.toFixed(2));
      setCashInput('0.00');
    }
    setGpaySplitTouched(false);
  }, [isOpen, netAmount, activeCustomer, initialPayment, upiAccounts]);

  // Focus appropriate primary control cleanly on step transitions without stealing focus asynchronously
  useSafeLayoutEffect(() => {
    if (!isOpen) return;
    const shouldFocusDefaultControl = () => {
      const active = document.activeElement;
      return !active || active === document.body || active === modalRef.current || !modalRef.current?.contains(active);
    };
    if (step === 'credit_details') {
      if (shouldFocusDefaultControl()) {
        creditAmtRef.current?.focus();
        creditAmtRef.current?.select();
      }
      return;
    }
    if (step === 'gpay_details') {
      if (shouldFocusDefaultControl()) {
        gpayAmtRef.current?.focus();
        gpayAmtRef.current?.select();
      }
      return;
    }
    const id = requestAnimationFrame(() => {
      if (!shouldFocusDefaultControl()) return;
      if (step === 'credit_ask') {
        creditNoBtnRef.current?.focus();
      } else if (step === 'gpay_ask') {
        gpayNoBtnRef.current?.focus();
      }
    });
    return () => cancelAnimationFrame(id);
  }, [isOpen, step]);

  useModalFocusTrap({
    isOpen,
    containerRef: modalRef,
    initialFocusRef: creditNoBtnRef,
    higherModalSelector: '[data-bb-top-modal="pos-dialog"]',
    onClose,
    onKeyDown: e => {
      if (e.key === 'F2' && (step === 'credit_ask' || step === 'gpay_ask')) {
        e.preventDefault();
        e.stopPropagation();
        onOpenOtherPaymentModal();
        return true;
      }
      if ((step === 'credit_ask' || step === 'gpay_ask') && !e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const lower = e.key.toLowerCase();
        if (lower === 'y') {
          e.preventDefault();
          e.stopPropagation();
          setStep(step === 'credit_ask' ? 'credit_details' : 'gpay_details');
          return true;
        }
        if (lower === 'n') {
          e.preventDefault();
          e.stopPropagation();
          if (step === 'credit_ask') {
            setStep('gpay_ask');
          } else {
            void runFinalizeOnce({
              payment: {
                mode: 'CASH',
                amount: netAmount,
                paidAmount: netAmount,
                changeAmount: 0
              }
            });
          }
          return true;
        }
      }
      if (e.repeat && e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        return true;
      }
      return false;
    }
  });

  if (!isOpen) return null;

  const selectedUpiCfg = upiAccounts.find(a => a.id === upiSlot) || upiAccounts[0];
  const creditCalc = computeCreditAllocationBreakdown(netAmount, creditInput);
  const gpayCalc = computeGPayCashSplitBreakdown(netAmount, gpayInput, cashInput);
  const hwSettings = loadHardwareSettings();
  const creditDrawerAuthorized =
    hwSettings.cashDrawerEnabled &&
    isPaymentAuthorizedForCashDrawer({
      paymentMode: creditCalc.isFullCredit ? 'CREDIT' : upfrontMode === 'CASH' ? 'SPLIT' : upfrontMode,
      cashAmount: !creditCalc.isFullCredit && upfrontMode === 'CASH' ? creditCalc.payableNowAmount : 0,
      isEstimate: false,
      openDrawerOnCashOnly: hwSettings.openDrawerOnCashOnly
    });
  const gpayAskCashAuthorized =
    hwSettings.cashDrawerEnabled &&
    isPaymentAuthorizedForCashDrawer({
      paymentMode: 'CASH',
      cashAmount: netAmount,
      isEstimate: false,
      openDrawerOnCashOnly: hwSettings.openDrawerOnCashOnly
    });
  const gpayDetailsDrawerAuthorized =
    hwSettings.cashDrawerEnabled &&
    isPaymentAuthorizedForCashDrawer({
      paymentMode: gpayCalc.mode,
      cashAmount: gpayCalc.cashAmount,
      isEstimate: false,
      openDrawerOnCashOnly: hwSettings.openDrawerOnCashOnly
    });

  const runFinalizeOnce = async (payload: EnterWizardSubmitPayload) => {
    if (submitLockRef.current || isSubmitting) return;
    submitLockRef.current = true;
    setIsSubmitting(true);
    setErrorMsg('');
    try {
      const res = await onFinalize(payload);
      if (!res.ok) {
        setErrorMsg(res.error || 'Unable to save invoice.');
        submitLockRef.current = false;
        setIsSubmitting(false);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to save invoice.');
      submitLockRef.current = false;
      setIsSubmitting(false);
    }
  };

  const handlePhoneChange = (raw: string) => {
    setPhoneInput(raw);
    setErrorMsg('');
    const found = findCustomerByPhone(customers, raw);
    if (found) {
      setMatchedCustomer(found);
      setNameInput(found.name);
      return;
    }
    const normRaw = normalizePhoneDigits(raw);
    if (
      matchedCustomer &&
      normalizePhoneDigits(matchedCustomer.phone1) !== normRaw &&
      normalizePhoneDigits(matchedCustomer.phone2) !== normRaw
    ) {
      // Only detach matched customer if cashier changed away from that customer's phone
      if (raw.trim() !== (matchedCustomer.phone1 || '').trim() && raw.trim() !== (matchedCustomer.phone2 || '').trim()) {
        setMatchedCustomer(undefined);
      }
    }
  };

  const handleSubmitCredit = () => {
    if (submitLockRef.current || isSubmitting) return;
    if (!creditCalc.valid) {
      setErrorMsg(creditCalc.error || 'Invalid credit amount.');
      creditAmtRef.current?.focus();
      return;
    }
    const cleanPhone = phoneInput.trim();
    const cleanName = nameInput.trim();
    const phoneLookup = findCustomerByPhone(customers, cleanPhone);
    const resolvedExisting =
      phoneLookup ||
      (matchedCustomer && matchedCustomer.code.toUpperCase() !== 'F1' ? matchedCustomer : undefined);

    if (!resolvedExisting) {
      if (normalizePhoneDigits(cleanPhone).length < 7) {
        setErrorMsg('வாடிக்கையாளர் தொலைபேசி எண் தேவை (குறைந்தது 7 இலக்கங்கள்). Customer phone number required for Credit.');
        creditPhoneRef.current?.focus();
        return;
      }
      if (!cleanName) {
        setErrorMsg('வாடிக்கையாளர் பெயர் தேவை. Customer name is required for Credit.');
        creditNameRef.current?.focus();
        return;
      }
      if (!canAddCustomer) {
        setErrorMsg('Permission denied: Add Customer permission is required to register a new credit customer.');
        return;
      }
      if (!isOnline) {
        setErrorMsg('Online connection required: New credit customers cannot be registered securely while offline.');
        return;
      }
    }

    const payableNow = creditCalc.payableNowAmount;
    const creditAmt = creditCalc.creditAmount;
    const payment: PaymentDetails =
      creditCalc.isFullCredit
        ? {
            mode: 'CREDIT',
            amount: netAmount,
            paidAmount: 0,
            changeAmount: 0
          }
        : {
            mode: 'SPLIT',
            amount: netAmount,
            paidAmount: payableNow,
            changeAmount: 0,
            ...(upfrontMode === 'UPI' ? { upiSlot, upiLabel: selectedUpiCfg?.label || upiSlot } : {}),
            split: {
              cashAmount: upfrontMode === 'CASH' ? payableNow : 0,
              upiAmount: upfrontMode === 'UPI' ? payableNow : 0,
              ...(upfrontMode === 'UPI' ? { upiSlot, upiLabel: selectedUpiCfg?.label || upiSlot } : {}),
              cardAmount: upfrontMode === 'CARD' ? payableNow : 0,
              creditAmount: creditAmt
            }
          };

    if (resolvedExisting) {
      void runFinalizeOnce({
        payment,
        matchedCustomer: resolvedExisting
      });
      return;
    }

    const nextCode = buildNextCustomerCode(customers, cleanPhone);
    void runFinalizeOnce({
      payment,
      newCustomerDraft: {
        code: nextCode,
        name: cleanName,
        phone1: cleanPhone
      }
    });
  };

  const handleSubmitFullCash = () => {
    void runFinalizeOnce({
      payment: {
        mode: 'CASH',
        amount: netAmount,
        paidAmount: netAmount,
        changeAmount: 0
      }
    });
  };

  const handleGpayAmountChange = (raw: string) => {
    setGpayInput(raw);
    setErrorMsg('');
    const num = Number(raw);
    if (Number.isFinite(num) && num >= 0 && num <= netAmount + 0.001) {
      const autoSplit = computeGPayCashSplitBreakdown(netAmount, num);
      setCashInput(autoSplit.cashAmount.toFixed(2));
      setGpaySplitTouched(autoSplit.cashPaise > 0);
    } else {
      setGpaySplitTouched(true);
    }
  };

  const handleSubmitGPay = () => {
    if (submitLockRef.current || isSubmitting) return;
    if (!gpayCalc.valid) {
      setErrorMsg(gpayCalc.error || 'GPay + Cash must match total payable amount.');
      return;
    }
    const payment: PaymentDetails =
      gpayCalc.mode === 'UPI'
        ? {
            mode: 'UPI',
            amount: netAmount,
            paidAmount: netAmount,
            changeAmount: 0,
            upiSlot,
            upiLabel: selectedUpiCfg?.label || upiSlot
          }
        : gpayCalc.mode === 'CASH'
          ? {
              mode: 'CASH',
              amount: netAmount,
              paidAmount: netAmount,
              changeAmount: 0
            }
          : {
              mode: 'SPLIT',
              amount: netAmount,
              paidAmount: netAmount,
              changeAmount: 0,
              upiSlot,
              upiLabel: selectedUpiCfg?.label || upiSlot,
              split: {
                cashAmount: gpayCalc.cashAmount,
                upiAmount: gpayCalc.gpayAmount,
                upiSlot,
                upiLabel: selectedUpiCfg?.label || upiSlot,
                cardAmount: 0,
                creditAmount: 0
              }
            };

    void runFinalizeOnce({ payment });
  };

  const handleTwoChoiceKeys = (
    current: 'no' | 'yes',
    noRef: React.RefObject<HTMLButtonElement | null>,
    yesRef: React.RefObject<HTMLButtonElement | null>,
    onNo: () => void,
    onYes: () => void
  ) => (e: React.KeyboardEvent<HTMLButtonElement>) => {
    if (e.repeat) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown' || (current === 'no' && e.key === 'ArrowLeft')) {
      e.preventDefault();
      e.stopPropagation();
      if (current === 'no') yesRef.current?.focus();
      else noRef.current?.focus();
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
      e.preventDefault();
      e.stopPropagation();
      if (current === 'yes') noRef.current?.focus();
      else yesRef.current?.focus();
    } else if (e.key === 'y' || e.key === 'Y') {
      e.preventDefault();
      e.stopPropagation();
      onYes();
    } else if (e.key === 'n' || e.key === 'N') {
      e.preventDefault();
      e.stopPropagation();
      onNo();
    }
  };

  return (
    <div className="win-modal-overlay" style={{ background: 'rgba(15, 23, 42, 0.35)' }}>
      <div
        ref={modalRef}
        role="dialog"
        aria-modal="true"
        aria-label={
          step === 'credit_ask'
            ? 'Credit Confirmation'
            : step === 'credit_details'
              ? 'Credit Customer Details'
              : step === 'gpay_ask'
                ? 'GPay Confirmation'
                : 'GPay and Cash Split'
        }
        tabIndex={-1}
        className="win-modal-window"
        style={{
          width: step === 'credit_details' || step === 'gpay_details' ? 'min(480px, 95vw)' : 'min(400px, 94vw)',
          background: '#FFFFFF',
          border: '2px solid #000080',
          boxShadow: '3px 4px 14px rgba(0,0,0,0.45)'
        }}
      >
        <div className="win-modal-titlebar">
          <span>
            {step === 'credit_ask'
              ? 'கட்டண உறுதிப்படுத்தல் · Step 1'
              : step === 'credit_details'
                ? 'கடன் விபரம் · Credit Details'
                : step === 'gpay_ask'
                  ? 'கட்டண முறை · Step 2'
                  : 'GPay / Cash விபரம்'}
          </span>
          <button type="button" aria-label="Close" className="win-control-btn" onClick={onClose}>✕</button>
        </div>

        <div style={{ padding: '14px 16px', fontFamily: "'Noto Sans Tamil', Tahoma, sans-serif" }}>
          {/* STEP 1: CREDIT QUESTION */}
          {step === 'credit_ask' && (
            <div>
              <div style={{ textAlign: 'center', fontSize: 12, color: '#475569', marginBottom: 4 }}>
                மொத்த பில் தொகை (Total Bill): <strong style={{ color: '#000080', fontSize: 15 }}>₹{netAmount.toFixed(2)}</strong>
              </div>
              <div style={{ textAlign: 'center', fontSize: 18, fontWeight: 'bold', color: '#000080', margin: '10px 0 4px 0' }}>
                இந்த கஸ்டமர் கடனா?
              </div>
              <div style={{ textAlign: 'center', fontSize: 11.5, color: '#64748B', marginBottom: 16 }}>
                Is this a Credit (Udhaar) customer?
              </div>
              <div style={{ display: 'flex', justifyContent: 'center', gap: 14 }}>
                <button
                  ref={creditNoBtnRef}
                  type="button"
                  data-testid="wizard-credit-no"
                  className="win-btn-classic"
                  style={{
                    minWidth: 120,
                    height: 34,
                    fontSize: 14,
                    fontWeight: 'bold',
                    background: '#DCFCE7',
                    border: '2px solid #16A34A',
                    color: '#14532D'
                  }}
                  onKeyDown={handleTwoChoiceKeys('no', creditNoBtnRef, creditYesBtnRef, () => setStep('gpay_ask'), () => setStep('credit_details'))}
                  onClick={() => setStep('gpay_ask')}
                >
                  இல்லை (No)
                </button>
                <button
                  ref={creditYesBtnRef}
                  type="button"
                  data-testid="wizard-credit-yes"
                  className="win-btn-classic"
                  style={{
                    minWidth: 120,
                    height: 34,
                    fontSize: 14,
                    fontWeight: 'bold',
                    background: '#FEF3C7',
                    border: '1px solid #D97706',
                    color: '#92400E'
                  }}
                  onKeyDown={handleTwoChoiceKeys('yes', creditNoBtnRef, creditYesBtnRef, () => setStep('gpay_ask'), () => setStep('credit_details'))}
                  onClick={() => setStep('credit_details')}
                >
                  ஆம் (Yes)
                </button>
              </div>
            </div>
          )}

          {/* STEP 1B: CREDIT DETAILS FORM (CR-02-05) */}
          {step === 'credit_details' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 9 }}>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 8, background: '#F8FAFC', border: '1px solid #CBD5E1', padding: 8 }}>
                <div>
                  <div style={{ fontSize: 10.5, fontWeight: 'bold', color: '#475569' }}>மொத்த பில் தொகை</div>
                  <div style={{ fontSize: 16, fontWeight: 'bold', color: '#000080' }}>₹{netAmount.toFixed(2)}</div>
                </div>
                <div>
                  <label htmlFor="wizard-credit-amt" style={{ display: 'block', fontSize: 10.5, fontWeight: 'bold', color: '#B45309' }}>
                    கடன் தொகை (₹)
                  </label>
                  <input
                    id="wizard-credit-amt"
                    ref={creditAmtRef}
                    data-testid="wizard-credit-amt"
                    type="number"
                    step="0.01"
                    min="0"
                    max={netAmount}
                    className="win-input-classic"
                    style={{ width: '100%', height: 26, fontSize: 14, fontWeight: 'bold' }}
                    value={creditInput}
                    onChange={e => { setCreditInput(e.target.value); setErrorMsg(''); }}
                    onKeyDown={e => {
                      if (e.key !== 'Enter') return;
                      e.preventDefault();
                      e.stopPropagation();
                      if (e.repeat) return;
                      if (!creditCalc.valid) {
                        setErrorMsg(creditCalc.error || 'Invalid credit amount.');
                        return;
                      }
                      creditPhoneRef.current?.focus();
                      creditPhoneRef.current?.select();
                    }}
                  />
                </div>
                <div>
                  <div style={{ fontSize: 10.5, fontWeight: 'bold', color: '#15803D' }}>செலுத்த வேண்டிய தொகை</div>
                  <div data-testid="wizard-payable-now" style={{ fontSize: 16, fontWeight: 'bold', color: '#15803D' }}>
                    ₹{creditCalc.payableNowAmount.toFixed(2)}
                  </div>
                </div>
              </div>

              {creditCalc.valid && creditCalc.payableNowPaise > 0 && (
                <div style={{ background: '#F0F9FF', border: '1px solid #7DD3FC', padding: 7 }}>
                  <div style={{ fontSize: 11, fontWeight: 'bold', color: '#0369A1', marginBottom: 4 }}>
                    இப்போது செலுத்தும் முறை (Method for ₹{creditCalc.payableNowAmount.toFixed(2)} paid now):
                  </div>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    {([
                      { id: 'CASH', label: 'Cash (ரொக்கம்)' },
                      { id: 'UPI', label: 'GPay / UPI' },
                      { id: 'CARD', label: 'Card' }
                    ] as const).map(m => (
                      <button
                        key={m.id}
                        type="button"
                        className="win-btn-classic"
                        onClick={() => setUpfrontMode(m.id)}
                        style={{
                          flex: 1,
                          minHeight: 26,
                          fontWeight: 'bold',
                          fontSize: 11,
                          background: upfrontMode === m.id ? '#000080' : '#ECE9D8',
                          color: upfrontMode === m.id ? '#FFFFFF' : '#000000'
                        }}
                      >
                        {m.label}
                      </button>
                    ))}
                  </div>
                  {upfrontMode === 'UPI' && (
                    <div style={{ display: 'flex', gap: 5, marginTop: 6 }}>
                      {upiAccounts.map(acc => (
                        <button
                          key={acc.id}
                          type="button"
                          className="win-btn-classic"
                          onClick={() => setUpiSlot(acc.id)}
                          style={{
                            flex: 1,
                            fontSize: 10.5,
                            fontWeight: 'bold',
                            background: upiSlot === acc.id ? '#0284C7' : '#FFFFFF',
                            color: upiSlot === acc.id ? '#FFFFFF' : '#0F172A'
                          }}
                        >
                          {acc.label}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, alignItems: 'end' }}>
                <div>
                  <label htmlFor="wizard-cust-phone" style={{ display: 'block', fontSize: 11, fontWeight: 'bold', color: '#000080', marginBottom: 2 }}>
                    வாடிக்கையாளர் தொலைபேசி எண்
                  </label>
                  <input
                    id="wizard-cust-phone"
                    ref={creditPhoneRef}
                    data-testid="wizard-cust-phone"
                    type="text"
                    placeholder="Phone No..."
                    className="win-input-classic"
                    style={{ width: '100%', height: 26, fontSize: 13, fontWeight: 'bold' }}
                    value={phoneInput}
                    onChange={e => handlePhoneChange(e.target.value)}
                    onKeyDown={e => {
                      if (e.key !== 'Enter') return;
                      e.preventDefault();
                      e.stopPropagation();
                      if (e.repeat) return;
                      const found = findCustomerByPhone(customers, phoneInput);
                      if (found) {
                        setMatchedCustomer(found);
                        setNameInput(found.name);
                        creditSubmitRef.current?.focus();
                      } else {
                        creditNameRef.current?.focus();
                        creditNameRef.current?.select();
                      }
                    }}
                  />
                </div>
                <div>
                  <label htmlFor="wizard-cust-name" style={{ display: 'block', fontSize: 11, fontWeight: 'bold', color: '#000080', marginBottom: 2 }}>
                    வாடிக்கையாளர் பெயர்
                  </label>
                  <input
                    id="wizard-cust-name"
                    ref={creditNameRef}
                    data-testid="wizard-cust-name"
                    type="text"
                    placeholder="Customer Name..."
                    readOnly={Boolean(matchedCustomer && matchedCustomer.code.toUpperCase() !== 'F1')}
                    className="win-input-classic"
                    style={{
                      width: '100%',
                      height: 26,
                      fontSize: 13,
                      fontWeight: 'bold',
                      background: matchedCustomer && matchedCustomer.code.toUpperCase() !== 'F1' ? '#F0FDF4' : '#FFFFFF'
                    }}
                    value={nameInput}
                    onChange={e => { setNameInput(e.target.value); setErrorMsg(''); }}
                    onKeyDown={e => {
                      if (e.key !== 'Enter') return;
                      e.preventDefault();
                      e.stopPropagation();
                      if (e.repeat) return;
                      handleSubmitCredit();
                    }}
                  />
                </div>
              </div>

              {matchedCustomer && matchedCustomer.code.toUpperCase() !== 'F1' ? (
                <div style={{ fontSize: 11, fontWeight: 'bold', color: '#15803D', background: '#DCFCE7', padding: '4px 8px', border: '1px solid #86EFAC' }}>
                  ✓ Existing Customer Matched: {matchedCustomer.name} ({matchedCustomer.code}) · Prev Balance ₹{matchedCustomer.balance.toFixed(2)}
                </div>
              ) : (
                <div
                  style={{
                    fontSize: 11,
                    fontWeight: 'bold',
                    padding: '4px 8px',
                    border: `1px solid ${!canAddCustomer || !isOnline ? '#FCA5A5' : '#BFDBFE'}`,
                    background: !canAddCustomer || !isOnline ? '#FEF2F2' : '#EFF6FF',
                    color: !canAddCustomer || !isOnline ? '#B91C1C' : '#1E40AF'
                  }}
                >
                  {!canAddCustomer
                    ? '⚠ Add Customer permission missing — only registered customers can take Credit.'
                    : !isOnline
                      ? '⚠ Offline mode: New customers must be registered online before billing Credit.'
                      : 'New customer will be created online with ₹0.00 opening debt before adding invoice credit.'}
                </div>
              )}

              {hwSettings.cashDrawerEnabled && (
                <div
                  data-testid="wizard-drawer-status"
                  style={{
                    fontSize: 10.5,
                    fontWeight: 600,
                    color: creditDrawerAuthorized ? '#166534' : '#475569',
                    background: creditDrawerAuthorized ? '#F0FDF4' : '#F8FAFC',
                    border: `1px solid ${creditDrawerAuthorized ? '#86EFAC' : '#CBD5E1'}`,
                    padding: '3px 8px'
                  }}
                >
                  {creditDrawerAuthorized
                    ? 'Cash Drawer: Opens on Save (Cash received upfront)'
                    : creditCalc.isFullCredit
                      ? 'Cash Drawer: Locked (Full Credit sale)'
                      : 'Cash Drawer: Stays closed (Non-cash upfront)'}
                </div>
              )}

              {errorMsg && (
                <div role="alert" style={{ fontSize: 11.5, fontWeight: 'bold', color: '#B91C1C', background: '#FEE2E2', padding: '5px 8px', border: '1px solid #EF4444' }}>
                  {errorMsg}
                </div>
              )}

              <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 4 }}>
                <button type="button" className="win-btn-classic" style={{ height: 28, padding: '0 10px' }} onClick={() => { setErrorMsg(''); setStep('credit_ask'); }}>
                  ← Back
                </button>
                <div style={{ display: 'flex', gap: 8 }}>
                  <button type="button" className="win-btn-classic" style={{ height: 28, padding: '0 10px' }} onClick={onClose}>
                    Cancel (Esc)
                  </button>
                  <button
                    ref={creditSubmitRef}
                    type="button"
                    data-testid="wizard-credit-save"
                    disabled={isSubmitting}
                    className="win-btn-classic"
                    style={{
                      height: 28,
                      padding: '0 14px',
                      fontWeight: 'bold',
                      background: '#DCFCE7',
                      color: '#14532D',
                      border: '1px solid #16A34A'
                    }}
                    onKeyDown={e => {
                      if (e.key === 'Enter' && e.repeat) {
                        e.preventDefault();
                        e.stopPropagation();
                      }
                    }}
                    onClick={handleSubmitCredit}
                  >
                    {isSubmitting ? 'Saving...' : 'சேமி & ரசீது (Save Credit Bill)'}
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* STEP 2: GPAY QUESTION (CR-02-06) */}
          {step === 'gpay_ask' && (
            <div>
              <div style={{ textAlign: 'center', fontSize: 12, color: '#475569', marginBottom: 4 }}>
                மொத்த பில் தொகை (Total Payable): <strong style={{ color: '#000080', fontSize: 15 }}>₹{netAmount.toFixed(2)}</strong>
              </div>
              <div style={{ textAlign: 'center', fontSize: 18, fontWeight: 'bold', color: '#000080', margin: '10px 0 4px 0' }}>
                இந்த கஸ்டமர் GPay ஆ?
              </div>
              <div style={{ textAlign: 'center', fontSize: 11.5, color: '#64748B', marginBottom: 16 }}>
                Select இல்லை for Cash or ஆம் for Full / Mixed GPay &amp; Cash
              </div>
              <div style={{ display: 'flex', justifyContent: 'center', gap: 14, marginBottom: 10 }}>
                <button
                  ref={gpayNoBtnRef}
                  type="button"
                  data-testid="wizard-gpay-no"
                  disabled={isSubmitting}
                  className="win-btn-classic"
                  style={{
                    minWidth: 120,
                    height: 34,
                    fontSize: 14,
                    fontWeight: 'bold',
                    background: '#DCFCE7',
                    border: '2px solid #16A34A',
                    color: '#14532D'
                  }}
                  onKeyDown={handleTwoChoiceKeys('no', gpayNoBtnRef, gpayYesBtnRef, handleSubmitFullCash, () => setStep('gpay_details'))}
                  onClick={handleSubmitFullCash}
                >
                  இல்லை (Cash)
                </button>
                <button
                  ref={gpayYesBtnRef}
                  type="button"
                  data-testid="wizard-gpay-yes"
                  disabled={isSubmitting}
                  className="win-btn-classic"
                  style={{
                    minWidth: 120,
                    height: 34,
                    fontSize: 14,
                    fontWeight: 'bold',
                    background: '#E0F2FE',
                    border: '1px solid #0284C7',
                    color: '#0369A1'
                  }}
                  onKeyDown={handleTwoChoiceKeys('yes', gpayNoBtnRef, gpayYesBtnRef, handleSubmitFullCash, () => setStep('gpay_details'))}
                  onClick={() => setStep('gpay_details')}
                >
                  ஆம் (GPay)
                </button>
              </div>
              {hwSettings.cashDrawerEnabled && (
                <div
                  data-testid="wizard-drawer-status"
                  style={{
                    fontSize: 10.5,
                    fontWeight: 600,
                    color: gpayAskCashAuthorized ? '#166534' : '#475569',
                    marginBottom: 6
                  }}
                >
                  {gpayAskCashAuthorized
                    ? 'Cash Drawer: Auto-opens on இல்லை (Cash) save'
                    : 'Cash Drawer: Disabled / Manual'}
                </div>
              )}
              {errorMsg && (
                <div role="alert" style={{ fontSize: 11.5, fontWeight: 'bold', color: '#B91C1C', background: '#FEE2E2', padding: '5px 8px', border: '1px solid #EF4444', marginBottom: 8 }}>
                  {errorMsg}
                </div>
              )}
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 8, paddingTop: 8, borderTop: '1px solid #E2E8F0' }}>
                <button type="button" className="win-btn-classic" style={{ fontSize: 11, height: 24, padding: '0 8px' }} onClick={() => setStep('credit_ask')}>
                  ← Back
                </button>
                <button type="button" className="win-btn-classic" style={{ fontSize: 11, height: 24, padding: '0 10px' }} onClick={onOpenOtherPaymentModal}>
                  Card / Split / Other (F2)
                </button>
              </div>
            </div>
          )}

          {/* STEP 2B: GPAY + CASH AMOUNTS (CR-02-06) */}
          {step === 'gpay_details' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div style={{ textAlign: 'center', fontSize: 12, color: '#475569' }}>
                மொத்த பில் தொகை (Payable Total): <strong style={{ color: '#000080', fontSize: 16 }}>₹{netAmount.toFixed(2)}</strong>
              </div>

              <div style={{ background: '#F0F9FF', border: '1px solid #7DD3FC', padding: 6 }}>
                <div style={{ fontSize: 10.5, fontWeight: 'bold', color: '#0369A1', marginBottom: 4 }}>UPI QR / Account:</div>
                <div style={{ display: 'flex', gap: 5 }}>
                  {upiAccounts.map(acc => (
                    <button
                      key={acc.id}
                      type="button"
                      className="win-btn-classic"
                      onClick={() => setUpiSlot(acc.id)}
                      style={{
                        flex: 1,
                        fontSize: 11,
                        fontWeight: 'bold',
                        background: upiSlot === acc.id ? '#0284C7' : '#FFFFFF',
                        color: upiSlot === acc.id ? '#FFFFFF' : '#0F172A'
                      }}
                    >
                      {acc.label}
                    </button>
                  ))}
                </div>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                <div>
                  <label htmlFor="wizard-gpay-amt" style={{ display: 'block', fontSize: 12, fontWeight: 'bold', color: '#0369A1', marginBottom: 3 }}>
                    GPay தொகை (₹)
                  </label>
                  <input
                    id="wizard-gpay-amt"
                    ref={gpayAmtRef}
                    data-testid="wizard-gpay-amt"
                    type="number"
                    step="0.01"
                    min="0"
                    className="win-input-classic"
                    style={{ width: '100%', height: 28, fontSize: 15, fontWeight: 'bold' }}
                    value={gpayInput}
                    onChange={e => handleGpayAmountChange(e.target.value)}
                    onKeyDown={e => {
                      if (e.key !== 'Enter') return;
                      e.preventDefault();
                      e.stopPropagation();
                      if (e.repeat) return;
                      if (gpaySplitTouched) {
                        cashAmtRef.current?.focus();
                        cashAmtRef.current?.select();
                      } else {
                        handleSubmitGPay();
                      }
                    }}
                  />
                </div>
                <div>
                  <label htmlFor="wizard-cash-amt" style={{ display: 'block', fontSize: 12, fontWeight: 'bold', color: '#15803D', marginBottom: 3 }}>
                    Cash தொகை (₹)
                  </label>
                  <input
                    id="wizard-cash-amt"
                    ref={cashAmtRef}
                    data-testid="wizard-cash-amt"
                    type="number"
                    step="0.01"
                    min="0"
                    className="win-input-classic"
                    style={{ width: '100%', height: 28, fontSize: 15, fontWeight: 'bold' }}
                    value={cashInput}
                    onChange={e => { setCashInput(e.target.value); setErrorMsg(''); }}
                    onKeyDown={e => {
                      if (e.key !== 'Enter') return;
                      e.preventDefault();
                      e.stopPropagation();
                      if (e.repeat) return;
                      handleSubmitGPay();
                    }}
                  />
                </div>
              </div>

              {hwSettings.cashDrawerEnabled && (
                <div
                  data-testid="wizard-drawer-status"
                  style={{
                    fontSize: 10.5,
                    fontWeight: 600,
                    color: gpayDetailsDrawerAuthorized ? '#166534' : '#475569',
                    background: gpayDetailsDrawerAuthorized ? '#F0FDF4' : '#F8FAFC',
                    border: `1px solid ${gpayDetailsDrawerAuthorized ? '#86EFAC' : '#CBD5E1'}`,
                    padding: '3px 8px'
                  }}
                >
                  {gpayDetailsDrawerAuthorized
                    ? `Cash Drawer: Opens on Save (Cash ₹${gpayCalc.cashAmount.toFixed(2)})`
                    : 'Cash Drawer: Locked (GPay / UPI only — ₹0 Cash)'}
                </div>
              )}

              {errorMsg && (
                <div role="alert" style={{ fontSize: 11.5, fontWeight: 'bold', color: '#B91C1C', background: '#FEE2E2', padding: '5px 8px', border: '1px solid #EF4444' }}>
                  {errorMsg}
                </div>
              )}

              <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 4 }}>
                <button type="button" className="win-btn-classic" style={{ height: 28, padding: '0 10px' }} onClick={() => { setErrorMsg(''); setStep('gpay_ask'); }}>
                  ← Back
                </button>
                <div style={{ display: 'flex', gap: 8 }}>
                  <button type="button" className="win-btn-classic" style={{ height: 28, padding: '0 10px' }} onClick={onClose}>
                    Cancel (Esc)
                  </button>
                  <button
                    ref={gpaySubmitRef}
                    type="button"
                    data-testid="wizard-gpay-save"
                    disabled={isSubmitting}
                    className="win-btn-classic"
                    style={{
                      height: 28,
                      padding: '0 14px',
                      fontWeight: 'bold',
                      background: '#DCFCE7',
                      color: '#14532D',
                      border: '1px solid #16A34A'
                    }}
                    onKeyDown={e => {
                      if (e.key === 'Enter' && e.repeat) {
                        e.preventDefault();
                        e.stopPropagation();
                      }
                    }}
                    onClick={handleSubmitGPay}
                  >
                    {isSubmitting ? 'Saving...' : 'சேமி & ரசீது (Save)'}
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
