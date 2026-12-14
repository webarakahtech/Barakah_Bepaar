/**
 * LOCKED & FROZEN CORE FEATURE — DO NOT REMOVE OR BREAK.
 * Global 2D spatial + logical sequence + grid keyboard navigation for Barakah Bepaar desktop POS screens.
 * Enables moving smoothly across tabs, form fields, summary boxes, buttons, and table rows/columns
 * using ArrowDown / ArrowUp / ArrowLeft / ArrowRight / Enter / Space without interfering with open
 * dropdowns, suggestion lists, or text editing.
 */

type Direction = 'up' | 'down' | 'left' | 'right';

const FOCUSABLE_SELECTOR = [
  'input:not([type="hidden"]):not(:disabled)',
  'select:not(:disabled)',
  'textarea:not(:disabled)',
  'button:not(:disabled)',
  '.win-tab',
  '.action-btn',
  '[data-grid-cell="true"]',
  'table.vanigam-grid tbody td'
].join(',');

function getActiveContainer(activeEl: Element | null): HTMLElement | null {
  if (activeEl) {
    const modal = activeEl.closest('.win-modal-window');
    if (modal instanceof HTMLElement) return modal;
    const overlayChild = activeEl.closest('.win-overlay-backdrop .win-child-window');
    if (overlayChild instanceof HTMLElement) return overlayChild;
    const child = activeEl.closest('.win-child-window');
    if (child instanceof HTMLElement) return child;
    const dockedPos = activeEl.closest('.win-pos-docked');
    if (dockedPos instanceof HTMLElement) return dockedPos;
  }
  const modals = document.querySelectorAll<HTMLElement>('.win-modal-window');
  if (modals.length > 0) return modals[modals.length - 1];
  const overlayChildren = document.querySelectorAll<HTMLElement>('.win-overlay-backdrop .win-child-window');
  if (overlayChildren.length > 0) return overlayChildren[overlayChildren.length - 1];
  return (
    document.querySelector<HTMLElement>('.win-child-window') ||
    document.querySelector<HTMLElement>('.win-pos-docked')
  );
}

function tagTableCellsIfNeeded(container: HTMLElement) {
  const tables = container.querySelectorAll<HTMLTableElement>('table.vanigam-grid');
  tables.forEach(table => {
    const tbody = table.querySelector('tbody');
    if (!tbody) return;
    const rows = Array.from(tbody.querySelectorAll('tr')).filter(tr => !tr.hasAttribute('data-nav-skip'));
    rows.forEach((tr, rIdx) => {
      const cells = Array.from(tr.children).filter((c): c is HTMLElement => c.tagName === 'TD');
      cells.forEach((td, cIdx) => {
        const innerControl = td.querySelector<HTMLElement>(
          'input:not([type="hidden"]):not(:disabled), select:not(:disabled), textarea:not(:disabled)'
        );
        if (innerControl) {
          if (!innerControl.hasAttribute('data-grid-cell')) innerControl.setAttribute('data-grid-cell', 'true');
          if (!innerControl.hasAttribute('data-row')) innerControl.setAttribute('data-row', String(rIdx));
          if (!innerControl.hasAttribute('data-col')) innerControl.setAttribute('data-col', String(cIdx));
        } else {
          if (!td.hasAttribute('data-grid-cell')) td.setAttribute('data-grid-cell', 'true');
          if (!td.hasAttribute('data-row')) td.setAttribute('data-row', String(rIdx));
          if (!td.hasAttribute('data-col')) td.setAttribute('data-col', String(cIdx));
          if (!td.hasAttribute('tabindex')) td.setAttribute('tabindex', '0');
        }
      });
    });
  });
}

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  tagTableCellsIfNeeded(container);
  const raw = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
  const seen = new Set<HTMLElement>();
  const visible: HTMLElement[] = [];

  for (const el of raw) {
    if (seen.has(el)) continue;
    seen.add(el);

    if ((el.classList.contains('win-tab') || el.classList.contains('action-btn')) && !el.hasAttribute('tabindex')) {
      el.setAttribute('tabindex', '0');
    }

    if (
      el.tagName !== 'INPUT' &&
      el.tagName !== 'SELECT' &&
      el.tagName !== 'TEXTAREA' &&
      el.querySelector('input:not([type="hidden"]):not(:disabled), select:not(:disabled), textarea:not(:disabled)')
    ) {
      continue;
    }

    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') continue;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    visible.push(el);
  }

  return visible;
}

