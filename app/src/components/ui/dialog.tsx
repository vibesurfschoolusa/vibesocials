"use client";

import {
  createContext,
  forwardRef,
  useCallback,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";

import { cn } from "@/lib/cn";
import { Button, type ButtonVariant } from "@/components/ui/button";
import { focusFallbacks, restoreFocus, watchFocusAfterClose } from "@/lib/focusAfter";
import { answerLostText } from "@/lib/answerLost";
import { isNoAnswer } from "@/lib/requestNoAnswer";

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

// Ref-counted body scroll lock. Nested dialogs (e.g. a ConfirmDialog opened
// from inside a Dialog) must not restore `overflow` while an ancestor is still
// open — only the first lock saves the original value and the last unlock
// restores it.
let scrollLockCount = 0;
let savedBodyOverflow = "";

function lockBodyScroll() {
  if (scrollLockCount === 0) {
    savedBodyOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
  }
  scrollLockCount += 1;
}

function unlockBodyScroll() {
  scrollLockCount = Math.max(0, scrollLockCount - 1);
  if (scrollLockCount === 0) {
    document.body.style.overflow = savedBodyOverflow;
  }
}

/**
 * R96-K 1: what open Dialogs make inert. The dialog has no aria-modal:
 * VoiceOver hides all outside an aria-modal dialog, the toast stack and the
 * announcer region too, so a message raised while a dialog was open was never
 * spoken. Instead, while any dialog is open, the app's own content root
 * (data-app-root, components/shell/app-shell.tsx) and every open dialog's
 * layer below the topmost are inert. Nothing else under <body> is touched:
 * the toasts, the announcer, a browser extension's nodes (a password manager,
 * Grammarly), Next's route announcer. One stack of open layers in mount order,
 * so two dialogs opened in one commit cannot lock each other out: the later is
 * on top (its focus call ran last). An element made inert by someone else is
 * left alone, before and after.
 */
const openLayers: Element[] = [];
/** The elements this module made inert. */
const madeInert = new Set<Element>();

function applyInert(): void {
  const wanted = new Set<Element>();
  if (openLayers.length > 0) {
    for (const node of Array.from(document.body.childNodes)) {
      if (node.nodeType === 1 && (node as Element).hasAttribute("data-app-root")) wanted.add(node as Element);
    }
    for (const layer of openLayers.slice(0, -1)) wanted.add(layer);
  }
  for (const element of Array.from(madeInert)) {
    if (wanted.has(element)) continue;
    element.removeAttribute("inert");
    madeInert.delete(element);
  }
  for (const element of wanted) {
    if (madeInert.has(element) || element.hasAttribute("inert")) continue;
    element.setAttribute("inert", "");
    madeInert.add(element);
  }
}

/** Puts `layer` on top of the open dialogs; the returned function takes it off, on every close path. */
function openLayer(layer: Element | null): () => void {
  if (!layer) return () => {};
  openLayers.push(layer);
  applyInert();
  return () => {
    const at = openLayers.lastIndexOf(layer);
    if (at >= 0) openLayers.splice(at, 1);
    applyInert();
  };
}

interface DialogContextValue {
  titleId: string;
  descriptionId: string;
  onOpenChange: (open: boolean) => void;
  registerTitle: () => () => void;
  registerDescription: () => () => void;
}

const DialogContext = createContext<DialogContextValue | null>(null);

function useDialogContext(component: string): DialogContextValue {
  const ctx = useContext(DialogContext);
  if (!ctx) {
    throw new Error(`${component} must be rendered inside <Dialog>`);
  }
  return ctx;
}

export interface DialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
  /** Accessible name when no <DialogTitle> is rendered. */
  label?: string;
  /** Additional classes for the dialog panel. */
  className?: string;
}

/**
 * Accessible modal dialog: `role="dialog"`, the page behind it inert (not
 * aria-modal: openLayers says why), focus trap, Esc to
 * close, backdrop-click to close, body scroll lock, and focus restored to the
 * trigger on close (or, when the trigger is gone or disabled, to its neighbour
 * or the nearest heading above it: lib/focusAfter). Controlled via `open` / `onOpenChange`.
 */
