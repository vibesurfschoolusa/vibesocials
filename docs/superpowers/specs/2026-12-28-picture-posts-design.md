# Picture posts when there are no new photos (part 2 of 4)

Approved by the owner on 28 Dec 2026 (plan page "website and reviews", part 2).

## What the owner gets

Weekly auto-fill gets one more switch, off by default: **When photos run out**. With it on, posting times the
photos left empty get up to two picture posts a week: a short tip, an answer customers often ask for, or a
service, drawn with the business's logo and color. The owner sees examples before turning it on. Real photos
always go first.

## Rules

- **What it says about the business** comes only from its website and "About your business". A question or a
  service must rest on a sentence found in that text, word for word. No price, offer, date or opening time, even
  a true one: they change.
- **Tips** are general, widely known and harmless if someone gets them wrong. A business in health, law, tax,
  insurance or money gets no tips, only questions and services from its own text.
- **A second AI reading** decides what may go out, with the text beside it. In doubt, a post is left out.
- **Never the same thing twice** within 26 weeks: the words of every picture the app made are kept on the file.
- **At most two in any seven days**, in posting times the photos left free, as far apart as those allow.
- **Questions, tips and services take turns**, so three in a row are never the same kind.
- **Not on Google.** Google's rules for business photos ask for real pictures without added text
  ([content policy](https://support.google.com/business/answer/7213077),
  [photo tips](https://support.google.com/contributionpolicy/answer/7411351)), and owners report rejected posts
  and blocked posting. YouTube takes no pictures and TikTok is never auto-filled. So: Instagram, Facebook, X,
  LinkedIn, Pinterest, where ticked and connected.
- **Nothing to go on** (no readable website and an empty "About your business"): no picture posts, and the
  weekly email says why.

## The picture

1080 by 1350 (4:5), JPEG, drawn on the server with `next/og` and `sharp`, both already installed. Words large,
a smaller line under them, the logo with the name at the bottom. Two looks take turns: the brand color with white
or near-black words, and a pale tint with the words in the brand color. The brand color is the logo's main color
until the owner picks one.

- The size of the words is worked out from the font's own widths, so any text fits; words that would not fit at a
  readable size are dropped.
- The bundled font (Geist, Open Font License) draws Latin, Cyrillic and Vietnamese letters. Greek, Arabic,
  Hebrew, Chinese, Japanese, Korean and others can't be drawn; the app says so instead of posting boxes. An
  unknown character must never reach `next/og`, which would fetch a font from outside.
- The font's pair adjustments are switched off: the drawing library measures without them and draws with them,
  which leaves uneven gaps between words.
- The font is kept in the code as text, so a deployed function can never be missing it.

## The run

`prepare` (now also "ready" with no files when the switch is on), then as before for the photos, then one new
step, `picture-posts`: read the website, write, check, draw, store, book. Then the email. One more Inngest step
a week, only for workspaces with the switch on.

- Safe to repeat: pictures already booked in the run's days count toward the two.
- If photos were booked, a failure here is logged and the email goes out as usual. If nothing was booked, the
  step fails, is retried, and the daily check tries again the next day as it does today.

## Stored

- `Workspace.autoFillPicturePosts` (off), `Workspace.brandColor` (null: the logo's color).
- `MediaItem.pictureWords`: the words on a picture the app made; null for every uploaded file.
- The empty `LocationMetricDaily` table goes (its rows were deleted in the release before).

## Cost

Two AI calls per run, about one cent in all. No new service.

## Not doing

Posting reviews as pictures, templates to edit, picture posts from Create, seasonal posts, prices. Nothing goes
out for a workspace until its owner has pressed "Turn on".
