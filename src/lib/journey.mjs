// Visitor journey: shared rules for functions/api/journey.js, functions/api/lead.js and scripts/test-journey.mjs.
// Owner request (Ian, 7 Dec 2026): see which treatments a client has looked at, signed in or not, so the therapist
// can help them. Switched on only by site.json flags.journey_live (Katy and the lawyer approve the privacy wording
// first). Never: session replay, keystrokes, form contents, IP addresses, user agents or fingerprints.
export const COOKIE = 'ush_v';
export const MAX_AGE = 395 * 86400;            // about 13 months
export const RETAIN_DAYS = 400;
export const EVENTS = ['view', 'book_click', 'call_click', 'text_click', 'gift_card_click', 'chat_open', 'offer_view', 'lead_submitted'];
const SLUG = /^[a-z0-9][a-z0-9-]{0,39}$/;
const PATH = /^\/[a-z0-9/_-]{0,120}$/;
const TOKEN = /^[A-Za-z0-9_-]{16,64}$/;
export const isMedSpa = (path) => /^\/med-spa(\/|$)/.test(path);
export function readVid(cookieHeader) {
  const m = String(cookieHeader || '').match(/(?:^|;\s*)ush_v=([a-f0-9]{32})(?:;|$)/);
  return m ? m[1] : '';
}
export function newVid() {
  return [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');
}
export function optedOut(headers) {
  return headers.get('DNT') === '1' || headers.get('Sec-GPC') === '1';
}
// Cleans one journey event. Returns null for anything unknown.
export function cleanJourney(body) {
  if (!body || typeof body !== 'object') return null;
  const e = String(body.e || '');
  if (!EVENTS.includes(e)) return null;
  const path = String(body.path || '').toLowerCase().replace(/\/+$/, '') || '/';
  if (!PATH.test(path)) return null;
  const out = { e, path };
  if (typeof body.service === 'string' && SLUG.test(body.service)) out.service = body.service;
  if (typeof body.placement === 'string' && SLUG.test(body.placement)) out.placement = body.placement;
  if (typeof body.ref === 'string' && /^[a-z0-9.-]{3,80}$/.test(body.ref)) out.ref = body.ref;
  for (const k of ['utm_source', 'utm_medium', 'utm_campaign']) if (typeof body[k] === 'string' && /^[\w.-]{1,60}$/.test(body[k])) out[k] = body[k];
  if (typeof body.c === 'string' && TOKEN.test(body.c)) out.c = body.c;
  return out;
}
export const setCookie = (vid) => `${COOKIE}=${vid}; Path=/; Max-Age=${MAX_AGE}; HttpOnly; Secure; SameSite=Lax`;
export const clearCookie = () => `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;
export async function sha256(s) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(s).trim().toLowerCase()));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
// Email and phone found in a submitted enquiry, normalised the same way the staff dashboard normalises Square's.
export function contactsIn(obj) {
  const text = JSON.stringify(obj || {}).slice(0, 4000);
  const emails = [...new Set((text.toLowerCase().match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/g) || []))].slice(0, 2);
  const phones = [];
  for (const m of text.match(/\+?1?[\s.(-]*\d{3}[\s.)-]*\d{3}[\s.-]*\d{4}/g) || []) {
    const d = m.replace(/\D/g, '');
    const e164 = d.length === 10 ? `+1${d}` : d.length === 11 && d[0] === '1' ? `+${d}` : '';
    if (e164 && !phones.includes(e164)) phones.push(e164);
  }
  return { emails, phones: phones.slice(0, 2) };
}
