import { NextResponse } from "next/server";

import { aiWorkspaceLimitResponse, checkWorkspaceAiQuota, isAiTimeoutError } from "@/lib/aiGuards";
import { invalidJsonBodyResponse, readJsonObject } from "@/lib/http";
import { limitUncheckedResponse } from "@/lib/limitUnchecked";
import { LLM_NOT_CONFIGURED_MESSAGE, llmModelSetting, resolveLlmConfig } from "@/lib/llm";
import { checkRateLimit } from "@/lib/rateLimit";
import { tooManyTriesResponse } from "@/lib/tooManyTries";
import { parseWebsiteAddress, READ_WEBSITE_FAILED_MESSAGE, WEBSITE_UNREADABLE_CODE } from "@/lib/websiteAddress";
import { requireOwnerContext } from "@/lib/workspace";
import { renderedWorkspaceRefusal } from "@/lib/workspaceChanged";
import { accessBlockResponse } from "@/lib/workspaceStatus";
import { draftBusinessFacts } from "@/server/ai/businessFactsWriter";
import {
  AI_UNAVAILABLE_MESSAGES,
  aiModelRefused,
  aiProviderNotice,
  notifyOperatorAfterResponse,
} from "@/server/notifications/operatorNotice";
import { readWebsite } from "@/server/website/readWebsite";

/**
 * "Read my website" (Settings): opens the business's own site and drafts About
 * your business from it. It saves nothing: the owner corrects the draft and
 * presses Save settings. The site's words and address never reach the log.
 */

export const dynamic = "force-dynamic";
// 18 seconds for the site, then up to two models of 18 seconds each.
export const maxDuration = 60;

const ROUTE = "/api/settings/read-website";
const AI_TIMEOUT_MS = 18_000;

const UNREADABLE = {
  unreachable: (host: string) => `Couldn't open ${host}. Check the address, or type a few lines yourself.`,
  refused: (host: string) => `${host} doesn't let apps read it. Type a few lines yourself.`,
  empty: (host: string) => `Couldn't find enough about your business on ${host}. Type a few lines yourself.`,
};

function unreadableResponse(reason: keyof typeof UNREADABLE, host: string): NextResponse {
  return NextResponse.json({ error: UNREADABLE[reason](host), code: WEBSITE_UNREADABLE_CODE }, { status: 422 });
}

const failedResponse = () => NextResponse.json({ error: READ_WEBSITE_FAILED_MESSAGE }, { status: 500 });

export async function POST(request: Request) {
  // Before the caller is checked: a request held open must not act on an old answer (lib/bodyBeforeCaller.guard.test.ts).
  const body = await readJsonObject(request);
  const context = await requireOwnerContext();
  if (context instanceof NextResponse) return context;
  if (!body) return invalidJsonBodyResponse();
  const mismatch = renderedWorkspaceRefusal(body.workspaceId, context);
  if (mismatch) return mismatch;
  const blocked = accessBlockResponse(context);
  if (blocked) return blocked;

  const address = parseWebsiteAddress(body.website);
  if (!address.ok) return NextResponse.json({ error: address.error }, { status: 400 });

  const rateLimit = await checkRateLimit({
    userId: context.user.id,
    route: "settings/read-website",
    limit: 10,
    windowMs: 60 * 60 * 1000,
    failClosed: true,
  });
  if (rateLimit.unavailable) return limitUncheckedResponse();
  if (!rateLimit.allowed) return tooManyTriesResponse(rateLimit);

  const llm = resolveLlmConfig();
  if (!llm) {
    console.error(`[Read Website] ${LLM_NOT_CONFIGURED_MESSAGE}`);
    return failedResponse();
  }

  try {
    const site = await readWebsite(address);
    if (!site.ok) {
      console.log("[Read Website] No draft", { reason: site.reason });
      return unreadableResponse(site.reason, address.host);
    }

    // Only now: a site that can't be read costs no AI call.
    const quota = await checkWorkspaceAiQuota(context.workspace.id);
    if (quota.unavailable) return limitUncheckedResponse();
    if (!quota.allowed) {
      return aiWorkspaceLimitResponse(quota.retryAfterSeconds, quota.budget, quota.spentOwner, context.user.id);
    }

    const draft = await draftBusinessFacts({
      llm,
      route: ROUTE,
      businessName: context.workspace.name,
      host: site.host,
      pages: site.pages,
      timeoutMs: AI_TIMEOUT_MS,
    });
    if (!draft.ok) {
      console.log("[Read Website] No draft", { reason: draft.reason, pages: site.pages.length });
      if (draft.reason === "nothing") return unreadableResponse("empty", site.host);
      if (draft.reason === "failed") return failedResponse();
      // Our key, credits or quota: ours to fix, so it says so and the operator hears (after the response).
      const status = draft.status ?? 0;
      const model = aiModelRefused(status, draft.errorData)
        ? { setting: llmModelSetting(llm.provider, draft.modelKind), value: draft.model }
        : undefined;
      await notifyOperatorAfterResponse("ai-provider", ...aiProviderNotice(ROUTE, llm.providerLabel, status, model));
      return NextResponse.json({ error: AI_UNAVAILABLE_MESSAGES.website }, { status: 503 });
    }

    console.log("[Read Website] Drafted", { pages: site.pages.length, factsLength: draft.facts.length });
    return NextResponse.json({ facts: draft.facts, host: site.host, pages: site.pages.length });
  } catch (error: unknown) {
    // Never the error itself: its message can hold the address.
    console.error("[Read Website] Failed", { timedOut: isAiTimeoutError(error) });
    return failedResponse();
  }
}
