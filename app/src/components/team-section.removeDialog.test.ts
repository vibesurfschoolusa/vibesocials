import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock("next-auth/react", () => ({ useSession: () => ({ data: null }), signOut: vi.fn() }));

import { REMOVE_MEMBER_DESCRIPTION } from "./team-section";

/**
 * R118-P polish: removing a member leaves their scheduled posts in place, and
 * they still go out (the removal touches no post; publishing does not ask who
 * wrote it). The dialog said only what the person loses.
 */
describe("Team: the Remove member dialog", () => {
  it("says what happens to the person's scheduled posts and how to stop one", () => {
    expect(REMOVE_MEMBER_DESCRIPTION).toBe(
      "They'll lose access to this workspace's accounts and posts. Posts they scheduled still go out as planned; to stop one, cancel it in Queue. Their own account keeps working.",
    );
  });

  it("is the sentence the dialog shows", () => {
    const source = readFileSync(join(__dirname, "team-section.tsx"), "utf8");
    expect(source).toContain("description={REMOVE_MEMBER_DESCRIPTION}");
  });
});
