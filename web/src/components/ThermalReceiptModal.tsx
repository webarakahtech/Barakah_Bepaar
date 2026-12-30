import React, { useEffect, useRef, useState } from 'react';
import { Invoice } from '../types';
import { formatPosQty, formatPosUnitRate, formatReceiptLineDescription } from '../lib/posBillingHelpers';
import { loadHardwareSettings, printThermalReceiptWithBridge } from '../lib/hardwareBridge';
import { loadAdminStore } from '../lib/shopStore';
import { useModalFocusTrap } from '../lib/useModalFocusTrap';
import '../styles/classicTheme.css';

interface ThermalReceiptModalProps {
  isOpen: boolean;
  onClose: () => void;
  invoice: Invoice | null;
  isEnglish?: boolean;
}

export const ThermalReceiptModal: React.FC<ThermalReceiptModalProps> = ({
  isOpen,
  onClose,
  invoice,
  isEnglish = true
}) => {
  const modalRef = useRef<HTMLDivElement>(null);
  const printBtnRef = useRef<HTMLButtonElement>(null);
  const isPrintingLockRef = useRef(false);
  const receiptAreaRef = useRef<HTMLDivElement>(null);
  const [printStatusMsg, setPrintStatusMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [isPrinting, setIsPrinting] = useState(false);

  useEffect(() => {
    if (isOpen) {
      isPrintingLockRef.current = false;
      setPrintStatusMsg(null);
      setIsPrinting(false);
    }
  }, [isOpen, invoice?.invoiceNo]);

  const handleBrowserPrintFallback = () => {
    isPrintingLockRef.current = true;
    document.body.classList.add('bb-printing-receipt');
    const cleanup = () => {
      document.body.classList.remove('bb-printing-receipt');
      isPrintingLockRef.current = false;
    };
    window.addEventListener('afterprint', cleanup, { once: true });
    window.print();
    window.setTimeout(cleanup, 1200);
  };

  const handlePrint = async (silentOverride?: boolean) => {
    if (!invoice || isPrinting || isPrintingLockRef.current) return;
    if (!window.barakahHardware) {
      handleBrowserPrintFallback();
      return;
    }

    isPrintingLockRef.current = true;
    setIsPrinting(true);
    setPrintStatusMsg(null);
    const store = loadAdminStore();
    const company = store.company;
    const hw = loadHardwareSettings();
    try {
      const res = await printThermalReceiptWithBridge({
        silentOverride,
        receiptHtml: receiptAreaRef.current?.outerHTML || '',
        receiptData: {
          storeTitle: company?.name || 'BARAKAH BEPAAR',
          storeAddress: company?.address || '',
          storePhone: company?.phone || '',
          storeGstin: company?.gstin || '',
          invoiceNo: invoice.invoiceNo,
          date: invoice.date,
          time: invoice.time,
          itemsCount: invoice.itemsCount,
          grossAmount: invoice.grossAmount,
          netAmount: invoice.netAmount,
          paymentMode: invoice.payment.mode,
          paidAmount: invoice.payment.paidAmount,
          changeAmount: invoice.payment.changeAmount,
          footer: company?.receiptFooter || 'THANK YOU. VISIT AGAIN.',
          items: invoice.items.map(it => ({
            name: formatReceiptLineDescription(it),
            qty: it.quantity,
            unit: it.unit || it.product.unit,
            rate: it.rate,
            lineValue: it.lineValue
          }))
        }
      });

      if (res.ok) {
        setPrintStatusMsg({
          ok: true,
          text: isEnglish
            ? `Printed to ${res.printerName || hw.printerName || 'Default'} (${res.paperWidth || hw.paperWidth})`
            : `${res.printerName || 'அச்சுப்பொறி'} இல் அச்சிடப்பட்டது`
        });
      } else {
        setPrintStatusMsg({
          ok: false,
          text: res.message || (isEnglish ? 'Printer disconnected or print failed.' : 'அச்சுப்பொறி இணைக்கப்படவில்லை.')
        });
      }
    } finally {
      setIsPrinting(false);
      isPrintingLockRef.current = false;
    }
  };

  useModalFocusTrap({
    isOpen: Boolean(isOpen && invoice),
    containerRef: modalRef,
    initialFocusRef: printBtnRef,
    higherModalSelector: '[data-bb-top-modal="pos-dialog"]',
    onClose,
    onKeyDown: e => {
      if (e.repeat) {
        if (e.key === 'Enter' || (e.altKey && e.key.toLowerCase() === 'p')) {
          e.preventDefault();
          e.stopPropagation();
          return true;
        }
        return false;
      }
      if (e.altKey && e.key.toLowerCase() === 'p') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        handlePrint();
        return true;
      }
      return false;
    }
  });

  if (!isOpen || !invoice) return null;

  const totalSavings = invoice.items.reduce((sum, item) => {
    const mrp = item.mrp || item.product.mrp || item.rate;
    if (mrp > item.rate) {
      return sum + ((mrp - item.rate) * item.quantity);
    }
    return sum;
  }, 0) + invoice.discountAmount;

  return (
    <div className="win-modal-overlay">
      <div
        ref={modalRef}
        role="dialog"
        aria-modal="true"
        aria-label={invoice.isEstimate ? (isEnglish ? 'Estimate Slip' : 'மதிப்பீட்டு ரசீது') : (isEnglish ? 'Thermal Receipt' : 'அச்சு ரசீது')}
        tabIndex={-1}
        className="win-modal-window"
        style={{ width: 350, maxHeight: '92vh', display: 'flex', flexDirection: 'column' }}
      >
        <div className="win-modal-titlebar">
          <span>
            {invoice.isEstimate
              ? (isEnglish ? 'Estimate Slip' : 'மதிப்பீட்டு ரசீது')
              : (isEnglish ? 'Thermal Receipt' : 'அச்சு ரசீது')}
          </span>
          <button type="button" aria-label="Close" className="win-control-btn" style={{ color: '#B91C1C' }} onClick={onClose}>✕</button>
        </div>

        {/* Thermal Receipt Format */}
        {(() => {
          const store = loadAdminStore();
          const company = store.company;
          const storeTitle = (company?.name || 'BARAKAH BEPAAR').toUpperCase();
          const storeAddr = company?.address || 'No. 42, Broadway Main Road, Chennai - 600108';
          const storePhone = company?.phone || '98400 48123';
          const storeGstin = company?.gstin || '33AAACB1234F1Z5';
          let totalTaxable = 0;
          let totalCgst = 0;
          let totalSgst = 0;
          let totalCess = 0;
          let exemptZeroRated = 0;
          let nonGstSales = 0;

          const itemsGrossSum = invoice.items.reduce((s, it) => s + (Number(it.lineValue) || 0), 0);
          const totalBillDisc = Math.min(itemsGrossSum, Math.max(0, Number(invoice.discountAmount || 0) + Number(invoice.pointsRedeemed || 0)));
          const discRatio = itemsGrossSum > 0.0001 ? Math.max(0, (itemsGrossSum - totalBillDisc) / itemsGrossSum) : 1;

          invoice.items.forEach(item => {
            const rawLineVal = Number(item.lineValue) || 0;
            const adjLineVal = Number((rawLineVal * discRatio).toFixed(2));
            if (invoice.isEstimate || invoice.isGstBill === false || item.taxClassification === 'NON_GST') {
              nonGstSales += adjLineVal;
              return;
            }
            if (
              typeof item.cgstAmount === 'number' ||
              typeof item.sgstAmount === 'number' ||
              typeof item.cessAmount === 'number'
            ) {
              const lCgst = Number(item.cgstAmount || 0);
              const lSgst = Number(item.sgstAmount || 0);
              const lCess = Number(item.cessAmount || 0);
              if (lCgst + lSgst + lCess > 0) {
                totalCgst += lCgst;
                totalSgst += lSgst;
                totalCess += lCess;
                totalTaxable += Math.max(0, adjLineVal - lCgst - lSgst - lCess);
              } else {
                exemptZeroRated += adjLineVal;
              }
              return;
            }
            // Only use transaction-time recorded component rates on the invoice item; never substitute current taxSlabs.
            const cgstPct = typeof item.cgstRate === 'number' ? item.cgstRate : (item.taxPercent > 0 ? item.taxPercent / 2 : 0);
            const sgstPct = typeof item.sgstRate === 'number' ? item.sgstRate : (item.taxPercent > 0 ? item.taxPercent / 2 : 0);
            const cessPct = typeof item.cessRate === 'number' ? item.cessRate : (item.cessPercent || 0);
            const totalPct = cgstPct + sgstPct + cessPct;
            if (totalPct > 0) {
              const taxable = adjLineVal / (1 + totalPct / 100);
              totalTaxable += taxable;
              totalCgst += taxable * (cgstPct / 100);
              totalSgst += taxable * (sgstPct / 100);
              totalCess += taxable * (cessPct / 100);
            } else {
              exemptZeroRated += adjLineVal;
            }
          });
          const totalGstAmt = totalCgst + totalSgst + totalCess;

          return (
        <div ref={receiptAreaRef} className="bb-print-receipt-area" style={{
          flex: 1,
          overflowY: 'auto',
          background: '#FFFFFF',
          padding: '14px 12px',
          fontFamily: "'Times New Roman', Times, serif",
          fontSize: '12px',
          lineHeight: '1.25',
          color: '#000000',
          margin: 6,
          border: '1px solid #808080'
        }}>
          {/* Header */}
          <div style={{ marginBottom: 6, textAlign: 'center' }}>
            <div style={{ fontSize: 17, fontWeight: 'bold' }}>{storeTitle}</div>
            <div style={{ fontSize: 11.5, fontWeight: 'bold' }}>{storeAddr}</div>
            <div style={{ fontSize: 11.5, fontWeight: 'bold' }}>Phone: {storePhone}</div>
            <div style={{ fontSize: 11.5, fontWeight: 'bold' }}>GSTIN: {storeGstin}</div>
          </div>

          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11.5, fontWeight: 'bold', marginBottom: 4 }}>
            <span>No: {invoice.invoiceNo}</span>
            <span>{invoice.time}</span>
            <span>{invoice.date}</span>
          </div>
          {invoice.customer && invoice.customer.code.toUpperCase() !== 'F1' && (
            <div style={{ fontSize: 11, fontWeight: 'bold', marginBottom: 4 }}>
              Customer: {invoice.customer.name}{invoice.customer.phone1 ? ` (${invoice.customer.phone1})` : ''}
            </div>
          )}

          <div style={{ borderTop: '1px dashed #000', margin: '3px 0' }}></div>

          {/* Table Header */}
          <div style={{ display: 'flex', fontWeight: 'bold', fontSize: 11.5 }}>
            <span style={{ width: '40%' }}>Product</span>
            <span style={{ width: '16%', textAlign: 'right' }}>Qty</span>
            <span style={{ width: '15%', textAlign: 'right' }}>MRP</span>
            <span style={{ width: '14%', textAlign: 'right' }}>Rate</span>
            <span style={{ width: '15%', textAlign: 'right' }}>Amount</span>
          </div>

          <div style={{ borderTop: '1px dashed #000', margin: '3px 0' }}></div>

          {/* Line Items */}
          {invoice.items.map((item, idx) => {
            const rawUnit = (item.unit || '').trim();
            const cleanNameLower = item.product.name.trim().toLowerCase();
            const receiptUnit =
              !rawUnit || rawUnit.toLowerCase() === cleanNameLower || cleanNameLower.includes(rawUnit.toLowerCase())
                ? item.product.unit
                : rawUnit;
            const receiptDesc = formatReceiptLineDescription(item);
            const hsnText = item.product.hsnCode ? `HSN:${item.product.hsnCode}` : '';
            return (
            <div key={idx} style={{ marginBottom: 2 }}>
              <div style={{ display: 'flex', fontSize: 11.5, alignItems: 'flex-start' }}>
                <span style={{ width: '40%', whiteSpace: 'normal', wordBreak: 'break-word', fontFamily: "'Noto Sans Tamil', 'Times New Roman', serif" }}>
                  {receiptDesc}
                </span>
                <span style={{ width: '16%', textAlign: 'right' }}>
                  {formatPosQty(item.quantity)}{receiptUnit ? ` ${receiptUnit}` : ''}
                </span>
                <span style={{ width: '15%', textAlign: 'right' }}>{formatPosUnitRate(item.mrp || item.product.mrp || item.rate)}</span>
                <span style={{ width: '14%', textAlign: 'right' }}>{formatPosUnitRate(item.rate)}</span>
                <span style={{ width: '15%', textAlign: 'right' }}>{item.lineValue.toFixed(2)}</span>
              </div>
              {hsnText && (
                <div style={{ fontSize: 10, color: '#222' }}>
                  {hsnText}
                </div>
              )}
            </div>
            );
          })}

          <div style={{ borderTop: '1px dashed #000', margin: '4px 0' }}></div>

          {/* Totals row */}
          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, fontWeight: 'bold' }}>
            <span>Total : {invoice.itemsCount} &nbsp; Qty: &nbsp; {Number(invoice.items.reduce((s, i) => s + i.quantity, 0).toFixed(3))}</span>
            <span>{invoice.grossAmount.toFixed(2)}</span>
          </div>

          <div style={{ borderTop: '1px dashed #000', margin: '4px 0' }}></div>

          {/* Large BILL AMT */}
          <div style={{ textAlign: 'center', fontFamily: 'Arial, sans-serif', fontSize: 18, fontWeight: 'bold', margin: '6px 0' }}>
            BILL AMT: ₹ {invoice.netAmount.toFixed(2)}
          </div>

          <div style={{ fontSize: 11.5, fontWeight: 'bold' }}>
            Your Savings In this Bill: {totalSavings.toFixed(2)}
          </div>
          {totalGstAmt > 0 ? (
            <div style={{ fontSize: 11, fontWeight: 'bold', marginTop: 3, borderTop: '1px dotted #444', paddingTop: 3 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                <span>Taxable Value:</span>
                <span>{totalTaxable.toFixed(2)}</span>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                <span>CGST + SGST{totalCess > 0 ? ' + CESS' : ''}:</span>
                <span>
                  {totalCgst.toFixed(2)} + {totalSgst.toFixed(2)}
                  {totalCess > 0 ? ` + ${totalCess.toFixed(2)}` : ''}
                </span>
              </div>
              {exemptZeroRated > 0 && (
                <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                  <span>Exempt / 0% GST:</span>
                  <span>{exemptZeroRated.toFixed(2)}</span>
                </div>
              )}
              {nonGstSales > 0 && (
                <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                  <span>Non-GST Sales:</span>
                  <span>{nonGstSales.toFixed(2)}</span>
                </div>
              )}
            </div>
          ) : (
            <div style={{ fontSize: 11.5, fontWeight: 'bold' }}>
              Non Taxable Sales : {invoice.netAmount.toFixed(2)}
            </div>
          )}

          <div style={{ borderTop: '1px dashed #000', margin: '6px 0' }}></div>

          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11.5, fontWeight: 'bold' }}>
            <span>Paid Amt: {invoice.payment.paidAmount.toFixed(2)}</span>
            <span>Returned Amt: {invoice.payment.changeAmount.toFixed(2)}</span>
          </div>
          <div style={{ fontSize: 11, fontWeight: 'bold', marginTop: 2 }}>
            Mode: {invoice.payment.mode}
            {invoice.payment.upiLabel ? ` (${invoice.payment.upiLabel})` : ''}
            {invoice.payment.split
              ? ` [Cash ₹${invoice.payment.split.cashAmount.toFixed(2)} + UPI ₹${invoice.payment.split.upiAmount.toFixed(2)}${invoice.payment.split.cardAmount > 0 ? ` + Card ₹${invoice.payment.split.cardAmount.toFixed(2)}` : ''}${invoice.payment.split.creditAmount > 0 ? ` + Credit ₹${invoice.payment.split.creditAmount.toFixed(2)}` : ''}]`
              : ''}
            {invoice.isEdited ? ' · [REVISED BILL]' : ''}
          </div>

          <div style={{ marginTop: 18, fontSize: 12, fontWeight: 'bold', textAlign: 'center' }}>
            {company?.receiptFooter || 'THANK YOU. VISIT AGAIN.'}
          </div>
        </div>
          );
        })()}

        {printStatusMsg && (
          <div
            role="status"
            style={{
              padding: '5px 8px',
              margin: '0 6px 4px',
              fontSize: 11,
              fontWeight: 600,
              borderRadius: 2,
              background: printStatusMsg.ok ? '#DCFCE7' : '#FEE2E2',
              color: printStatusMsg.ok ? '#166534' : '#991B1B',
              border: `1px solid ${printStatusMsg.ok ? '#86EFAC' : '#FCA5A5'}`,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 6
            }}
          >
            <span style={{ flex: 1 }}>{printStatusMsg.text}</span>
            {!printStatusMsg.ok && typeof window !== 'undefined' && window.barakahHardware && (
              <button
                type="button"
                className="win-btn-classic"
                style={{ fontSize: 10, height: 20, padding: '0 6px' }}
                onClick={() => handleBrowserPrintFallback()}
              >
                {isEnglish ? 'System Dialog' : 'உரையாடல்'}
              </button>
            )}
          </div>
        )}

        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, padding: 6, background: '#ECE9D8', borderTop: '1px solid #808080' }}>
          <span style={{ fontSize: 10, color: '#475569' }}>
            {typeof window !== 'undefined' && window.barakahHardware
              ? `${loadHardwareSettings().paperWidth} · ${loadHardwareSettings().printerName || (isEnglish ? 'Default Printer' : 'இயல்புநிலை')}`
              : ''}
          </span>
          <div style={{ display: 'flex', gap: 8 }}>
            <button
              ref={printBtnRef}
              type="button"
              disabled={isPrinting}
              className="win-btn-classic"
              style={{ width: 105, fontWeight: 'bold' }}
              onKeyDown={e => {
                if (e.key === 'Enter' && e.repeat) {
                  e.preventDefault();
                  e.stopPropagation();
                }
              }}
              onClick={() => void handlePrint()}
            >
              {isPrinting ? (isEnglish ? 'Printing...' : 'அச்சிடுகிறது...') : (isEnglish ? 'Print (Alt+P)' : 'அச்சிடு (Alt+P)')}
            </button>
            <button type="button" className="win-btn-classic" style={{ width: 70 }} onClick={onClose}>
              {isEnglish ? 'Close' : 'மூடு'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
