"use client";

import { useEffect } from "react";

import { installLeaveGuard } from "@/lib/leaveWarning";

/** While `active`, a close, reload or link click away asks first (lib/leaveWarning.ts). */
export function useLeaveWarning(active: boolean, message: string): void {
  useEffect(() => {
    if (!active) return;
    return installLeaveGuard(window, document, message);
  }, [active, message]);
}
