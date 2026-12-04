import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("@/components/ui/toast", () => ({ useToast: () => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }) }));

import { PostingSlotsForm, postingSlotsSave } from "./posting-slots-form";

// R56 new-customer-2 L3: each row's controls repeat, so each is named by its row.
describe("PostingSlotsForm: row controls name their row", () => {
  const html = renderToStaticMarkup(
    createElement(PostingSlotsForm, {
      workspaceId: "ws-1",
      role: "owner",
      slots: [
        { day: 2, time: "09:00" },
        { day: 5, time: "18:30" },
      ],
    }),
  );

  it("gives the two rows different names that say which row", () => {
    expect(html).toContain('aria-label="Weekday, time 1"');
    expect(html).toContain('aria-label="Weekday, time 2"');
    expect(html).toContain('aria-label="Time, time 1"');
    expect(html).toContain('aria-label="Time, time 2"');
    expect(html).toContain('aria-label="Remove Tuesday at 09:00"');
    expect(html).toContain('aria-label="Remove Friday at 18:30"');
  });

  it("keeps the visible text of Remove", () => {
    expect(html.match(/>Remove</g)).toHaveLength(2);
  });
});

// R78-E: the save carries the list the page loaded, so the route writes only
// over that list; a save with nothing changed sends nothing.
describe("postingSlotsSave", () => {
  const MONDAY = { day: 1, time: "09:00" };
  const FRIDAY = { day: 5, time: "18:00" };

  it("a change: the new list, with the list the page loaded", () => {
    expect(postingSlotsSave([FRIDAY, MONDAY], [FRIDAY], "ws-1")).toEqual({
      ok: true,
      body: { postingSlots: [MONDAY, FRIDAY], basePostingSlots: [FRIDAY], workspaceId: "ws-1" },
    });
  });

  it("nothing changed (the same times in another order, or a duplicate): nothing to send", () => {
    expect(postingSlotsSave([FRIDAY, MONDAY], [MONDAY, FRIDAY], "ws-1")).toEqual({ ok: true, body: null });
    expect(postingSlotsSave([MONDAY, MONDAY], [MONDAY], "ws-1")).toEqual({ ok: true, body: null });
    expect(postingSlotsSave([], [], "ws-1")).toEqual({ ok: true, body: null });
  });

  it("a row without a time: the check's sentence", () => {
    expect(postingSlotsSave([{ day: 1, time: "" }], [], "ws-1")).toEqual({
      ok: false,
      error: "Each posting time needs a weekday and a time like 09:30.",
    });
  });
});