/**
 * R79 (seen live, 4 Dec 2026): a browser extension that adds its own elements
 * beside a text field (Grammarly) made the dialog's scroller wider than its
 * box, and the dialog slid sideways and cut off its left edge. `overflow-x:
 * hidden` hides the bar but a scroller can still be moved by focus or by the
 * extension, so any sideways scroll is put straight back. Vertical scroll is
 * untouched.
 */
export function keepAtLeftEdge(event: { currentTarget: { scrollLeft: number } }): void {
  if (event.currentTarget.scrollLeft !== 0) event.currentTarget.scrollLeft = 0;
}

export function Dialog({ open, onOpenChange, children, label, className }: DialogProps) {
  const titleId = useId();
  const descriptionId = useId();
  const layerRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const previouslyFocused = useRef<HTMLElement | null>(null);
  const fallbacks = useRef<HTMLElement[]>([]);

  const [hasTitle, setHasTitle] = useState(false);
  const [hasDescription, setHasDescription] = useState(false);

  const registerTitle = useCallback(() => {
    setHasTitle(true);
    return () => setHasTitle(false);
  }, []);
  const registerDescription = useCallback(() => {
    setHasDescription(true);
    return () => setHasDescription(false);
  }, []);

  // Scroll lock + focus management while open.
  useEffect(() => {
    if (!open) return;

    previouslyFocused.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    fallbacks.current = focusFallbacks(previouslyFocused.current);

    lockBodyScroll();

    // Move focus into the dialog.
    const panel = panelRef.current;
    const first = panel?.querySelector<HTMLElement>(FOCUSABLE_SELECTOR);
    (first ?? panel)?.focus();
    const releaseInert = openLayer(layerRef.current);

    return () => {
      unlockBodyScroll();
      // Before focus goes back: an inert page takes no focus.
      releaseInert();
      restoreFocus(previouslyFocused.current, fallbacks.current);
      watchFocusAfterClose(previouslyFocused.current, fallbacks.current);
    };
  }, [open]);

  // Dev-only: warn when a Dialog is opened with no accessible name (no
  // <DialogTitle> rendered and no `label` prop). Read via ref on a macrotask so
  // a title registered by a child effect is already reflected.
  const hasNameRef = useRef(false);
  useEffect(() => {
    hasNameRef.current = hasTitle || Boolean(label);
  }, [hasTitle, label]);
  useEffect(() => {
    if (!open || process.env.NODE_ENV === "production") return;
    const timer = window.setTimeout(() => {
      if (!hasNameRef.current) {
        console.warn(
          "<Dialog> has no accessible name. Render a <DialogTitle> or pass a `label` prop."
        );
      }
    }, 0);
    return () => window.clearTimeout(timer);
  }, [open]);

  // Esc to close + Tab focus trap.
  useEffect(() => {
    if (!open) return;

    function onKeyDown(event: KeyboardEvent) {
      // R96-K: every open dialog listens here; only the topmost acts, so Escape
      // in a confirm over the Edit dialog closes the confirm alone.
      if (openLayers[openLayers.length - 1] !== layerRef.current) return;
      if (event.key === "Escape") {
        event.preventDefault();
        onOpenChange(false);
        return;
      }
      if (event.key !== "Tab") return;

      const panel = panelRef.current;
      if (!panel) return;
      const focusable = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
      if (focusable.length === 0) {
        event.preventDefault();
        panel.focus();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;

      // Focus escaped the panel entirely — pull it back in rather than let the
      // user Tab into the page behind the modal.
      if (!(active instanceof Node) || !panel.contains(active)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      } else if (
        event.shiftKey &&
        // R96-K fix round 1: the title (tabIndex -1, where the focus keeper may
        // put focus) is before the first control, like the panel itself.
        (active === first || active === panel || (active as Element).getAttribute?.("id") === titleId)
      ) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    }

    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open, onOpenChange, titleId]);

  // Render nothing on the server (no document) or when closed. `open` only
  // becomes true via client interaction, so the portal is client-only.
  if (!open || typeof document === "undefined") return null;

  const contextValue: DialogContextValue = {
    titleId,
    descriptionId,
    onOpenChange,
    registerTitle,
    registerDescription,
  };

  return createPortal(
    <DialogContext.Provider value={contextValue}>
      <div ref={layerRef} className="fixed inset-0 z-50 flex items-center justify-center p-4">
        <div
          className="absolute inset-0 bg-slate-950/50 backdrop-blur-sm"
          onClick={() => onOpenChange(false)}
          aria-hidden
        />
        <div
          ref={panelRef}
          role="dialog"
          data-modal-dialog=""
          aria-label={label}
          aria-labelledby={hasTitle ? titleId : undefined}
          aria-describedby={hasDescription ? descriptionId : undefined}
          tabIndex={-1}
          onScroll={keepAtLeftEdge}
          className={cn(
            "relative z-10 flex max-h-[calc(100dvh-2rem)] w-full max-w-lg flex-col overflow-x-hidden overflow-y-auto rounded-[calc(var(--radius)+0.125rem)] border border-border bg-card text-card-foreground shadow-lg outline-none",
            className
          )}
        >
          {children}
        </div>
      </div>
    </DialogContext.Provider>,
    document.body
  );
}

export const DialogHeader = forwardRef<HTMLDivElement, ComponentPropsWithoutRef<"div">>(
  function DialogHeader({ className, ...props }, ref) {
    return (
      <div
        ref={ref}
        className={cn("flex shrink-0 flex-col gap-1.5 p-6 pb-0", className)}
        {...props}
      />
    );
  }
);

export const DialogTitle = forwardRef<HTMLHeadingElement, ComponentPropsWithoutRef<"h2">>(
  function DialogTitle({ className, ...props }, ref) {
    const { titleId, registerTitle } = useDialogContext("DialogTitle");
    useEffect(() => registerTitle(), [registerTitle]);
    return (
      // R96-K 3: the focus keeper's landing when a dialog's focused control goes.
      <h2
        ref={ref}
        id={titleId}
        tabIndex={-1}
        className={cn("text-lg font-semibold leading-none tracking-tight", className)}
        {...props}
      />
    );
  }
);

export const DialogDescription = forwardRef<
  HTMLParagraphElement,
  ComponentPropsWithoutRef<"p">
>(function DialogDescription({ className, ...props }, ref) {
  const { descriptionId, registerDescription } = useDialogContext("DialogDescription");
  useEffect(() => registerDescription(), [registerDescription]);
  return (
    <p
      ref={ref}
      id={descriptionId}
      className={cn("break-words text-sm text-muted-foreground", className)}
      {...props}
    />
  );
});

export const DialogBody = forwardRef<HTMLDivElement, ComponentPropsWithoutRef<"div">>(
  function DialogBody({ className, ...props }, ref) {
    return (
      <div ref={ref} onScroll={keepAtLeftEdge} className={cn("min-h-0 overflow-x-hidden overflow-y-auto p-6 text-sm text-foreground", className)} {...props} />
    );
  }
);

export const DialogFooter = forwardRef<HTMLDivElement, ComponentPropsWithoutRef<"div">>(
  function DialogFooter({ className, ...props }, ref) {
    return (
      <div
        ref={ref}
        className={cn(
          "flex shrink-0 flex-col-reverse gap-2 p-6 pt-0 sm:flex-row sm:justify-end",
          className
        )}
        {...props}
      />
    );
  }
);

/** Icon-only close button wired to the dialog's `onOpenChange`. */
export function DialogClose({ className }: { className?: string }) {
  const ctx = useDialogContext("DialogClose");
  return (
    <button
      type="button"
      onClick={() => ctx.onOpenChange(false)}
      aria-label="Close dialog"
      className={cn(
        "absolute right-4 top-4 rounded-[var(--radius)] p-1 text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:ring-2 focus-visible:ring-ring",
        className
      )}
    >
      <X className="h-4 w-4" />
    </button>
  );
}

/**
 * Thrown by a ConfirmDialog `onConfirm` that has already told the person what
 * went wrong (a toast, a line on the page). The dialog stays open and says
 * nothing more, so a failure is never shown twice.
 */
export class ConfirmFailureShown extends Error {
  constructor(reason = "CONFIRM_FAILURE_SHOWN") {
    super(reason);
    this.name = "ConfirmFailureShown";
  }
}

/**
 * R28 NN2: a lost answer may follow a request the server carried out, so the
 * default never says nothing changed. Only a browser that was offline at the
 * press sent nothing (CONFIRM_NOTHING_SENT_MESSAGE).
 */
export const CONFIRM_UNREACHABLE_MESSAGE = answerLostText("this may have gone through", "Then reload the page to see.");
export const CONFIRM_NOTHING_SENT_MESSAGE = "You're offline, so nothing was sent. Reconnect, then try again.";
/** Lead review (R28 NN2): an unexpected failure may follow the request, so it never claims nothing changed. */
export const CONFIRM_FAILED_MESSAGE = "Something went wrong. Reload the page to see whether it went through.";

/**
 * What ConfirmDialog (and a page's own Create link) says when a request
 * fails (R25 new-customer L1): nothing for a ConfirmFailureShown; for a request
 * that got no answer (lib/requestNoAnswer: a rejection of the fetch call
 * itself, not any TypeError) `unreachableText`, or that nothing was sent when
 * the browser was offline at the press (`onLineAtPress` false); for anything else a plain
 * sentence, never the raw error, and the error goes to the console.
 */
export function confirmFailureText(
  error: unknown,
  unreachableText: string = CONFIRM_UNREACHABLE_MESSAGE,
  onLineAtPress = true,
): string | null {
  if (error instanceof ConfirmFailureShown) return null;
  if (isNoAnswer(error)) return onLineAtPress === false ? CONFIRM_NOTHING_SENT_MESSAGE : unreachableText;
  console.error("[ConfirmDialog] Unexpected failure:", error);
  return CONFIRM_FAILED_MESSAGE;
}

export interface ConfirmDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: ReactNode;
  confirmText?: string;
  cancelText?: string;
  onConfirm: () => void | Promise<void>;
  /** Style the confirm action as destructive and default its label to "Delete". */
  destructive?: boolean;
  /**
   * Keeps the confirm button disabled while the caller is still working out
   * what it will do (e.g. the Queue looking up the other half of a Feed and
   * Story post). Off by default.
   */
  confirmDisabled?: boolean;
  /**
   * What the dialog says when the answer was lost, naming what may have
   * happened and where to check; the default says it may have gone through.
   */
  unreachableText?: string;
}