function canLeaveTextControl(el: HTMLElement, dir: Direction): boolean {
  const tag = el.tagName;

  if (tag === 'SELECT') {
    // When native dropdown list is expanded via keyboard/mouse, let ArrowUp/Down choose options
    if (el.dataset.selectOpen === 'true') {
      return false;
    }
    return true;
  }

  if (tag === 'TEXTAREA') {
    const ta = el as HTMLTextAreaElement;
    if (ta.readOnly) return true;
    const start = ta.selectionStart ?? 0;
    const end = ta.selectionEnd ?? 0;
    if (dir === 'left' || dir === 'up') return start === 0 && end === 0;
    return start === ta.value.length && end === ta.value.length;
  }

  if (tag === 'INPUT') {
    const inp = el as HTMLInputElement;
    const type = (inp.type || 'text').toLowerCase();

    if (type === 'checkbox' || type === 'radio' || type === 'button' || type === 'submit') {
      return true;
    }

    if (inp.readOnly) return true;

    // Single-line text/number inputs don't use Up/Down vertically -> navigate cleanly
    if (dir === 'up' || dir === 'down') return true;

    if (type === 'number') return true;

    const val = inp.value ?? '';
    if (val.length === 0) return true;

    const start = inp.selectionStart ?? 0;
    const end = inp.selectionEnd ?? 0;

    // Inside editable grid cells with full auto-selection, allow immediate column stepping
    if (inp.hasAttribute('data-grid-cell') && start === 0 && end === val.length) {
      return true;
    }

    // Outside grid cells, preserve Left/Right for caret movement inside edited text; leave at boundaries
    if (dir === 'left') return start === 0 && end === 0;
    if (dir === 'right') return start === val.length && end === val.length;
  }

  return true;
}

function tryTableCellMove(activeEl: HTMLElement, dir: Direction): HTMLElement | null {
  if (!activeEl.hasAttribute('data-grid-cell')) return null;
  const table = activeEl.closest('table');
  if (!table) return null;

  const rAttr = activeEl.getAttribute('data-row');
  const cAttr = activeEl.getAttribute('data-col');
  if (rAttr === null || cAttr === null) return null;

  const r = Number(rAttr);
  const c = Number(cAttr);

  if (dir === 'up' || dir === 'down') {
    const nextR = dir === 'down' ? r + 1 : r - 1;
    if (nextR < 0) return null;
    return table.querySelector<HTMLElement>(
      `[data-grid-cell="true"][data-row="${nextR}"][data-col="${c}"]`
    );
  }

  // Horizontal movement within the same row, with row-wrap at row edges if another row exists
  const rowCells = Array.from(
    table.querySelectorAll<HTMLElement>(`[data-grid-cell="true"][data-row="${r}"]`)
  ).sort((a, b) => Number(a.getAttribute('data-col')) - Number(b.getAttribute('data-col')));

  const curPos = rowCells.indexOf(activeEl);
  if (curPos >= 0) {
    if (dir === 'right' && curPos + 1 < rowCells.length) return rowCells[curPos + 1];
    if (dir === 'left' && curPos - 1 >= 0) return rowCells[curPos - 1];

    if (dir === 'right') {
      const nextRowCells = Array.from(
        table.querySelectorAll<HTMLElement>(`[data-grid-cell="true"][data-row="${r + 1}"]`)
      ).sort((a, b) => Number(a.getAttribute('data-col')) - Number(b.getAttribute('data-col')));
      if (nextRowCells.length > 0) return nextRowCells[0];
    }

    if (dir === 'left' && r > 0) {
      const prevRowCells = Array.from(
        table.querySelectorAll<HTMLElement>(`[data-grid-cell="true"][data-row="${r - 1}"]`)
      ).sort((a, b) => Number(a.getAttribute('data-col')) - Number(b.getAttribute('data-col')));
      if (prevRowCells.length > 0) return prevRowCells[prevRowCells.length - 1];
    }
  }

  return null;
}

