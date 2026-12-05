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

/**
 * R30 PP2 (lead): one polite live region on every page (the root layout), on
 * the page from the first render. Alerts of a status variant and labelled
 * Spinners announce their text through it, so one that is added already
 * filled is still read out. R96-K 1: it is a child of <body> beside the app,
 * marked data-live-layer, so an open Dialog leaves it out of what it makes
 * inert and it is heard while a dialog is open.
 */
export function AnnouncerProvider({ children }: { children: ReactNode }) {
  const [text, setText] = useState("");
  const ready = useRef(false);
  const pathname = usePathname();
  const [announcer] = useState<Announcer>(() => ({
    announce: createAnnouncer(setText, (run) => window.setTimeout(run, 100), (handle) => window.clearTimeout(handle)),
    pageReady: () => ready.current,
  }));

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
      <div aria-live="polite" aria-atomic="true" className="sr-only" data-live-layer="">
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
