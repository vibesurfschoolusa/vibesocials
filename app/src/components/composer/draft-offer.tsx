"use client";

import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";

/**
 * Create's line about an unsent post kept in this browser (lib/createDraft.ts),
 * with Restore and Discard; without handlers, the line alone (the one after
 * Restore that asks for a picked file again). The kept text is rendered as text.
 */
export function DraftOffer({
  text,
  onRestore,
  onDiscard,
}: {
  text: string;
  onRestore?: () => void;
  onDiscard?: () => void;
}) {
  return (
    <Alert variant="info">
      <div className="flex flex-col items-start gap-2">
        <p className="break-words">{text}</p>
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
      </div>
    </Alert>
  );
}
