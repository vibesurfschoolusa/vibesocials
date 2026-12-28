# Ask a customer for a review: short design

Date: 28 Dec 2026. Status: approved by the owner on 28 Dec 2026 as step 3 of the plan "Next:
posts without new photos, and more Google reviews" (released one at a time, tried on Vibe Surf
School first). The details below are the builder's calls.

## Why

More Google reviews bring more customers than any post, and most customers who are asked write
one. Asking is what gets forgotten. The app already has the review link, a QR code and a message
to copy; none of them asks anybody.

## What it does

A page made for the phone, "Ask for a review" (`/reviews/ask`), one tap from the dashboard and
from Reviews.

1. Type a first name and press **Text message** or **WhatsApp**. The phone's own app opens with
   the message and the Google link ready. The person picks the customer and presses send.
   **Copy message** is there for anything else.
2. The name goes on the list of people asked.
3. Three days later the name moves to **Remind once**, with the same buttons and a reminder, or
   **No need**. The dashboard's "Needs you" says how many are waiting for that.
4. The page counts: people asked in the last 30 days, and new Google reviews in the same 30
   days. It says plainly that it can't tell who wrote them.

Anyone in the workspace can ask: the person who did the job is the one the customer remembers.

With several Google locations an owner chooses one above the first name (the ones the workspace
watches for reviews, and the one saved in Settings). The name, the link and the reminder belong to
that location, and the browser remembers the choice. The page never moves to another location
unseen, and never sends a link of another one than it names. A member asks for the saved one. The count
covers every watched location for an owner, the saved one for a member.

## What is kept

A first name, when it was asked, by whom, for which location, and whether a reminder went. No phone number, no email
address, no message. Each entry is deleted 90 days after the ask, and can be removed at once.
A name that looks like a phone number or an email address is refused.

## Google's rules

Ask everyone the same way, happy or not, and never offer anything for a review. The page says so
in one line. The app has no "were you happy?" question first, no reward, no automatic sending.

## Approaches weighed

- **The owner's own Messages or WhatsApp (chosen)**, or the app sending texts. Sending costs money
  per text, needs a registered number and stored phone numbers, and comes from a number the
  customer doesn't know.
- **A page of its own (chosen)**, or a form inside the Reviews page. Reviews opens on the replies
  and asks Google for every review first; this has to open fast, next to a customer.
- **Counting from Google each time (chosen)**, or storing reviews. Google's rules limit what may
  be stored, and nothing here needs more than the newest 50.

## Limits

The app doesn't know whether the message was sent or who wrote a review. More than 50 new reviews
at a location in 30 days shows as "50 or more", and so does a count with a location that couldn't be read.
