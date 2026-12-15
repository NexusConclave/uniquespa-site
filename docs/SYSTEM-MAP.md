# Unique Spa House: system map

Everything that runs the spa's website and back office, where it lives, and how to change it.
Read this with `CLAUDE.md` (rules) and `COMPONENTS.md` (site building blocks).
Last updated 15 December 2026.

## Who owns what

- **Owner:** Katy (Unique Massage LLC, trading as Unique Spa House). Every system below belongs to the business.
- **Builder:** Ian builds and maintains. He works from his own Claude, with admin access to this repo and the Cloudflare account.
- **One project:** this repo is the single source of truth. Whichever Claude does the work (Katy's or Ian's), it works here, on a branch, through a pull request.

## The pieces

| Piece | What it does | Where it runs | Code |
|---|---|---|---|
| Website | uniquespahouse.com (Astro, static) | Cloudflare Pages project `unique-spa-house` | this repo (`src/`, `functions/`) |
| Click counter, journey | Book-button clicks, visitor journey | Pages Functions + D1 `ush-events` | `functions/api/` |
| Staff dashboard | staff.uniquespahouse.com: calendar, clients, enquiries, Improve, Team | Worker `ush-staff` | `workers/ush-staff/` |
| Agreement reminders | Sends the client agreement by email and text; polls Square every 5 min; read-only Square/Quo bridge for the dashboard | Worker `ush-agree-reminder` (cron `*/5 * * * *`) | `workers/ush-agree-reminder/` |
| Agreement form | sign.uniquespahouse.com: 3-screen intake, then Documenso signing | Worker `ush-intake` | `workers/ush-intake/` |
| Uni chat and voice | The website assistant, enquiries into D1 `uni-leads` | Worker `uni-chat` | `workers/uni-chat/` (built bundle; original source not found) |

Accounts: Cloudflare account "Ushouse2022@gmail.com's Account" (`be770c12680eeb0dc147d19eaa6200d1`), Square, Documenso (currently Ian's sign.securit.pro), Resend (email), Quo (phone and texts), ElevenLabs (Uni's voice), Vagaro (Unique Med Spa bookings).

## Data stores (Cloudflare)

- D1 `ush-events` (`7217f259-0b02-44b8-8f02-8c9e6c57b105`): click events, journey, link tokens.
- D1 `uni-leads` (`acf1a2dd-5146-4698-afc6-562db9546ce3`): website enquiries, kept 90 days.
- KV `AGREE` (`c1f47fca58044464b49264821966badf`): agreement send log and signed markers.
- KV `STAFF` (`6bf8b3d0d07841b6adb52a977c3e1d83`): dashboard team, PINs (hashed), sessions, Improve list (`imp:list`), enquiry archive.

## Secrets

Secrets are never in this repo. They live in Cloudflare (Worker secrets) and GitHub (Actions secrets).
Each `workers/*/metadata.json` lists the binding **names** only. To redeploy a Worker, upload `index.js` with its metadata and `keep_bindings: ["secret_text"]` so the secrets stay.

GitHub Actions needs: secrets `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_PREVIEW_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`; variables `CF_PAGES_PROJECT`, `PUBLIC_EVENTS_ENDPOINT` (`/api/event`), `PUBLIC_CF_ANALYTICS_TOKEN`, `STAGING_URL`; environments `preview` and `production` with Katy as required reviewer.

## How a change goes live

- **Website:** branch, pull request, tests, Katy approves the preview and the production publish (see `CLAUDE.md`).
- **Workers:** change the file in `workers/` through a pull request first, then deploy that exact file to Cloudflare. The repo and the live Worker must always match.

## Where the to-do list lives

- The staff dashboard's owners-only **Improve** tab (KV `imp:list`) is the spa's to-do list. Katy and Ian add, approve, edit and delete there.
- Both owners' GBrains keep a copy of this map and the decisions in `docs/`. Update the repo first; GBrains copy from it.
