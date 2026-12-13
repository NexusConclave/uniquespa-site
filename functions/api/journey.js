// POST /api/journey — visitor journey (owner request, Ian, 7 Dec 2026). See src/lib/journey.mjs and
// migrations/0002_journey.sql. Separate from the anonymous counter (functions/api/event.js), which is unchanged.
//
// Off (204, stores nothing, clears the cookie) unless site.json flags.journey_live is true AND the EVENTS_DB binding
// exists; also off for Do Not Track / Global Privacy Control. Same-site POSTs only (403 otherwise), 1 KB max.
// Sets one first-party cookie, ush_v: a random id (HttpOnly, Secure, SameSite=Lax, about 13 months).
// /med-spa pages are stored without the id. A ?c= token from our own email or text links ties the id to that
// Square client (link_tokens table, written by the reminder service).
import { readVid, newVid, optedOut, cleanJourney, isMedSpa, setCookie, clearCookie, RETAIN_DAYS } from '../../src/lib/journey.mjs';
import { FLAGS } from '../../src/lib/site-flags.mjs';   // generated from site.json (the deploy bundle has no src/data)

const LIVE = !!FLAGS.journey_live;
const res = (status, extra = {}) => new Response(null, { status, headers: { 'Cache-Control': 'no-store', ...extra } });
const dayLA = (ms) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));

export const onRequestPost = (context) => handleJourney(context, LIVE);

// live is passed in so scripts/test-journey.mjs can test both states.
export async function handleJourney(context, live) {
  const { request, env } = context;
  const url = new URL(request.url);
  const origin = request.headers.get('Origin');
  if (!origin || origin !== url.origin) return res(403);
  const text = await request.text();
  if (text.length > 1024) return res(413);
  const had = readVid(request.headers.get('Cookie'));
  const db = env && env.EVENTS_DB;
  if (!live || !db || optedOut(request.headers)) return had ? res(204, { 'Set-Cookie': clearCookie() }) : res(204);
  let body; try { body = JSON.parse(text); } catch { return res(400); }
  const ev = cleanJourney(body);
  if (!ev) return res(204);
  const vid = had || newVid();
  const now = Date.now(), ts = Math.floor(now / 1000);
  const med = isMedSpa(ev.path);
  const jobs = [db.prepare('INSERT INTO journey (ts, day, vid, event, path, service, placement, ref, utm_source, utm_medium, utm_campaign) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)')
    .bind(ts, dayLA(now), med ? null : vid, ev.e, ev.path, ev.service ?? null, ev.placement ?? null, ev.ref ?? null, ev.utm_source ?? null, ev.utm_medium ?? null, ev.utm_campaign ?? null).run()];
  if (ev.c && !med) {
    jobs.push(db.prepare("INSERT OR IGNORE INTO vlink (vid, kind, ref, ts) SELECT ?1, 'customer', customer_id, ?2 FROM link_tokens WHERE token = ?3").bind(vid, ts, ev.c).run());
  }
  if (Math.random() < 0.02) jobs.push(db.prepare('DELETE FROM journey WHERE ts < ?1').bind(ts - RETAIN_DAYS * 86400).run());
  try { if (context.waitUntil) jobs.forEach((j) => context.waitUntil(j)); else await Promise.all(jobs); } catch { /* never break the page */ }
  return res(204, had ? {} : { 'Set-Cookie': setCookie(vid) });
}
export function onRequest() {
  return new Response(null, { status: 405, headers: { Allow: 'POST', 'Cache-Control': 'no-store' } });
}