function tryLogicalOrderMove(
  activeEl: HTMLElement,
  container: HTMLElement,
  candidates: HTMLElement[],
  dir: Direction
): HTMLElement | null {
  if (dir !== 'down' && dir !== 'up') return null;

  const ordered = candidates
    .filter(el => el.hasAttribute('data-nav-order'))
    .sort((a, b) => Number(a.getAttribute('data-nav-order')) - Number(b.getAttribute('data-nav-order')));

  if (ordered.length === 0) return null;

  // Exiting from top or bottom of the Sales Cart grid into the ordered form chain
  if (activeEl.hasAttribute('data-grid-cell')) {
    if (!activeEl.closest('[data-nav-grid="cart"]')) {
      return null;
    }
    const r = Number(activeEl.getAttribute('data-row') ?? '0');
    const c = Number(activeEl.getAttribute('data-col') ?? '0');
    if (dir === 'up' && r === 0) {
      // Jump cleanly back to Product Entry (never to Customer Section)
      const colMatch =
        c === 0 ? ordered.find(el => Number(el.getAttribute('data-nav-order')) === 100) :
        c === 1 ? ordered.find(el => Number(el.getAttribute('data-nav-order')) === 110) :
        c === 2 ? ordered.find(el => Number(el.getAttribute('data-nav-order')) === 130) :
        c === 3 ? ordered.find(el => Number(el.getAttribute('data-nav-order')) === 140) :
        c === 4 ? ordered.find(el => Number(el.getAttribute('data-nav-order')) === 120) :
        null;
      return colMatch || ordered.find(el => Number(el.getAttribute('data-nav-order')) === 140) || null;
    }
    if (dir === 'down') {
      // At the bottom of the product grid -> enter first Summary footer field
      return ordered.find(el => Number(el.getAttribute('data-nav-order')) >= 200) || null;
    }
    return null;
  }

  if (!activeEl.hasAttribute('data-nav-order')) return null;

  const curIdx = ordered.indexOf(activeEl);
  if (curIdx < 0) return null;
  const curOrder = Number(activeEl.getAttribute('data-nav-order'));

  if (dir === 'down') {
    const nextEl = ordered[curIdx + 1] || null;
    // Stepping down out of Product Entry (<200) enters Cart Grid row 0 if rows exist before Summary (>=200)
    if (curOrder < 200 && (!nextEl || Number(nextEl.getAttribute('data-nav-order')) >= 200)) {
      const firstGridCell = container.querySelector<HTMLElement>(
        '[data-nav-grid="cart"] [data-grid-cell="true"][data-row="0"][data-col="0"]'
      );
      if (firstGridCell) return firstGridCell;
    }
    return nextEl;
  }

  // dir === 'up'
  const prevEl = ordered[curIdx - 1] || null;
  // Stepping up from first Summary field (>=200) enters the LAST row of the Cart Grid if present
  if (curOrder >= 200 && (!prevEl || Number(prevEl.getAttribute('data-nav-order')) < 200)) {
    const cartCells = Array.from(
      container.querySelectorAll<HTMLElement>('[data-nav-grid="cart"] [data-grid-cell="true"][data-col="0"]')
    );
    if (cartCells.length > 0) return cartCells[cartCells.length - 1];
  }
  return prevEl;
}

function findSpatialNeighbor(
  activeEl: HTMLElement,
  candidates: HTMLElement[],
  dir: Direction
): HTMLElement | null {
  const aRect = activeEl.getBoundingClientRect();
  const ax = aRect.left + aRect.width / 2;
  const ay = aRect.top + aRect.height / 2;

  let best: HTMLElement | null = null;
  let bestScore = Infinity;

  for (const cand of candidates) {
    if (cand === activeEl) continue;
    const cRect = cand.getBoundingClientRect();
    const cx = cRect.left + cRect.width / 2;
    const cy = cRect.top + cRect.height / 2;

    if (dir === 'right' || dir === 'left') {
      const sameRowTolerance = Math.max(aRect.height, cRect.height, 26);
      const dy = Math.abs(cy - ay);
      if (dy > sameRowTolerance) continue;

      if (dir === 'right' && cx <= ax + 4) continue;
      if (dir === 'left' && cx >= ax - 4) continue;

      const hDist = dir === 'right' ? Math.max(0, cRect.left - aRect.right) : Math.max(0, aRect.left - cRect.right);
      const centerDist = Math.abs(cx - ax);
      const score = hDist + centerDist * 0.25 + dy * 4;
      if (score < bestScore) {
        bestScore = score;
        best = cand;
      }
    } else {
      if (dir === 'down' && cy <= aRect.bottom - 2) continue;
      if (dir === 'up' && cy >= aRect.top + 2) continue;

      const vGap = dir === 'down' ? Math.max(0, cRect.top - aRect.bottom) : Math.max(0, aRect.top - cRect.bottom);
      const overlapX = Math.min(aRect.right, cRect.right) - Math.max(aRect.left, cRect.left);
      const hPenalty = overlapX > 0 ? Math.abs(cx - ax) * 0.25 : Math.abs(cx - ax) * 2.5;
      const score = vGap + hPenalty;
      if (score < bestScore) {
        bestScore = score;
        best = cand;
      }
    }
  }

  // Horizontal fallback: move to next/prev control in visual reading order at edge of a row
  if (!best && (dir === 'right' || dir === 'left')) {
    const idx = candidates.indexOf(activeEl);
    if (idx >= 0) {
      const nextIdx = dir === 'right' ? idx + 1 : idx - 1;
      if (nextIdx >= 0 && nextIdx < candidates.length) {
        return candidates[nextIdx];
      }
    }
  }

  return best;
}

