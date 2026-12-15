// Unique Spa House — staff dashboard (Ian, 7 Dec 2026). staff.uniquespahouse.com
// Today's bookings per therapist, next client in, agreement and card-on-file status, one-tap "send agreement"
// by email or text, client treatment history, website enquiries and book-button taps.
//
// Sign-in: email link only (no passwords), for the addresses in ALLOW. Session cookie: HttpOnly, Secure, SameSite=Strict.
// Data: Square + Documenso are read through the ush-agree-reminder worker (service binding SPA, RPC, read-only; the keys
// stay there). LEADS = D1 uni-leads (website chat/voice/form enquiries). EVENTS = D1 ush-events (anonymous site taps).
// AGREE = KV of ush-agree-reminder (signed:<sha256>, sent:<booking>:<step>). STAFF = KV for sessions, caches, send log.
// Nothing is logged to the console. Pages are noindex and no-store.

const TZ = 'America/Los_Angeles';
const MIN = 60e3, HOUR = 3600e3, DAY = 86400e3;
const H = { 'cache-control': 'no-store', 'x-robots-tag': 'noindex, nofollow', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY' };
const json = (d, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { ...H, 'content-type': 'application/json' } });
const html = (b, s = 200, extra = {}) => new Response(b, { status: s, headers: { ...H, 'content-type': 'text/html; charset=utf-8', 'content-security-policy': "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; form-action 'self'", ...extra } });
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const validId = (id) => typeof id === 'string' && /^[A-Za-z0-9_-]{5,64}$/.test(id);

async function sha(s) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(s).trim().toLowerCase()));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
const rand = () => [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, '0')).join('');
const phoneE164 = (p) => { const d = String(p || '').replace(/\D/g, ''); return d.length === 10 ? `+1${d}` : d.length === 11 && d[0] === '1' ? `+${d}` : d.length > 6 ? `+${d}` : ''; };
const clean = (s) => String(s || '').replace(/^[\s'"`\u2018\u2019\u201C\u201D]+|[\s'"`\u2018\u2019\u201C\u201D]+$/g, '');
const isEmail = (e) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(e || '').trim());

// LA midnight for a YYYY-MM-DD (handles PST/PDT)
function laMidnight(day) {
  for (const off of [8, 7]) {
    const t = Date.parse(`${day}T00:00:00-0${off}:00`);
    if (new Date(t).toLocaleTimeString('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit' }) === '00:00') return t;
  }
  return Date.parse(`${day}T08:00:00Z`);
}
const laDay = (t) => new Date(t).toLocaleDateString('en-CA', { timeZone: TZ });

