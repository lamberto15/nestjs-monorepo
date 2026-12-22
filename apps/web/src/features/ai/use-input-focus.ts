import { useEffect, useRef, useState } from 'react';

/** Puts the caret in the message box once it can take it. */
export function useInputFocus({
  open,
  historyOpen,
  busy,
  blocked,
}: {
  open: boolean;
  historyOpen: boolean;
  busy: boolean;
  blocked: boolean;
}) {
  const [focusRequest, setFocusRequest] = useState(0);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const pendingFocusRef = useRef(false);

  const requestFocusInput = () => {
    pendingFocusRef.current = true;
    setFocusRequest((n) => n + 1);
  };

  useEffect(() => {
    if (open) {
      pendingFocusRef.current = true;
    }
  }, [open]);

  useEffect(() => {
    if (!open || historyOpen || busy || blocked || !pendingFocusRef.current) {
      return;
    }
    pendingFocusRef.current = false;
    inputRef.current?.focus({ preventScroll: true });
    const timer = window.setTimeout(() => {
      inputRef.current?.focus({ preventScroll: true });
    }, 0);
    return () => window.clearTimeout(timer);
  }, [open, focusRequest, historyOpen, busy, blocked]);

  return {
    inputRef,
    requestFocusInput,
    finalFocus: () => (pendingFocusRef.current ? inputRef.current : true),
  };
}
