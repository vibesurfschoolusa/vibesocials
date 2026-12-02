"use client";

import { useEffect } from "react";

import { installLeaveGuard, type LeaveLevel } from "@/lib/leaveWarning";

/**
 * Puts up the leave guard at `level` (lib/leaveWarning.ts) while it isn't
 * "none". A boolean is the old form: true asks everywhere, false asks nothing.
 */
export function useLeaveWarning(level: LeaveLevel | boolean, message: string): void {
  const guard: LeaveLevel = level === true ? "all" : level === false ? "none" : level;
  useEffect(() => {
    if (guard === "none") return;
    return installLeaveGuard(window, document, message, guard);
  }, [guard, message]);
}
