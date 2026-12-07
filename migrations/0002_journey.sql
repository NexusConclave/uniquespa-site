-- D1 schema for the visitor journey (functions/api/journey.js), owner request (Ian) 7 Dec 2026.
-- Lives in the same database as the anonymous counter (ush-events) but in its own tables, so the counter is unchanged.
-- journey: one row per page view or tap. vid = random first-party visitor id from the ush_v cookie (never an IP, user
--   agent or fingerprint). vid is NULL for /med-spa pages (a separate business, and health-related browsing is not
--   linked to a person).
-- vlink: ties a visitor id to a person once they identify themselves: a Square customer id (from a link in our own
--   email or text), or a SHA-256 hash of the email / phone they typed into an enquiry form.
-- link_tokens: the random tokens put in our own email and text links (?c=...), mapped to a Square customer id.
CREATE TABLE IF NOT EXISTS journey (
  id INTEGER PRIMARY KEY,
  ts INTEGER NOT NULL, day TEXT NOT NULL, vid TEXT, event TEXT NOT NULL, path TEXT NOT NULL,
  service TEXT, placement TEXT, ref TEXT, utm_source TEXT, utm_medium TEXT, utm_campaign TEXT
);
CREATE INDEX IF NOT EXISTS journey_vid ON journey(vid, ts);
CREATE INDEX IF NOT EXISTS journey_ts ON journey(ts);
CREATE TABLE IF NOT EXISTS vlink (
  vid TEXT NOT NULL, kind TEXT NOT NULL, ref TEXT NOT NULL, ts INTEGER NOT NULL,
  PRIMARY KEY (vid, kind, ref)
);
CREATE INDEX IF NOT EXISTS vlink_ref ON vlink(kind, ref);
CREATE TABLE IF NOT EXISTS link_tokens (
  token TEXT PRIMARY KEY, customer_id TEXT NOT NULL, ts INTEGER NOT NULL
);
