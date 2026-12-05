"use client";

import { usePathname } from "next/navigation";
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";

import { createAnnouncer, shouldAnnounce } from "@/lib/announcer";

interface Announcer {
  announce: (text: string) => void;
  /** False until the current page's first render is committed. */
  pageReady: () => boolean;
}

const AnnouncerContext = createContext<Announcer | null>(null);

const later = (run: () => void) => window.setTimeout(run, 100);
const cancel = (handle: number) => window.clearTimeout(handle);

export type LiveUrgency = "polite" | "assertive";
type DialogVoice = (text: string, urgency: LiveUrgency) => void;

/** The open dialogs' live regions, the topmost last. */
const dialogVoices: DialogVoice[] = [];
const openDialogListeners = new Set<() => void>();

function openDialogsChanged() {
  for (const listener of openDialogListeners) listener();
}

/** R96-K fix round 1: for useSyncExternalStore; the toast stack is quiet only while a dialog is open. */
export function subscribeOpenDialogs(listener: () => void): () => void {
  openDialogListeners.add(listener);
  return () => {
    openDialogListeners.delete(listener);
  };
}

export function dialogIsOpen(): boolean {
  return dialogVoices.length > 0;
}

/**
 * R96-K 1: every dialog is aria-modal, and a screen reader (VoiceOver) treats
 * what is outside it as hidden, so the page's region and the toasts are not
 * heard while one is open. Says `text` in the topmost open dialog's own region
 * instead; false when no dialog is open (the caller says it as before).
 */
export function sayInOpenDialog(text: string, urgency: LiveUrgency): boolean {
  const voice = dialogVoices[dialogVoices.length - 1];
  if (!voice) return false;
  voice(text, urgency);
  return true;
}

/**
 * The Dialog's polite and assertive live regions, rendered first in its panel
 * while it is open: a dialog opened from inside another registers after it, so
 * it is the topmost.
 */
export function DialogLiveRegions() {
  const outside = useContext(AnnouncerContext);
  const [polite, setPolite] = useState("");
  const [assertive, setAssertive] = useState("");
  useEffect(() => {
    // Texts given to this dialog and not yet placed in its regions (they are
    // placed 100 ms later, createAnnouncer).
    const waiting: Record<LiveUrgency, string | null> = { polite: null, assertive: null };
    const place = (urgency: LiveUrgency, set: (text: string) => void) => (text: string) => {
      if (text) waiting[urgency] = null;
      set(text);
    };
    const say = {
      polite: createAnnouncer(place("polite", setPolite), later, cancel),
      assertive: createAnnouncer(place("assertive", setAssertive), later, cancel),
    };
    const voice: DialogVoice = (text, urgency) => {
      if (text.trim()) waiting[urgency] = text;
      say[urgency](text);
    };
    dialogVoices.push(voice);
    openDialogsChanged();
    return () => {
      const at = dialogVoices.lastIndexOf(voice);
      if (at >= 0) dialogVoices.splice(at, 1);
      openDialogsChanged();
      // R96-K fix round 1: a dialog that closes right after a toast (the
      // Queue's Edit Save, a ConfirmDialog) never placed it; it is said once
      // outside instead, by the dialog below or the page. The assertive one last, so it wins.
      const unplaced = [waiting.polite, waiting.assertive];
      waiting.polite = waiting.assertive = null;
      for (const text of unplaced) if (text) outside?.announce(text);
    };
  }, [outside]);
  return (
    <>
      <div aria-live="polite" aria-atomic="true" className="sr-only">
        {polite}
      </div>
      <div aria-live="assertive" aria-atomic="true" className="sr-only">
        {assertive}
      </div>
    </>
  );
}

/**
 * R30 PP2 (lead): one polite live region on every page (the root layout), on
 * the page from the first render. Alerts of a status variant and labelled
 * Spinners announce their text through it, so one that is added already
 * filled is still read out. While a dialog is open, the dialog says it instead
 * (sayInOpenDialog).
 */
export function AnnouncerProvider({ children }: { children: ReactNode }) {
  const [text, setText] = useState("");
  const ready = useRef(false);
  const pathname = usePathname();
  const [announcer] = useState<Announcer>(() => {
    const onPage = createAnnouncer(setText, later, cancel);
    return {
      announce: (text) => {
        if (!sayInOpenDialog(text, "polite")) onPage(text);
      },
      pageReady: () => ready.current,
    };
  });

  // Children's effects run before this one, and every cleanup before any of
  // them, so what a page renders first (on load or after a page change) is
  // not read out.
  useEffect(() => {
    ready.current = true;
    return () => {
      ready.current = false;
    };
  }, [pathname]);

  return (
    <AnnouncerContext.Provider value={announcer}>
      {children}
      <div aria-live="polite" aria-atomic="true" className="sr-only">
        {text}
      </div>
    </AnnouncerContext.Provider>
  );
}

/** announce(text) for the page's region; does nothing without the provider. */
export function useAnnounce(): (text: string) => void {
  const announcer = useContext(AnnouncerContext);
  return announcer ? announcer.announce : noop;
}

function noop() {}

/**
 * Announces `read()` when the element mounts after the page's first render
 * (unless `onMount` is false: one of many items in a list, which says only
 * its changes), and whenever its text changes (shouldAnnounce). Checked after
 * every render.
 */
export function useAnnounceOnShow(read: () => string, enabled: boolean, onMount = true): void {
  const announcer = useContext(AnnouncerContext);
  const last = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!announcer || !enabled) return;
    const text = read().replace(/\s+/g, " ").trim();
    const previous = last.current;
    last.current = text;
    if (shouldAnnounce({ pageReady: onMount && announcer.pageReady(), last: previous, text })) announcer.announce(text);
  });
}

/**
 * R96-K 4: says `text` once when it is in the page's first render, which
 * useAnnounceOnShow leaves unread (Settings opened with a connect result).
 * One added later is said by its own Alert (or role="alert"), so this stays
 * quiet then. Renders nothing; the text shows where the page puts it.
 */
export function AnnounceOnPageLoad({ text }: { text: string }) {
  const announcer = useContext(AnnouncerContext);
  const checked = useRef(false);
  useEffect(() => {
    if (!announcer || checked.current) return;
    checked.current = true;
    if (!announcer.pageReady()) announcer.announce(text);
  }, [announcer, text]);
  return null;
}

/**
 * R30 lead review: a line that is read out when it appears after the page's
 * first render or its text changes, for a line that comes and goes with its
 * view (a loading line), where a status region of its own would appear
 * already filled.
 */
export function AnnouncedText({ text, className }: { text: string; className?: string }) {
  useAnnounceOnShow(() => text, true);
  return <p className={className}>{text}</p>;
}
