import type { Metadata } from "next";
import Link from "next/link";

import { ClientPageShell } from "@/components/client-page-header";
import { findClientPageLogo } from "@/lib/clientPageLogo";
import { UPLOAD_LINK_INACTIVE_MESSAGE, UPLOAD_LINK_OWNER_UNCONFIRMED_MESSAGE } from "@/lib/uploadLink";
import { findActiveUploadLink } from "@/server/uploadLink";
import { linkTakesFiles } from "@/app/api/upload/uploadBudget";
import { CLIENT_LINK_PREVIEW } from "@/lib/linkPreview";

import { UploadLinkForm } from "./upload-link-form";

/**
 * /u/[token] — a workspace's client upload link (2026-11-10). Open signed out
 * (proxy.ts isPublicPath, nav.ts PUBLIC_ROUTE_PREFIXES: no app shell). Shows the
 * workspace's name and nothing else about it; an unknown and a revoked link get
 * the same single sentence. The token is the only thing the form is given.
 */

interface UploadLinkPageProps {
  params: Promise<{ token: string }>;
}

export const metadata: Metadata = {
  title: "Send photos and videos",
  description: CLIENT_LINK_PREVIEW.upload,
  robots: { index: false, follow: false },
  // The token is in the address: never pass it on to another site.
  referrer: "no-referrer",
};

/** F7 (R1 L8): someone sending files can read what happens to them. */
function LegalLinks() {
  return (
    <p className="mt-8 text-center text-xs text-muted-foreground">
      <Link href="/terms" className="underline underline-offset-2 hover:text-foreground">Terms</Link>
      {" · "}
      <Link href="/privacy" className="underline underline-offset-2 hover:text-foreground">Privacy Policy</Link>
    </p>
  );
}

export default async function UploadLinkPage({ params }: UploadLinkPageProps) {
  const { token } = await params;
  const link = await findActiveUploadLink(token);

  if (!link) {
    return (
      <ClientPageShell workspace={null} title="This link is not active">
        <p className="text-base">{UPLOAD_LINK_INACTIVE_MESSAGE}</p>
        <LegalLinks />
      </ClientPageShell>
    );
  }

  const [logoUrl, takesFiles] = await Promise.all([findClientPageLogo(link.workspaceId), linkTakesFiles(link.workspaceId)]);
  return (
    <ClientPageShell workspace={{ name: link.workspaceName, logoUrl }} title="Send photos and videos">
      {/* R86-A fix round 1: no form while the link takes no files; "unknown" shows it (the upload decides). */}
      {takesFiles === false ? (
        <p className="text-base">{UPLOAD_LINK_OWNER_UNCONFIRMED_MESSAGE}</p>
      ) : (
        <>
          {/* R124-K: a parent sending photos of their child must know they may be posted. */}
          <p className="mb-5 break-words text-sm text-muted-foreground">
            {link.workspaceName} may post what you send on its social media pages and Google listing.
            Send only photos and videos of people who agreed to be shown. For a child, ask a parent or
            guardian first.
          </p>
          <UploadLinkForm token={token} />
        </>
      )}
      <LegalLinks />
    </ClientPageShell>
  );
}
