# Better captions, Google's numbers, private review replies: short design

Date: 27 Dec 2026. Status: the three fixes were approved by the owner on 27 Dec 2026
("remove that phrase, add a box for what the business offers, and use a stronger AI";
"the app keeps them indefinitely, but Google allows 30 days"; "add a rule never to reveal
that someone is a patient"). The details below are the builder's calls.

## 1. Captions

**What was wrong.** On the live site 13 of the 14 captions written since 6 Dec say "book",
and the last 10 all say "book ... online". Before that it was 1 of 89. The AI's
instructions gave "book online" as an example, and a website address was all it knew about
the business. In a blind test (plumber, salon, accountant), a stronger AI given the
business's facts wrote 52 to 56 of 60 posts that could go out unchanged; a small one, like
the one in use, wrote 14 to 16.

**What changes**

- The "book online" example goes, and so does "be call-to-action oriented" (Create, Add
  many, auto-fill and Improve). A caption starts with something specific, says one thing,
  and asks for something only now and then. It may not end the way recent ones did.
- Captions may run to about 200 characters (was 150). X still has room for the website
  line at that length.
- **Settings, "About your business":** one box, owner only, every plan, 1,000 characters.
  The AI gets it with the business name, as quoted facts and never as instructions.
  A page left open is refused when the text changed meanwhile, as for posting times.
- **Get started** asks for that box in place of the brand voice. Same number of steps, and
  the brand voice stays in Settings.
- **A stronger model for writing:** `gpt-6.1-terra` (`OPENAI_WRITING_MODEL`) writes
  captions, Improve, Adapt and review replies. Photo descriptions and auto-fill's photo
  choice stay on `gpt-6-luna`. If the stronger model fails for a reason the other may not
  share, the same request goes once to `gpt-6-luna`, and the operator is told when the
  cause is ours to fix (a notice of its own, `ai-writing-model`, so it never uses up the
  notices of a day the AI stops for everyone).
- Photos go to the AI at `detail: "high"`: about 2,900 tokens for a 12-megapixel photo
  against about 14,000 at the newest models' default.

**Cost.** Terra is $1.00 in and $5.00 out per million tokens, Luna $0.10 and $0.50. One
photo caption is about half a cent.

## 2. Google's listing numbers

**What was wrong.** A daily job stored each listing's numbers and nothing removed them.
Google's Business Profile API policy allows storing its content for 30 calendar days at
most, and never aggregated. The app stored search and maps views as sums.

**What changes**

- The dashboard card, the monthly report (Reports, the client's link, the email) read the
  numbers from Google when they are needed, and nothing is stored. The daily job goes.
- When Google doesn't answer, or has no numbers, the card and the report say so instead
  of showing nothing. A sign-in Google refused is told to the workspace, never to its client.
- Reports name the location. The numbers are always those of the location chosen now, so
  an older report can show another location's than the one its posts went to.
- One limit per workspace covers all of these reads, so nobody with a client link can use
  up the app's allowance at Google.
- **The copies stored since 10 Nov stay in the database for now**, unread. Deleting them
  is permanent and needs the owner's yes; dropping the table has to wait for a later
  release anyway, because the code still running during a release reads it.

## 3. Review replies

**What was wrong.** A reply that thanks someone for their visit tells the world they were a
patient. US health privacy rules don't allow that, even when the review says it first. The
instructions asked for the opposite: a reply "personalized to the specific review" that
ends with an invitation to return.

**What changes.** The AI also gets the business name, website and "About your business".
When they or the review point to a health, dental, therapy, care, legal, tax or financial
practice, or when it can't tell, the reply never confirms or hints that the reviewer is or
was a client, and never mentions a visit, treatment, case or bill. It thanks them for the
feedback and offers to talk in private. Other businesses keep their personal replies.
Replies stay drafts that a person posts.

## Approaches weighed

- **Google's numbers: read live (chosen)**, or keep a copy that is rewritten daily and
  delete anything over 30 days. The copy loads a second faster, but older months would
  vanish from reports, and it would still store sums. Reading live needs no job, and a new
  client sees numbers at once.
- **Review rule: the AI decides from the business and the review (chosen)**, a rule for
  everyone, or a switch in Settings. For everyone, a surf school's replies would turn
  bland. A switch is one more thing to miss, and missing it is the harmful case.
- **Stronger model: a new setting with a fallback (chosen)**, or moving every AI call to
  it. Descriptions and photo ranking work today and are the bulk of the calls.

## Not in this change

Reading the business's website, turning reviews into posts, asking for reviews by text,
and deleting the stored numbers (asked separately).
