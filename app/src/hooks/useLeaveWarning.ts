"use client";

import { useEffect, useRef } from "react";

import { installLeaveGuard } from "@/lib/leaveWarning";

/** While `active`, a close, reload, link click or Back away asks first (lib/leaveWarning.ts). */
export function useLeaveWarning(active: boolean, message: string): void {
  // Declared first, so on unmount its cleanup runs before the guard's: the guard
  // then knows the page is going and leaves the history alone.
  const unmounting = useRef(false);
  useEffect(() => {
    unmounting.current = false;
    return () => {
      unmounting.current = true;
    };
  }, []);

  useEffect(() => {
    if (!active) return;
    const remove = installLeaveGuard(window, document, message, window.history);
    return () => remove(unmounting.current ? "unmount" : "cleared");
  }, [active, message]);
}
