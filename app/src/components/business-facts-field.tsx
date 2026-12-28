"use client";

import { useEffect, useEffectEvent, useRef, useState, type RefObject } from "react";

import { Button } from "@/components/ui/button";
import { CharacterCount } from "@/components/ui/character-count";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { addressHas, dropAddressParam } from "@/lib/addressParam";
import { answerLostText } from "@/lib/answerLost";
import { BUSINESS_FACTS_MAX_LENGTH, businessFactsLength } from "@/lib/businessFacts";
import { fetchOrNoAnswer } from "@/lib/requestNoAnswer";
import { parseWebsiteAddress, READ_WEBSITE_FAILED_MESSAGE } from "@/lib/websiteAddress";

const BUSINESS_FACTS_PLACEHOLDER =
  "Family plumbing company in Boise. Leaks, water heaters and drains. Open Monday to Saturday. People often ask if we come the same day.";

/** No answer at all, or one the page can't read (a gateway's 504 page). */
const READ_WEBSITE_LOST_MESSAGE = answerLostText("the draft isn't shown", "Try again, or type a few lines yourself.");

interface Draft {
  facts: string;
  host: string;
  pages: number;
}

/** The route's draft, or the sentence to show instead. */
async function requestDraft(workspaceId: string, website: string): Promise<Draft | { error: string }> {
  try {
    const response = await fetchOrNoAnswer("/api/settings/read-website", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workspaceId, website }),
    });
    const body = (await response.json().catch(() => null)) as (Partial<Draft> & { error?: unknown }) | null;
    if (response.ok && typeof body?.facts === "string" && typeof body.host === "string" && typeof body.pages === "number") {
      return { facts: body.facts, host: body.host, pages: body.pages };
    }
    return { error: typeof body?.error === "string" ? body.error : READ_WEBSITE_FAILED_MESSAGE };
  } catch {
    return { error: READ_WEBSITE_LOST_MESSAGE };
  }
}

/**
 * The owner's "About your business" box in Settings, with "Read my website":
 * the AI drafts the box from the Company website, the owner corrects it, and
 * the form's own Save settings saves it.
 */
export function BusinessFactsField({
  workspaceId,
  value,
  onChange,
  fieldRef,
  website,
  websiteRef,
  savedText,
  readOnOpen,
}: {
  workspaceId: string;
  value: string;
  onChange: (text: string) => void;
  fieldRef: RefObject<HTMLTextAreaElement | null>;
  /** The Company website box as it stands, saved or not. */
  website: string;
  websiteRef: RefObject<HTMLInputElement | null>;
  /** The box as it is stored: a save of the draft ends "Put my text back". */
  savedText: string;
  /** Opened from Get started's "Read my website": one reading starts on its own. */
  readOnOpen: boolean;
}) {
  const [readingHost, setReadingHost] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** The last draft put in the box, and the owner's own texts that drafts replaced, the newest last. */
  const [drafted, setDrafted] = useState<(Draft & { replaced: string[] }) | null>(null);

  // Only a save of what the box holds: one sent before the draft came stored the text before it.
  const [lastSavedText, setLastSavedText] = useState(savedText);
  if (savedText !== lastSavedText) {
    setLastSavedText(savedText);
    if (savedText === value) setDrafted(null);
  }

  // The box as it is when the answer comes, not at the press.
  const latestValue = useRef(value);
  useEffect(() => {
    latestValue.current = value;
  });
  // Each reading's number: an answer to any but the newest changes nothing.
  const reading = useRef(0);
  useEffect(
    () => () => {
      reading.current += 1;
    },
    [],
  );

  const readWebsite = async () => {
    const address = parseWebsiteAddress(website);
    if (!address.ok) {
      setError(address.error);
      websiteRef.current?.focus();
      return;
    }
    const mine = (reading.current += 1);
    setError(null);
    setReadingHost(address.host);
    const answer = await requestDraft(workspaceId, website.trim());
    if (reading.current !== mine) return;
    setReadingHost(null);
    if ("error" in answer) {
      setError(answer.error);
      return;
    }
    const held = latestValue.current;
    setDrafted((last) => {
      // An empty box, or one that holds the last draft untouched, holds no text of the owner's.
      const own = held.trim() && held !== last?.facts ? [held] : [];
      return { ...answer, replaced: [...(last?.replaced ?? []), ...own] };
    });
    onChange(answer.facts);
  };

  const putBack = () => {
    const own = drafted?.replaced.at(-1);
    if (!drafted || own === undefined) return;
    onChange(own);
    setDrafted(drafted.replaced.length > 1 ? { ...drafted, replaced: drafted.replaced.slice(0, -1) } : null);
    // The button goes with the last text, so the focus moves to what it changed.
    fieldRef.current?.focus();
  };

  const readOnce = useEffectEvent(() => {
    // Back can show the page as it was opened; the address says whether this reading was already taken.
    if (!readOnOpen || !addressHas("read")) return;
    dropAddressParam("read");
    void readWebsite();
  });
  useEffect(() => {
    // In a timer, so React's strict mode, which runs effects twice, clears the first and reads once.
    const timer = setTimeout(() => readOnce(), 0);
    return () => clearTimeout(timer);
  }, []);

  // Beside an error, "Drafted from" would read as if the last press had worked.
  const status = readingHost
    ? `Reading ${readingHost}. This takes up to a minute.`
    : drafted && !error
      ? `Drafted from ${drafted.host} (${drafted.pages} ${drafted.pages === 1 ? "page" : "pages"}). Correct anything that's wrong, then press Save settings.`
      : "";

  return (
    <div className="flex flex-col gap-1.5 border-t border-border pt-6">
      <h3
        id="about-your-business"
        className="scroll-mt-32 text-sm font-medium text-foreground lg:scroll-mt-20"
      >
        About your business
      </h3>
      <p id="businessFactsHelp" className="text-sm text-muted-foreground">
        The AI draws on this when it writes captions and drafts review replies, and may repeat any
        of it in a post. Write only what is true and fine for anyone to read.
      </p>
      <Label htmlFor="businessFacts" className="mt-2">
        What you offer, where, and what customers often ask
      </Label>
      <Textarea
        ref={fieldRef}
        id="businessFacts"
        placeholder={BUSINESS_FACTS_PLACEHOLDER}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        rows={5}
        aria-describedby="businessFactsHelp businessFactsCount"
      />
      <CharacterCount
        id="businessFactsCount"
        label="About your business"
        text={value}
        max={BUSINESS_FACTS_MAX_LENGTH}
        action="save"
        count={businessFactsLength}
      />
      <div className="mt-2 flex flex-wrap gap-2">
        <Button
          variant="outline"
          size="sm"
          loading={readingHost !== null}
          onClick={() => void readWebsite()}
          aria-describedby="readWebsiteHelp"
        >
          Read my website
        </Button>
        {drafted?.replaced.length ? (
          <Button variant="outline" size="sm" onClick={putBack}>
            Put my text back
          </Button>
        ) : null}
      </div>
      <p id="readWebsiteHelp" className="text-sm text-muted-foreground">
        Opens your Company website above and drafts this box from it. You check it before it is saved.
      </p>
      {error ? (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      ) : null}
      <p id="readWebsiteStatus" aria-live="polite" className="text-sm text-muted-foreground">
        {status}
      </p>
    </div>
  );
}
