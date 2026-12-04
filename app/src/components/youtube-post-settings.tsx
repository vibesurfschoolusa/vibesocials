"use client";

import { ExternalLink } from "@/components/external-link";
import { Card } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { YOUTUBE_PRIVACY_HELP } from "@/lib/youtubePrivacy";
import type { YouTubePostMetadata } from "@/server/platforms/types";

/**
 * R55 new-customer-2 L2: the select's option texts, also used by Create's
 * publish confirmation, so the two can't differ.
 */
export const YOUTUBE_PRIVACY_LABELS: Record<YouTubePostMetadata["privacyStatus"], string> = {
  public: "Public",
  unlisted: "Unlisted",
  private: "Private",
};

/** R85: YouTube's own explanation of what counts as made for kids. */
export const YOUTUBE_MADE_FOR_KIDS_HELP_URL = "https://support.google.com/youtube/answer/9528076";

/** R85: Add many has no made-for-kids choice; its YouTube note says what it sends. */
export const BULK_YOUTUBE_KIDS_NOTE =
  "Every video goes to YouTube as not made for kids. To mark a video as made for kids, post it from Create.";

interface YouTubePostSettingsProps {
  metadata: YouTubePostMetadata;
  onChange: (metadata: YouTubePostMetadata) => void;
  /** R65: Create's send lock (sendLocksFields). */
  disabled?: boolean;
}

export function YouTubePostSettings({ metadata, onChange, disabled = false }: YouTubePostSettingsProps) {
  return (
    <Card className="space-y-3 p-4">
      <div className="border-b border-border pb-2">
        <h3 className="text-sm font-semibold text-foreground">YouTube post settings</h3>
      </div>

      <div className="space-y-1.5">
        <Label htmlFor="youtube-privacy">Privacy</Label>
        <Select
          id="youtube-privacy"
          value={metadata.privacyStatus}
          disabled={disabled}
          onChange={(e) =>
            onChange({
              ...metadata,
              privacyStatus: e.target.value as YouTubePostMetadata["privacyStatus"],
            })
          }
        >
          {(Object.keys(YOUTUBE_PRIVACY_LABELS) as YouTubePostMetadata["privacyStatus"][]).map((value) => (
            <option key={value} value={value}>
              {YOUTUBE_PRIVACY_LABELS[value]}
            </option>
          ))}
        </Select>
        <p className="text-xs text-muted-foreground">{YOUTUBE_PRIVACY_HELP}</p>
      </div>

      <div className="space-y-1.5">
        <Label htmlFor="youtube-made-for-kids">Made for kids</Label>
        <Select
          id="youtube-made-for-kids"
          value={metadata.madeForKids === true ? "yes" : "no"}
          disabled={disabled}
          onChange={(e) => onChange({ ...metadata, madeForKids: e.target.value === "yes" })}
        >
          <option value="yes">Yes, it&apos;s made for kids</option>
          <option value="no">No, it&apos;s not made for kids</option>
        </Select>
        <p className="text-xs text-muted-foreground">
          YouTube requires every creator to say whether a video is made for kids.{" "}
          <ExternalLink href={YOUTUBE_MADE_FOR_KIDS_HELP_URL} className="underline underline-offset-2">
            What counts as made for kids
          </ExternalLink>
        </p>
      </div>
    </Card>
  );
}
