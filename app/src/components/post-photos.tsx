import { Button } from "@/components/ui/button";

/** One photo of a post, as GET /api/posts lists it. */
export interface PostPhoto {
  id: string;
  url: string;
}

/**
 * Every photo of a post, in the order it publishes, each a link to the whole
 * photo. Review 27 Dec 2026: the Queue showed the first photo and a number, so
 * nobody could see what else a set auto-fill made would publish. With
 * `onRemove`, each photo has a Remove button.
 */
export function PostPhotos({
  photos,
  onRemove,
  disabled = false,
}: {
  photos: readonly PostPhoto[];
  onRemove?: (photo: PostPhoto, pressed: HTMLElement) => void;
  disabled?: boolean;
}) {
  return (
    <ol className="flex flex-wrap gap-2" aria-label="Photos in this post">
      {photos.map((photo, index) => {
        const place = `photo ${index + 1} of ${photos.length}`;
        return (
          <li key={photo.id} className="flex flex-col items-center gap-1">
            <a
              href={photo.url}
              target="_blank"
              rel="noopener noreferrer"
              aria-label={`Open ${place} in a new tab`}
              className="block rounded-[var(--radius)] outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {/* eslint-disable-next-line @next/next/no-img-element -- the photo's public storage address, as media-thumb.tsx */}
              <img
                src={photo.url}
                alt=""
                loading="lazy"
                decoding="async"
                width={80}
                height={80}
                className="h-20 w-20 rounded-[var(--radius)] border border-border object-cover"
              />
            </a>
            {onRemove ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="text-muted-foreground hover:text-destructive"
                aria-label={`Remove ${place}`}
                onClick={(event) => onRemove(photo, event.currentTarget)}
                disabled={disabled}
              >
                Remove
              </Button>
            ) : null}
          </li>
        );
      })}
    </ol>
  );
}
