import { useEffect } from 'react';

// Reference-counted so multiple overlays can be open at once (e.g. a patient
// drawer opened from within a history drawer) without one closing early and
// prematurely unlocking scroll while another is still open.
let lockCount = 0;
function lockBodyScroll() {
  if (lockCount === 0) document.body.style.overflow = 'hidden';
  lockCount++;
}
function unlockBodyScroll() {
  lockCount = Math.max(0, lockCount - 1);
  if (lockCount === 0) document.body.style.overflow = '';
}

/**
 * Standard modal/drawer overlay behavior: Escape closes it, and page scroll
 * is locked while it's open so the content behind it can't be scrolled.
 */
export function useOverlayDismiss(isOpen: boolean, onClose: () => void) {
  useEffect(() => {
    if (!isOpen) return;
    lockBodyScroll();
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      unlockBodyScroll();
      window.removeEventListener('keydown', handleKeyDown);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen]);
}