function focusElement(target: HTMLElement) {
  target.focus({ preventScroll: false });
  target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  if (target instanceof HTMLInputElement && !target.readOnly) {
    const type = (target.type || 'text').toLowerCase();
    if (type !== 'checkbox' && type !== 'radio' && type !== 'button' && type !== 'submit') {
      requestAnimationFrame(() => {
        try {
          target.select();
        } catch {
          // Some input types don't support select()
        }
      });
    }
  }
}

export function handleGlobalSpatialKeyboardNav(e: KeyboardEvent): void {
  if (e.defaultPrevented || e.ctrlKey || e.altKey || e.metaKey) return;

  const activeEl = document.activeElement as HTMLElement | null;

  // Toggle native <select> open tracking on Space / Enter when focused on a <select>
  if (activeEl && activeEl.tagName === 'SELECT') {
    if (e.key === ' ') {
      activeEl.dataset.selectOpen = 'true';
      return;
    }
    if (e.key === 'Escape' || e.key === 'Enter' || e.key === 'Tab') {
      const wasOpen = activeEl.dataset.selectOpen === 'true';
      delete activeEl.dataset.selectOpen;
      if (e.key === 'Escape' && wasOpen) return;
    }
  }

  // Allow Enter / Space on keyboard-focused tabs, action buttons, or non-input table cells
  if (
    (e.key === 'Enter' || e.key === ' ') &&
    activeEl &&
    (activeEl.classList.contains('win-tab') ||
      activeEl.classList.contains('action-btn') ||
      (activeEl.tagName === 'TD' && activeEl.hasAttribute('data-grid-cell')))
  ) {
    e.preventDefault();
    activeEl.click();
    return;
  }

  const dirMap: Record<string, Direction> = {
    ArrowUp: 'up',
    ArrowDown: 'down',
    ArrowLeft: 'left',
    ArrowRight: 'right'
  };
  const dir = dirMap[e.key];
  if (!dir) return;

  const container = getActiveContainer(activeEl);
  if (!container) return;

  // Yield ArrowUp/ArrowDown to open autocomplete suggestions or menu dropdowns
  if (
    (dir === 'up' || dir === 'down') &&
    (container.querySelector('.autocomplete-overlay') || document.querySelector('.win-dropdown-menu'))
  ) {
    return;
  }

  const candidates = getFocusableElements(container);
  if (candidates.length === 0) return;

  if (!activeEl || !container.contains(activeEl) || activeEl === document.body) {
    e.preventDefault();
    focusElement(candidates[0]);
    return;
  }

  if (!canLeaveTextControl(activeEl, dir)) return;

  // 1. Table row/column movement inside grids (stays inside table until hitting row bounds)
  const tableTarget = tryTableCellMove(activeEl, dir);
  if (tableTarget) {
    e.preventDefault();
    focusElement(tableTarget);
    return;
  }

  // 2. Logical sequence navigation for screens declaring explicit data-nav-order (e.g. Sales Billing)
  const logicalTarget = tryLogicalOrderMove(activeEl, container, candidates, dir);
  if (logicalTarget) {
    e.preventDefault();
    focusElement(logicalTarget);
    return;
  }

  // 3. Spatial 2D fallback across fields, tabs, summary cells, checkboxes, and buttons
  const spatialTarget = findSpatialNeighbor(activeEl, candidates, dir);
  if (spatialTarget) {
    e.preventDefault();
    focusElement(spatialTarget);
  }
}

/** Keeps the keyboard-highlighted row/option visible inside its scroll container while accounting for sticky table headers. */
export function scrollActiveRowIntoView(
  container: HTMLElement | null,
  selector = '[data-nav-active="true"], tr.selected'
): void {
  if (!container) return;
  const activeEl = container.querySelector<HTMLElement>(selector);
  if (!activeEl) return;

  const cRect = container.getBoundingClientRect();
  const rRect = activeEl.getBoundingClientRect();
  if (rRect.height > 0 && cRect.height > 0) {
    const th = container.querySelector<HTMLElement>('thead th');
    const isSticky = th && typeof getComputedStyle === 'function' && getComputedStyle(th).position === 'sticky';
    const stickyHeaderH = isSticky
      ? container.querySelector<HTMLElement>('thead')?.getBoundingClientRect().height || 0
      : 0;
    const visibleTop = cRect.top + stickyHeaderH;
    if (rRect.top < visibleTop) {
      container.scrollTop = Math.max(0, container.scrollTop - (visibleTop - rRect.top));
    } else if (rRect.bottom > cRect.bottom) {
      container.scrollTop += rRect.bottom - cRect.bottom;
    }
    return;
  }

  if (typeof activeEl.scrollIntoView === 'function') {
    activeEl.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
}
