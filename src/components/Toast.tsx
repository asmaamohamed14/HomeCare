import type { ToastState } from '../hooks/useToast';

export function Toast({ toast }: { toast: ToastState }) {
  return (
    <div className={`toast${toast.show ? ' toast-show' : ''} toast-${toast.type}`} role="status" aria-live="polite">
      <i className={`fa-solid ${toast.type === 'success' ? 'fa-circle-check' : 'fa-circle-exclamation'}`} />
      <span>{toast.message}</span>
    </div>
  );
}