// ---------- Square via the bridge ----------
async function sq(env, method, path, body) {
  const r = await env.SPA.square(method, path, body);
  if (r.status >= 400) { const e = new Error(`Square ${r.status}: ${r.data?.errors?.[0]?.code || ''}`); e.status = r.status; throw e; }
  return r.data || {};
}
async function listBookings(env, fromMs, toMs, extra = '') {
  const out = [];
  for (let a = fromMs; a < toMs; a += 30 * DAY) {
    const b = Math.min(toMs, a + 30 * DAY);
    let cursor = '';
    for (let i = 0; i < 10; i++) {
      const q = `limit=100&start_at_min=${encodeURIComponent(new Date(a).toISOString())}&start_at_max=${encodeURIComponent(new Date(b).toISOString())}${extra}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      const d = await sq(env, 'GET', `/bookings?${q}`);
      out.push(...(d.bookings || []));
      if (!d.cursor) break;
      cursor = d.cursor;
    }
  }
  return out;
}
async function cached(env, key, ttl, fn) {
  const hit = await env.STAFF.get(key, 'json');
  if (hit) return hit;
  const v = await fn();
  await env.STAFF.put(key, JSON.stringify(v), { expirationTtl: ttl });
  return v;
}
async function team(env) {
  return cached(env, 'c:team', 1800, async () => {
    const out = {};
    try {
      const d = await sq(env, 'GET', '/bookings/team-member-booking-profiles?limit=100');
      for (const p of d.team_member_booking_profiles || []) out[p.team_member_id] = { name: clean(p.display_name) || 'Therapist', bookable: !!p.is_bookable };
    } catch {}
    try {
      const d = await sq(env, 'POST', '/team-members/search', { query: { filter: { status: 'ACTIVE' } }, limit: 200 });
      for (const m of d.team_members || []) {
        const n = clean([m.given_name, m.family_name].filter(Boolean).join(' '));
        out[m.id] = { name: out[m.id]?.name || n || 'Team member', bookable: out[m.id]?.bookable ?? false };
      }
    } catch {}
    return out;
  });
}
async function locations(env) {
  return cached(env, 'c:loc', 86400, async () => {
    const d = await sq(env, 'GET', '/locations');
    const o = {};
    for (const l of d.locations || []) o[l.id] = /del ?mar/i.test(`${l.name} ${l.address?.locality || ''}`) ? 'Del Mar' : /mission|san diego/i.test(`${l.name} ${l.address?.locality || ''}`) ? 'San Diego' : (l.name || '');
    return o;
  });
}
async function serviceNames(env, varIds) {
  const want = [...new Set(varIds.filter(validId))];
  const out = {}, miss = [];
  await Promise.all(want.map(async (id) => { const v = await env.STAFF.get(`c:svc:${id}`); if (v) out[id] = v; else miss.push(id); }));
  for (let i = 0; i < miss.length; i += 100) {
    try {
      const d = await sq(env, 'POST', '/catalog/batch-retrieve', { object_ids: miss.slice(i, i + 100), include_related_objects: true });
      const items = {};
      for (const o of d.related_objects || []) if (o.type === 'ITEM') items[o.id] = o.item_data?.name;
      for (const o of d.objects || []) {
        const v = o.item_variation_data || {};
        const item = items[v.item_id] || '';
        const nm = item && v.name && !/^regular$/i.test(v.name) && !item.includes(v.name) ? `${item} · ${v.name}` : item || v.name || 'Service';
        out[o.id] = nm;
        await env.STAFF.put(`c:svc:${o.id}`, nm, { expirationTtl: 86400 });
      }
    } catch {}
  }
  return out;
}
async function customers(env, ids) {
  const want = [...new Set(ids.filter(validId))], out = {};
  for (let i = 0; i < want.length; i += 100) {
    const d = await sq(env, 'POST', '/customers/bulk-retrieve', { customer_ids: want.slice(i, i + 100) });
    for (const [id, r] of Object.entries(d.responses || {})) if (r.customer) out[id] = r.customer;
  }
  return out;
}
async function hasCard(env, custId) {
  return cached(env, `c:card:${custId}`, 600, async () => {
    try { const d = await sq(env, 'GET', `/cards?customer_id=${custId}`); return (d.cards || []).some((c) => c.enabled !== false); } catch { return null; }
  });
}

// ---------- agreement status ----------
// Map email -> {status, at} from Documenso (the spa team's documents), cached 5 min.
async function docMap(env) {
  return cached(env, 'c:docs', 300, async () => {
    const m = {};
    for (let p = 1; p <= 10; p++) {
      const r = await env.SPA.documents(p);
      if (r.status >= 400 || !r.data) break;
      for (const d of r.data.data || []) {
        for (const rc of d.recipients || []) {
          const e = String(rc.email || '').toLowerCase();
          if (!e || /test@/.test(e)) continue;
          const st = rc.signingStatus === 'SIGNED' ? 'signed' : d.status === 'PENDING' ? 'started' : null;
          if (!st) continue;
          const prev = m[e];
          if (!prev || (st === 'signed' && prev.status !== 'signed')) m[e] = { status: st, at: rc.signedAt || d.completedAt || d.createdAt };
        }
      }
      if (!r.data.totalPages || p >= r.data.totalPages) break;
    }
    return m;
  });
}
async function agreement(env, cust, docs) {
  const email = String(cust?.email_address || '').trim().toLowerCase();
  const phone = phoneE164(cust?.phone_number);
  if (email && docs[email]?.status === 'signed') return { status: 'signed', at: docs[email].at };
  if ((email && await env.AGREE.get(`signed:${await sha(email)}`)) || (phone && await env.AGREE.get(`signed:${await sha(phone)}`))) return { status: 'signed' };
  const sent = cust?.id ? await env.STAFF.get(`sent:${cust.id}`, 'json') : null;
  if (email && docs[email]?.status === 'started') return { status: 'started', at: docs[email].at, sent };
  return { status: 'none', sent };
}

// Automatic agreement emails/texts the reminder service sent for one booking (AGREE sent:<booking>:<step>, value = time sent).
const STEP_LABEL = { after: 'Email after booking', daybefore: 'Email day before', morning: 'Email morning of visit', hour: 'Email 1 hour before', text: 'Text 15 min before' };
async function sentSteps(env, bookingId) {
  const out = [];
  for (const step of Object.keys(STEP_LABEL)) {
    const v = await env.AGREE.get(`sent:${bookingId}:${step}`);
    if (v && v !== 'dry') out.push({ step, label: STEP_LABEL[step], at: Number(v) > 1e12 ? Number(v) : null });
  }
  return out;
}

// ---------- shaping ----------
const LIVE = (b) => !/^CANCELLED|^DECLINED/.test(b.status || '');
function shape(b, svc, team, locs, cust) {
  const segs = b.appointment_segments || [];
  const minutes = segs.reduce((n, s) => n + (s.duration_minutes || 0), 0);
  const start = Date.parse(b.start_at);
  return {
    id: b.id, start, end: start + minutes * MIN, minutes, status: b.status,
    services: segs.map((s) => svc[s.service_variation_id] || 'Service'),
    team: [...new Set(segs.map((s) => s.team_member_id).filter(Boolean))],
    teamNames: [...new Set(segs.map((s) => team[s.team_member_id]?.name || 'Any therapist'))],
    location: locs[b.location_id] || '',
    customerId: b.customer_id || '',
    customerName: cust ? [cust.given_name, cust.family_name].filter(Boolean).join(' ') || cust.company_name || 'Guest' : 'Guest',
    note: String(b.customer_note || '').slice(0, 300),
    sellerNote: String(b.seller_note || '').slice(0, 300),
    created: Date.parse(b.created_at || b.start_at),
  };
}

async function apiDay(env, day) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) day = laDay(Date.now());
  const from = laMidnight(day), to = from + DAY;
  const [raw, tm, locs, docs, lidx] = await Promise.all([listBookings(env, from, to), team(env), locations(env).catch(() => ({})), docMap(env).catch(() => ({})), leadIndex(env)]);
  const bookings = raw.filter((b) => Date.parse(b.start_at) >= from && Date.parse(b.start_at) < to);
  const [svc, custs] = await Promise.all([
    serviceNames(env, bookings.flatMap((b) => (b.appointment_segments || []).map((s) => s.service_variation_id))),
    customers(env, bookings.map((b) => b.customer_id).filter(Boolean)).catch(() => ({})),
  ]);
  const out = await Promise.all(bookings.map(async (b) => {
    const c = custs[b.customer_id];
    const x = shape(b, svc, tm, locs, c);
    x.phone = c?.phone_number || '';
    x.email = c?.email_address || '';
    x.agreement = await agreement(env, c ? { ...c, id: b.customer_id } : null, docs);
    x.card = b.customer_id && LIVE(b) ? await hasCard(env, b.customer_id) : null;
    x.reminders = await sentSteps(env, b.id);
    x.enquiries = c ? leadsFor(lidx, c).slice(0, 5) : [];
    x.firstVisit = c?.created_at ? Date.now() - Date.parse(c.created_at) < 45 * DAY : null;
    return x;
  }));
  try {
    const list = Object.entries(custs).map(([cid, c]) => ({ id: cid, email: String(c.email_address || '').trim().toLowerCase(), phone: c.phone_number }));
    const vmap = await visitorIdsFor(env, list);
    const rows = await journeyRows(env, Object.keys(vmap), Date.now() - 60 * DAY);
    const per = {};
    for (const r of rows) (per[vmap[r.vid]] ||= []).push(r);
    for (const x of out) { const w = per[x.customerId]; if (w) { const sm = summarise(w); x.web = { pages: sm.pages.slice(0, 3).map((p) => p.path), last: sm.last }; } }
  } catch {}
  out.sort((a, b) => a.start - b.start);
  const teamList = Object.entries(tm).filter(([id, t]) => t.bookable || out.some((b) => b.team.includes(id))).map(([id, t]) => ({ id, name: t.name }));
  return { day, now: Date.now(), team: teamList, bookings: out, texting: await env.SPA.textingReady() };
}

// Website enquiries (D1 uni-leads), indexed by email and phone, for matching to Square clients.
async function leadIndex(env) {
  const idx = { email: {}, phone: {} };
  try {
    const r = await env.LEADS.prepare('SELECT id, at, source, interest, location, preferred_datetime, notes, contact FROM leads ORDER BY at_epoch DESC LIMIT 2000').all();
    for (const l of r.results || []) {
      const c = String(l.contact || '');
      for (const e of c.toLowerCase().match(/[^@\s,;:]+@[^@\s,;:]+\.[^@\s,;:]+/g) || []) (idx.email[e] ||= []).push(l);
      const p = phoneE164(c.replace(/[^\d+]/g, ''));
      if (p && c.replace(/\D/g, '').length >= 10 && c.replace(/\D/g, '').length <= 12) (idx.phone[p] ||= []).push(l);
    }
  } catch {}
  return idx;
}
function leadsFor(idx, cust) {
  const e = String(cust?.email_address || '').trim().toLowerCase(), p = phoneE164(cust?.phone_number);
  const seen = new Set(), out = [];
  for (const l of [...(e && idx.email[e] || []), ...(p && idx.phone[p] || [])]) if (!seen.has(l.id)) { seen.add(l.id); out.push({ id: l.id, at: l.at, source: l.source, interest: l.interest, location: l.location, preferred_datetime: l.preferred_datetime, notes: String(l.notes || '').slice(0, 300) }); }
  return out.sort((a, b) => (a.at < b.at ? 1 : -1));
}

// One year of past bookings for a client (year 1 = 12 to 24 months ago, and so on). Cached 7 days.
async function apiHistory(env, id, year) {
  if (!validId(id)) return json({ error: 'bad id' }, 400);
  const y = Math.max(1, Math.min(15, Number(year) || 1));
  const v = await cached(env, `c:hist:${id}:${y}`, 7 * 86400, async () => {
    const now = Date.now();
    const raw = await listBookings(env, now - (y + 1) * 365 * DAY, now - y * 365 * DAY, `&customer_id=${id}`);
    const [tm, locs] = await Promise.all([team(env), locations(env).catch(() => ({}))]);
    const svc = await serviceNames(env, raw.flatMap((b) => (b.appointment_segments || []).map((s) => s.service_variation_id)));
    return raw.map((b) => shape(b, svc, tm, locs, null));
  });
  return json({ year: y, history: v });
}

async function apiClient(env, id) {
  if (!validId(id)) return json({ error: 'bad id' }, 400);
  const c = (await sq(env, 'GET', `/customers/${id}`)).customer;
  if (!c) return json({ error: 'not found' }, 404);
  const now = Date.now();
  const [raw, tm, locs, docs, card] = await Promise.all([
    listBookings(env, now - 365 * DAY, now + 90 * DAY, `&customer_id=${id}`).catch(() => []),
    team(env), locations(env).catch(() => ({})), docMap(env).catch(() => ({})), hasCard(env, id),
  ]);
  const svc = await serviceNames(env, raw.flatMap((b) => (b.appointment_segments || []).map((s) => s.service_variation_id)));
  const history = raw.map((b) => shape(b, svc, tm, locs, c)).sort((a, b) => b.start - a.start);
  const auto = [];
  for (const b of history.filter((h) => h.start > now - DAY && LIVE(h)).slice(0, 5)) for (const st of await sentSteps(env, b.id)) auto.push({ ...st, visit: b.start });
  const leads = leadsFor(await leadIndex(env), c);
  return json({
    customer: { id, name: [c.given_name, c.family_name].filter(Boolean).join(' ') || 'Guest', email: c.email_address || '', phone: c.phone_number || '', since: c.created_at || '', note: String(c.note || '').slice(0, 500) },
    agreement: { ...(await agreement(env, { ...c, id }, docs)), auto }, card, history, leads, texting: await env.SPA.textingReady(),
    olderFrom: Date.parse(c.created_at || '2018-01-01T00:00:00Z'),
  });
}

async function apiFind(env, q) {
  q = String(q || '').trim();
  const filter = isEmail(q) ? { email_address: { exact: q } } : phoneE164(q) ? { phone_number: { exact: phoneE164(q) } } : null;
  if (!filter) return json({ results: [], hint: 'Type a full email or phone number.' });
  const d = await sq(env, 'POST', '/customers/search', { query: { filter }, limit: 10 });
  return json({ results: (d.customers || []).map((c) => ({ id: c.id, name: [c.given_name, c.family_name].filter(Boolean).join(' ') || 'Guest', email: c.email_address || '', phone: c.phone_number || '' })) });
}



// ---------- website visits (visitor journey, site PR #37; D1 ush-events: journey, vlink) ----------
const PAGE_CAT = (p) => /^\/facials/.test(p) ? 'facial' : /^\/massage/.test(p) ? 'massage' : /^\/body/.test(p) ? (/lymph/.test(p) ? 'lymphatic' : 'body') : /^\/gift/.test(p) ? 'gift card' : '';
async function visitorIdsFor(env, list) {   // list: [{id, email, phone}] -> {vid: customerId}
  const map = {}; if (!list.length) return map;
  const refs = [];
  for (const c of list) {
    refs.push(['customer', c.id, c.id]);
    if (c.email) refs.push(['email_sha', await sha(c.email), c.id]);
    const p = phoneE164(c.phone); if (p) refs.push(['phone_sha', await sha(p), c.id]);
  }
  for (let i = 0; i < refs.length; i += 40) {
    const part = refs.slice(i, i + 40);
    const where = part.map((_, j) => `(kind = ?${2 * j + 1} AND ref = ?${2 * j + 2})`).join(' OR ');
    try {
      const r = await env.EVENTS.prepare(`SELECT vid, kind, ref FROM vlink WHERE ${where} LIMIT 500`).bind(...part.flatMap(([k, v]) => [k, v])).all();
      for (const row of r.results || []) { const hit = part.find(([k, v]) => k === row.kind && v === row.ref); if (hit) map[row.vid] = hit[2]; }
    } catch {}
  }
  return map;
}
async function journeyRows(env, vids, sinceMs) {
  if (!vids.length) return [];
  try {
    const r = await env.EVENTS.prepare(`SELECT vid, ts, event, path, service, placement FROM journey WHERE vid IN (${vids.slice(0, 50).map((_, i) => `?${i + 2}`).join(',')}) AND ts >= ?1 ORDER BY ts DESC LIMIT 1000`)
      .bind(Math.floor(sinceMs / 1000), ...vids.slice(0, 50)).all();
    return r.results || [];
  } catch { return []; }
}
function summarise(rows) {
  const pages = {}, days = new Set(); let book = 0, last = 0;
  for (const r of rows) {
    days.add(laDay(r.ts * 1000)); last = Math.max(last, r.ts * 1000);
    if (r.event === 'view' && r.path !== '/') { const p = pages[r.path] ||= { path: r.path, n: 0, last: 0 }; p.n++; p.last = Math.max(p.last, r.ts * 1000); }
    if (r.event === 'book_click') book++;
  }
  return { visits: days.size, last, book, pages: Object.values(pages).sort((a, b) => b.n - a.n || b.last - a.last).slice(0, 8) };
}

// ---------- sales picture: Square orders (all time) + rules that help the therapist sell ----------
const money = (c) => `$${(Number(c || 0) / 100).toFixed(0)}`;
const cat = (n) => { n = String(n || '').toLowerCase();
  return /gift ?card|egift/.test(n) ? 'gift card' : /facial|peel|microneedl|hydra|dermaplan|buccal|face/.test(n) ? 'facial'
    : /lymph/.test(n) ? 'lymphatic' : /wrap|sculpt|endosphere|body|cellul|detox/.test(n) ? 'body'
    : /massage|swedish|deep tissue|hot stone|sports|prenatal|reflex/.test(n) ? 'massage' : 'other'; };
async function orders(env, custId) {
  return cached(env, `c:ord:${custId}`, 900, async () => {
    const lids = Object.keys(await locations(env).catch(() => ({})));
    if (!lids.length) return [];
    const out = []; let cursor;
    for (let i = 0; i < 5; i++) {
      const d = await sq(env, 'POST', '/orders/search', { location_ids: lids, limit: 100, ...(cursor ? { cursor } : {}),
        query: { filter: { customer_filter: { customer_ids: [custId] }, state_filter: { states: ['COMPLETED'] } }, sort: { sort_field: 'CREATED_AT', sort_order: 'DESC' } } });
      for (const o of d.orders || []) out.push({ at: Date.parse(o.closed_at || o.created_at), total: o.total_money?.amount || 0, tip: o.total_tip_money?.amount || 0,
        items: (o.line_items || []).map((l) => ({ name: String(l.name || '').slice(0, 90), qty: Number(l.quantity || 1), mods: (l.modifiers || []).map((m) => m.name).slice(0, 5) })) });
      if (!d.cursor) break; cursor = d.cursor;
    }
    return out;
  });
}
async function apiSales(env, id) {
  if (!validId(id)) return json({ error: 'bad id' }, 400);
  const now = Date.now();
  const c = (await sq(env, 'GET', `/customers/${id}`)).customer || {};
  const [ords, card, past, docs] = await Promise.all([
    orders(env, id).catch(() => null), hasCard(env, id),
    listBookings(env, now - 365 * DAY, now + 90 * DAY, `&customer_id=${id}`).catch(() => []), docMap(env).catch(() => ({})),
  ]);
  const ag = await agreement(env, { ...c, id }, docs);
  const leads = leadsFor(await leadIndex(env), c);
  const vmap = await visitorIdsFor(env, [{ id, email: String(c.email_address || '').trim().toLowerCase(), phone: c.phone_number }]);
  const web = summarise(await journeyRows(env, Object.keys(vmap), now - 400 * DAY));
  const tips = [], facts = {};
  if (ords) {
    const spend = ords.reduce((n, o) => n + o.total, 0);
    const counts = {}, cats = {}, mods = new Set();
    for (const o of ords) for (const l of o.items) { counts[l.name] = (counts[l.name] || 0) + l.qty; cats[cat(l.name)] = (cats[cat(l.name)] || 0) + 1; l.mods.forEach((m) => mods.add(m)); }
    facts.spend = money(spend); facts.orders = ords.length; facts.avg = ords.length ? money(spend / ords.length) : '';
    delete counts['']; delete counts.undefined;
    facts.top = Object.entries(counts).filter(([n]) => n && n.trim()).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([n, q]) => ({ name: n, qty: q }));
    facts.cats = cats; facts.lastPaid = ords[0]?.at || null;
    const paidVisits = ords.filter((o) => o.items.some((l) => cat(l.name) !== 'gift card')).map((o) => o.at);
    const bookedVisits = past.filter((b) => LIVE(b) && Date.parse(b.start_at) < now).map((b) => Date.parse(b.start_at));
    const visits = (bookedVisits.length >= paidVisits.length ? bookedVisits : paidVisits).sort((a, b) => a - b);
    const since = Date.parse(c.created_at || '') || now;
    const isNew = visits.length <= 1 && since > now - 60 * DAY;
    if (visits.length >= 2) {
      const gaps = visits.slice(1).map((t, i) => t - visits[i]).filter((g) => g > 3 * DAY);
      if (gaps.length) {
        const avg = gaps.reduce((a, b) => a + b, 0) / gaps.length; facts.every = Math.round(avg / DAY);
        const dueAt = visits[visits.length - 1] + avg;
        const upcoming = past.some((b) => Date.parse(b.start_at) > now && LIVE(b));
        if (!upcoming) tips.push(dueAt <= now + 7 * DAY ? `Due to come back (usually every ${facts.every} days). Book their next visit before they leave.` : `Usually comes every ${facts.every} days. Offer to book the next visit now.`);
        else tips.push(`Usually comes every ${facts.every} days and already has a next visit booked.`);
      }
    } else if (isNew) tips.push('New or first-time client. Make the first visit count, and offer to book the next one before they leave.');
    if (spend >= 100000) tips.push(`Top client: ${money(spend)} spent in total. Give them VIP treatment.`);
    const has = (k) => (cats[k] || 0) > 0;
    if (has('massage') && ![...mods].some((m) => /cupping|hot stone|aroma/i.test(m))) tips.push('Massage client who has never had an add-on. Offer cupping, hot stones or aromatherapy.');
    if ((has('facial') || has('body') || has('lymphatic')) && ![...mods].some((m) => /foot/i.test(m))) tips.push('Offer the foot massage add-on with their treatment.');
    if (has('massage') && !has('facial')) tips.push('Has never had a facial. Mention one that pairs with their massage.');
    if (has('facial') && !has('massage') && !has('lymphatic')) tips.push('Facial-only client. Mention a massage or lymphatic treatment.');
    if (has('gift card')) tips.push('Has bought gift cards before. Mention gift cards for the holidays.');
  }
  const booked = new Set(past.flatMap((b) => (b.appointment_segments || []).map((s) => s.service_variation_id)));
  const boughtCats = facts.cats || {};
  for (const p of web.pages.slice(0, 3)) {
    const k = PAGE_CAT(p.path);
    if (p.n >= 1 && k && !boughtCats[k]) tips.push(`Looked at ${p.path.replace(/^\//, '').replace(/[-/]/g, ' ')} on the website${p.n > 1 ? ` ${p.n} times` : ''} (last ${laDay(p.last)}) but has never booked a ${k}. Ask if they'd like to try it.`);
  }
  if (web.book && !past.some((b) => Date.parse(b.start_at) > now && LIVE(b)) && web.last > now - 14 * DAY) tips.push(`Tapped Book on the website ${web.book} time${web.book > 1 ? 's' : ''} recently but has nothing booked. Offer to book for them.`);
  for (const l of leads.slice(0, 3)) tips.push(`Asked about "${l.interest}" on the website (${String(l.at).slice(0, 10)}). Ask if they'd like to try it.`);
  if (card === false) tips.push('No card on file. Offer to save one at checkout so booking next time is quicker.');
  if (ag.status !== 'signed') tips.push('Has not signed the new service agreement yet. Send it, or ask them to sign before treatment.');
  return json({ facts, tips, booked: booked.size, web });
}

// ---------- communications: Quo texts and calls with this client ----------
async function apiComms(env, id) {
  if (!validId(id)) return json({ error: 'bad id' }, 400);
  const c = (await sq(env, 'GET', `/customers/${id}`)).customer || {};
  const ph = phoneE164(c.phone_number);
  if (!ph) return json({ items: [], note: 'No phone number on file.' });
  const pn = await cached(env, 'c:quo:pn', 86400, async () => ((await env.SPA.quo('/v1/phone-numbers')).data?.data || []).map((n) => n.id));
  const items = [];
  for (const id2 of pn.slice(0, 2)) {
    const q = `phoneNumberId=${id2}&participants=${encodeURIComponent(ph)}&maxResults=30`;
    const [m, k] = await Promise.all([env.SPA.quo(`/v1/messages?${q}`), env.SPA.quo(`/v1/calls?${q.replace('maxResults=30', 'maxResults=15')}`)]);
    for (const x of m.data?.data || []) items.push({ kind: 'text', at: Date.parse(x.createdAt), dir: x.direction, text: String(x.text || '').slice(0, 600) });
    for (const x of k.data?.data || []) items.push({ kind: 'call', at: Date.parse(x.createdAt), dir: x.direction, status: x.status, secs: x.duration || 0 });
  }
  // agreement emails/texts the reminder service sent, and staff sends
  const log = (await env.STAFF.get(`sent:${id}`, 'json')) || [];
  for (const s of log) items.push({ kind: s.via === 'sms' ? 'text' : 'email', at: s.at, dir: 'outgoing', text: `Agreement link sent by ${s.by}${s.dry ? ' (test mode)' : ''}` });
  items.sort((a, b) => b.at - a.at);
  return json({ items: items.slice(0, 40), quo: pn.length > 0 });
}

async function apiEnquiries(env) {
  const now = Date.now();
  let leads = [];
  try {
    const r = await env.LEADS.prepare('SELECT id, at, at_epoch, source, name, contact, interest, location, preferred_datetime, party_size, notes FROM leads WHERE at_epoch >= ? ORDER BY at_epoch DESC LIMIT 60').bind(Math.floor((now - 30 * DAY) / 1000)).all();
    leads = r.results || [];
  } catch {}
  // Did they book? Look the contact up in Square, then look for a booking made after the enquiry.
  await Promise.all(leads.slice(0, 30).map(async (l) => {
    const key = `c:lead:${l.id}`;
    const hit = await env.STAFF.get(key, 'json');
    if (hit) { Object.assign(l, hit); return; }
    const e = String(l.contact).match(/[^@\s,;]+@[^@\s,;]+\.[^@\s,;]+/)?.[0], p = phoneE164(String(l.contact).replace(/[^\d+]/g, ''));
    const filter = e ? { email_address: { exact: e } } : p ? { phone_number: { exact: p } } : null;
    let res = { booked: null, customerId: '' };
    if (filter) {
      try {
        const d = await sq(env, 'POST', '/customers/search', { query: { filter }, limit: 1 });
        const c = (d.customers || [])[0];
        res = { booked: false, customerId: c?.id || '' };
        if (c) {
          const bs = await listBookings(env, l.at_epoch * 1000 - DAY, l.at_epoch * 1000 + 60 * DAY, `&customer_id=${c.id}`);
          res.booked = bs.some((b) => Date.parse(b.created_at || b.start_at) >= l.at_epoch * 1000 - HOUR && LIVE(b));
        }
      } catch { res = { booked: null, customerId: '' }; }
    }
    await env.STAFF.put(key, JSON.stringify(res), { expirationTtl: res.booked ? 86400 : 1800 });
    Object.assign(l, res);
  }));
  const arch = (await env.STAFF.get('enq:arch', 'json')) || {};
  const sentLog = (await env.STAFF.get('enq:sent', 'json')) || {};
  for (const l of leads) { if (arch[l.id]) l.archived = arch[l.id]; if (sentLog[l.id]) l.sent = sentLog[l.id]; }
  // Book-button taps on the website (anonymous) vs bookings made in Square, last 14 days
  const since = laDay(now - 13 * DAY);
  let taps = [], byService = [], other = [];
  try {
    taps = (await env.EVENTS.prepare("SELECT day, COUNT(*) n FROM events WHERE event='book_click' AND day >= ? GROUP BY day").bind(since).all()).results || [];
    byService = (await env.EVENTS.prepare("SELECT COALESCE(NULLIF(service,''), placement, 'other') s, COUNT(*) n FROM events WHERE event='book_click' AND day >= ? GROUP BY s ORDER BY n DESC LIMIT 12").bind(since).all()).results || [];
    other = (await env.EVENTS.prepare("SELECT event, COUNT(*) n FROM events WHERE day >= ? AND event IN ('call_click','text_click','chat_open','chat_lead','voice_start','lead_submitted','gift_card_click') GROUP BY event").bind(since).all()).results || [];
  } catch {}
  let made = {};
  try {
    const bs = await listBookings(env, now - 14 * DAY, now + 60 * DAY);
    for (const b of bs) { const d = laDay(Date.parse(b.created_at || b.start_at)); if (d >= since) made[d] = (made[d] || 0) + 1; }
  } catch { made = null; }
  const days = [];
  for (let i = 13; i >= 0; i--) { const d = laDay(now - i * DAY); days.push({ day: d, taps: taps.find((t) => t.day === d)?.n || 0, booked: made ? made[d] || 0 : null }); }
  // Unfinished checkouts: Square orders still in DRAFT (started online, never paid), last 14 days
  let drafts = [];
  try {
    const lids = Object.keys(await locations(env));
    const d = await sq(env, 'POST', '/orders/search', { location_ids: lids, limit: 50, query: { filter: { state_filter: { states: ['DRAFT', 'OPEN'] }, date_time_filter: { created_at: { start_at: new Date(now - 14 * DAY).toISOString() } } }, sort: { sort_field: 'CREATED_AT', sort_order: 'DESC' } } });
    const custs = await customers(env, (d.orders || []).map((o) => o.customer_id).filter(Boolean)).catch(() => ({}));
    drafts = (d.orders || []).filter((o) => o.state === 'DRAFT' || !(o.tenders || []).length).map((o) => { const c = custs[o.customer_id];
      return { at: o.created_at, state: o.state, total: money(o.total_money?.amount), items: (o.line_items || []).map((l) => l.name).slice(0, 4), source: o.source?.name || '',
        customerId: o.customer_id || '', name: c ? [c.given_name, c.family_name].filter(Boolean).join(' ') : '', phone: c?.phone_number || '', email: c?.email_address || '' }; });
  } catch {}
  let web = null;
  try {
    const since = Math.floor((now - 7 * DAY) / 1000);
    const tot = (await env.EVENTS.prepare("SELECT COUNT(DISTINCT vid) v, SUM(event='view') views, SUM(event='book_click') books FROM journey WHERE ts >= ?1").bind(since).first()) || {};
    const top = (await env.EVENTS.prepare("SELECT path, COUNT(*) n FROM journey WHERE ts >= ?1 AND event='view' GROUP BY path ORDER BY n DESC LIMIT 8").bind(since).all()).results || [];
    const known = (await env.EVENTS.prepare("SELECT l.kind, l.ref, j.vid, MAX(j.ts) last, COUNT(*) n, GROUP_CONCAT(DISTINCT j.path) paths FROM journey j JOIN vlink l ON l.vid = j.vid WHERE j.ts >= ?1 GROUP BY j.vid ORDER BY last DESC LIMIT 30").bind(since).all()).results || [];
    const custIds = known.filter((k) => k.kind === 'customer').map((k) => k.ref);
    const cs = await customers(env, custIds).catch(() => ({}));
    web = { visitors: tot.v || 0, views: tot.views || 0, books: tot.books || 0, top, known: known.map((k) => {
      const c = k.kind === 'customer' ? cs[k.ref] : null;
      return { customerId: c ? k.ref : '', name: c ? [c.given_name, c.family_name].filter(Boolean).join(' ') : 'Website enquirer', last: k.last * 1000, n: k.n, paths: String(k.paths || '').split(',').filter((p) => p && p !== '/').slice(0, 4) };
    }) };
  } catch {}
  return json({ leads: leads.map(({ at_epoch, ...l }) => l), days, byService, other, drafts, web });
}

async function apiSend(env, request, who) {
  let b; try { b = await request.json(); } catch { return json({ error: 'bad request' }, 400); }
  const via = b.via === 'sms' ? 'sms' : 'email';
  if (!validId(b.customerId)) return json({ error: 'bad id' }, 400);
  const lockKey = `lock:${b.customerId}:${via}`;
  if (await env.STAFF.get(lockKey)) return json({ error: 'Already sent in the last 10 minutes.' }, 429);
  const c = (await sq(env, 'GET', `/customers/${b.customerId}`)).customer;   // contact details from Square, never from the page
  if (!c) return json({ error: 'Client not found.' }, 404);
  const to = via === 'sms' ? phoneE164(c.phone_number) : String(c.email_address || '').trim();
  if (!to || (via === 'email' && !isEmail(to))) return json({ error: via === 'sms' ? 'No mobile number on file.' : 'No email on file.' }, 400);
  const r = await env.SPA.sendAgreement(to, via, c.given_name || '', b.customerId);
  if (!r.ok) return json({ error: r.why || 'Sending failed. Try again in a minute.' }, 502);
  await env.STAFF.put(lockKey, '1', { expirationTtl: 600 });
  const log = (await env.STAFF.get(`sent:${b.customerId}`, 'json')) || [];
  log.unshift({ via, at: Date.now(), by: who.name, dry: !!r.dry });
  await env.STAFF.put(`sent:${b.customerId}`, JSON.stringify(log.slice(0, 10)), { expirationTtl: 90 * 86400 });
  return json({ ok: true, dry: !!r.dry });
}

// ---------- enquiry follow-ups: archive, AI-written draft, send (Ian, 13 Dec 2026) ----------
async function leadById(env, id) {
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(String(id))) return null;
  try { return await env.LEADS.prepare('SELECT id, at, source, name, contact, interest, location, preferred_datetime, party_size, notes FROM leads WHERE id = ?').bind(String(id)).first(); } catch { return null; }
}
const leadTo = (l, via) => { const c = String(l.contact || ''); if (via === 'sms') return phoneE164(c.replace(/[^\d+]/g, '')); const m = c.match(/[^@\s,;]+@[^@\s,;]+\.[^@\s,;]+/); return m && isEmail(m[0]) ? m[0] : ''; };
// Words the site never uses in offers or claims (CLAUDE.md rules 14-15); a draft that has one falls back to the plain template.
const BANNED = /\b(free|save|savings|value|valued|discount|% ?off|deal|cheap|guarantee\w*|cure\w*|detox\w*|permanent\w*|clinically|lose (inches|weight)|cellulite|results?)\b|\$\s?\d/i;
function firstName(n) { const f = clean(String(n || '')).split(/\s+/)[0] || ''; return /^[A-Za-z'’-]{2,20}$/.test(f) ? f[0].toUpperCase() + f.slice(1).toLowerCase() : ''; }
function templateDraft(l, via, staff) {
  const hi = firstName(l.name) ? `Hi ${firstName(l.name)}` : 'Hi';
  const what = clean(String(l.interest || '')).toLowerCase() || 'a treatment';
  if (via === 'sms') return { text: `${hi}, it's ${staff} at Unique Spa House. Thanks for asking about ${what}. Would you like me to find you a time? Reply here or book at uniquespahouse.com` };
  return { subject: `Your ${what} enquiry`, text: `${hi},\n\nThank you for getting in touch about ${what}. I'd be happy to help you find a time that suits you, or answer any questions first.\n\nJust reply to this email, call or text us on (858) 293-8900, or book online at uniquespahouse.com.\n\nWarm regards,\n${staff}\nUnique Spa House` };
}
async function apiDraft(env, request, who) {
  let b; try { b = await request.json(); } catch { return json({ error: 'bad request' }, 400); }
  const via = b.via === 'sms' ? 'sms' : 'email';
  const l = await leadById(env, b.id);
  if (!l) return json({ error: 'Enquiry not found.' }, 404);
  const staff = firstName(who.name) || 'the team';
  const fallback = templateDraft(l, via, staff);
  if (!env.AI) return json({ ...fallback, ai: false });
  const facts = [`Name: ${clean(l.name)}`, `Interested in: ${clean(l.interest)}`, l.location && `Spa: ${clean(l.location)}`, l.preferred_datetime && `Wants: ${clean(l.preferred_datetime)}`, l.party_size && `People: ${l.party_size}`, l.notes && `Their message: ${String(l.notes).slice(0, 400)}`, `Enquired: ${String(l.at).slice(0, 10)} via ${/uni/i.test(l.source) ? 'Uni, the AI assistant on our website (not a voicemail; they did not speak to staff)' : /form/i.test(l.source) ? 'the enquiry form on our website' : clean(l.source)}`].filter(Boolean).join('\n');
  const sys = `You write short follow-up messages for Unique Spa House, a day spa in San Diego (Mission Valley) and Del Mar, phone (858) 293-8900, website uniquespahouse.com. The message is from ${staff}, a member of the spa team, to someone who sent an enquiry and has not booked yet.
Rules: warm, friendly, plain English, short sentences. Use their first name. Mention what they asked about, and their preferred day or spa if given. Offer to find them a time and invite a reply. Never mention prices, discounts or offers. Never promise results or health benefits. Never use these words: free, save, value, deal, discount, guarantee, results, cure, detox, permanent. Do not invent facts, times or availability. ${via === 'sms' ? 'This is a text message: at most 300 characters, one paragraph, no sign-off at the end. Start with "Hi <first name>, it\'s ' + staff + ' at Unique Spa House."' : 'This is an email: 60 to 110 words. First line "SUBJECT: <short subject>", then a blank line, then the email. Sign off with "' + staff + '" and "Unique Spa House" on separate lines.'}
Output only the message.`;
  try {
    const r = await env.AI.run('@cf/meta/llama-3.3-70b-instruct-fp8-fast', { messages: [{ role: 'system', content: sys }, { role: 'user', content: facts }], max_tokens: 300, temperature: 0.6 });
    let out = String(r?.response || '').trim().replace(/^["']|["']$/g, '');
    let subject = '';
    const m = out.match(/^SUBJECT:\s*(.+)\n+/i); if (m) { subject = clean(m[1]).slice(0, 100); out = out.slice(m[0].length).trim(); }
    if (!out || BANNED.test(out) || BANNED.test(subject) || (via === 'sms' && out.length > 320)) return json({ ...fallback, ai: false });
    return json(via === 'sms' ? { text: out, ai: true } : { subject: subject || fallback.subject, text: out, ai: true });
  } catch { return json({ ...fallback, ai: false }); }
}
async function apiLead(env, request, who) {
  let b; try { b = await request.json(); } catch { return json({ error: 'bad request' }, 400); }
  const ids = (Array.isArray(b.ids) ? b.ids : [b.id]).map(String).filter((x) => /^[A-Za-z0-9_-]{1,40}$/.test(x)).slice(0, 60);
  if (!ids.length) return json({ error: 'bad id' }, 400);
  if (b.action === 'archive' || b.action === 'unarchive') {
    const arch = (await env.STAFF.get('enq:arch', 'json')) || {};
    for (const id of ids) { if (b.action === 'archive') arch[id] = { by: who.name, at: Date.now() }; else delete arch[id]; }
    await env.STAFF.put('enq:arch', JSON.stringify(arch));
    await env.STAFF.delete('c:enq');
    return json({ ok: true });
  }
  if (b.action === 'send') {
    const via = b.via === 'sms' ? 'sms' : 'email';
    const l = await leadById(env, ids[0]);
    if (!l) return json({ error: 'Enquiry not found.' }, 404);
    const to = leadTo(l, via);   // contact details from the enquiry record, never from the page
    if (!to) return json({ error: via === 'sms' ? 'No mobile number on this enquiry.' : 'No email on this enquiry.' }, 400);
    const text = String(b.text || '').trim();
    if (text.length < 5) return json({ error: 'Write a message first.' }, 400);
    const lockKey = `lock:lead:${l.id}:${via}`;
    if (await env.STAFF.get(lockKey)) return json({ error: 'Already sent in the last 10 minutes.' }, 429);
    const r = await env.SPA.sendMessage(to, via, text, String(b.subject || ''));
    if (!r.ok) return json({ error: r.why || 'Sending failed. Try again in a minute.' }, 502);
    await env.STAFF.put(lockKey, '1', { expirationTtl: 600 });
    const sentLog = (await env.STAFF.get('enq:sent', 'json')) || {};
    sentLog[l.id] = [{ via, at: Date.now(), by: who.name, dry: !!r.dry }, ...(sentLog[l.id] || [])].slice(0, 5);
    await env.STAFF.put('enq:sent', JSON.stringify(sentLog));
    await env.STAFF.delete('c:enq');
    return json({ ok: true, dry: !!r.dry });
  }
  return json({ error: 'bad request' }, 400);
}

// ---------- USH Improvements (owners only, Ian 14 Dec 2026): the spa's to-do list, with AI write-ups ----------
const IMP_SEED = [{"g": "G216", "title": "Uni conversations tab (voice calls)", "detail": "Owners-only tab listing every Uni voice call; tap one to read it. Needs a read-only ElevenLabs key put into Cloudflare by Ian. Text chats are not saved today: the privacy policy promises that, so saving them needs Katy and the lawyer to change the policy first.", "status": "waiting", "by": "Ian"}, {"g": "G217", "title": "AI contact manager", "detail": "Owners-only Contacts tab. AI finds duplicate and bad client entries in Square and suggests merges or deletes. Merging or deleting in Square can't be undone, so each change is approved with one tap.", "status": "idea", "by": "Ian"}, {"g": "G218", "title": "Sales insights tab", "detail": "Owners-only. Day, week, month, quarter and year: best treatments, sales values, trends, with AI sales tips. Must look beautiful. Profit comes later, once cost figures come from the accounts.", "status": "idea", "by": "Ian"}, {"g": "G219", "title": "Top clients leaderboard", "detail": "Owners-only. Who the best clients are (spend, visits, loyalty). Admin only for now.", "status": "idea", "by": "Ian"}, {"g": "G220", "title": "AI sales and customer service on every channel", "detail": "Uni answers and sells not only on the website but on SMS, Telegram and WhatsApp, with the same facts and rules as the website.", "status": "idea", "by": "Ian"}, {"g": "G221", "title": "After-treatment feedback with 10% off next visit", "detail": "After each visit the client rates the therapist, treatment and spa, and gets 10% off their next purchase for giving feedback. Then they are asked to leave a Google review.\nCheck before building: Google's rules and the FTC review rule ban asking only happy clients for reviews (“review gating”), and ban giving a discount for a review. So: the 10% is for the private feedback, whatever the rating; the Google review ask goes to everyone (or no one) and is never tied to the discount. Offer wording goes to Katy, and the lawyer checks it.", "status": "idea", "by": "Ian"}, {"g": "", "title": "Switch off Square's separate Card Authorization form", "detail": "The new agreement already includes the card authorization, so clients get two forms. Katy turns it off in Square: Appointments, Settings, Communications, Forms.", "status": "waiting", "by": "Ian"}, {"g": "", "title": "Quo call-recording notice", "detail": "Confirm the notice is on, then add call summaries to each client's card.", "status": "waiting", "by": "Ian"}, {"g": "", "title": "Visitor journey on client cards", "detail": "Built, but off until Katy and the lawyer approve the privacy wording.", "status": "waiting", "by": "Ian"}, {"g": "", "title": "Seasonal look for client emails", "detail": "Emails now wear the website's season (Christmas now). PR #43 lets them follow the site automatically: merge it and approve the publish.", "status": "waiting", "by": "Ian"}, {"g": "", "title": "Re-check the Google rating line", "detail": "The site's rating line must be re-checked with a dated screenshot before 26 Jan 2027.", "status": "approved", "by": "Ian"}];
const IMP_STATUS = ['idea', 'approved', 'in progress', 'waiting', 'done'];
async function impList(env) {
  let l = await env.STAFF.get('imp:list', 'json');
  if (!l) { l = IMP_SEED.map((x, i) => ({ id: rand().slice(0, 12), ...x, at: Date.now() - i, updated: Date.now() - i })); await env.STAFF.put('imp:list', JSON.stringify(l)); }
  return l;
}
async function impExpand(env, text) {
  const plain = { title: clean(text).slice(0, 70), detail: String(text).slice(0, 2000) };
  if (!env.AI) return plain;
  const sys = `You turn a short improvement idea for Unique Spa House (a day spa in San Diego, Square bookings, a staff dashboard, a website with an AI assistant called Uni) into a clear to-do item for the owners Katy and Ian.
Write plain English, short sentences. Output exactly:
TITLE: <at most 8 words>
WHAT: <1-2 sentences>
STEPS:
- <3 to 6 short build steps>
CHECKS:
- <only real risks: prices or offers need Katy's OK and Square-confirmed prices; review requests must go to everyone, never only happy clients, and never be paid for; client data and the privacy policy; anything that can't be undone needs approval>
Do not invent facts, prices or dates.`;
  try {
    const r = await env.AI.run('@cf/meta/llama-3.3-70b-instruct-fp8-fast', { messages: [{ role: 'system', content: sys }, { role: 'user', content: String(text).slice(0, 2000) }], max_tokens: 500, temperature: 0.3 });
    const out = String(r?.response || '').trim();
    const m = out.match(/^TITLE:\s*(.+)$/m);
    if (!m) return plain;
    return { title: clean(m[1]).slice(0, 70), detail: out.replace(/^TITLE:.*\n?/m, '').trim().slice(0, 3000), original: String(text).slice(0, 2000) };
  } catch { return plain; }
}
async function apiImp(env, request, who) {
  if (!isOwner(who)) return json({ error: 'Owners only.' }, 403);
  let l = await impList(env);
  if (request.method === 'GET') return json({ items: l, statuses: IMP_STATUS });
  let b; try { b = await request.json(); } catch { return json({ error: 'bad request' }, 400); }
  const find = () => l.find((x) => x.id === String(b.id || ''));
  if (b.action === 'add') {
    const text = String(b.text || '').trim();
    if (text.length < 5) return json({ error: 'Write a few words first.' }, 400);
    const x = await impExpand(env, text);
    l.unshift({ id: rand().slice(0, 12), g: '', ...x, status: 'idea', by: who.name, at: Date.now(), updated: Date.now(), ai: !!x.original });
  } else if (b.action === 'edit') {
    const x = find(); if (!x) return json({ error: 'Not found.' }, 404);
    if (b.title != null) x.title = clean(String(b.title)).slice(0, 90) || x.title;
    if (b.detail != null) x.detail = String(b.detail).slice(0, 4000);
    if (b.status != null && IMP_STATUS.includes(b.status)) x.status = b.status;
    x.updated = Date.now(); x.editedBy = who.name;
  } else if (b.action === 'approve') {
    const x = find(); if (!x) return json({ error: 'Not found.' }, 404);
    x.status = 'approved'; x.approvedBy = who.name; x.updated = Date.now();
  } else if (b.action === 'delete') {
    const x = find(); if (!x) return json({ error: 'Not found.' }, 404);
    l = l.filter((y) => y !== x);
    const bin = (await env.STAFF.get('imp:deleted', 'json')) || [];
    bin.unshift({ ...x, deletedBy: who.name, deletedAt: Date.now() });
    await env.STAFF.put('imp:deleted', JSON.stringify(bin.slice(0, 100)));
  } else return json({ error: 'bad request' }, 400);
  await env.STAFF.put('imp:list', JSON.stringify(l));
  return json({ ok: true, items: l, statuses: IMP_STATUS });
}

// ---------- sign-in ----------
const allowed = (env, e) => String(env.ALLOW || '').toLowerCase().split(/[\s,]+/).includes(String(e || '').trim().toLowerCase());
function cookie(request, name) { return (request.headers.get('cookie') || '').split(/;\s*/).find((c) => c.startsWith(`${name}=`))?.slice(name.length + 1) || ''; }
async function session(env, request) {
  const s = cookie(request, 'ush_staff');
  if (!/^[a-f0-9]{64}$/.test(s)) return null;
  const v = await env.STAFF.get(`sess:${await sha(s)}`);
  if (!v) return null;
  // Re-check access on every request (Codex review, 15 Dec 2026): a removed member loses access at once, and a
  // changed role takes effect at once, instead of lasting until the session ends.
  let o = null; try { o = JSON.parse(v); } catch {}
  if (!o || !o.name) o = { name: v.split('@')[0], email: v, role: 'owner', uid: `email:${v}`, kind: 'email' };   // email-link sign-in (owners)
  if (String(o.uid || '').startsWith('email:')) return allowed(env, o.email || String(o.uid).slice(6)) ? o : null;
  const m = (await teamList(env)).find((x) => x.id === o.uid);
  if (!m || !m.pin) return null;
  return { ...o, name: m.name, role: m.role };
}

// ---------- team logins: tap your name + 4-digit PIN, on a device an owner has set up (Ian, 12 Dec 2026) ----------
// A 4-digit PIN alone is easy to guess on a public website, so PIN login works only on devices an owner has set up
// (cookie ush_dev, about 13 months). 5 wrong PINs lock that person for 15 minutes; 30 wrong PINs lock the device for
// an hour. PINs are stored as PBKDF2 hashes. Roles: owner (Katy, Ian: sees owner-only features) or staff.
const PIN_SESSION = 12 * 3600, EMAIL_SESSION = 30 * 86400, DEVICE_TTL = 400 * 86400;
const isOwner = (who) => who && who.role === 'owner';
async function teamList(env) { return (await env.STAFF.get('team', 'json')) || []; }
async function saveTeam(env, t) { await env.STAFF.put('team', JSON.stringify(t)); }
async function pinHash(pin, salt) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(pin), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: new TextEncoder().encode(salt), iterations: 100000 }, key, 256);
  return [...new Uint8Array(bits)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
async function device(env, request) {
  const d = cookie(request, 'ush_dev');
  if (!/^[a-f0-9]{64}$/.test(d)) return null;
  const v = await env.STAFF.get(`dev:${await sha(d)}`, 'json');
  return v ? { ...v, key: await sha(d) } : null;
}
async function newSession(env, who, ttl) {
  const s = rand();
  await env.STAFF.put(`sess:${await sha(s)}`, JSON.stringify(who), { expirationTtl: ttl });
  return `ush_staff=${s}; Path=/; Max-Age=${ttl}; HttpOnly; Secure; SameSite=Strict`;
}
const jsonH = (d, s, extra) => new Response(JSON.stringify(d), { status: s, headers: { ...H, 'content-type': 'application/json', ...extra } });
async function onPin(env, request) {
  if (request.headers.get('x-staff') !== '1') return jsonH({ error: 'bad request' }, 400);
  const dev = await device(env, request);
  let b; try { b = await request.json(); } catch { return jsonH({ error: 'bad request' }, 400); }
  const pin = String(b.pin || ''), uid = String(b.uid || '');
  if (!/^\d{4}$/.test(pin) || !/^[a-z0-9]{8,32}$/.test(uid)) return jsonH({ error: 'Enter your 4-digit PIN.' }, 400);
  // Any device can sign in with name + PIN (Ian, 14 Dec 2026). Guards: 5 wrong per person per 15 min; 15 wrong per
  // person in 24 h locks that person until an owner sets a new PIN; 20 wrong per network (IP) or device per hour.
  const ip = await sha(request.headers.get('cf-connecting-ip') || 'x');
  const lk = `lk:${uid}`, lkd = `lkd:${uid}`, dl = dev ? `dl:${dev.key}` : `dip:${ip.slice(0, 32)}`;
  const nU = Number(await env.STAFF.get(lk) || 0), nUD = Number(await env.STAFF.get(lkd) || 0), nD = Number(await env.STAFF.get(dl) || 0);
  if (nUD >= 15) return jsonH({ error: 'This name is locked after too many wrong PINs. Ask Katy to set a new PIN.' }, 429);
  if (nU >= 5) return jsonH({ error: 'Too many wrong PINs. Wait 15 minutes, or ask Katy to reset your PIN.' }, 429);
  if (nD >= 20) return jsonH({ error: 'Too many wrong PINs from here. Wait an hour.' }, 429);
  const m = (await teamList(env)).find((x) => x.id === uid && x.pin);
  if (!m || (await pinHash(pin, m.salt)) !== m.pin) {
    await env.STAFF.put(lk, String(nU + 1), { expirationTtl: 900 });
    await env.STAFF.put(lkd, String(nUD + 1), { expirationTtl: 86400 });
    await env.STAFF.put(dl, String(nD + 1), { expirationTtl: 3600 });
    return jsonH({ error: nU + 1 >= 5 ? 'Wrong PIN. Locked for 15 minutes.' : `Wrong PIN. ${5 - nU - 1} tries left.` }, 401);
  }
  await env.STAFF.delete(lk); await env.STAFF.delete(lkd);
  const ck = await newSession(env, { name: m.name, role: m.role, uid: m.id, kind: 'pin' }, PIN_SESSION);
  return jsonH({ ok: true }, 200, { 'set-cookie': ck });
}
async function apiTeam(env, request, who) {
  if (!isOwner(who)) return json({ error: 'Owners only.' }, 403);
  const crew = await teamList(env);
  const dev = await device(env, request);
  if (request.method === 'GET') {
    const sq = Object.values(await team(env).catch(() => ({}))).map((t) => t.name).filter((n) => n && !crew.some((m) => m.name.toLowerCase() === n.toLowerCase()));
    return json({ members: crew.map(({ id, name, role, pin }) => ({ id, name, role, hasPin: !!pin })), suggestions: [...new Set(sq)].slice(0, 30), device: dev ? { label: dev.label, at: dev.at } : null });
  }
  let b; try { b = await request.json(); } catch { return json({ error: 'bad request' }, 400); }
  const pinOk = (p) => /^\d{4}$/.test(String(p || ''));
  const role = b.role === 'owner' ? 'owner' : 'staff';
  if (b.action === 'add') {
    const name = clean(String(b.name || '')).slice(0, 40);
    if (!name) return json({ error: 'Enter a name.' }, 400);
    if (!pinOk(b.pin)) return json({ error: 'The PIN must be 4 digits.' }, 400);
    if (crew.some((m) => m.name.toLowerCase() === name.toLowerCase())) return json({ error: 'That name is already on the crew.' }, 400);
    const salt = rand().slice(0, 32);
    crew.push({ id: rand().slice(0, 16), name, role, salt, pin: await pinHash(String(b.pin), salt), added: Date.now(), by: who.name });
  } else {
    const m = crew.find((x) => x.id === b.id);
    if (!m) return json({ error: 'Not found.' }, 404);
    const owners = crew.filter((x) => x.role === 'owner').length;
    if (b.action === 'pin') { if (!pinOk(b.pin)) return json({ error: 'The PIN must be 4 digits.' }, 400); m.salt = rand().slice(0, 32); m.pin = await pinHash(String(b.pin), m.salt); await env.STAFF.delete(`lk:${m.id}`); await env.STAFF.delete(`lkd:${m.id}`); }
    else if (b.action === 'role') { if (m.role === 'owner' && role !== 'owner' && owners <= 1) return json({ error: 'Keep at least one owner.' }, 400); m.role = role; }
    else if (b.action === 'remove') { if (m.role === 'owner' && owners <= 1) return json({ error: 'Keep at least one owner.' }, 400); crew.splice(crew.indexOf(m), 1); }
    else return json({ error: 'bad request' }, 400);
  }
  await saveTeam(env, crew);
  return json({ ok: true });
}
async function apiDevice(env, request, who) {
  if (!isOwner(who)) return json({ error: 'Owners only.' }, 403);
  let b; try { b = await request.json(); } catch { return json({ error: 'bad request' }, 400); }
  if (b.action === 'link') {   // set-up link for a team phone (Katy, 13 Dec 2026): no owner email needed on that phone
    const t = rand(), label = clean(String(b.label || '')).slice(0, 40) || 'Team phone';
    await env.STAFF.put(`setup:${await sha(t)}`, JSON.stringify({ label, by: who.name, at: Date.now() }));   // works once; no time limit
    return json({ ok: true, url: `${new URL(request.url).origin}/setup?t=${t}`, label });
  }
  if (b.action === 'cancel-links') {
    let cur; do { const l = await env.STAFF.list({ prefix: 'setup:', cursor: cur }); for (const k of l.keys) await env.STAFF.delete(k.name); cur = l.list_complete ? null : l.cursor; } while (cur);
    return json({ ok: true });
  }
  const old = await device(env, request);
  if (old) await env.STAFF.delete(`dev:${old.key}`);
  if (b.action === 'forget') return jsonH({ ok: true }, 200, { 'set-cookie': 'ush_dev=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict' });
  const d = rand();
  await env.STAFF.put(`dev:${await sha(d)}`, JSON.stringify({ label: clean(String(b.label || 'Front desk')).slice(0, 40) || 'Front desk', by: who.name, at: Date.now() }), { expirationTtl: DEVICE_TTL });
  return jsonH({ ok: true }, 200, { 'set-cookie': `ush_dev=${d}; Path=/; Max-Age=${DEVICE_TTL}; HttpOnly; Secure; SameSite=Strict` });
}
// Square team members appear on the sign-in page too; the first time, they set their own PIN (Ian, 14 Dec 2026).
// To stop a stranger claiming a name, a 6-digit code goes to the phone (or email) on their Square team profile,
// unless the device was set up by an owner (front desk / set-up link).
async function squareCrew(env) {
  return cached(env, 'c:crewsq', 1800, async () => {
    const d = await sq(env, 'POST', '/team-members/search', { query: { filter: { status: 'ACTIVE' } }, limit: 200 });
    return (d.team_members || []).map((m) => ({ sq: m.id, name: clean([m.given_name, m.family_name].filter(Boolean).join(' ')), phone: phoneE164(m.phone_number || ''), email: isEmail(m.email_address) ? String(m.email_address).trim() : '' })).filter((m) => m.name);
  }).catch(() => []);
}
async function signInPeople(env) {
  const crew = await teamList(env), sqc = await squareCrew(env);
  const ready = crew.filter((m) => m.pin).map((m) => ({ id: m.id, name: m.name }));
  const taken = new Set(crew.map((m) => m.name.toLowerCase()));
  const claimed = new Set(crew.map((m) => m.sq).filter(Boolean));
  const fresh = sqc.filter((m) => !claimed.has(m.sq) && !taken.has(m.name.toLowerCase())).map((m) => ({ id: `sq_${m.sq}`, name: m.name, setup: true }));
  // Show first names only (Ian, 14 Dec 2026); add the last initial when two people share a first name.
  const all = [...ready, ...fresh], first = (n) => n.split(/\s+/)[0];
  const count = {}; for (const p of all) count[first(p.name).toLowerCase()] = (count[first(p.name).toLowerCase()] || 0) + 1;
  for (const p of all) { const parts = p.name.split(/\s+/); p.name = count[first(p.name).toLowerCase()] > 1 && parts[1] ? `${parts[0]} ${parts[1][0]}.` : parts[0]; }
  return all.sort((a, b) => a.name.localeCompare(b.name));
}
function pinPage(people) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="robots" content="noindex"><meta name="theme-color" content="#12351F"><title>Sign in · USH staff</title><style>${STYLE}
.pp{max-width:560px;margin:0 auto;padding:24px 16px}.pp h1{font-size:26px;margin:8px 0 4px}.names{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:10px;margin:18px 0}
.names button{min-height:64px;border:1px solid var(--line);border-radius:16px;background:var(--p);color:var(--g);font-size:18px;font-weight:600;cursor:pointer;padding:6px 8px}.names button small{display:block;font-size:12px;font-weight:600;color:var(--w);margin-top:2px}
.dots{display:flex;gap:14px;justify-content:center;margin:18px 0}.dots i{width:16px;height:16px;border-radius:50%;border:2px solid var(--g)}.dots i.on{background:var(--g)}
.pad{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;max-width:320px;margin:0 auto}.pad button{min-height:68px;border:0;border-radius:16px;background:var(--p);color:var(--g);font-size:26px;font-weight:600;cursor:pointer}.pad button:active{background:#E8DCCB}
.msg{text-align:center;min-height:24px;color:var(--bad);font-weight:600}.ok{color:var(--ok)}.back{background:none;border:0;color:var(--w);font-size:16px;min-height:44px;cursor:pointer}.foot{margin-top:28px;text-align:center;font-size:14px}
</style></head><body><div class="pp"><h1 id="t">Who's signing in?</h1><p class="muted" id="sub">Tap your name, then enter your 4-digit PIN.</p>
<div id="pick" class="names">${people.length ? people.map((p) => `<button data-id="${esc(p.id)}" data-setup="${p.setup ? 1 : ''}">${esc(p.name)}${p.setup ? '<small>First time: set your PIN</small>' : ''}</button>`).join('') : '<p class="muted">No team members yet.</p>'}</div>
<div id="pinbox" hidden><button class="back" id="back">‹ Not you?</button><div class="dots" id="dots" aria-hidden="true"></div><p class="msg" id="msg" role="alert"></p>
<div class="pad">${[1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => `<button data-k="${n}">${n}</button>`).join('')}<span></span><button data-k="0">0</button><button data-k="del" aria-label="Delete">⌫</button></div></div>
<p class="foot"><a href="/?email=1">Owner sign-in with email</a></p></div>
<script>
const $=s=>document.querySelector(s);let uid='',name='',mode='pin',need=4,buf='',first='',code='',busy=false;
const SUB0='Tap your name, then enter your 4-digit PIN.';
function setMode(m,text){mode=m;need=m==='code'?6:4;buf='';$('#sub').textContent=text;$('#dots').innerHTML='<i></i>'.repeat(need);dots()}
function dots(){document.querySelectorAll('#dots i').forEach((d,i)=>d.classList.toggle('on',i<buf.length))}
function msg(t,ok){$('#msg').textContent=t||'';$('#msg').classList.toggle('ok',!!ok)}
async function post(path,body){const r=await fetch(path,{method:'POST',headers:{'content-type':'application/json','x-staff':'1'},body:JSON.stringify(body)});const j=await r.json().catch(()=>({}));if(!r.ok)throw new Error(j.error||'Try again.');return j}
document.querySelectorAll('#pick button').forEach(b=>b.onclick=async()=>{uid=b.dataset.id;name=b.firstChild.textContent;first='';code='';$('#t').textContent=name;$('#pick').hidden=true;$('#pinbox').hidden=false;msg('');
 if(!b.dataset.setup){setMode('pin','Enter your 4-digit PIN. Tap the numbers or type them.');return}
 setMode('wait','One moment…');busy=true;try{const j=await post('/pin/start',{uid});busy=false;if(j.step==='code'){setMode('code','We sent a 6-digit code to '+j.to+'. Enter it here.')}else setMode('new','Choose a 4-digit PIN.')}catch(x){busy=false;msg(x.message)}});
$('#back').onclick=()=>{uid='';$('#t').textContent="Who's signing in?";$('#sub').textContent=SUB0;$('#pick').hidden=false;$('#pinbox').hidden=true};
async function done(){busy=true;try{
 if(mode==='pin'){await post('/pin',{uid,pin:buf});location.replace('/');return}
 if(mode==='code'){code=buf;busy=false;setMode('new','Now choose a 4-digit PIN.');return}
 if(mode==='new'){first=buf;busy=false;setMode('again','Enter the same PIN again.');return}
 if(mode==='again'){if(buf!==first){busy=false;msg('The PINs did not match. Choose again.');setMode('new','Choose a 4-digit PIN.');return}
  await post('/pin/claim',{uid,code,pin:buf});location.replace('/');return}
 }catch(x){msg(x.message);if(mode==='again'&&/code/i.test(x.message))setMode('code','Enter the 6-digit code again.');else setMode(mode,$('#sub').textContent)}busy=false}
function key(k){if(busy||!uid||mode==='wait')return;if(k==='del')buf=buf.slice(0,-1);else if(buf.length<need)buf+=k;dots();if(buf.length===need)done()}
document.querySelectorAll('.pad button').forEach(b=>b.onclick=()=>key(b.dataset.k));
document.addEventListener('keydown',e=>{if(/^[0-9]$/.test(e.key))key(e.key);else if(e.key==='Backspace')key('del')});
</script></body></html>`;
}
async function onPinStart(env, request) {
  if (request.headers.get('x-staff') !== '1') return jsonH({ error: 'bad request' }, 400);
  let b; try { b = await request.json(); } catch { return jsonH({ error: 'bad request' }, 400); }
  const sqid = String(b.uid || '').replace(/^sq_/, '');
  const m = (await squareCrew(env)).find((x) => x.sq === sqid);
  if (!m || (await teamList(env)).some((x) => x.sq === sqid || x.name.toLowerCase() === m.name.toLowerCase())) return jsonH({ error: 'This name is already set up. Go back and tap it again.' }, 400);
  if (await device(env, request)) return jsonH({ step: 'pin' });   // owner-set-up device: no code needed
  const rl = `clrl:${sqid}`, n = Number(await env.STAFF.get(rl) || 0);
  if (n >= 3) return jsonH({ error: 'Too many codes sent. Wait an hour, or ask Katy.' }, 429);
  const via = m.phone ? 'sms' : m.email ? 'email' : '';
  if (!via) return jsonH({ error: 'No phone or email on your Square profile. Ask Katy to set your PIN in Team.' }, 400);
  const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, '0');
  const r = await env.SPA.sendMessage(via === 'sms' ? m.phone : m.email, via, `Unique Spa House staff dashboard: your set-up code is ${code}. It works for 15 minutes. If you didn't ask for this, ignore it.`, 'Your staff dashboard set-up code');
  if (!r.ok || r.dry) return jsonH({ error: 'Could not send the code. Ask Katy to set your PIN in Team.' }, 502);
  await env.STAFF.put(rl, String(n + 1), { expirationTtl: 3600 });
  await env.STAFF.put(`claim:${sqid}`, JSON.stringify({ h: await sha(code), tries: 0 }), { expirationTtl: 900 });
  const to = via === 'sms' ? `your phone ending ${m.phone.slice(-4)}` : `your email ${m.email.replace(/^(.).*(@.*)$/, '$1…$2')}`;
  return jsonH({ step: 'code', to });
}
async function onPinClaim(env, request) {
  if (request.headers.get('x-staff') !== '1') return jsonH({ error: 'bad request' }, 400);
  let b; try { b = await request.json(); } catch { return jsonH({ error: 'bad request' }, 400); }
  const sqid = String(b.uid || '').replace(/^sq_/, ''), pin = String(b.pin || '');
  if (!/^\d{4}$/.test(pin)) return jsonH({ error: 'The PIN must be 4 digits.' }, 400);
  const m = (await squareCrew(env)).find((x) => x.sq === sqid);
  const crew = await teamList(env);
  if (!m || crew.some((x) => x.sq === sqid || x.name.toLowerCase() === m.name.toLowerCase())) return jsonH({ error: 'This name is already set up.' }, 400);
  if (!(await device(env, request))) {
    const key = `claim:${sqid}`, c = await env.STAFF.get(key, 'json');
    if (!c) return jsonH({ error: 'The code has run out. Go back and tap your name again.' }, 400);
    if (c.tries >= 5) { await env.STAFF.delete(key); return jsonH({ error: 'Too many wrong codes. Go back and tap your name again.' }, 429); }
    if ((await sha(String(b.code || ''))) !== c.h) { c.tries++; await env.STAFF.put(key, JSON.stringify(c), { expirationTtl: 900 }); return jsonH({ error: 'That code is not right.' }, 401); }
    await env.STAFF.delete(key);
  }
  const salt = rand().slice(0, 32);
  const nm = { id: rand().slice(0, 16), name: m.name, role: 'staff', sq: sqid, salt, pin: await pinHash(pin, salt), added: Date.now(), by: 'self set-up' };
  crew.push(nm); await saveTeam(env, crew);
  const ck = await newSession(env, { name: nm.name, role: nm.role, uid: nm.id, kind: 'pin' }, PIN_SESSION);
  return jsonH({ ok: true }, 200, { 'set-cookie': ck });
}
async function onSetup(env, request) {
  if (request.method === 'GET') {
    const t = new URL(request.url).searchParams.get('t') || '';
    return html(page('Set up this phone', `<p>Tap below to use this phone for the Unique Spa House staff dashboard. Then tap your name and enter your 4-digit PIN.</p><form method="post" action="/setup"><input type="hidden" name="t" value="${esc(t)}"><button class="big">Set up this phone</button></form>`));
  }
  const f = await request.formData().catch(() => null);
  const t = String(f?.get('t') || '');
  const key = /^[a-f0-9]{64}$/.test(t) ? `setup:${await sha(t)}` : '';
  const v = key ? await env.STAFF.get(key, 'json') : null;
  if (!v) return html(page('Link already used', `<p>This set-up link was already used or cancelled. Ask Katy for a new one.</p>`), 400);
  await env.STAFF.delete(key);
  const old = await device(env, request);
  if (old) await env.STAFF.delete(`dev:${old.key}`);
  const d = rand();
  await env.STAFF.put(`dev:${await sha(d)}`, JSON.stringify({ label: v.label, by: v.by, at: Date.now(), via: 'link' }), { expirationTtl: DEVICE_TTL });
  return new Response(null, { status: 303, headers: { ...H, location: '/', 'set-cookie': `ush_dev=${d}; Path=/; Max-Age=${DEVICE_TTL}; HttpOnly; Secure; SameSite=Strict` } });
}
async function onLogin(env, request) {
  const f = await request.formData().catch(() => null);
  const email = String(f?.get('email') || '').trim().toLowerCase();
  const ip = request.headers.get('cf-connecting-ip') || '';
  const rl = `rl:${await sha(ip)}`;
  const n = Number(await env.STAFF.get(rl) || 0);
  if (n < 8 && isEmail(email) && allowed(env, email)) {
    const t = rand();
    await env.STAFF.put(`login:${await sha(t)}`, email, { expirationTtl: 900 });
    await env.SPA.sendLogin(email, `${new URL(request.url).origin}/auth?t=${t}`);
  }
  await env.STAFF.put(rl, String(n + 1), { expirationTtl: 3600 });
  return html(page('Check your email', `<p>If that email is on the staff list, a sign-in link is on its way. It works once, for 15 minutes.</p><p><a href="/">Back</a></p>`));
}
async function onAuth(env, request) {
  const u = new URL(request.url);
  if (request.method === 'GET') {   // a button, so email link-scanners can't use the link up
    const t = u.searchParams.get('t') || '';
    return html(page('Sign in', `<form method="post" action="/auth"><input type="hidden" name="t" value="${esc(t)}"><button class="big">Sign in to the staff dashboard</button></form>`));
  }
  const f = await request.formData().catch(() => null);
  const t = String(f?.get('t') || '');
  const key = /^[a-f0-9]{64}$/.test(t) ? `login:${await sha(t)}` : '';
  const email = key ? await env.STAFF.get(key) : null;
  if (!email) return html(page('Link expired', `<p>That link has expired or was already used.</p><p><a href="/">Get a new link</a></p>`), 400);
  await env.STAFF.delete(key);
  const ck = await newSession(env, { name: (await teamList(env)).find((m) => m.email === email)?.name || email.split('@')[0], email, role: 'owner', uid: `email:${email}`, kind: 'email' }, EMAIL_SESSION);
  return new Response(null, { status: 303, headers: { ...H, location: '/', 'set-cookie': ck } });
}

const STYLE = `:root{--g:#12351F;--w:#8E1B2A;--c:#F2E8DA;--p:#FAF6F0;--m:#5B6B60;--line:#E4D8C6;--ok:#1E6B3A;--warn:#A0522D;--bad:#8E1B2A}
*{box-sizing:border-box}[hidden]{display:none!important}html,body{margin:0;background:var(--c);color:var(--g);font:16px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif;-webkit-text-size-adjust:100%}
a{color:var(--w)}button{font:inherit}h1,h2,h3{font-family:Georgia,serif;font-weight:normal;margin:0}
.wrap{max-width:1100px;margin:0 auto;padding:16px}
.big{display:block;width:100%;min-height:52px;border:0;border-radius:999px;background:var(--g);color:#fff;font-weight:600;font-size:17px;cursor:pointer}
input[type=email],input[type=search],input[type=date]{width:100%;min-height:48px;border:1px solid var(--line);border-radius:12px;padding:10px 14px;font-size:16px;background:#fff;color:var(--g)}`;
function page(title, body) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)} · USH staff</title><style>${STYLE}.card{background:var(--p);border-radius:18px;padding:24px;max-width:420px;margin:12vh auto}.card h1{margin-bottom:12px}form{display:grid;gap:12px}</style></head><body><div class="wrap"><div class="card"><h1>${esc(title)}</h1>${body}</div></div></body></html>`;
}
const LOGIN = page('Staff sign-in', `<p>Unique Spa House staff dashboard. Owners: enter your email and we'll send you a sign-in link.</p><p class="muted" style="font-size:14px">Team members: open the set-up link Katy sends you, then tap your name and enter your PIN. No email needed.</p><form method="post" action="/login"><input type="email" name="email" required autocomplete="email" placeholder="you@example.com"><button class="big">Email me a link</button></form>`);

export default {
  async fetch(request, env) {
    const u = new URL(request.url);
    try {
      if (u.pathname === '/login' && request.method === 'POST') return onLogin(env, request);
      if (u.pathname === '/auth') return onAuth(env, request);
      if (u.pathname === '/pin' && request.method === 'POST') return onPin(env, request);
      if (u.pathname === '/pin/start' && request.method === 'POST') return onPinStart(env, request);
      if (u.pathname === '/pin/claim' && request.method === 'POST') return onPinClaim(env, request);
      if (u.pathname === '/setup') return onSetup(env, request);
      if (u.pathname === '/robots.txt') return new Response('User-agent: *\nDisallow: /\n', { headers: H });
      const who = await session(env, request);
      if (u.pathname === '/logout' && request.method === 'POST') {
        const s = cookie(request, 'ush_staff'); if (s) await env.STAFF.delete(`sess:${await sha(s)}`);
        return new Response(null, { status: 303, headers: { ...H, location: '/', 'set-cookie': 'ush_staff=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict' } });
      }
      if (!who) {
        if (u.pathname.startsWith('/api/')) return json({ error: 'signed out' }, 401);
        if (u.searchParams.get('email')) return html(LOGIN);
        return html(pinPage(await signInPeople(env)));
      }
      if (u.pathname === '/') return html(APP.replace(/__WHO__/g, esc(who.name)).replace('__ROLE__', isOwner(who) ? 'owner' : 'staff').replace('__KIND__', who.kind === 'pin' ? 'pin' : 'email'));
      if (u.pathname.startsWith('/api/') && request.headers.get('x-staff') !== '1') return json({ error: 'bad request' }, 400);
      if (u.pathname === '/api/day') return json(await apiDay(env, u.searchParams.get('date') || ''));
      if (u.pathname === '/api/client') return apiClient(env, u.searchParams.get('id') || '');
      if (u.pathname === '/api/sales') return apiSales(env, u.searchParams.get('id') || '');
      if (u.pathname === '/api/comms') return apiComms(env, u.searchParams.get('id') || '');
      if (u.pathname === '/api/history') return apiHistory(env, u.searchParams.get('id') || '', u.searchParams.get('year'));
      if (u.pathname === '/api/find') return apiFind(env, u.searchParams.get('q'));
      if (u.pathname === '/api/enquiries') {   // 90-second cache: the till opens this tab often
        const hit = await env.STAFF.get('c:enq');
        if (hit) return new Response(hit, { headers: { ...H, 'content-type': 'application/json' } });
        const r = await apiEnquiries(env); const body = await r.text();
        if (r.ok) await env.STAFF.put('c:enq', body, { expirationTtl: 90 });
        return new Response(body, { status: r.status, headers: { ...H, 'content-type': 'application/json' } });
      }
      if (u.pathname === '/api/send' && request.method === 'POST') return apiSend(env, request, who);
      if (u.pathname === '/api/draft' && request.method === 'POST') return apiDraft(env, request, who);
      if (u.pathname === '/api/lead' && request.method === 'POST') return apiLead(env, request, who);
      if (u.pathname === '/api/team') return apiTeam(env, request, who);
      if (u.pathname === '/api/imp') return apiImp(env, request, who);
      if (u.pathname === '/api/device' && request.method === 'POST') return apiDevice(env, request, who);
      return new Response('Not found', { status: 404, headers: H });
    } catch (e) {
      return json({ error: e.status === 401 || e.status === 403 ? 'Square refused this request (permissions).' : 'Something went wrong loading this. Try again.', code: String(e.message || '').slice(0, 80) }, 502);
    }
  },
};

// ---------- the app (one page, no libraries) ----------
const APP = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="robots" content="noindex"><meta name="theme-color" content="#12351F"><title>USH staff</title>
<style>${STYLE}
header{position:sticky;top:0;z-index:5;background:var(--g);color:#fff;padding:10px 16px calc(10px) 16px;padding-top:max(10px,env(safe-area-inset-top))}
header .row{max-width:1100px;margin:0 auto;display:flex;align-items:center;gap:10px}
header h1{font-size:20px;flex:1}header .me{font-size:14px;opacity:.9;max-width:40vw;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}header form button{background:none;border:1px solid #ffffff55;color:#fff;border-radius:999px;min-height:36px;padding:0 12px;font-size:13px}
nav{display:flex;gap:6px;max-width:1100px;margin:8px auto 0;overflow-x:auto;scrollbar-width:none}nav::-webkit-scrollbar{display:none}nav button{flex:1 0 auto;min-height:44px;font-size:15px;white-space:nowrap;padding:0 6px;border:0;border-radius:999px;background:#ffffff1a;color:#fff;font-weight:600}nav button[aria-current=page]{background:#fff;color:var(--g)}
.daybar{display:flex;gap:8px;align-items:center;margin:4px 0 12px}.daybar button{min-width:44px;min-height:44px;border:1px solid var(--line);background:var(--p);border-radius:12px;color:var(--g);font-size:18px}.daybar input{flex:1}
.chips{display:flex;gap:6px;overflow-x:auto;padding:2px 0 10px;scrollbar-width:none}.chips button{flex:none;min-height:40px;padding:0 14px;border:1px solid var(--line);border-radius:999px;background:var(--p);color:var(--g);white-space:nowrap}.chips button[aria-pressed=true]{background:var(--g);color:#fff;border-color:var(--g)}
.next{background:var(--g);color:#fff;border-radius:18px;padding:16px;margin-bottom:14px}.next h2{font-size:15px;font-family:inherit;opacity:.8;margin-bottom:6px;text-transform:uppercase;letter-spacing:.06em}
.next .item{padding:12px 0;border-top:1px solid #ffffff22;cursor:pointer}.next .item:first-of-type{border-top:0}
.next .row{display:flex;gap:12px;align-items:baseline}.next .t{font-size:20px;font-weight:700;min-width:58px;line-height:1.1}.next .t small{display:block;font-size:12px;font-weight:600;opacity:.7}
.next .main{flex:1;min-width:0}.next .who{font-size:18px;font-weight:600;display:flex;justify-content:space-between;gap:8px;align-items:baseline}.next .who span:first-child{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.next .when{flex:none;font-size:13px;font-weight:700;padding:2px 10px;border-radius:999px;background:#ffffff22}.next .when.now{background:#F2E8DA;color:var(--g)}
.next .svc{display:flex;gap:8px;font-size:15px;margin-top:2px}.next .svc span:first-child{flex:1;min-width:0;opacity:.9;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}.next .svc b{flex:none}
.next .ther{font-size:14px;opacity:.7}.next .more{font-size:13px;opacity:.75;margin-top:2px}
.next .alert{margin:8px 0 0 70px;padding:10px 12px;border-radius:12px;background:#FCE4E4;color:#8E1B2A;font-weight:700;font-size:15px;display:flex;justify-content:space-between;gap:8px}.next .alert span:last-child{flex:none;text-decoration:underline}.next .alert.warn{background:#FFF1D6;color:#7A4A00}
.cols{display:grid;gap:14px;grid-template-columns:minmax(0,1fr)}.col{min-width:0}@media(min-width:820px){.cols{grid-template-columns:repeat(auto-fill,minmax(300px,1fr))}}
.col h3{font-size:19px;margin:4px 2px 8px;display:flex;justify-content:space-between}.col h3 small{font:13px/1 inherit;color:var(--m);align-self:center}
.bk{overflow-wrap:anywhere;background:var(--p);border-radius:14px;padding:12px 14px;margin-bottom:8px;border-left:5px solid var(--g);cursor:pointer;display:block;width:100%;text-align:left;border-top:0;border-right:0;border-bottom:0;color:inherit}
.bk.done{opacity:.55}.bk.cx{opacity:.5;border-left-color:#999;text-decoration:line-through}.bk.now{border-left-color:var(--w);box-shadow:0 0 0 2px var(--w) inset}
.bk .top{display:flex;flex-wrap:wrap;justify-content:space-between;gap:2px 8px;font-weight:700}.bk .svc{font-size:15px;margin:2px 0 6px}
.badges{display:flex;flex-wrap:wrap;gap:5px}.b{font-size:12px;font-weight:600;border-radius:999px;padding:3px 9px;background:#fff;border:1px solid var(--line)}.b.ok{background:#E3F1E7;color:var(--ok);border-color:#BFDDC8}.b.warn{background:#FBEBDD;color:var(--warn);border-color:#F0CFB3}.b.bad{background:#F7E1E4;color:var(--bad);border-color:#ECC3C9}
.empty{color:var(--m);padding:18px;text-align:center;background:var(--p);border-radius:14px}
.sheet{position:fixed;inset:0;background:#0007;z-index:20;display:none}.sheet.open{display:block}
.sheet .in{position:absolute;inset:auto 0 0 0;max-height:92dvh;overflow:auto;background:var(--c);border-radius:20px 20px 0 0;padding:16px 16px calc(24px + env(safe-area-inset-bottom))}
@media(min-width:820px){.sheet .in{inset:0 0 0 auto;width:460px;max-height:none;border-radius:0}}
.sheet .x{float:right;min-width:44px;min-height:44px;border:0;background:var(--p);border-radius:999px;font-size:20px;color:var(--g)}
.sec{overflow-wrap:anywhere;background:var(--p);border-radius:14px;padding:14px;margin:12px 0}.sec h3{font-size:17px;margin-bottom:8px}
.acts{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:10px}.acts a,.acts button{min-height:48px;border-radius:999px;border:1px solid var(--g);background:#fff;color:var(--g);font-weight:600;display:flex;align-items:center;justify-content:center;text-decoration:none;padding:0 10px}.acts .pri{background:var(--w);border-color:var(--w);color:#fff}.acts button:disabled{opacity:.5}
.hist{list-style:none;margin:0;padding:0}.hist li{padding:9px 0;border-top:1px solid var(--line);font-size:15px}.hist li:first-child{border-top:0}.hist .d{color:var(--m);font-size:13px}
.lead.sp{opacity:.6}.lead .tools{display:flex;justify-content:flex-end;margin-top:6px}.lead .tools button{background:none;border:0;color:var(--m);font-size:14px;text-decoration:underline;min-height:44px;padding:0 4px;cursor:pointer}
.lead .sent{font-size:13px;color:var(--ok);font-weight:600;margin-top:4px}.compose{margin-top:10px;display:grid;gap:8px}.compose textarea,.compose input{width:100%;border:1px solid var(--line);border-radius:12px;padding:10px 12px;font:inherit;font-size:16px;background:#fff;color:var(--g)}.compose textarea{min-height:150px;resize:vertical}
.compose .row2{display:grid;grid-template-columns:1fr 2fr;gap:8px}.compose button{min-height:48px;border-radius:999px;border:1px solid var(--g);background:#fff;color:var(--g);font-weight:600;font-size:16px;cursor:pointer}.compose button.pri{background:var(--g);color:#fff}.compose .note{font-size:13px;color:var(--m)}
.imp{background:var(--p);border-radius:18px;padding:14px 16px;margin:0 0 10px;border-left:6px solid var(--line)}.imp .top{display:flex;justify-content:space-between;gap:10px;align-items:baseline;font-weight:700;font-size:17px}.imp .top small{font-weight:600;color:var(--m);font-size:12px}
.imp .det{font-size:15px;line-height:1.5;margin:6px 0;color:var(--g)}.imp .m{font-size:13px;color:var(--m)}.imp .b.st{flex:none;font-size:12px;padding:2px 10px;border-radius:999px;background:#fff;border:1px solid var(--line);font-weight:600}
.imp.st-approved{border-left-color:#2F7A50}.imp.st-in-progress{border-left-color:#1F5B8A}.imp.st-waiting{border-left-color:#C98A1B}.imp.st-done{opacity:.6}.imp.st-idea{border-left-color:#B4532A}
.imp .row3{display:flex;gap:8px;margin-top:10px}.imp .row3 button{flex:1;min-height:44px;border-radius:999px;border:1px solid var(--g);background:#fff;color:var(--g);font-weight:600;font-size:15px;cursor:pointer}.imp .row3 button.pri{background:var(--g);color:#fff}
.imp-add textarea{width:100%;min-height:80px;border:1px solid var(--line);border-radius:12px;padding:10px 12px;font:inherit;font-size:16px}.compose select{width:100%;min-height:44px;border:1px solid var(--line);border-radius:12px;padding:0 10px;font:inherit;font-size:16px;background:#fff}
.chips{display:flex;gap:6px;overflow-x:auto;margin:4px 0 12px;padding-bottom:2px;scrollbar-width:none}.chips button{flex:none;min-height:44px;border-radius:999px;border:1px solid var(--line);background:#fff;color:var(--g);padding:0 12px;font-size:14px;cursor:pointer}.chips button[aria-pressed=true]{background:var(--g);color:#fff;border-color:var(--g)}
.archbar{display:flex;justify-content:space-between;align-items:center;gap:8px;margin:6px 2px 10px}.archbar button{min-height:44px;border-radius:999px;border:1px solid var(--line);background:var(--p);color:var(--g);padding:0 14px;font-size:14px;cursor:pointer}.lead{overflow-wrap:anywhere;background:var(--p);border-radius:14px;padding:12px 14px;margin-bottom:8px}.lead .top{display:flex;justify-content:space-between;gap:8px;font-weight:700}.lead .m{color:var(--m);font-size:13px}
.bars{display:grid;grid-template-columns:repeat(14,1fr);gap:4px;align-items:end;height:120px;margin:8px 0 4px}.bars div{display:flex;flex-direction:column-reverse;gap:2px;height:100%}.bars i{display:block;background:#C9B79E;border-radius:3px 3px 0 0;min-height:1px}.bars i.bk2{background:var(--g)}
.legend{display:flex;gap:14px;font-size:13px;color:var(--m)}.legend span::before{content:"";display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:5px;background:#C9B79E;vertical-align:-1px}.legend span.g::before{background:var(--g)}
.toast{position:fixed;left:50%;bottom:24px;transform:translateX(-50%);background:var(--g);color:#fff;padding:12px 18px;border-radius:999px;z-index:30;display:none;max-width:90vw}
.muted{color:var(--m);font-size:14px}.err{background:#F7E1E4;color:var(--bad);padding:12px;border-radius:12px}
</style></head><body>
<header><div class="row"><h1>Unique Spa House</h1><span class="me">__WHO__</span><form method="post" action="/logout"><button>Switch user</button></form></div>
<nav><button data-tab="today" aria-current="page">Calendar</button><button data-tab="enq">Enquiries</button><button data-tab="find">Find</button><button data-tab="imp" data-owner hidden>Improve</button><button data-tab="team" data-owner hidden>Team</button></nav></header>
<main class="wrap">
<section id="today"><div class="daybar"><button id="prev" aria-label="Previous day">‹</button><input type="date" id="date" aria-label="Day"><button id="next" aria-label="Next day">›</button></div>
<div id="nextbox"></div><div class="chips" id="chips" role="group" aria-label="Therapist"></div><div id="cal"><div class="empty">Loading…</div></div></section>
<section id="enq" hidden><div id="enqbox"><div class="empty">Loading…</div></div></section>
<section id="imp" hidden><div id="impbox"><div class="empty">Loading…</div></div></section>
<section id="team" hidden><div id="teambox"><div class="empty">Loading…</div></div></section>
<section id="find" hidden><form id="findf" class="sec"><h3>Find a client</h3><p class="muted">Type their full email or phone number.</p><input type="search" id="q" placeholder="name@email.com or (858) 555-0100" autocomplete="off"><div style="height:10px"></div><button class="big">Search</button></form><div id="findres"></div></section>
</main>
<div class="sheet" id="sheet" role="dialog" aria-modal="true" aria-label="Client"><div class="in" id="sheetin"></div></div>
<div class="toast" id="toast" role="status"></div>
<script>
const $=s=>document.querySelector(s),TZ='America/Los_Angeles';
const e=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const tm=t=>new Date(t).toLocaleTimeString('en-US',{timeZone:TZ,hour:'numeric',minute:'2-digit'});
const dt=t=>new Date(t).toLocaleDateString('en-US',{timeZone:TZ,weekday:'short',month:'short',day:'numeric',year:'numeric'});
const laDay=t=>new Date(t).toLocaleDateString('en-CA',{timeZone:TZ});
async function api(p,o={}){const r=await fetch(p,{...o,headers:{'x-staff':'1','content-type':'application/json',...(o.headers||{})}});if(r.status===401){location.reload();throw 0}const j=await r.json().catch(()=>({error:'Bad response'}));if(!r.ok)throw new Error(j.error||'Error');return j}
function toast(m){const t=$('#toast');t.textContent=m;t.style.display='block';clearTimeout(t._t);t._t=setTimeout(()=>t.style.display='none',3500)}
const pg=p=>String(p||'').replace(/^\\//,'').split('/').pop().replace(/-/g,' ')||'home';
const svcName=x=>String(x||'').replace(/[,·]?\\s*\\(?\\d{1,3}(\\s*[-–]\\s*\\d{1,3})?\\s*min(ute)?s?\\)?/gi,'').replace(/\\s{2,}/g,' ').trim();
const svcList=b=>e([...new Set((b.services||[]).map(svcName))].join(', '));
const AG={signed:['ok','Agreement signed'],started:['warn','Agreement started, not signed'],none:['bad','New agreement not signed']};
function badges(b){const a=AG[b.agreement?.status||'none'];let h='<span class="b '+a[0]+'">'+a[1]+'</span>';
 if(b.card===true)h+='<span class="b ok">Card on file</span>';else if(b.card===false)h+='<span class="b warn">No card on file</span>';
 if(b.agreement&&b.agreement.status!=='signed'&&b.reminders&&b.reminders.length)h+='<span class="b">Agreement sent ×'+b.reminders.length+'</span>';if(b.firstVisit)h+='<span class="b">New client</span>';if(b.web&&b.web.pages.length)h+='<span class="b warn">Browsing: '+e(b.web.pages.map(pg).join(', '))+'</span>';if(b.enquiries&&b.enquiries.length)h+='<span class="b warn">Enquired: '+e([...new Set(b.enquiries.map(q=>q.interest))].slice(0,3).join(', '))+'</span>';if(b.location)h+='<span class="b">'+e(b.location)+'</span>';return h}
let state={day:laDay(Date.now()),who:'all',data:null};
const ROLE='__ROLE__',KIND='__KIND__';
if(ROLE==='owner')document.querySelectorAll('[data-owner]').forEach(x=>x.hidden=false);
// till use: a PIN sign-in locks after 10 minutes with no taps
if(KIND==='pin'){let idle;const arm=()=>{clearTimeout(idle);idle=setTimeout(()=>{const f=document.createElement('form');f.method='post';f.action='/logout';document.body.appendChild(f);f.submit()},600000)};['click','keydown','touchstart','scroll'].forEach(ev=>document.addEventListener(ev,arm,{passive:true}));arm()}
// team (owners only)
async function loadTeam(){$('#teambox').innerHTML='<div class="empty">Loading…</div>';try{renderTeam(await api('/api/team'))}catch(x){if(x)$('#teambox').innerHTML='<div class="err">'+e(x.message)+'</div>'}}
function renderTeam(d){let h='<div class="sec"><h3>This device</h3>'+(d.device?'<p>PIN sign-in is <b>on</b> here ('+e(d.device.label)+'). Team members tap their name and enter their PIN.</p><div class="acts"><button data-dev="forget" style="grid-column:1/-1">Turn off PIN sign-in on this device</button></div>':'<p>Turn this on for the front-desk device so the team can sign in with their name and PIN.</p><input type="search" id="devlabel" placeholder="Name this device, e.g. Front desk Mission Valley" maxlength="40"><div class="acts"><button class="pri" data-dev="enroll" style="grid-column:1/-1">Use this device for PIN sign-in</button></div>')+'</div>';
 h+='<div class="sec"><h3>Set up a team phone</h3><p>Make a link, then text it to the team member. They tap it once on their phone, then sign in with their name and PIN. No email needed. Each link works once.</p><input type="search" id="lnklabel" placeholder="Whose phone? e.g. Anna phone" maxlength="40"><div class="acts"><button class="pri" id="mklink" style="grid-column:1/-1">Make a set-up link</button></div><div id="lnkout"></div><div class="acts"><button id="cxlinks" style="grid-column:1/-1">Cancel unused set-up links</button></div></div>';
 h+='<div class="sec"><h3>Team</h3>'+(d.members.length?'<ul class="hist">'+d.members.map(m=>'<li><b>'+e(m.name)+'</b> · '+(m.role==='owner'?'Owner':'Staff')+(m.hasPin?'':' · no PIN')+'<div class="acts"><button data-act="pin" data-id="'+e(m.id)+'">New PIN</button><button data-act="role" data-id="'+e(m.id)+'" data-role="'+(m.role==='owner'?'staff':'owner')+'">Make '+(m.role==='owner'?'staff':'owner')+'</button><button data-act="remove" data-id="'+e(m.id)+'" style="grid-column:1/-1">Remove</button></div></li>').join('')+'</ul>':'<p class="muted">No one yet. Add yourself first.</p>')+'</div>';
 h+='<form class="sec" id="addf"><h3>Add a team member</h3><input type="search" id="nm" list="sqnames" placeholder="Name" maxlength="40" autocomplete="off"><datalist id="sqnames">'+d.suggestions.map(n=>'<option value="'+e(n)+'">').join('')+'</datalist><div style="height:8px"></div><input type="search" id="np" inputmode="numeric" pattern="[0-9]{4}" maxlength="4" placeholder="4-digit PIN" autocomplete="off"><div style="height:8px"></div><label class="muted"><input type="checkbox" id="no"> Owner (sees owner-only features)</label><div style="height:10px"></div><button class="big">Add</button><p class="muted">Tell them their PIN in person. They cannot see or change it here.</p></form>';
 $('#teambox').innerHTML=h;
 const post=async(body)=>{try{await api('/api/team',{method:'POST',body:JSON.stringify(body)});toast('Saved');loadTeam()}catch(x){if(x)toast(x.message)}};
 $('#addf').onsubmit=ev=>{ev.preventDefault();post({action:'add',name:$('#nm').value,pin:$('#np').value,role:$('#no').checked?'owner':'staff'})};
 $('#teambox').querySelectorAll('[data-act]').forEach(b=>b.onclick=()=>{const id=b.dataset.id;if(b.dataset.act==='pin'){const p=prompt('New 4-digit PIN');if(p)post({action:'pin',id,pin:p.trim()})}else if(b.dataset.act==='role')post({action:'role',id,role:b.dataset.role});else if(confirm('Remove this person?'))post({action:'remove',id})});
 $('#mklink').onclick=async()=>{try{const r=await api('/api/device',{method:'POST',body:JSON.stringify({action:'link',label:$('#lnklabel').value})});$('#lnkout').innerHTML='<p><b>'+e(r.label)+'</b> set-up link:</p><input type="search" id="lnkurl" readonly value="'+e(r.url)+'"><div class="acts"><button id="lnkcopy">Copy</button><button class="pri" id="lnkshare">Text it</button></div>';$('#lnkcopy').onclick=async()=>{try{await navigator.clipboard.writeText(r.url);toast('Copied')}catch{$('#lnkurl').select()}};$('#lnkshare').onclick=()=>{const m='Unique Spa House staff dashboard: tap this link on your phone, then sign in with your name and PIN. '+r.url;if(navigator.share)navigator.share({text:m}).catch(()=>{});else location.href='sms:?&body='+encodeURIComponent(m)}}catch(x){if(x)toast(x.message)}};
 $('#cxlinks').onclick=async()=>{if(!confirm('Cancel every unused set-up link?'))return;try{await api('/api/device',{method:'POST',body:JSON.stringify({action:'cancel-links'})});toast('Unused links cancelled');$('#lnkout').innerHTML=''}catch(x){if(x)toast(x.message)}};
 $('#teambox').querySelectorAll('[data-dev]').forEach(b=>b.onclick=async()=>{try{await api('/api/device',{method:'POST',body:JSON.stringify({action:b.dataset.dev,label:($('#devlabel')||{}).value||''})});toast(b.dataset.dev==='enroll'?'PIN sign-in is on for this device':'PIN sign-in is off for this device');loadTeam()}catch(x){if(x)toast(x.message)}})}
// tabs
document.querySelectorAll('nav button').forEach(b=>b.onclick=()=>{document.querySelectorAll('nav button').forEach(x=>x.removeAttribute('aria-current'));b.setAttribute('aria-current','page');['today','enq','find','imp','team'].forEach(id=>$('#'+id).hidden=id!==b.dataset.tab);if(b.dataset.tab==='enq')loadEnq();if(b.dataset.tab==='team')loadTeam();if(b.dataset.tab==='imp')loadImp()});
const IMPL={idea:'Idea',approved:'Approved','in progress':'In progress',waiting:'Waiting on owner',done:'Done'};let impF='open';
async function loadImp(){$('#impbox').innerHTML='<div class="empty">Loading…</div>';try{renderImp(await api('/api/imp'))}catch(x){if(x)$('#impbox').innerHTML='<div class="err">'+e(x.message)+'</div>'}}
function impPost(body,msg){return api('/api/imp',{method:'POST',body:JSON.stringify(body)}).then(d=>{if(msg)toast(msg);renderImp(d)}).catch(x=>{if(x)toast(x.message);loadImp()})}
function renderImp(d){const it=d.items||[],cnt=s=>it.filter(x=>x.status===s).length,open=it.filter(x=>x.status!=='done');
 const shown=impF==='open'?open:impF==='all'?it:it.filter(x=>x.status===impF);
 let h='<h2 style="font-size:26px;margin:6px 2px 4px">USH improvements</h2><p class="muted" style="margin:0 2px 12px">Owners only. '+open.length+' open, '+cnt('done')+' done.</p>';
 h+='<div class="sec imp-add"><h3>Add an improvement</h3><textarea id="impnew" placeholder="A few words is fine. AI writes it up when you add it." aria-label="New improvement"></textarea><div class="acts"><button class="pri" id="impgo" style="grid-column:1/-1">Add and write it up</button></div></div>';
 h+='<div class="chips">'+[['open','Open',open.length],['idea','Ideas',cnt('idea')],['approved','Approved',cnt('approved')],['in progress','In progress',cnt('in progress')],['waiting','Waiting',cnt('waiting')],['done','Done',cnt('done')],['all','All',it.length]].map(([k,l,n])=>'<button data-impf="'+k+'"'+(impF===k?' aria-pressed="true"':'')+'>'+l+' <b>'+n+'</b></button>').join('')+'</div>';
 h+=shown.length?shown.map(x=>'<div class="imp st-'+e(x.status.replace(' ','-'))+'" data-id="'+e(x.id)+'"><div class="top"><span>'+(x.g?'<small>'+e(x.g)+'</small> ':'')+e(x.title)+'</span><span class="b st">'+e(IMPL[x.status]||x.status)+'</span></div><div class="det">'+e(x.detail||'').replace(/\\n/g,'<br>')+'</div><div class="m">Added by '+e(x.by||'')+', '+dt(x.at)+(x.approvedBy?'. Approved by '+e(x.approvedBy):'')+(x.ai?'. Written up by AI':'')+'</div><div class="row3">'+(x.status==='idea'||x.status==='waiting'?'<button class="pri" data-ia="approve">Approve</button>':'')+'<button data-ia="edit">Edit</button><button data-ia="delete">Delete</button></div></div>').join(''):'<div class="empty">Nothing here.</div>';
 $('#impbox').innerHTML=h;
 $('#impgo').onclick=async()=>{const t=$('#impnew').value.trim();if(t.length<5){toast('Write a few words first');return}$('#impgo').disabled=true;$('#impgo').textContent='Writing it up…';await impPost({action:'add',text:t},'Added');};
 $('#impbox').querySelectorAll('[data-impf]').forEach(b=>b.onclick=()=>{impF=b.dataset.impf;renderImp(d)});
 $('#impbox').querySelectorAll('[data-ia]').forEach(b=>b.onclick=()=>{const card=b.closest('.imp'),id=card.dataset.id,x=it.find(y=>y.id===id),a=b.dataset.ia;
  if(a==='approve')return impPost({action:'approve',id},'Approved');
  if(a==='delete'){if(confirm('Delete this improvement?'))impPost({action:'delete',id},'Deleted');return}
  card.innerHTML='<div class="compose"><input id="ie-t" value="'+e(x.title)+'" aria-label="Title"><textarea id="ie-d" aria-label="Details">'+e(x.detail||'')+'</textarea><select id="ie-s" aria-label="Status">'+(d.statuses||[]).map(s=>'<option value="'+e(s)+'"'+(s===x.status?' selected':'')+'>'+e(IMPL[s]||s)+'</option>').join('')+'</select><div class="row2"><button id="ie-x">Cancel</button><button class="pri" id="ie-ok">Save</button></div></div>';
  $('#ie-x').onclick=()=>renderImp(d);$('#ie-ok').onclick=()=>impPost({action:'edit',id,title:$('#ie-t').value,detail:$('#ie-d').value,status:$('#ie-s').value},'Saved')})}
// calendar
$('#date').value=state.day;
$('#date').onchange=()=>{state.day=$('#date').value||laDay(Date.now());loadDay()};
const shift=n=>{const d=new Date(state.day+'T12:00:00Z');d.setUTCDate(d.getUTCDate()+n);state.day=d.toISOString().slice(0,10);$('#date').value=state.day;loadDay()};
$('#prev').onclick=()=>shift(-1);$('#next').onclick=()=>shift(1);
async function loadDay(){$('#cal').innerHTML='<div class="empty">Loading…</div>';$('#nextbox').innerHTML='';
 try{state.data=await api('/api/day?date='+state.day);renderDay()}catch(x){if(x)$('#cal').innerHTML='<div class="err">'+e(x.message)+'</div>'}}
function renderDay(){const d=state.data,now=Date.now(),live=d.bookings.filter(b=>!/^CANCELLED|^DECLINED/.test(b.status));
 const teams=[{id:'all',name:'Everyone'},...d.team];if(!teams.some(t=>t.id===state.who))state.who='all';
 $('#chips').innerHTML=teams.map(t=>'<button data-id="'+e(t.id)+'" aria-pressed="'+(t.id===state.who)+'">'+e(t.name)+(t.id==='all'?'':' · '+live.filter(b=>b.team.includes(t.id)).length)+'</button>').join('');
 $('#chips').querySelectorAll('button').forEach(b=>b.onclick=()=>{state.who=b.dataset.id;renderDay()});
 // next in: per therapist, the next upcoming (or in-progress) client, today only
 if(d.day===laDay(now)){const nx=[];for(const t of d.team){if(state.who!=='all'&&t.id!==state.who)continue;const b=live.filter(x=>x.team.includes(t.id)&&x.end>now).sort((a,b)=>a.start-b.start)[0];if(b&&!nx.includes(b))nx.push(b)}
  const un=live.filter(x=>!x.team.length&&x.end>now)[0];if(un&&state.who==='all')nx.push(un);nx.sort((a,b)=>a.start-b.start);
  $('#nextbox').innerHTML=nx.length?'<div class="next"><h2>Next in</h2>'+nx.slice(0,6).map(b=>{const mins=Math.round((b.start-now)/60000);const st=(b.agreement&&b.agreement.status)||'none',tt=tm(b.start).split(' ');return '<div class="item" data-c="'+e(b.customerId)+'"><div class="row"><div class="t">'+e(tt[0])+'<small>'+e(tt[1]||'')+'</small></div><div class="main"><div class="who"><span>'+e(b.customerName)+'</span><span class="when'+(mins>0?'':' now')+'">'+(mins>0?'in '+(mins>=60?Math.floor(mins/60)+' h '+mins%60+' min':mins+' min'):'In room')+'</span></div><div class="svc"><span>'+svcList(b)+'</span><b>'+b.minutes+' min</b></div><div class="ther">'+e(b.teamNames.join(', '))+'</div>'+(b.enquiries&&b.enquiries.length?'<div class="more">Also asked about: '+e([...new Set(b.enquiries.map(q=>q.interest))].slice(0,3).join(', '))+'</div>':'')+'</div></div>'+(st==='signed'?'':'<div class="alert'+(st==='started'?' warn':'')+'">'+(st==='started'?'<span>Agreement not finished</span><span>Resend ›</span>':'<span>Agreement NOT signed</span><span>Send ›</span>')+'</div>')+'</div>'}).join('')+'</div>':''}
 const groups=state.who==='all'?[...d.team.filter(t=>live.some(b=>b.team.includes(t.id))||d.team.length<=6),{id:'',name:'No therapist set'}]:d.team.filter(t=>t.id===state.who);
 let h='<div class="cols">';let any=0;
 for(const g of groups){const list=d.bookings.filter(b=>g.id?b.team.includes(g.id):!b.team.length);if(!g.id&&!list.length)continue;any+=list.length;
  h+='<div class="col"><h3>'+e(g.name)+'<small>'+list.filter(b=>!/^CANCELLED|^DECLINED/.test(b.status)).length+' booked</small></h3>';
  h+=list.length?list.map(b=>{const cx=/^CANCELLED|^DECLINED/.test(b.status),cls=cx?'cx':b.end<now?'done':b.start<=now?'now':'';
   return '<button class="bk '+cls+'" data-c="'+e(b.customerId)+'"><div class="top"><span>'+tm(b.start)+'–'+tm(b.end)+'</span><span>'+e(b.customerName)+'</span></div><div class="svc">'+svcList(b)+' · '+b.minutes+' min'+(cx?' · cancelled':b.status==='NO_SHOW'?' · no-show':b.status==='PENDING'?' · pending':'')+'</div><div class="badges">'+badges(b)+'</div>'+(b.note?'<div class="muted" style="margin-top:6px">“'+e(b.note)+'”</div>':'')+'</button>'}).join(''):'<div class="empty">No bookings</div>';
  h+='</div>'}
 h+='</div>';$('#cal').innerHTML=any||groups.length?h:'<div class="empty">No bookings this day.</div>';
 document.querySelectorAll('[data-c]').forEach(x=>x.onclick=()=>x.dataset.c&&openClient(x.dataset.c))}
// client sheet
const sheet=$('#sheet');sheet.onclick=ev=>{if(ev.target===sheet)close()};document.addEventListener('keydown',ev=>{if(ev.key==='Escape')close()});
function close(){sheet.classList.remove('open');document.body.style.overflow=''}
async function openClient(id){sheet.classList.add('open');document.body.style.overflow='hidden';$('#sheetin').innerHTML='<button class="x" aria-label="Close">×</button><div class="empty">Loading…</div>';$('#sheetin .x').onclick=close;
 try{const c=await api('/api/client?id='+encodeURIComponent(id));renderClient(c)}catch(x){if(x)$('#sheetin').innerHTML='<button class="x" aria-label="Close">×</button><div class="err">'+e(x.message)+'</div>';$('#sheetin .x').onclick=close}}
function renderClient(c){const p=c.customer,a=AG[c.agreement.status]||AG.none,now=Date.now();
 const past=c.history.filter(b=>b.start<now&&!/^CANCELLED|^DECLINED/.test(b.status)),up=c.history.filter(b=>b.start>=now&&!/^CANCELLED|^DECLINED/.test(b.status)).reverse();
 const sent=(c.agreement.sent||[]).map(s=>(s.via==='sms'?'Text':'Email')+' sent '+dt(s.at)+' '+tm(s.at)+' by '+e(s.by)+(s.dry?' (test mode)':'')).join('<br>');
 let h='<button class="x" aria-label="Close">×</button><h2 style="font-size:26px">'+e(p.name)+'</h2><div class="muted" id="visits">'+(p.since?'Client since '+dt(p.since):'')+'</div>';
 h+='<div class="acts">'+(p.phone?'<a href="tel:'+e(p.phone)+'">Call</a><a href="sms:'+e(p.phone)+'">Message</a>':'')+(p.email?'<a href="mailto:'+e(p.email)+'" style="grid-column:1/-1">'+e(p.email)+'</a>':'')+'</div>';
 h+='<div class="sec" id="sales" data-cid="'+e(p.id)+'"><h3>How to help this client</h3><p class="muted">Loading…</p></div>';
 h+='<div class="sec"><h3>Documents on file</h3><div class="badges"><span class="b '+a[0]+'">'+a[1]+(c.agreement.at?' · '+dt(c.agreement.at):'')+'</span>'+(c.card===true?'<span class="b ok">Card on file</span>':c.card===false?'<span class="b warn">No card on file</span>':'')+'</div>';
 if(c.agreement.status!=='signed'){h+='<p class="muted" style="margin:10px 0 0">Send them the agreement link (1 minute on their phone).</p><div class="acts"><button class="pri" data-send="email" '+(p.email?'':'disabled')+'>Email agreement</button><button data-send="sms" '+(p.phone&&c.texting?'':'disabled')+'>Text agreement</button></div>'+(!c.texting?'<p class="muted">Texting switches on once the Quo key is added.</p>':'')}
 if(sent)h+='<p class="muted" style="margin:10px 0 0">'+sent+'</p>';
 if((c.agreement.auto||[]).length)h+='<p class="muted" style="margin:10px 0 0">Sent automatically:<br>'+c.agreement.auto.map(a=>e(a.label)+(a.at?' · '+dt(a.at)+' '+tm(a.at):'')+' (visit '+dt(a.visit)+')').join('<br>')+'</p>';
 h+='</div>';
 if(p.note)h+='<div class="sec"><h3>Notes</h3><div style="white-space:pre-wrap">'+e(p.note)+'</div></div>';
 if(up.length)h+='<div class="sec"><h3>Coming up</h3><ul class="hist">'+up.map(b=>'<li><b>'+svcList(b)+'</b> · '+b.minutes+' min<div class="d">'+dt(b.start)+' '+tm(b.start)+' · '+e(b.teamNames.join(', '))+(b.location?' · '+e(b.location):'')+'</div></li>').join('')+'</ul></div>';
 h+='<div class="sec"><h3>Treatment history (all time)</h3><ul class="hist" id="histlist"></ul><p class="muted" id="histmore"></p></div>';
 if(c.leads.length)h+='<div class="sec"><h3>Website enquiries</h3><ul class="hist">'+c.leads.map(l=>'<li><b>'+e(l.interest)+'</b><div class="d">'+e(l.at.slice(0,10))+' · '+e(l.source)+(l.notes?' · '+e(l.notes):'')+'</div></li>').join('')+'</ul></div>';
 h+='<div class="sec" id="comms" data-cid="'+e(p.id)+'"><h3>Texts, calls and emails</h3><p class="muted">Loading…</p></div>';
 h+='<p class="muted">Med spa (Vagaro) visits are not shown here.</p>';
 $('#sheetin').innerHTML=h;$('#sheetin .x').onclick=close;
 loadHistory(c,p);loadSales(p);loadComms(p);
 $('#sheetin').querySelectorAll('[data-send]').forEach(btn=>btn.onclick=async()=>{const via=btn.dataset.send;btn.disabled=true;btn.textContent='Sending…';
  try{const r=await api('/api/send',{method:'POST',body:JSON.stringify({customerId:p.id,via})});toast((via==='sms'?'Text':'Email')+(r.dry?' ready (test mode, not sent)':' sent'));btn.textContent='Sent ✓';
   const c2=await api('/api/client?id='+encodeURIComponent(p.id));renderClient(c2)}catch(x){if(x){toast(x.message);btn.disabled=false;btn.textContent=via==='sms'?'Text agreement':'Email agreement'}}})}
function histLi(b){const cx=/^CANCELLED|^DECLINED/.test(b.status);return '<li'+(cx?' style="opacity:.55"':'')+'><b>'+svcList(b)+'</b> · '+b.minutes+' min'+(cx?' · cancelled':b.status==='NO_SHOW'?' · no-show':'')+'<div class="d">'+dt(b.start)+' · '+e(b.teamNames.join(', '))+(b.location?' · '+e(b.location):'')+'</div></li>'}
async function loadHistory(c,p){const now=Date.now(),token=Symbol();openClient.token=token;let all=c.history.filter(b=>b.start<now);
 const draw=(done)=>{if(openClient.token!==token||!$('#histlist'))return false;all.sort((a,b)=>b.start-a.start);const v=all.filter(b=>!/^CANCELLED|^DECLINED|NO_SHOW/.test(b.status));
  $('#histlist').innerHTML=all.length?all.map(histLi).join(''):'';$('#visits').textContent=(p.since?'Client since '+dt(p.since)+' · ':'')+v.length+' visit'+(v.length===1?'':'s')+(done?' in total':' so far');
  $('#histmore').textContent=done?(all.length?'':'No visits on record.'):'Loading older visits…';return true};
 draw(false);
 for(let y=1;y<=15;y++){const winStart=now-(y+1)*365*86400000;if(now-y*365*86400000<c.olderFrom-30*86400000)break;
  try{const r=await api('/api/history?id='+encodeURIComponent(p.id)+'&year='+y);all=all.concat(r.history)}catch(x){if(!x)return;break}
  if(!draw(false))return}
 draw(true)}
async function loadSales(p){try{const d=await api('/api/sales?id='+encodeURIComponent(p.id));const el=$('#sales');if(!el||el.dataset.cid!==p.id)return;const f=d.facts||{};
 let h='<h3>How to help this client</h3>';
 if(f.spend)h+='<div class="badges" style="margin-bottom:8px"><span class="b ok">Spent '+e(f.spend)+'</span><span class="b">'+f.orders+' card payment'+(f.orders===1?'':'s')+' linked</span>'+(f.avg?'<span class="b">Avg '+e(f.avg)+'</span>':'')+(f.every?'<span class="b">Every ~'+f.every+' days</span>':'')+'</div>';
 h+=d.tips.length?'<ul style="margin:0;padding-left:20px">'+d.tips.map(t=>'<li style="margin-bottom:6px">'+e(t)+'</li>').join('')+'</ul>':'<p class="muted">Nothing special to flag.</p>';
 const w=d.web||{};if(w.visits)h+='<p class="muted" style="margin:10px 0 4px">On the website: '+w.visits+' visit'+(w.visits>1?'s':'')+', last '+dt(w.last)+(w.book?' · tapped Book '+w.book+'×':'')+'</p><div class="badges">'+w.pages.map(x=>'<span class="b">'+e(pg(x.path))+' ×'+x.n+'</span>').join('')+'</div>';
 if(f.top&&f.top.length)h+='<p class="muted" style="margin:10px 0 4px">Buys most</p><div class="badges">'+f.top.map(t=>'<span class="b">'+e(t.name)+' ×'+t.qty+'</span>').join('')+'</div>';
 el.innerHTML=h}catch(x){const el=$('#sales');if(x&&el&&el.dataset.cid===p.id)el.innerHTML='<h3>How to help this client</h3><p class="muted">'+e(x.message)+'</p>'}}
async function loadComms(p){try{const d=await api('/api/comms?id='+encodeURIComponent(p.id));const el=$('#comms');if(!el||el.dataset.cid!==p.id)return;
 const lab={text:'Text',call:'Call',email:'Email'};
 el.innerHTML='<h3>Texts, calls and emails</h3>'+(d.items.length?'<ul class="hist">'+d.items.map(x=>'<li><b>'+lab[x.kind]+(x.dir==='incoming'?' from them':' to them')+'</b>'+(x.kind==='call'?' · '+(x.secs?Math.round(x.secs/60)+' min':e(x.status||'')):'')+'<div class="d">'+dt(x.at)+' '+tm(x.at)+'</div>'+(x.text?'<div style="white-space:pre-wrap;font-size:14px">'+e(x.text)+'</div>':'')+'</li>').join('')+'</ul>':'<p class="muted">'+e(d.note||'No texts or calls on the spa line yet.')+'</p>')}
 catch(x){const el=$('#comms');if(x&&el&&el.dataset.cid===p.id)el.innerHTML='<h3>Texts, calls and emails</h3><p class="muted">'+e(x.message)+'</p>'}}
// enquiries
let enqData=null;async function loadEnq(){if(enqData)renderEnq(enqData);else $('#enqbox').innerHTML='<div class="empty">Loading…</div>';try{const d=await api('/api/enquiries');enqData=d;renderEnq(d)}catch(x){if(x)$('#enqbox').innerHTML='<div class="err">'+e(x.message)+'</div>'}}
function renderEnq(d){const H2=t=>'<h2 style="font-size:22px;margin:18px 2px 8px">'+t+'</h2>';let h='';
 // 1. people to follow up, most useful first
 const pitch=l=>!l.customerId&&/whatsapp|\bseo\b|backlink|google maps|your (listing|rating|website|business)|reviews|founder|marketing|grow your|discover new customers|job openings|free trial|set it up|agency|\bwww\.|https?:/i.test((l.notes||'')+' '+(l.interest||''));
 const rank=l=>pitch(l)?3:l.booked===false?0:l.booked===null||l.booked===undefined?1:2;const all=d.leads.slice().sort((a,b)=>rank(a)-rank(b));const leads=all.filter(l=>!l.archived),archived=all.filter(l=>l.archived),pitches=leads.filter(pitch);const todo=leads.filter(l=>l.booked!==true&&!pitch(l)).length;
 h+=H2('Enquiries to follow up'+(todo?' · '+todo:''))+'<p class="muted" style="margin:0 2px 8px">Website enquiries from the last 30 days. Not booked yet come first.</p><!--ARCHBAR-->';
 h+=leads.length?leads.map(l=>'<div class="lead'+(pitch(l)?' sp':'')+'"><div class="top"><span>'+e(l.name)+'</span>'+(pitch(l)?'<span class="b">Likely sales pitch</span>':l.booked===true?'<span class="b ok">Booked</span>':l.booked===false?'<span class="b bad">Not booked</span>':'<span class="b">Not in Square</span>')+'</div><div><b>'+e(l.interest)+'</b>'+(l.location?' · '+e(l.location):'')+(l.preferred_datetime?' · wants '+e(l.preferred_datetime):'')+(l.party_size?' · '+l.party_size+' people':'')+'</div><div class="m">'+e(l.at.slice(0,16).replace('T',' '))+' · '+e(l.source)+'</div>'+(l.notes?'<div class="m">“'+e(pitch(l)?l.notes.slice(0,90)+'…':l.notes)+'”</div>':'')+(pitch(l)?'':sentLine(l)+'<div class="acts">'+contactBtns(l.contact,l.id)+(l.customerId?'<button data-c="'+e(l.customerId)+'" style="grid-column:1/-1">Open client</button>':'')+'</div><div class="compose" id="cp-'+e(l.id)+'" hidden></div>')+'<div class="tools"><button data-la="archive" data-id="'+e(l.id)+'">Archive</button></div></div>').join(''):'<div class="empty">No enquiries to follow up.</div>';
 if(pitches.length)h=h.replace('<!--ARCHBAR-->','<div class="archbar"><span class="muted">'+pitches.length+' likely sales pitch'+(pitches.length>1?'es':'')+'</span><button data-la="archive-pitches" data-ids="'+e(pitches.map(l=>l.id).join(','))+'">Archive all sales pitches</button></div>');
 if(archived.length)h+='<div class="archbar"><span class="muted">Archived · '+archived.length+'</span><button data-la="toggle-arch">'+(showArch?'Hide':'Show')+'</button></div>'+(showArch?archived.map(l=>'<div class="lead sp"><div class="top"><span>'+e(l.name)+'</span><span class="m">'+e(l.interest||'')+'</span></div><div class="m">'+e(l.at.slice(0,10))+' · archived by '+e(l.archived.by||'')+'</div><div class="tools"><button data-la="unarchive" data-id="'+e(l.id)+'">Restore</button></div></div>').join(''):'');
 // 2. known clients browsing the website (only when there are any)
 const w=d.web||{visitors:0,views:0,books:0,top:[],known:[]};
 if(w.known.length)h+=H2('Clients on the website this week')+w.known.map(k=>'<div class="lead"><div class="top"><span>'+e(k.name)+'</span><span class="m">'+dt(k.last)+' '+tm(k.last)+'</span></div><div>Looked at: <b>'+e(k.paths.map(pg).join(', ')||'home page')+'</b></div>'+(k.customerId?'<div class="acts"><button data-c="'+e(k.customerId)+'" style="grid-column:1/-1">Open client</button></div>':'')+'</div>').join('');
 // 3. unpaid orders
 const named=(d.drafts||[]).filter(o=>o.customerId),anon=(d.drafts||[]).filter(o=>!o.customerId),ac={};anon.forEach(o=>o.items.forEach(i=>ac[i]=(ac[i]||0)+1));
 if(named.length)h+=H2('Unfinished checkouts · '+named.length)+named.map(o=>'<div class="lead"><div class="top"><span>'+e(o.name||'Guest')+'</span><span class="b warn">'+e(o.total)+'</span></div><div><b>'+e(o.items.join(', '))+'</b></div><div class="m">'+e(String(o.at).slice(0,16).replace('T',' '))+(o.source?' · '+e(o.source):'')+'</div><div class="acts">'+contactBtns(o.phone||o.email||'')+'<button data-c="'+e(o.customerId)+'" style="grid-column:1/-1">Open client</button></div></div>').join('');
 // 4. numbers, last
 const tt=d.days.reduce((n,x)=>n+x.taps,0),bb=d.days.reduce((n,x)=>n+(x.booked||0),0),counting=tt>0||w.views>0;
 const max=Math.max(1,...d.days.map(x=>Math.max(x.taps,x.booked||0)));
 h+=H2('Numbers')+'<div class="sec"><h3>'+(counting?'Book taps vs bookings made':'Bookings made')+' · 14 days</h3>';
 h+='<div class="bars" aria-hidden="true">'+d.days.map(x=>'<div title="'+x.day+': '+(counting?x.taps+' taps, ':'')+(x.booked??'?')+' booked">'+(counting?'<i style="height:'+(x.taps/max*100)+'%"></i>':'')+'<i class="bk2" style="height:'+((x.booked||0)/max*100)+'%"></i></div>').join('')+'</div>';
 h+='<div class="legend">'+(counting?'<span>Taps '+tt+'</span>':'')+'<span class="g">Bookings '+(d.days[0].booked===null?'n/a':bb)+'</span></div>';
 if(counting)h+='<p class="muted" style="margin:8px 0 0">Taps are website visitors who opened booking. The gap is people who started and did not finish.</p>';
 if(d.byService.length)h+='<p class="muted" style="margin:12px 0 4px">Most tapped</p><div class="badges">'+d.byService.map(s=>'<span class="b">'+e(s.s)+' · '+s.n+'</span>').join('')+'</div>';
 if(d.other.length)h+='<p class="muted" style="margin:12px 0 4px">Other contact taps</p><div class="badges">'+d.other.map(s=>'<span class="b">'+e(s.event.replace(/_/g,' '))+' · '+s.n+'</span>').join('')+'</div>';
 h+='</div>';
 if(w.views>0)h+='<div class="sec"><h3>Website · 7 days</h3><div class="badges"><span class="b">'+w.visitors+' visitors</span><span class="b">'+w.views+' page views</span><span class="b">'+w.books+' Book taps</span></div>'+(w.top.length?'<p class="muted" style="margin:10px 0 4px">Most viewed</p><div class="badges">'+w.top.map(t=>'<span class="b">'+e(pg(t.path))+' ×'+t.n+'</span>').join('')+'</div>':'')+'</div>';
 if(!counting)h+='<div class="sec"><p class="muted" style="margin:0">Website tap and visit counting is not switched on yet, so started-but-not-finished bookings cannot be shown.</p></div>';
 if(anon.length)h+='<div class="sec"><p class="muted" style="margin:0 0 6px">'+anon.length+' unpaid Square orders in 14 days with no guest attached:</p><div class="badges">'+Object.entries(ac).sort((a,b)=>b[1]-a[1]).slice(0,8).map(([n,q])=>'<span class="b">'+e(n)+' ×'+q+'</span>').join('')+'</div></div>';
 $('#enqbox').innerHTML=h;$('#enqbox').querySelectorAll('[data-c]').forEach(x=>x.onclick=()=>openClient(x.dataset.c));
 $('#enqbox').querySelectorAll('[data-la]').forEach(x=>x.onclick=()=>leadAct(x))}
let showArch=false;
function sentLine(l){if(!l.sent||!l.sent.length)return '';const s=l.sent[0];return '<div class="sent">'+(s.via==='sms'?'Text':'Email')+' sent '+dt(s.at)+' '+tm(s.at)+' by '+e(s.by||'')+(s.dry?' (test mode)':'')+'</div>'}
async function reloadEnq(){enqData=null;await loadEnq()}
async function leadAct(x){const a=x.dataset.la;
 if(a==='toggle-arch'){showArch=!showArch;renderEnq(enqData);return}
 if(a==='archive'||a==='unarchive'||a==='archive-pitches'){try{await api('/api/lead',{method:'POST',body:JSON.stringify(a==='archive-pitches'?{action:'archive',ids:x.dataset.ids.split(',')}:{action:a,id:x.dataset.id})});toast(a==='unarchive'?'Restored':'Archived');reloadEnq()}catch(err){if(err)toast(err.message)}return}
 if(a==='draft'){const id=x.dataset.id,via=x.dataset.via,box=$('#cp-'+id);box.hidden=false;box.innerHTML='<div class="note">Writing a '+(via==='sms'?'text':'email')+'…</div>';
  try{const r=await api('/api/draft',{method:'POST',body:JSON.stringify({id,via})});
   box.innerHTML=(via==='email'?'<input id="sj-'+e(id)+'" value="'+e(r.subject||'')+'" aria-label="Subject">':'')+'<textarea id="tx-'+e(id)+'" aria-label="Message">'+e(r.text||'')+'</textarea><div class="note">'+(r.ai?'Written by AI from their enquiry. Check it and edit before sending.':'Check it and edit before sending.')+'</div><div class="row2"><button data-la="draft" data-id="'+e(id)+'" data-via="'+via+'">Rewrite</button><button class="pri" data-la="send" data-id="'+e(id)+'" data-via="'+via+'">Send '+(via==='sms'?'text':'email')+'</button></div>';
   box.querySelectorAll('[data-la]').forEach(y=>y.onclick=()=>leadAct(y))}catch(err){box.innerHTML='<div class="note">'+e(err&&err.message||'Could not write a draft.')+'</div>'}return}
 if(a==='send'){const id=x.dataset.id,via=x.dataset.via,tx=$('#tx-'+id),sj=$('#sj-'+id);if(!tx||tx.value.trim().length<5){toast('Write a message first');return}
  x.disabled=true;x.textContent='Sending…';try{const r=await api('/api/lead',{method:'POST',body:JSON.stringify({action:'send',id,via,text:tx.value,subject:sj?sj.value:''})});toast((via==='sms'?'Text':'Email')+(r.dry?' ready (test mode, not sent)':' sent'));reloadEnq()}catch(err){x.disabled=false;x.textContent='Send '+(via==='sms'?'text':'email');if(err)toast(err.message)}}}
function contactBtns(c,id){c=String(c||'');const em=(c.match(/[^@\\s,;]+@[^@\\s,;]+\\.[^@\\s,;]+/)||[])[0];const ph=(c.replace(/[^\\d+]/g,'').length>=10)?c.replace(/[^\\d+]/g,''):'';
 if(id)return (ph?'<a href="tel:'+e(ph)+'">Call</a><button class="pri" data-la="draft" data-id="'+e(id)+'" data-via="sms">Write a text</button>':'')+(em?'<button class="pri" data-la="draft" data-id="'+e(id)+'" data-via="email" style="grid-column:1/-1">Write an email</button>':'');
 return (ph?'<a href="tel:'+e(ph)+'">Call</a><a href="sms:'+e(ph)+'">Message</a>':'')+(em?'<a href="mailto:'+e(em)+'" style="grid-column:1/-1">Email</a>':'')}
// find
$('#findf').onsubmit=async ev=>{ev.preventDefault();$('#findres').innerHTML='<div class="empty">Searching…</div>';try{const d=await api('/api/find?q='+encodeURIComponent($('#q').value));
 $('#findres').innerHTML=d.results.length?d.results.map(r=>'<button class="bk" data-c="'+e(r.id)+'"><div class="top"><span>'+e(r.name)+'</span></div><div class="muted">'+e(r.email)+' '+e(r.phone)+'</div></button>').join(''):'<div class="empty">'+e(d.hint||'No client found.')+'</div>';
 $('#findres').querySelectorAll('[data-c]').forEach(x=>x.onclick=()=>openClient(x.dataset.c))}catch(x){if(x)$('#findres').innerHTML='<div class="err">'+e(x.message)+'</div>'}};
loadDay();setInterval(()=>{if(!document.hidden&&!sheet.classList.contains('open')&&!$('#today').hidden&&state.day===laDay(Date.now()))loadDay()},120000);
</script></body></html>`;
