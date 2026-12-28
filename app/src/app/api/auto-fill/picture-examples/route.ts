import { NextResponse } from "next/server";

import { aiWorkspaceLimitResponse } from "@/lib/aiGuards";
import { isBrandColor } from "@/lib/autoFill";
import { prisma } from "@/lib/db";
import { invalidJsonBodyResponse, readJsonObject } from "@/lib/http";
import { limitUncheckedResponse } from "@/lib/limitUnchecked";
import { llmModelSetting, resolveLlmConfig } from "@/lib/llm";
import { planFeatureResponse } from "@/lib/planFeatureResponse";
import { checkRateLimit } from "@/lib/rateLimit";
import { tooManyTriesResponse } from "@/lib/tooManyTries";
import { requireOwnerContext } from "@/lib/workspace";
import { renderedWorkspaceRefusal } from "@/lib/workspaceChanged";
import { accessBlockResponse } from "@/lib/workspaceStatus";
import { writePicturePosts, type PictureText, type PictureTexts } from "@/server/ai/picturePostWriter";
import { isPictureKind, withinTextLimits } from "@/server/ai/picturePostWriterChecks";
import {
  AI_UNAVAILABLE_MESSAGES,
  aiModelRefused,
  aiProviderNotice,
  notifyOperatorAfterResponse,
} from "@/server/notifications/operatorNotice";
import { readBusinessName } from "@/server/businessName";
import { canDrawPicture, drawPicture, loadPictureStyle } from "@/server/pictures/picturePost";

/**
 * Examples of picture posts (Settings, "When photos run out"): what weekly
 * auto-fill would post for this business. Nothing is stored. A page that sends
 * the texts back gets them drawn again, in another color, without any AI.
 */

export const dynamic = "force-dynamic";
// 18 seconds for the website, then two models of 45 seconds and two of 30, then the drawing.
export const maxDuration = 200;

const ROUTE = "/api/auto-fill/picture-examples";
const EXAMPLES = 3;

const REFUSALS = {
  no_source: "The app doesn't know enough about your business yet. Write a few lines in About your business, then try again.",
  nothing_to_say: "There isn't enough to go on yet. Add a few facts to About your business, then try again.",
  language: "The app can't draw your language's letters yet, so it can't make picture posts for you.",
};
const WRITE_FAILED_MESSAGE = "The AI couldn't write examples. Try again.";
const DRAW_FAILED_MESSAGE = "Couldn't draw the pictures. Try again.";

const failedResponse = (error: string) => NextResponse.json({ error }, { status: 500 });
const refusedResponse = (error: string) => NextResponse.json({ error }, { status: 400 });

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

  const { color } = body;
  if (color !== undefined && color !== null && !isBrandColor(color)) {
    return refusedResponse("That color couldn't be read. Choose it again.");
  }
  const sent = body.texts === undefined ? null : readTexts(body.texts);
  if (body.texts !== undefined && !sent) return refusedResponse("These examples couldn't be read. Press See examples again.");

  const rateLimit = await checkRateLimit(
    sent
      ? { userId: context.user.id, route: "auto-fill/picture-drawings", limit: 60, windowMs: 10 * 60 * 1000 }
      : { userId: context.user.id, route: "auto-fill/picture-examples", limit: 10, windowMs: 60 * 60 * 1000, failClosed: true },
  );
  if (rateLimit.unavailable) return limitUncheckedResponse();
  if (!rateLimit.allowed) return tooManyTriesResponse(rateLimit);
  const notIncluded = planFeatureResponse(context.workspace, "autoFill");
  if (notIncluded) return notIncluded;

  const workspaceId = context.workspace.id;
  let texts = sent;
  try {
    if (!texts) {
      const written = await writePicturePosts({ workspaceId, wanted: EXAMPLES, route: ROUTE });
      if (!written.ok) return await notWrittenResponse(written, context.user.id);
      texts = written.texts;
    }
    const row = await prisma.workspace.findUnique({
      where: { id: workspaceId },
      select: { name: true, logoUrl: true, brandColor: true },
    });
    const saved = row ?? { name: context.workspace.name, logoUrl: null, brandColor: null };
    const style = await loadPictureStyle({
      name: await readBusinessName({ id: workspaceId, name: saved.name }),
      logoUrl: saved.logoUrl,
      brandColor: color === undefined ? saved.brandColor : color,
    });
    // With a logo saved there is nothing to add: it alone shows whose picture it is.
    const missing = saved.logoUrl ? null : style.name ? "logo" : "logo_and_name";
    const pictures = await Promise.all(
      texts.map(async (text) => ({
        image: `data:image/jpeg;base64,${(await drawPicture(text, style)).toString("base64")}`,
        ...text,
      })),
    );
    return NextResponse.json({ color: style.color, pictures, ...(missing ? { missing } : {}) });
  } catch (error: unknown) {
    // Never the error itself: its message can hold the texts.
    console.error("[Picture Examples] Failed", { drawing: texts !== null, name: error instanceof Error ? error.name : "unknown" });
    return failedResponse(texts ? DRAW_FAILED_MESSAGE : WRITE_FAILED_MESSAGE);
  }
}

/** The texts a page sends back for another drawing, checked field by field; null when one is not a picture post's. */
function readTexts(value: unknown): PictureText[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > EXAMPLES) return null;
  const texts: PictureText[] = [];
  for (const entry of value) {
    const { kind, words, detail, caption, look } = (typeof entry === "object" && entry !== null ? entry : {}) as Record<string, unknown>;
    if (!isPictureKind(kind) || (look !== "solid" && look !== "light")) return null;
    if (typeof words !== "string" || typeof detail !== "string" || typeof caption !== "string") return null;
    if (!withinTextLimits({ words, detail, caption }) || !canDrawPicture({ words, detail })) return null;
    texts.push({ kind, words, detail, caption, look });
  }
  return texts;
}

async function notWrittenResponse(result: Extract<PictureTexts, { ok: false }>, userId: string): Promise<NextResponse> {
  if (result.reason === "ai_budget") {
    const { quota } = result;
    if (quota.unavailable) return limitUncheckedResponse();
    return aiWorkspaceLimitResponse(quota.retryAfterSeconds, quota.budget, quota.spentOwner, userId);
  }
  if (result.reason !== "ai_unavailable") return NextResponse.json({ error: REFUSALS[result.reason] }, { status: 422 });

  const llm = resolveLlmConfig();
  if (!result.refused || !llm) return failedResponse(WRITE_FAILED_MESSAGE);
  // Our key, credits or quota: ours to fix, so it says so and the operator hears (after the response).
  const { status = 0, errorData, model, modelKind } = result;
  const refusedModel =
    model && modelKind && aiModelRefused(status, errorData)
      ? { setting: llmModelSetting(llm.provider, modelKind), value: model }
      : undefined;
  await notifyOperatorAfterResponse("ai-provider", ...aiProviderNotice(ROUTE, llm.providerLabel, status, refusedModel));
  return NextResponse.json({ error: AI_UNAVAILABLE_MESSAGES.pictures }, { status: 503 });
}
