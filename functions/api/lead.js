// /api/lead — handed to Uni's chat Worker through the UNI service binding (see src/lib/uni-proxy.mjs).
// Visitor journey (src/lib/journey.mjs): when the journey is live and the visitor has the ush_v cookie, a successful
// enquiry also links that visitor id to SHA-256 hashes of the email/phone they typed, so the staff dashboard can show
// which pages a client looked at. Only hashes are stored here; the enquiry itself is stored by Uni as before.
import { proxyToUni } from '../../src/lib/uni-proxy.mjs';
import { readVid, optedOut, contactsIn, sha256 } from '../../src/lib/journey.mjs';
import { FLAGS } from '../../src/lib/site-flags.mjs';   // generated from site.json (the deploy bundle has no src/data)

const LIVE = !!FLAGS.journey_live;

export async function onRequest(context) {
  const { request, env } = context;
  const vid = LIVE && request.method === 'POST' && env && env.EVENTS_DB && !optedOut(request.headers) ? readVid(request.headers.get('Cookie')) : '';
  const copy = vid ? request.clone() : null;
  const resp = await proxyToUni(context);
  if (copy && resp.ok) {
    const link = (async () => {
      let body; try { body = JSON.parse((await copy.text()).slice(0, 8000)); } catch { return; }
      const { emails, phones } = contactsIn(body);
      const ts = Math.floor(Date.now() / 1000);
      for (const [kind, list] of [['email_sha', emails], ['phone_sha', phones]]) {
        for (const v of list) await env.EVENTS_DB.prepare('INSERT OR IGNORE INTO vlink (vid, kind, ref, ts) VALUES (?1, ?2, ?3, ?4)').bind(vid, kind, await sha256(v), ts).run();
      }
    })().catch(() => {});
    if (context.waitUntil) context.waitUntil(link); else await link;
  }
  return resp;
}
