import { useLayoutEffect, useRef, type RefObject } from 'react';

const MODAL_FOCUSABLE_SELECTOR = [
  'button:not(:disabled)',
  'input:not(:disabled):not([type="hidden"])',
  'select:not(:disabled)',
  'textarea:not(:disabled)',
  'a[href]',
  '[tabindex]:not([tabindex="-1"]):not(:disabled)'
].join(',');

export function getModalFocusableElements(container: HTMLElement | null): HTMLElement[] {
  if (!container) return [];
  const candidates = Array.from(container.querySelectorAll<HTMLElement>(MODAL_FOCUSABLE_SELECTOR));
  return candidates.filter(el => {
    if (el.closest('[inert]')) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 || rect.height > 0 || el === document.activeElement;
  });
}

export interface UseModalFocusTrapOptions {
  isOpen: boolean;
  containerRef: RefObject<HTMLElement | null>;
  initialFocusRef?: RefObject<HTMLElement | null>;
  onClose?: () => void;
  higherModalSelector?: string;
  fallbackRestoreSelector?: string;
  selectInitialText?: boolean;
  onKeyDown?: (e: KeyboardEvent, activeContainer: HTMLElement) => boolean | void;
}

/**
 * Accessible modal containment hook for Classic POS dialogs:
 * - Captures triggering focus before open & restores it cleanly after inert removal
 * - Marks sibling background branches inert + aria-hidden so focus cannot escape via Tab/mouse
 * - Traps Tab/Shift+Tab inside active dialog (including single-button alerts)
 * - Prevents background function/arrow/Ctrl/Alt shortcuts from firing behind the dialog
 */
