import { redirect } from "next/navigation";
import type { Platform } from "@prisma/client";

import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { cn } from "@/lib/cn";
import { connectionEndNextStep } from "@/lib/connectionExpiry";
import { REPORT_UTC_NOTE } from "@/lib/monthlyReport";
import { APP_PAGE_CLASS } from "@/lib/pageLayout";
import { platformLabel } from "@/lib/platforms";
import { getWorkspaceContext } from "@/lib/workspace";
import {
  getWorkspacesOverview,
  type WorkspaceOverviewEntry,
} from "@/server/overview/workspaceOverview";
import { OpenWorkspaceButton } from "./open-workspace-button";

function platformList(platforms: Platform[]): string {
  return platforms.map(platformLabel).join(", ");
}

/**
 * R14-pages L1: Settings opens the active workspace, so on another
 * workspace's card an owner is told to open it first; members and the active
 * card keep connectionEndNextStep's wording.
 */
function reconnectStep(role: "owner" | "member", count: number, isActive: boolean): string {
  if (role !== "owner" || isActive) return connectionEndNextStep(role, count);
  return `Open the workspace, then reconnect ${count > 1 ? "them" : "it"} in Settings, Connections.`;
}

function Stat({ label, value, alert = false }: { label: string; value: number; alert?: boolean }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className={cn("text-lg font-semibold", alert ? "text-danger-ontint" : "text-foreground")}>
        {value}
      </dd>
    </div>
  );
}

function WorkspaceRow({ entry, isActive }: { entry: WorkspaceOverviewEntry; isActive: boolean }) {
  return (
    <Card className={cn("flex flex-col gap-4 p-4 sm:p-5", entry.needsAttention && "border-warning/50")}>
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <h2 className="truncate text-base font-semibold text-foreground">{entry.name}</h2>
          <div className="mt-1 flex flex-wrap items-center gap-1.5">
            <Badge variant="neutral">{entry.role === "owner" ? "Owner" : "Member"}</Badge>
            {isActive ? <Badge variant="success">Active</Badge> : null}
            {entry.needsAttention ? <Badge variant="warning">Needs attention</Badge> : null}
          </div>
        </div>
        <OpenWorkspaceButton workspaceId={entry.workspaceId} name={entry.name} />
      </div>

      <dl className="grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-3 lg:grid-cols-5">
        <Stat label="Posts this month" value={entry.postsThisMonth} />
        <Stat label="Scheduled" value={entry.scheduled} />
        <Stat
          label="Waiting for approval"
          value={entry.waitingForApproval}
          // R6-client-journey L4: only an owner decides approvals.
          alert={entry.role === "owner" && entry.waitingForApproval > 0}
        />
        <Stat
          label="Failed in the last 7 days"
          value={entry.failedLast7Days}
          alert={entry.failedLast7Days > 0}
        />
        <Stat label="Connected" value={entry.connected} />
      </dl>

      {entry.failedPlatforms.length > 0 ||
      entry.needsReconnect.length > 0 ||
      entry.endsSoon.length > 0 ||
      entry.ended.length > 0 ||
      entry.clientChangesRequested > 0 ||
      entry.chooseGoogleLocation ? (
        <div className="flex flex-col gap-1 text-sm">
          {entry.clientChangesRequested > 0 ? (
            <p className="text-muted-foreground">
              A client asked for changes on {entry.clientChangesRequested}{" "}
              {entry.clientChangesRequested === 1 ? "post" : "posts"}. Open the workspace, then the Queue.
            </p>
          ) : null}
          {entry.chooseGoogleLocation ? (
            <p className="text-muted-foreground">
              Choose the Google business location: open the workspace, then Settings, Connections.
            </p>
          ) : null}
          {entry.failedPlatforms.length > 0 ? (
            <p className="text-muted-foreground">
              <span className="font-medium text-foreground">Failed on:</span>{" "}
              {platformList(entry.failedPlatforms)}
            </p>
          ) : null}
          {entry.needsReconnect.length > 0 ? (
            <p className="text-muted-foreground">
              <span className="font-medium text-foreground">Needs reconnecting:</span>{" "}
              {platformList(entry.needsReconnect)}.{" "}
              {/* R13-pages L3: who fixes it, as on the Ended and Ends soon lines. */}
              {reconnectStep(entry.role, entry.needsReconnect.length, isActive)}
            </p>
          ) : null}
          {/* R7-pages L4: can't be renewed, so it needs a Reconnect too; R8
              client-journey L4: which only an owner can do. */}
          {entry.ended.length > 0 ? (
            <p className="text-muted-foreground">
              <span className="font-medium text-foreground">Ended:</span> {platformList(entry.ended)}.{" "}
              {reconnectStep(entry.role, entry.ended.length, isActive)}
            </p>
          ) : null}
          {entry.endsSoon.length > 0 ? (
            <p className="text-muted-foreground">
              <span className="font-medium text-foreground">Ends soon:</span> {platformList(entry.endsSoon)}.{" "}
              {reconnectStep(entry.role, entry.endsSoon.length, isActive)}
            </p>
          ) : null}
        </div>
      ) : null}
    </Card>
  );
}

// Server-side auth gate (as queue/page.tsx). getWorkspaceContext is also
// what tells us which workspace is active now; it is null when signed out.
export const metadata = { title: "Workspaces | Vibe Socials" };

export default async function WorkspacesPage() {
  const context = await getWorkspaceContext();

  if (!context) {
    redirect(`/login?callbackUrl=${encodeURIComponent("/workspaces")}`);
  }

  // Scoped to the signed-in user's own memberships; nothing from the request.
  const entries = await getWorkspacesOverview(context.user.id, new Date());
  const anyAttention = entries.some((entry) => entry.needsAttention);

  return (
    <div className={APP_PAGE_CLASS}>
      <header className="mb-6">
        <h1 className="text-2xl font-bold tracking-tight text-foreground">Workspaces</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Every workspace you belong to. Open one to work in it.
        </p>
        {/* Posts this month counts UTC months, as Reports does, and says so in Reports' words. */}
        <p className="mt-1 text-xs text-muted-foreground">{REPORT_UTC_NOTE}</p>
        {/* R109-G: reviews are read live from Google on each dashboard, never for
            this page, so neither the all-clear nor a page with marked
            workspaces may imply the others have none waiting. */}
        <p className="mt-1 text-xs text-muted-foreground">
          Waiting Google reviews aren&apos;t counted on this page: open a workspace and see its dashboard or Reviews
          page.
        </p>
      </header>

      {anyAttention ? null : (
        <Alert variant="success" className="mb-6">
          Nothing needs your attention in any workspace.
        </Alert>
      )}

      <div className="flex flex-col gap-4">
        {entries.map((entry) => (
          <WorkspaceRow
            key={entry.workspaceId}
            entry={entry}
            isActive={entry.workspaceId === context.workspace.id}
          />
        ))}
      </div>
    </div>
  );
}
