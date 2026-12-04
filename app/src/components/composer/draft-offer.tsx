"use client";

import type { MouseEvent } from "react";

import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";

/**
 * Create's line about an unsent post kept in this browser (lib/createDraft.ts),
 * with Restore and Discard; without handlers, the line alone (the one after
 * Restore that asks for a picked file again). The kept text is rendered as text.
 * R73-C B7: with `onDismiss`, that line has a small Dismiss button.
 */
export function DraftOffer({
  text,
  onRestore,
  onDiscard,
  onDismiss,
}: {
  text: string;
  onRestore?: () => void;
  onDiscard?: () => void;
  onDismiss?: (event: MouseEvent<HTMLButtonElement>) => void;
}) {
  return (
    <Alert variant="info">
      <div className="flex flex-col items-start gap-2">
        <p className="max-w-full [overflow-wrap:anywhere]">{text}</p>
        {onRestore && onDiscard ? (
          <div className="flex gap-2">
            <Button type="button" variant="primary" size="sm" onClick={onRestore}>
              Restore
            </Button>
            <Button type="button" variant="outline" size="sm" onClick={onDiscard}>
              Discard
            </Button>
          </div>
        ) : null}
        {onDismiss ? (
          <Button type="button" variant="outline" size="sm" aria-label="Dismiss this reminder" onClick={onDismiss}>
            Dismiss
          </Button>
        ) : null}
      </div>
    </Alert>
  );
}
