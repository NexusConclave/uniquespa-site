# Visitor journey: what Katy (and the lawyer) approve before it goes live

Owner request (Ian, 7 Dec 2026): see which treatments each client has looked at on the website, so the therapist can help them and sell more. It shows on the staff dashboard (staff.uniquespahouse.com).

## What it does (when switched on)
- One first-party cookie, `ush_v`: a random id, about 13 months.
- Records page views and taps (Book, Call, Text, Gift cards, Chat). No screen recording, no keystrokes, nothing typed.
- Connects the id to a client only when they identify themselves:
  - they open a link in our own email or text (reminder or staff "send agreement"), or
  - they send an enquiry through the website form (only a hash of their email/phone is stored with the id).
- Med spa pages: counted, but never connected to a person (separate business; health-related browsing).
- Do Not Track / Global Privacy Control: no cookie, nothing recorded.
- Deleted after about 13 months.

## Privacy page wording to approve
Shows on /privacy only once switched on (src/pages/privacy.astro, `JOURNEY`):

1. Under "What's collected automatically":
   > **Your visit history with us:** we record the pages you visit and the buttons you tap on our site, with a random id kept in one cookie of our own (ush_v) on your device. If you send us an enquiry, or open a link in an email or text we sent you, we connect that history to your client record. Our team uses it to see which treatments you've looked at, so they can answer your questions and suggest what suits you. We don't record your screen or what you type, and we don't sell or share this history. Visits to our pages about medical aesthetic treatments are never connected to you.
2. Under "How long we keep it": "Your visit history is deleted after about 13 months."
3. Under "Cookies and Do Not Track":
   > **Our one cookie:** ush_v holds a random id so we can keep your visit history with us (see "What we collect"). It lasts about 13 months. It isn't used for advertising and isn't shared with other companies. To stop it, turn on Global Privacy Control or Do Not Track in your browser (we then remove the cookie and record nothing), or clear your cookies. You can also ask us to delete your visit history.

Also update the "Effective" date on the privacy page when this goes live.

## To switch on
Set `flags.journey_live` to `true` in `src/data/site.json` (one-line PR), after the wording above is approved.