/**
 * Convenience confirmation modal — the accessible replacement for `confirm()`.
 * Awaits `onConfirm` (showing a loading state) and closes on success. On a
 * throw it stays open for a retry: a ConfirmFailureShown was already shown by
 * the caller; anything else the dialog says itself (confirmFailureText).
 */
export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmText,
  cancelText = "Cancel",
  onConfirm,
  destructive = false,
  confirmDisabled = false,
  unreachableText,
}: ConfirmDialogProps) {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  // A sentence from the last try belongs to that opening only.
  const [wasOpen, setWasOpen] = useState(open);
  if (wasOpen !== open) {
    setWasOpen(open);
    if (!open) setFailure(null);
  }

  const handleConfirm = useCallback(async () => {
    setBusy(true);
    setFailure(null);
    // Read at the press: offline now means the request never left.
    const onLineAtPress = navigator.onLine !== false;
    try {
      await onConfirm();
      onOpenChange(false);
    } catch (error) {
      // Stays open for a retry, and never silent (R25 new-customer L1).
      setFailure(confirmFailureText(error, unreachableText, onLineAtPress));
    } finally {
      setBusy(false);
    }
  }, [onConfirm, onOpenChange, unreachableText]);

  const confirmVariant: ButtonVariant = destructive ? "destructive" : "primary";
  const resolvedConfirmText = confirmText ?? (destructive ? "Delete" : "Confirm");

  return (
    <Dialog open={open} onOpenChange={busy ? () => undefined : onOpenChange} className="max-w-md">
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        {description ? <DialogDescription>{description}</DialogDescription> : null}
        {failure ? (
          <p role="alert" className="text-sm text-destructive">
            {failure}
          </p>
        ) : null}
      </DialogHeader>
      <DialogFooter className="pt-6">
        <Button variant="outline" onClick={() => onOpenChange(false)} disabled={busy}>
          {cancelText}
        </Button>
        <Button variant={confirmVariant} onClick={handleConfirm} loading={busy} disabled={confirmDisabled}>
          {resolvedConfirmText}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
