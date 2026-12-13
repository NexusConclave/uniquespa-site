// Tests for the visitor journey (functions/api/journey.js, functions/api/lead.js, src/lib/journey.mjs).
// Run: node scripts/test-journey.mjs
import { readFileSync } from 'node:fs';
import { handleJourney } from '../functions/api/journey.js';
import { cleanJourney, contactsIn, readVid, isMedSpa } from '../src/lib/journey.mjs';
import site from '../src/data/site.json' with { type: 'json' };

let fails = 0;
const check = (name, ok) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`); if (!ok) fails++; };

function fakeDb() {
  const rows = [];
  return { rows, prepare(sql) { return { bind(...a) { return { run: async () => { rows.push({ sql, a }); return {}; } }; } }; } };
}
const req = (body, headers = {}) => new Request('https://uniquespahouse.com/api/journey', { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), headers: { Origin: 'https://uniquespahouse.com', 'Content-Type': 'application/json', ...headers } });
const run = async (r, live, db) => handleJourney({ request: r, env: db ? { EVENTS_DB: db } : {} }, live);


{ const db = fakeDb(); const r = await run(req({ e: 'view', path: '/massage' }), false, db);
  check('off: 204, no cookie, nothing stored', r.status === 204 && !r.headers.get('Set-Cookie') && db.rows.length === 0); }
{ const db = fakeDb(); const r = await run(req({ e: 'view', path: '/massage' }, { Cookie: 'ush_v=' + 'a'.repeat(32) }), false, db);
  check('off: an old cookie is removed', /Max-Age=0/.test(r.headers.get('Set-Cookie') || '')); }
{ const r = await run(req({ e: 'view', path: '/' }), true, null); check('no database: 204, no cookie', r.status === 204 && !r.headers.get('Set-Cookie')); }
{ const db = fakeDb(); const r = await run(new Request('https://uniquespahouse.com/api/journey', { method: 'POST', body: '{}', headers: { Origin: 'https://evil.example' } }), true, db);
  check('other site: 403', r.status === 403 && db.rows.length === 0); }
{ const db = fakeDb(); const r = await run(req('x'.repeat(2000)), true, db); check('over 1 KB: 413', r.status === 413); }
for (const h of [{ 'Sec-GPC': '1' }, { DNT: '1' }]) {
  const db = fakeDb(); const r = await run(req({ e: 'view', path: '/massage' }, h), true, db);
  check(`${Object.keys(h)[0]}: nothing stored, no cookie`, r.status === 204 && !r.headers.get('Set-Cookie') && db.rows.length === 0);
}
{ const db = fakeDb(); const r = await run(req({ e: 'keylog', path: '/' }), true, db); check('unknown event: nothing stored', db.rows.length === 0 && r.status === 204); }
{ const db = fakeDb(); const r = await run(req({ e: 'view', path: '/facials/hydrafacial', service: 'hydrafacial' }), true, db);
  const ck = r.headers.get('Set-Cookie') || '';
  check('view: one row with a visitor id', db.rows.length >= 1 && /^[a-f0-9]{32}$/.test(db.rows[0].a[2]) && db.rows[0].a[4] === '/facials/hydrafacial');
  check('cookie is first-party, HttpOnly, Secure, SameSite=Lax, ~13 months', /^ush_v=[a-f0-9]{32}; Path=\/; Max-Age=34128000; HttpOnly; Secure; SameSite=Lax$/.test(ck)); }
{ const db = fakeDb(); const vid = 'b'.repeat(32); const r = await run(req({ e: 'view', path: '/massage' }, { Cookie: `ush_v=${vid}` }), true, db);
  check('returning visitor keeps their id, no new cookie', db.rows[0].a[2] === vid && !r.headers.get('Set-Cookie')); }
{ const db = fakeDb(); await run(req({ e: 'view', path: '/med-spa/hair-removal', c: 'T'.repeat(20) }, { Cookie: 'ush_v=' + 'c'.repeat(32) }), true, db);
  check('med spa page: stored without the visitor id, never linked', db.rows.length === 1 && db.rows[0].a[2] === null); }
{ const db = fakeDb(); await run(req({ e: 'view', path: '/agreement', c: 'Tok_' + 'x'.repeat(20) }), true, db);
  check('email/text link token: links the visitor to the client', db.rows.some((r) => /INSERT OR IGNORE INTO vlink/.test(r.sql) && r.a[2] === 'Tok_' + 'x'.repeat(20))); }
check('clean: drops names, emails and free text', !JSON.stringify(cleanJourney({ e: 'view', path: '/x', name: 'Jane', email: 'jane@example.com', service: 'Jane Doe!', placement: '<b>' })).match(/jane|<b>|Doe/i));
check('clean: rejects odd paths', cleanJourney({ e: 'view', path: 'https://evil.example/' }) === null && cleanJourney({ e: 'view', path: '/a?b=c' }) === null);
check('contacts: finds email and phone in an enquiry', JSON.stringify(contactsIn({ name: 'Jane', contact: 'Jane@Example.com or (858) 555-0100' })) === JSON.stringify({ emails: ['jane@example.com'], phones: ['+18585550100'] }));
check('cookie reader only accepts our id format', readVid('a=1; ush_v=' + 'd'.repeat(32)) === 'd'.repeat(32) && readVid('ush_v=nope') === '');
check('med spa path test', isMedSpa('/med-spa') && isMedSpa('/med-spa/x') && !isMedSpa('/med-spar'));
for (const f of ['functions/api/journey.js', 'src/lib/journey.mjs']) {
  const src = readFileSync(new URL(`../${f}`, import.meta.url), 'utf8').replace(/^\s*\/\/.*$/gm, '');
  check(`${f}: never reads IP or user agent`, !/CF-Connecting-IP|X-Forwarded-For|User-Agent|request\.cf/i.test(src));
}
// Deploy bundle: functions may import only from src/lib (production.yml uploads dist, functions, src/lib, wrangler.toml).
for (const f of ['functions/api/journey.js', 'functions/api/lead.js', 'functions/api/event.js']) {
  const src = readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
  const bad = [...src.matchAll(/from\s+'(\.\.\/\.\.\/[^']+)'/g)].map((m) => m[1]).filter((p) => !p.startsWith('../../src/lib/'));
  check(`${f}: imports only from src/lib (what the deploy bundle carries)`, bad.length === 0);
}
{ const { FLAGS } = await import('../src/lib/site-flags.mjs');
  check('src/lib/site-flags.mjs matches site.json flags (run npm run build)', FLAGS.journey_live === site.flags.journey_live); }
console.log(fails ? `\n${fails} journey test(s) failed` : '\nAll journey tests passed');
process.exit(fails ? 1 : 0);