export function useModalFocusTrap(options: UseModalFocusTrapOptions): void {
  const {
    isOpen,
    containerRef,
    initialFocusRef,
    onClose,
    higherModalSelector,
    fallbackRestoreSelector = '[data-nav-order="10"], .win-pos-docked input:not(:disabled)',
    selectInitialText = false,
    onKeyDown
  } = options;

  const wasOpenRef = useRef(false);
  const capturedTriggerRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  const onKeyDownRef = useRef(onKeyDown);
  const initialFocusRefProp = useRef(initialFocusRef);
  const fallbackRestoreSelectorRef = useRef(fallbackRestoreSelector);
  const selectInitialTextRef = useRef(selectInitialText);
  onCloseRef.current = onClose;
  onKeyDownRef.current = onKeyDown;
  initialFocusRefProp.current = initialFocusRef;
  fallbackRestoreSelectorRef.current = fallbackRestoreSelector;
  selectInitialTextRef.current = selectInitialText;

  // Capture triggering control synchronously during the false -> true transition before autoFocus fires
  if (isOpen && !wasOpenRef.current && typeof document !== 'undefined') {
    const active = document.activeElement;
    capturedTriggerRef.current = active instanceof HTMLElement && active !== document.body ? active : null;
  }
  wasOpenRef.current = isOpen;

  useLayoutEffect(() => {
    if (!isOpen || typeof document === 'undefined' || typeof window === 'undefined') return;
    const dialogEl = containerRef.current;
    if (!dialogEl) return;

    const isBlockedByHigher = () =>
      Boolean(higherModalSelector && document.querySelector(higherModalSelector));

    // Walk up from overlay wrapper (or dialog itself) to document.body and mark sibling subtrees inert
    const bgRegions: Array<{
      el: HTMLElement;
      hadInert: boolean;
      prevAriaHidden: string | null;
    }> = [];

    let cur: HTMLElement | null = dialogEl.parentElement?.classList.contains('win-modal-overlay')
      ? dialogEl.parentElement
      : dialogEl;

    while (cur && cur.parentElement && cur !== document.body) {
      const parent: HTMLElement = cur.parentElement;
      for (const child of Array.from(parent.children)) {
        if (!(child instanceof HTMLElement) || child === cur) continue;
        if (child.classList.contains('bb-toast-viewport')) continue;
        if (child.hasAttribute('data-bb-top-modal')) continue;
        bgRegions.push({
          el: child,
          hadInert: child.hasAttribute('inert'),
          prevAriaHidden: child.getAttribute('aria-hidden')
        });
        child.setAttribute('inert', '');
        child.setAttribute('aria-hidden', 'true');
      }
      cur = parent;
    }

    const handleKeyDown = (e: KeyboardEvent) => {
      if (isBlockedByHigher()) return;
      const activeDialog = containerRef.current;
      if (!activeDialog) return;

      if (onKeyDownRef.current && onKeyDownRef.current(e, activeDialog) === true) {
        return;
      }

      if (e.key === 'Escape') {
        if (e.repeat) {
          e.preventDefault();
          e.stopPropagation();
          e.stopImmediatePropagation();
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        onCloseRef.current?.();
        return;
      }

      if (e.key === 'Tab') {
        const focusables = getModalFocusableElements(activeDialog);
        e.stopPropagation();
        e.stopImmediatePropagation();
        if (focusables.length === 0) {
          e.preventDefault();
          activeDialog.focus();
          return;
        }
        if (focusables.length === 1) {
          e.preventDefault();
          focusables[0].focus();
          return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        if (!active || !activeDialog.contains(active)) {
          e.preventDefault();
          (e.shiftKey ? last : first).focus();
          return;
        }
        if (e.shiftKey && active === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && active === last) {
          e.preventDefault();
          first.focus();
        }
        return;
      }

      // Prevent background POS / MDI global function or modifier shortcuts from firing behind dialog
      if (/^F\d{1,2}$/.test(e.key)) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) {
        const k = e.key.toLowerCase();
        // Allow standard clipboard shortcuts inside inputs
        if ((e.ctrlKey || e.metaKey) && ['a', 'c', 'v', 'x', 'z', 'y'].includes(k)) {
          e.stopPropagation();
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
      }
    };

    // Block Arrow navigation keys after React's delegated root listeners run inside the modal,
    // so modal buttons/controls (e.g. Yes/No choices) handle arrows without leaking to window-level MDI nav.
    const handleBubbleKeyDown = (e: KeyboardEvent) => {
      if (isBlockedByHigher()) return;
      if (!containerRef.current) return;
      if (e.key === 'ArrowUp' || e.key === 'ArrowDown' || e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.stopPropagation();
        e.stopImmediatePropagation();
      }
    };

    const handleFocusIn = (e: FocusEvent) => {
      if (isBlockedByHigher()) return;
      const activeDialog = containerRef.current;
      if (!activeDialog) return;
      const target = e.target instanceof HTMLElement ? e.target : null;
      if (!target || activeDialog.contains(target)) return;
      if (target.closest('.bb-toast-viewport')) return;
      const focusables = getModalFocusableElements(activeDialog);
      (focusables[0] || activeDialog).focus({ preventScroll: true });
    };

    // Attach modal keyboard & focusin trap synchronously on commit alongside `inert`
    // so fast Escape/Tab presses immediately after mount never slip past post-paint effects.
    window.addEventListener('keydown', handleKeyDown, true);
    document.addEventListener('keydown', handleBubbleKeyDown, false);
    document.addEventListener('focusin', handleFocusIn, true);

    const focusInitial = () => {
      if (isBlockedByHigher()) return;
      const target = initialFocusRefProp.current?.current || getModalFocusableElements(dialogEl)[0] || dialogEl;
      if (target && dialogEl.contains(target)) {
        target.focus({ preventScroll: true });
        if (selectInitialTextRef.current && target instanceof HTMLInputElement) {
          target.select();
        }
      }
    };

    // Move focus immediately to the dialog container (not the action button yet, so a keydown
    // Enter that opened the dialog cannot fire a trailing keypress click on OK), then advance
    // to initialFocusRef on the next frame once keyboard dispatch settles.
    dialogEl.focus({ preventScroll: true });
    const rafId =
      typeof window.requestAnimationFrame === 'function'
        ? window.requestAnimationFrame(focusInitial)
        : window.setTimeout(focusInitial, 0);

    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
      document.removeEventListener('keydown', handleBubbleKeyDown, false);
      document.removeEventListener('focusin', handleFocusIn, true);
      if (rafId) {
        if (typeof window.cancelAnimationFrame === 'function') {
          window.cancelAnimationFrame(rafId);
        } else {
          clearTimeout(rafId);
        }
      }
      for (const region of bgRegions) {
        if (!region.hadInert) {
          region.el.removeAttribute('inert');
        }
        if (region.prevAriaHidden === null) {
          region.el.removeAttribute('aria-hidden');
        } else {
          region.el.setAttribute('aria-hidden', region.prevAriaHidden);
        }
      }
      const triggerEl = capturedTriggerRef.current;
      capturedTriggerRef.current = null;
      if (isBlockedByHigher()) return;
      const activeNow = document.activeElement;
      const shouldRestore =
        !activeNow ||
        activeNow === document.body ||
        activeNow === document.documentElement ||
        !activeNow.isConnected ||
        dialogEl.contains(activeNow);
      if (!shouldRestore) return;
      if (
        triggerEl &&
        triggerEl.isConnected &&
        !triggerEl.hasAttribute('disabled') &&
        !triggerEl.closest('[inert]')
      ) {
        triggerEl.focus({ preventScroll: true });
        return;
      }
      const fallback = document.querySelector<HTMLElement>(fallbackRestoreSelectorRef.current);
      if (fallback && !fallback.closest('[inert]')) {
        fallback.focus({ preventScroll: true });
      }
    };
  }, [isOpen, containerRef, higherModalSelector]);
}
