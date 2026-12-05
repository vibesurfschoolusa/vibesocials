"use client";

import { useRef, useState, type ChangeEvent } from "react";
import { useRouter } from "next/navigation";

import { Button } from "@/components/ui/button";
import {
  LOGO_HELP_LINE,
  LOGO_SIZE_LINE,
  LOGO_MAX_BYTES,
  LOGO_REMOVE_FAILED_MESSAGE,
  LOGO_REMOVE_MAYBE_MESSAGE,
  LOGO_SAVE_FAILED_MESSAGE,
  LOGO_SAVE_MAYBE_MESSAGE,
  LOGO_TOO_LARGE_MESSAGE,
  logoEndpoint,
  logoFailureText,
} from "@/lib/workspaceLogo";
import { fetchOrNoAnswer, isNoAnswer } from "@/lib/requestNoAnswer";

/**
 * The workspace's report logo in Settings (18b). An owner uploads, replaces
 * and removes it through /api/workspaces/logo; a member only sees it.
 */
export function WorkspaceLogoControl({
  logoUrl,
  isOwner,
  workspaceId,
  planNote,
}: {
  logoUrl: string | null;
  isOwner: boolean;
  /** The workspace this page was rendered for, so a switch in another tab is refused. */
  workspaceId: string;
  /** P1 fix round 2: set where the plan does not show the logo on the report. Q1: Upload is then disabled. */
  planNote?: string;
}) {
  const router = useRouter();
  const input = useRef<HTMLInputElement>(null);
  const [current, setCurrent] = useState(logoUrl);
  const [busy, setBusy] = useState<"upload" | "remove" | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Q1: the note is set exactly where planIncludes(monthlyReportEmail) is false,
  // which is where the logo route refuses the upload; say so before a file is picked.
  const uploadRefused = Boolean(planNote);

  async function send(method: "POST" | "DELETE", file?: File) {
    if (busy !== null) return;
    setBusy(method === "POST" ? "upload" : "remove");
    setError(null);
    const fallback = method === "POST" ? LOGO_SAVE_FAILED_MESSAGE : LOGO_REMOVE_FAILED_MESSAGE;
    try {
      const response = await fetchOrNoAnswer(logoEndpoint(workspaceId), {
        method,
        ...(file ? { body: file, headers: { "Content-Type": file.type || "application/octet-stream" } } : {}),
        // R79-O: Remove names the logo shown, so a co-owner's newer one is never removed.
        ...(method === "DELETE" && current
          ? { body: JSON.stringify({ logoUrl: current }), headers: { "Content-Type": "application/json" } }
          : {}),
      });
      const data = (await response.json().catch(() => null)) as
        | { logoUrl?: string | null; error?: string; code?: unknown }
        | null;
      if (response.status === 409 && data?.code === "LOGO_CHANGED" && typeof data.logoUrl === "string") {
        // The newer logo stays; the control shows it with the route's sentence.
        setCurrent(data.logoUrl);
        setError(logoFailureText(method, response.status, data));
        router.refresh();
        return;
      }
      if (!response.ok || !data || data.logoUrl === undefined) {
        setError(logoFailureText(method, response.ok ? 500 : response.status, data));
        return;
      }
      setCurrent(data.logoUrl);
      router.refresh();
    } catch (caught) {
      setError(isNoAnswer(caught) ? (method === "POST" ? LOGO_SAVE_MAYBE_MESSAGE : LOGO_REMOVE_MAYBE_MESSAGE) : fallback);
    } finally {
      setBusy(null);
    }
  }

  function onFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    // Cleared so choosing the same file again still fires a change.
    event.target.value = "";
    if (!file) return;
    if (file.size > LOGO_MAX_BYTES) {
      setError(LOGO_TOO_LARGE_MESSAGE);
      return;
    }
    void send("POST", file);
  }

  return (
    <div className="mb-4 flex flex-col gap-2">
      <h3 className="text-sm font-medium text-foreground">Logo</h3>
      <div className="flex flex-wrap items-center gap-3">
        {current ? (
          // eslint-disable-next-line @next/next/no-img-element -- the logo's public storage address, as media-thumb.tsx
          <img src={current} alt="Workspace logo" className="max-h-12 w-auto max-w-[12rem] rounded-md bg-white p-1 object-contain" />
        ) : (
          <p className="text-sm text-muted-foreground">No logo yet.</p>
        )}
        {isOwner ? (
          <>
            <input
              ref={input}
              type="file"
              accept="image/png,image/jpeg"
              className="hidden"
              disabled={uploadRefused || undefined}
              onChange={onFile}
            />
            <Button
              type="button"
              variant="outline"
              size="sm"
              loading={busy === "upload"}
              disabled={uploadRefused}
              aria-disabled={uploadRefused || busy !== null || undefined}
              onClick={() => {
                if (busy === null) input.current?.click();
              }}
            >
              Upload
            </Button>
            {current ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                loading={busy === "remove"}
                aria-disabled={busy !== null || undefined}
                onClick={() => void send("DELETE")}
              >
                Remove
              </Button>
            ) : null}
          </>
        ) : null}
      </div>
      {/* P1 fix round 2: where the plan hides the logo, the size rule and then when it shows. */}
      {isOwner ? (
        <p className="text-sm text-muted-foreground">{planNote ? `${LOGO_SIZE_LINE} ${planNote}` : LOGO_HELP_LINE}</p>
      ) : null}
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}
