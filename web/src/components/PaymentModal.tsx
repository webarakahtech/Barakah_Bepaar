import React, { useState, useEffect, useRef } from 'react';
import { PaymentDetails, PosPaymentMode, UpiSlotId } from '../types';
import { getConfiguredUpiAccounts, loadAdminStore, UpiAccountConfig } from '../lib/shopStore';
import { getApiSessionIdentity } from '../lib/apiClient';
import { computeInvoiceNetRoundOff, computeInvoiceSurchargeBreakdown, round2 } from '../lib/posBillingHelpers';
import { useModalFocusTrap } from '../lib/useModalFocusTrap';
import '../styles/classicTheme.css';

interface PaymentModalProps {
  isOpen: boolean;
  onClose: () => void;
  netAmount: number;
  rawNetAmount?: number;
  onConfirmPayment: (payment: PaymentDetails) => void;
  initialPayment?: PaymentDetails | null;
  upiAccounts?: UpiAccountConfig[];
  isEnglish?: boolean;
}

export const PaymentModal: React.FC<PaymentModalProps> = ({
  isOpen,
  onClose,
  netAmount,
  rawNetAmount,
  onConfirmPayment,
  initialPayment,
  upiAccounts,
  isEnglish = true
}) => {
  const accounts = upiAccounts && upiAccounts.length > 0 ? upiAccounts : getConfiguredUpiAccounts();
  const modalRef = useRef<HTMLDivElement>(null);
  const wasOpenRef = useRef(false);
  const [tenderMode, setTenderMode] = useState<PosPaymentMode>('UPI');
  const [upiSlot, setUpiSlot] = useState<UpiSlotId>('UPI_1');
  const [paidCash, setPaidCash] = useState<string>(netAmount.toFixed(2));
  const [splitCash, setSplitCash] = useState<string>('0');
  const [splitUpi, setSplitUpi] = useState<string>(netAmount.toFixed(2));
  const [splitCard, setSplitCard] = useState<string>('0');
  const [cardNumber, setCardNumber] = useState('');
  const [cardBank, setCardBank] = useState('');
  const [cardSurcharge, setCardSurcharge] = useState('0.0');

  // Sodexho denominations (Slide 36 / Image 5)
  const SODEXHO_DENOMS = [5, 10, 20, 30, 50, 100, 150, 500];
  const [coupons, setCoupons] = useState<{ [denom: number]: number }>({
    5: 0, 10: 0, 20: 0, 30: 0, 50: 0, 100: 0, 150: 0, 500: 0
  });

  useEffect(() => {
    if (!isOpen) {
      wasOpenRef.current = false;
      return;
    }
    if (wasOpenRef.current) {
      return;
    }
    wasOpenRef.current = true;
    setPaidCash((initialPayment?.paidAmount || netAmount).toFixed(2));
      setTenderMode(initialPayment?.mode || 'UPI');
      setUpiSlot(initialPayment?.upiSlot || 'UPI_1');
      if (initialPayment?.split) {
        setSplitCash(String(initialPayment.split.cashAmount || 0));
        setSplitUpi(String(initialPayment.split.upiAmount || 0));
        setSplitCard(String(initialPayment.split.cardAmount || 0));
      } else {
        setSplitCash('0');
        setSplitUpi(netAmount.toFixed(2));
        setSplitCard('0');
      }
      const cfgSurcharge = loadAdminStore().posFinancialConfig?.cardSurchargePercent ?? 0;
      setCardNumber(initialPayment?.cardNumber || '');
      setCardBank(initialPayment?.bankName || '');
      setCardSurcharge(String(initialPayment?.cardSurchargePercent ?? cfgSurcharge));
      setCoupons(
        initialPayment?.sodexhoCoupons
          ? { 5: 0, 10: 0, 20: 0, 30: 0, 50: 0, 100: 0, 150: 0, 500: 0, ...initialPayment.sodexhoCoupons }
          : { 5: 0, 10: 0, 20: 0, 30: 0, 50: 0, 100: 0, 150: 0, 500: 0 }
      );
  }, [isOpen, netAmount, initialPayment]);

  useModalFocusTrap({
    isOpen,
    containerRef: modalRef,
    higherModalSelector: '[data-bb-top-modal="pos-dialog"]',
    onClose
  });

  if (!isOpen) return null;

  const selectedUpiCfg = accounts.find(a => a.id === upiSlot) || accounts[0];
  const totalCoupons = Object.entries(coupons).reduce((sum, [d, count]) => sum + (Number(d) * (count || 0)), 0);
  const surchargePercent = parseFloat(cardSurcharge) || 0;
  const cardBaseForRound = rawNetAmount !== undefined ? rawNetAmount : netAmount;
  const cardSurchargeCalc = computeInvoiceSurchargeBreakdown(cardBaseForRound, surchargePercent);
  const surchargeAmt = cardSurchargeCalc.surchargeAmount;
  const cardTotal = surchargePercent > 0 ? cardSurchargeCalc.netAmount : netAmount;
  const splitCashNum = Math.max(0, parseFloat(splitCash) || 0);
  const splitUpiNum = Math.max(0, parseFloat(splitUpi) || 0);
  const splitCardNum = Math.max(0, parseFloat(splitCard) || 0);
  const splitPaidSum = splitCashNum + splitUpiNum + splitCardNum;

  const handleCouponChange = (denom: number, countStr: string) => {
    const count = parseInt(countStr) || 0;
    setCoupons(prev => ({ ...prev, [denom]: count }));
  };

  const handleConfirm = () => {
    let payment: PaymentDetails;
    if (tenderMode === 'UPI') {
      payment = {
        mode: 'UPI',
        amount: netAmount,
        paidAmount: netAmount,
        changeAmount: 0,
        upiSlot,
        upiLabel: selectedUpiCfg?.label || upiSlot,
        cardNumber: cardNumber || selectedUpiCfg?.upiId || '',
        bankName: cardBank || selectedUpiCfg?.label || ''
      };
    } else if (tenderMode === 'SPLIT') {
      const creditRem = Math.max(0, netAmount - splitPaidSum);
      const changeRem = Math.max(0, splitPaidSum - netAmount);
      payment = {
        mode: 'SPLIT',
        amount: netAmount,
        paidAmount: Math.min(netAmount, splitPaidSum),
        changeAmount: changeRem,
        upiSlot: splitUpiNum > 0 ? upiSlot : undefined,
        upiLabel: splitUpiNum > 0 ? (selectedUpiCfg?.label || upiSlot) : undefined,
        split: {
          cashAmount: splitCashNum,
          upiAmount: splitUpiNum,
          upiSlot: splitUpiNum > 0 ? upiSlot : undefined,
          upiLabel: splitUpiNum > 0 ? (selectedUpiCfg?.label || upiSlot) : undefined,
          cardAmount: splitCardNum,
          creditAmount: creditRem
        }
      };
    } else if (tenderMode === 'CARD') {
      payment = {
        mode: 'CARD',
        amount: cardTotal,
        paidAmount: cardTotal,
        changeAmount: 0,
        cardNumber,
        bankName: cardBank,
        cardSurchargePercent: surchargePercent,
        cardSurchargeAmount: surchargeAmt
      };
    } else if (tenderMode === 'SODEXHO') {
      payment = {
        mode: 'SODEXHO',
        amount: netAmount,
        paidAmount: totalCoupons,
        changeAmount: Math.max(0, totalCoupons - netAmount),
        sodexhoCoupons: coupons
      };
    } else if (tenderMode === 'CREDIT') {
      payment = {
        mode: 'CREDIT',
        amount: netAmount,
        paidAmount: 0,
        changeAmount: 0
      };
    } else {
      const parsed = parseFloat(paidCash);
      const paidNum = Number.isFinite(parsed) ? Math.max(0, parsed) : 0;
      payment = {
        mode: tenderMode,
        amount: netAmount,
        paidAmount: paidNum,
        changeAmount: Math.max(0, paidNum - netAmount),
        cardNumber: cardNumber || undefined,
        bankName: cardBank || undefined
      };
    }
    onConfirmPayment(payment);
  };

  const modes: { id: PosPaymentMode; label: string }[] = [
    { id: 'CASH', label: isEnglish ? 'CASH' : 'ரொக்கம்' },
    { id: 'UPI', label: 'UPI (1/2/3)' },
    { id: 'SPLIT', label: isEnglish ? 'SPLIT' : 'பகிர்வு' },
    { id: 'CARD', label: isEnglish ? 'CARD' : 'கார்டு' },
    { id: 'SODEXHO', label: 'SODEXHO' },
    { id: 'CHQ/DD', label: 'CHQ/DD' },
    { id: 'CREDIT', label: isEnglish ? 'CREDIT' : 'கடன்' }
  ];

  return (
    <div className="win-modal-overlay">
      <div
        ref={modalRef}
        role="dialog"
        aria-modal="true"
        aria-label={isEnglish ? 'Settlement Details' : 'பணம் செலுத்தும் விவரம்'}
        tabIndex={-1}
        className="win-modal-window"
        style={{ width: 640 }}
      >
        {/* Title Bar matching Slide 36 / Image 5 */}
        <div className="win-modal-titlebar">
          <span>{isEnglish ? 'PAYMENT MODES · CASH / UPI 1-2-3 / SPLIT / CARD / SODEXHO' : 'கட்டண முறைகள் · ரொக்கம் / UPI / கார்டு'}</span>
          <button className="win-control-btn" style={{ color: '#B91C1C' }} onClick={onClose}>✕</button>
        </div>

        <div style={{ padding: 10, background: '#ECE9D8' }}>
          <fieldset style={{ border: '1px solid #808080', padding: '6px 8px', marginBottom: 8 }}>
            <legend style={{ color: '#000080', fontWeight: 'bold', fontSize: 11 }}>
              {isEnglish ? 'Select Payment Mode' : 'பணம் செலுத்தும் முறை'}
            </legend>

            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, marginBottom: 8, fontSize: 11, fontWeight: 'bold' }}>
              {modes.map(m => (
                <label key={m.id} style={{ display: 'flex', alignItems: 'center', gap: 3, cursor: 'pointer', color: tenderMode === m.id ? '#000080' : '#000' }}>
                  <input type="radio" name="tender" checked={tenderMode === m.id} onChange={() => setTenderMode(m.id)} /> {m.label}
                </label>
              ))}
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 225px', gap: 10 }}>
              {/* LEFT SIDE: TENDER INPUTS */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 11 }}>
                {(tenderMode === 'UPI' || tenderMode === 'SPLIT') && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 4, background: '#E0F2FE', border: '1px solid #7DD3FC', padding: 6 }}>
                    <span style={{ color: '#0369A1', fontWeight: 'bold', fontSize: 10.5 }}>
                      {isEnglish ? 'Select UPI Account Stand:' : 'UPI கணக்கு தேர்வு:'}
                    </span>
                    <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                      {accounts.map(acc => (
                        <button
                          key={acc.id}
                          type="button"
                          onClick={() => setUpiSlot(acc.id)}
                          style={{
                            padding: '3px 8px',
                            fontSize: 10.5,
                            fontWeight: 'bold',
                            cursor: 'pointer',
                            border: upiSlot === acc.id ? '2px solid #000080' : '1px solid #94A3B8',
                            background: upiSlot === acc.id ? '#1E3A8A' : '#FFFFFF',
                            color: upiSlot === acc.id ? '#FFFFFF' : '#0F172A'
                          }}
                        >
                          {acc.label}
                        </button>
                      ))}
                    </div>
                    {selectedUpiCfg?.upiId && (
                      <div style={{ fontSize: 10, color: '#0F172A' }}>UPI ID: <b>{selectedUpiCfg.upiId}</b></div>
                    )}
                  </div>
                )}

                {tenderMode === 'SPLIT' ? (
                  <>
                    <div style={{ display: 'grid', gridTemplateColumns: '90px 1fr', alignItems: 'center' }}>
                      <span style={{ color: '#800000', fontWeight: 'bold' }}>Cash Amt (₹)</span>
                      <input type="number" min="0" className="win-input-classic" style={{ background: '#F8D0F0', fontWeight: 'bold' }} value={splitCash} onChange={e => setSplitCash(e.target.value)} />
                    </div>
                    <div style={{ display: 'grid', gridTemplateColumns: '90px 1fr', alignItems: 'center' }}>
                      <span style={{ color: '#800000', fontWeight: 'bold' }}>UPI Amt (₹)</span>
                      <input type="number" min="0" className="win-input-classic" style={{ background: '#F8D0F0', fontWeight: 'bold' }} value={splitUpi} onChange={e => setSplitUpi(e.target.value)} />
                    </div>
                    <div style={{ display: 'grid', gridTemplateColumns: '90px 1fr', alignItems: 'center' }}>
                      <span style={{ color: '#800000', fontWeight: 'bold' }}>Card Amt (₹)</span>
                      <input type="number" min="0" className="win-input-classic" style={{ background: '#F8D0F0', fontWeight: 'bold' }} value={splitCard} onChange={e => setSplitCard(e.target.value)} />
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 'bold', fontSize: 11, paddingTop: 2 }}>
                      <span>Bill: ₹{netAmount.toFixed(2)}</span>
                      <span style={{ color: splitPaidSum >= netAmount ? '#15803D' : '#B91C1C' }}>
                        {splitPaidSum >= netAmount
                          ? `Change: ₹${(splitPaidSum - netAmount).toFixed(2)}`
                          : `Balance Due: ₹${(netAmount - splitPaidSum).toFixed(2)}`}
                      </span>
                    </div>
                  </>
                ) : tenderMode === 'CASH' ? (
                  <>
                    <div style={{ display: 'grid', gridTemplateColumns: '85px 1fr', alignItems: 'center' }}>
                      <span style={{ color: '#800000', fontWeight: 'bold' }}>{isEnglish ? 'Bill Amount' : 'பில் தொகை'}</span>
                      <input type="text" className="win-input-classic" style={{ background: '#F8D0F0', fontWeight: 'bold' }} readOnly value={netAmount.toFixed(2)} />
                    </div>
                    <div style={{ display: 'grid', gridTemplateColumns: '85px 1fr', alignItems: 'center' }}>
                      <span style={{ color: '#800000', fontWeight: 'bold' }}>{isEnglish ? 'Cash Paid' : 'செலுத்திய பணம்'}</span>
                      <input type="text" className="win-input-classic" style={{ background: '#F8D0F0', fontWeight: 'bold' }} autoFocus value={paidCash} onChange={e => setPaidCash(e.target.value)} />
                    </div>
                    <div style={{ display: 'grid', gridTemplateColumns: '85px 1fr', alignItems: 'center' }}>
                      <span style={{ color: '#800000', fontWeight: 'bold' }}>{isEnglish ? 'Return Chg' : 'மீதி'}</span>
                      <input type="text" className="win-input-classic" style={{ background: '#F8D0F0', fontWeight: 'bold' }} readOnly value={Math.max(0, (parseFloat(paidCash) || 0) - netAmount).toFixed(2)} />
                    </div>
                  </>
                ) : (
                  <>
                    <div style={{ display: 'grid', gridTemplateColumns: '65px 1fr', alignItems: 'center' }}>
                      <span style={{ color: '#800000', fontWeight: 'bold' }}>{tenderMode === 'UPI' ? 'Txn / Ref' : (isEnglish ? 'Number' : 'எண்')}</span>
                      <input type="text" className="win-input-classic" style={{ background: '#F8D0F0' }} autoFocus value={cardNumber} onChange={(e) => setCardNumber(e.target.value)} />
                    </div>
                    <div style={{ display: 'grid', gridTemplateColumns: '65px 1fr', alignItems: 'center' }}>
                      <span style={{ color: '#800000', fontWeight: 'bold' }}>{tenderMode === 'UPI' ? 'App / Note' : (isEnglish ? 'Bank' : 'வங்கி')}</span>
                      <input type="text" className="win-input-classic" style={{ background: '#F8D0F0' }} value={cardBank} onChange={(e) => setCardBank(e.target.value)} />
                    </div>
                    <div style={{ display: 'grid', gridTemplateColumns: '65px 95px 1fr', gap: 6, alignItems: 'center' }}>
                      <span style={{ color: '#800000', fontWeight: 'bold' }}>{isEnglish ? 'Amount' : 'தொகை'}</span>
                      <input type="text" className="win-input-classic" style={{ background: '#F8D0F0', fontWeight: 'bold' }} readOnly value={netAmount.toFixed(2)} />
                      <span style={{ color: '#800000', fontWeight: 'bold', fontSize: 10.5 }}>{isEnglish ? 'Total Amount' : 'மொத்த தொகை'}</span>
                    </div>
                    {tenderMode === 'CARD' && (() => {
                      const finCfg = loadAdminStore().posFinancialConfig;
                      const ident = getApiSessionIdentity();
                      const isAdminUser = ident?.role === 'Administrator';
                      const surchargeLocked = Boolean(finCfg?.lockCardSurcharge && typeof finCfg?.cardSurchargePercent === 'number' && !isAdminUser);
                      return (
                      <div style={{ display: 'grid', gridTemplateColumns: '65px 45px 45px 1fr', gap: 4, alignItems: 'center' }}>
                        <span style={{ color: '#800000', fontWeight: 'bold' }}>{isEnglish ? 'Card %' : 'கார்டு %'}</span>
                        <input
                          type="text"
                          className="win-input-classic"
                          style={{ background: surchargeLocked ? '#E2E8F0' : '#F8D0F0' }}
                          readOnly={surchargeLocked}
                          value={cardSurcharge}
                          onChange={(e) => { if (!surchargeLocked) setCardSurcharge(e.target.value); }}
                        />
                        <input type="text" className="win-input-classic" style={{ background: '#F8D0F0' }} readOnly value={surchargeAmt.toFixed(2)} />
                        <input type="text" className="win-input-classic" style={{ background: '#F8D0F0', fontWeight: 'bold' }} readOnly value={cardTotal.toFixed(2)} />
                      </div>
                      );
                    })()}
                  </>
                )}
              </div>

              {/* RIGHT SIDE: SODEXHO DENOMINATIONS TABLE (Exact Slide 36 Table) */}
              <div style={{ border: '1px solid #808080', background: '#FFFFFF' }}>
                <table className="vanigam-grid" style={{ fontSize: 11 }}>
                  <thead>
                    <tr>
                      <th style={{ width: 65 }}>{isEnglish ? 'Denom' : 'மதிப்பு'}</th>
                      <th style={{ width: 65, textAlign: 'right' }}>{isEnglish ? "No's" : 'எண்'}</th>
                      <th style={{ textAlign: 'right' }}>{isEnglish ? 'Value' : 'தொகை'}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {SODEXHO_DENOMS.map(denom => {
                      const cnt = coupons[denom] || 0;
                      const val = denom * cnt;
                      return (
                        <tr key={denom}>
                          <td style={{ fontWeight: 'bold', textAlign: 'right' }}>{denom} X</td>
                          <td style={{ padding: 0 }}>
                            <input
                              type="number"
                              min="0"
                              style={{ width: '100%', height: 19, border: 'none', background: '#F8D0F0', textAlign: 'right', paddingRight: 4, fontSize: 11, boxSizing: 'border-box', fontWeight: 'bold' }}
                              value={cnt}
                              onChange={(e) => handleCouponChange(denom, e.target.value)}
                            />
                          </td>
                          <td style={{ textAlign: 'right', background: '#F8D0F0' }}>{val > 0 ? val.toFixed(2) : ''}</td>
                        </tr>
                      );
                    })}
                    <tr style={{ background: '#F8D0F0' }}>
                      <td>&nbsp;</td>
                      <td></td>
                      <td></td>
                    </tr>
                    <tr style={{ fontWeight: 'bold', background: '#F8D0F0' }}>
                      <td></td>
                      <td style={{ textAlign: 'center' }}>{isEnglish ? 'Total' : 'மொத்தம்'}</td>
                      <td style={{ textAlign: 'right' }}>{totalCoupons.toFixed(2)}</td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>
          </fieldset>

          {/* Footer Buttons */}
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <button className="win-btn-classic" style={{ width: 110, height: 24, fontWeight: 'bold' }} onClick={handleConfirm}>
              {isEnglish ? 'Accept & Save' : 'ஏற்று சேமி'}
            </button>
            <button className="win-btn-classic" style={{ width: 80, height: 24 }} onClick={onClose}>
              {isEnglish ? 'Cancel' : 'ரத்து'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
