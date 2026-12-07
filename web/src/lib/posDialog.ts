export interface PosDialogRequest {
  id: string;
  kind: 'alert' | 'confirm' | 'prompt';
  title: string;
  message: string;
  tone?: 'info' | 'success' | 'warning' | 'error';
  okLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  defaultValue?: string;
  placeholder?: string;
  resolve: (value: any) => void;
}

type Listener = (queue: PosDialogRequest[]) => void;

let queue: PosDialogRequest[] = [];
const listeners = new Set<Listener>();

function notify() {
  const snapshot = [...queue];
  listeners.forEach(fn => fn(snapshot));
}

export function subscribePosDialogs(fn: Listener): () => void {
  listeners.add(fn);
  fn([...queue]);
  return () => {
    listeners.delete(fn);
  };
}

export function dismissPosDialog(id: string, result: unknown): void {
  const target = queue.find(d => d.id === id);
  queue = queue.filter(d => d.id !== id);
  notify();
  target?.resolve(result);
}

export function posAlert(
  message: string,
  options?: { title?: string; tone?: 'info' | 'success' | 'warning' | 'error'; okLabel?: string }
): Promise<void> {
  return new Promise(resolve => {
    queue = [
      ...queue,
      {
        id: `dlg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        kind: 'alert',
        title: options?.title || 'Barakah Bepaar',
        message,
        tone: options?.tone || 'info',
        okLabel: options?.okLabel || 'OK',
        resolve: () => resolve()
      }
    ];
    notify();
  });
}

export function posConfirm(
  message: string,
  options?: { title?: string; confirmLabel?: string; cancelLabel?: string; danger?: boolean }
): Promise<boolean> {
  return new Promise(resolve => {
    queue = [
      ...queue,
      {
        id: `dlg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        kind: 'confirm',
        title: options?.title || 'Confirm Action',
        message,
        tone: options?.danger ? 'warning' : 'info',
        okLabel: options?.confirmLabel || 'Yes',
        cancelLabel: options?.cancelLabel || 'No',
        danger: options?.danger,
        resolve: val => resolve(Boolean(val))
      }
    ];
    notify();
  });
}

export function posPrompt(
  message: string,
  defaultValue = '',
  options?: { title?: string; placeholder?: string; okLabel?: string; cancelLabel?: string }
): Promise<string | null> {
  return new Promise(resolve => {
    queue = [
      ...queue,
      {
        id: `dlg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        kind: 'prompt',
        title: options?.title || 'Input Required',
        message,
        tone: 'info',
        defaultValue,
        placeholder: options?.placeholder || '',
        okLabel: options?.okLabel || 'OK',
        cancelLabel: options?.cancelLabel || 'Cancel',
        resolve: val => resolve(typeof val === 'string' ? val : null)
      }
    ];
    notify();
  });
}
