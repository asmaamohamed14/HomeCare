import { useCallback, useEffect, useRef, useState } from 'react';

export interface ToastState {
  message: string;
  type: 'success' | 'error';
  show: boolean;
}

const INITIAL_TOAST: ToastState = { message: '', type: 'success', show: false };

export function useToast() {
  const [toast, setToast] = useState<ToastState>(INITIAL_TOAST);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showToast = useCallback((message: string, type: ToastState['type'] = 'success') => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    setToast({ message, type, show: true });
    toastTimerRef.current = setTimeout(() => setToast((t) => ({ ...t, show: false })), 3500);
  }, []);

  useEffect(
    () => () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    },
    [],
  );

  return { toast, showToast };
}
