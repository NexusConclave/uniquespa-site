// Unique Spa House: guest intake form -> pre-filled Documenso agreement -> signing page.
// GET /         big, simple, phone-first form
// POST /submit  creates the agreement from Documenso template, fills the answers in, returns the signing link
// Nothing is stored here and nothing is logged. Secret: DOCUMENSO_TOKEN. Vars: DOCUMENSO_BASE, TEMPLATE_ID, RECIPIENT_ID, AGREEMENT_DATA_ID + TEMPLATE_ITEM_ID (optional PDF swap).

const F = {
  fullName: 674, dob: 675, phone: 676, emName: 678, emPhone: 679, spa: 680,
  pregnant: 681, surgery: 682, heart: 683, clots: 684, diabetes: 685, cancer: 686, skin: 687, allergies: 688, medicine: 689, none: 690,
  details: 691, pressure: 692, focus: 693, oil: 694,
  parentName: 698, parentSig: 699,
};
const HEALTH = [
  ['pregnant', 'Pregnant, or might be'], ['surgery', 'Surgery, injury or cosmetic procedure in the last 6 months'],
  ['heart', 'Heart or blood pressure condition'], ['clots', 'Blood clots, varicose veins or a bleeding problem'],
  ['diabetes', 'Diabetes'], ['cancer', 'Cancer, now or in the past'],
  ['skin', 'Skin condition, rash, open wound or sunburn'], ['allergies', 'Allergies (oils, nuts, latex, scents, skincare)'],
  ['medicine', 'Taking medicine, incl. blood thinners or retinoids'], ['none', 'None of these'],
];

const clip = (s, n = 200) => String(s ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n);
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

function ageOn(dobIso, now = new Date()) {
  const [y, m, d] = dobIso.split('-').map(Number);
  let a = now.getUTCFullYear() - y;
  if (now.getUTCMonth() + 1 < m || (now.getUTCMonth() + 1 === m && now.getUTCDate() < d)) a--;
  return a;
}

async function submit(request, env) {
  let b;
  try { b = await request.json(); } catch { return json({ error: 'Please try again.' }, 400); }
  if (b.website) return json({ error: 'Please try again.' }, 400); // honeypot
  const name = clip(b.name, 120), email = clip(b.email, 254), dob = clip(b.dob, 10);
  if (!name || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || !/^\d{4}-\d{2}-\d{2}$/.test(dob)) return json({ error: 'Please add your name, email and date of birth.' }, 400);
  const age = ageOn(dob);
  if (!(age >= 0 && age < 120)) return json({ error: 'Please check your date of birth.' }, 400);
  if (age < 14) return json({ error: 'Guests must be 14 or older. Please call us on (858) 293-8900.' }, 400);
  const parentName = clip(b.parentName, 120);
  if (age < 18 && !parentName) return json({ error: 'Guests under 18 need a parent or guardian. Please add their name.' }, 400);

  const [y, m, d] = dob.split('-');
  const text = (id, v, blank = 'None given') => [{ id, type: 'text', value: v || blank }];
  const pick = (v, ok) => (ok.includes(v) ? v : '');
  const health = Array.isArray(b.health) ? b.health : [];
  const prefill = [
    ...text(F.fullName, name),
    ...text(F.dob, `${m}/${d}/${y}`),
    ...text(F.phone, clip(b.phone, 40)),
    ...text(F.emName, clip(b.emName, 80)),
    ...text(F.emPhone, clip(b.emPhone, 40)),
    ...text(F.spa, pick(b.spa, ['San Diego', 'Del Mar']), 'No preference'),
    ...HEALTH.filter(([k]) => health.includes(k)).map(([k]) => ({ id: F[k], type: 'checkbox', value: [''] })),
    ...text(F.details, clip(b.details, 300)),
    ...text(F.pressure, pick(b.pressure, ['Light', 'Medium', 'Firm']), 'No preference'),
    ...text(F.focus, clip(b.focus, 150)),
    ...text(F.oil, pick(b.oil, ['Scented', 'Unscented']), 'No preference'),
    ...text(F.parentName, age < 18 ? parentName : '', 'Not applicable (18 or over)'),
    ...(age < 18 ? [] : text(F.parentSig, '', 'Not applicable')),
  ];

  const base = env.DOCUMENSO_BASE, auth = { Authorization: env.DOCUMENSO_TOKEN, 'content-type': 'application/json' };
  const use = await fetch(`${base}/api/v2/template/use`, {
    method: 'POST', headers: auth,
    body: JSON.stringify({ templateId: Number(env.TEMPLATE_ID), recipients: [{ id: Number(env.RECIPIENT_ID), email, name }], distributeDocument: false, prefillFields: prefill,
      // Agreement PDF version (v3, Dec 2026): swap the template's PDF for the current one; same page layout, so the fields stay put.
      ...(env.AGREEMENT_DATA_ID && env.TEMPLATE_ITEM_ID ? { customDocumentData: [{ documentDataId: env.AGREEMENT_DATA_ID, envelopeItemId: env.TEMPLATE_ITEM_ID }] } : {}) }),
  });
  if (!use.ok) return json({ error: 'Something went wrong. Please call us on (858) 293-8900.', code: `use ${use.status}` }, 502);
  const doc = await use.json();
  const dist = await fetch(`${base}/api/v2/envelope/distribute`, {
    method: 'POST', headers: auth,
    body: JSON.stringify({ envelopeId: doc.envelopeId, meta: { distributionMethod: 'NONE', dateFormat: 'MM/dd/yyyy', timezone: 'America/Los_Angeles' } }),
  });
  if (!dist.ok) return json({ error: 'Something went wrong. Please call us on (858) 293-8900.', code: `dist ${dist.status}` }, 502);
  const url = ((await dist.json()).recipients || [])[0]?.signingUrl;
  if (!url || !url.startsWith(base + '/sign/')) return json({ error: 'Something went wrong. Please call us on (858) 293-8900.' }, 502);
  return json({ url });
}

const LOGO = `<svg viewBox="0 0 48 48" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" transform="translate(0 2)"><path d="M24 35C18.6 28.4 18.2 17.6 24 8c5.8 9.6 5.4 20.4 0 27z"/><path transform="rotate(-34 24 35)" d="M24 35C18.6 28.4 18.2 17.6 24 8c5.8 9.6 5.4 20.4 0 27z"/><path transform="rotate(34 24 35)" d="M24 35C18.6 28.4 18.2 17.6 24 8c5.8 9.6 5.4 20.4 0 27z"/></g></svg>`;
const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="robots" content="noindex"><meta name="theme-color" content="#341204"><title>Welcome | Unique Spa House</title>
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Instrument+Serif:ital@0;1&family=Bricolage+Grotesque:opsz,wght@12..96,400;12..96,600&display=swap" rel="stylesheet">
<style>
:root{--bg:#F2E8DA;--paper:#FAF6F0;--sand:#DCCFBF;--ink:#341204;--muted:#694E40;--ui:#80685A;--copper:#B4532A;--soft:#EADDCB}
*{box-sizing:border-box}html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--ink);font:18px/1.5 'Bricolage Grotesque',system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
.hero{background:var(--ink);color:var(--bg);padding:calc(18px + env(safe-area-inset-top)) 20px 30px;border-radius:0 0 28px 28px}
.brand{display:flex;align-items:center;gap:10px;font:20px/1 'Instrument Serif',Georgia,serif;letter-spacing:.3px;max-width:560px;margin:0 auto}
.brand svg{width:30px;height:30px;color:var(--bg)}
.hero h1{max-width:560px;margin:22px auto 6px;font:400 40px/1.05 'Instrument Serif',Georgia,serif}
.hero h1 em{font-style:italic;color:#E9C9A9}
.hero p{max-width:560px;margin:0 auto;color:#CDBBA9;font-size:17px}
main{max-width:560px;margin:0 auto;padding:22px 16px 130px}
.steps{display:flex;gap:8px;margin:0 0 18px;padding:0;list-style:none}
.steps li{flex:1;font-size:13px;color:var(--ui);text-align:center}
.steps li::before{content:"";display:block;height:5px;border-radius:3px;background:var(--sand);margin-bottom:6px;transition:background .3s}
.steps li.on{color:var(--ink);font-weight:600}.steps li.on::before{background:var(--copper)}
.step{display:none;animation:in .35s ease}.step.on{display:block}
@keyframes in{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}
@media (prefers-reduced-motion:reduce){.step{animation:none}}
.card{background:var(--paper);border-radius:22px;padding:22px 18px;margin-bottom:16px;box-shadow:0 1px 0 rgba(52,18,4,.04),0 10px 30px -18px rgba(52,18,4,.35)}
h2{font:400 30px/1.1 'Instrument Serif',Georgia,serif;margin:0 0 4px}
.sub{color:var(--muted);font-size:16px;margin:0 0 16px}
label{display:block;font-weight:600;font-size:16px;margin:18px 0 7px}
.opt{font-weight:400;color:var(--ui);font-size:14px}
input[type=text],input[type=email],input[type=tel],input[type=date],textarea{width:100%;font:inherit;padding:15px 16px;border:1.5px solid var(--sand);border-radius:14px;background:#fff;min-height:58px;color:var(--ink);-webkit-appearance:none;appearance:none}
input:focus,textarea:focus{outline:none;border-color:var(--copper);box-shadow:0 0 0 4px rgba(180,83,42,.15)}
.chips{display:grid;grid-template-columns:repeat(auto-fit,minmax(110px,1fr));gap:10px}
.chips button,.tile{font:inherit;min-height:58px;padding:12px 14px;border:1.5px solid var(--sand);border-radius:14px;background:#fff;color:var(--ink);cursor:pointer;transition:border-color .15s,background .15s}
.chips button[aria-pressed=true]{border-color:var(--ink);background:var(--ink);color:var(--bg);font-weight:600}
.tiles{display:grid;gap:10px}
.tile{display:flex;gap:14px;align-items:center;text-align:left;font-size:17px}
.tile i{flex:none;width:28px;height:28px;border:1.5px solid var(--ui);border-radius:9px;display:grid;place-items:center;font-style:normal;color:transparent;font-size:16px;transition:all .15s}
.tile[aria-pressed=true]{border-color:var(--ink);background:var(--soft)}
.tile[aria-pressed=true] i{background:var(--ink);border-color:var(--ink);color:var(--bg)}
.privacy{display:flex;gap:10px;align-items:flex-start;background:var(--soft);border-radius:14px;padding:12px 14px;font-size:15px;color:var(--muted);margin:0 0 16px}
.privacy b{color:var(--ink)}
.bar{position:fixed;left:0;right:0;bottom:0;background:rgba(242,232,218,.94);backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px);border-top:1px solid var(--sand);padding:12px 16px calc(12px + env(safe-area-inset-bottom))}
.bar div{max-width:560px;margin:0 auto;display:flex;gap:10px}
.btn{flex:1;font-family:inherit;font-size:19px;font-weight:600;min-height:58px;border-radius:999px;border:0;background:var(--ink);color:var(--bg);cursor:pointer}
.btn:disabled{opacity:.7}
.btn.back{flex:0 0 108px;background:transparent;color:var(--ink);border:1.5px solid var(--ui)}
.err{color:#9B2C1F;font-weight:600;min-height:1.4em;margin:6px 2px 0}.hp{position:absolute;left:-9999px}
.next{display:flex;gap:12px;align-items:center;color:var(--muted);font-size:15px;padding:4px 4px 0}
.next span{flex:none;width:34px;height:34px;border-radius:50%;background:var(--ink);color:var(--bg);display:grid;place-items:center;font:20px 'Instrument Serif',serif}
footer{text-align:center;color:var(--ui);font-size:13px;margin-top:22px}
</style></head><body>
<header class="hero"><div class="brand">${LOGO}<span>Unique Spa House</span></div>
<h1>Welcome. Let's get you <em>ready to relax.</em></h1><p>Three quick screens, about a minute. Then you just sign.</p></header>
<main>
<ol class="steps" aria-label="Progress"><li class="on">About you</li><li>Your health</li><li>Your comfort</li></ol>
<form id="f" novalidate>
<input class="hp" name="website" tabindex="-1" autocomplete="off" aria-hidden="true">
<section class="step on" data-step="0"><div class="card"><h2>About you</h2><p class="sub">So we know who's coming in.</p>
<label for="name">Full name</label><input id="name" name="name" type="text" autocomplete="name" required>
<label for="email">Email</label><input id="email" name="email" type="email" autocomplete="email" inputmode="email" required>
<label for="dob">Date of birth</label><input id="dob" name="dob" type="date" required>
<div id="parentBox" hidden><label for="parentName">Parent or guardian name <span class="opt">(guests under 18)</span></label><input id="parentName" name="parentName" type="text"></div>
<label for="phone">Phone <span class="opt">(optional)</span></label><input id="phone" name="phone" type="tel" autocomplete="tel" inputmode="tel">
<label>Which spa? <span class="opt">(optional)</span></label><div class="chips" data-one="spa"><button type="button" aria-pressed="false">San Diego</button><button type="button" aria-pressed="false">Del Mar</button></div>
</div></section>
<section class="step" data-step="1"><div class="card"><h2>Your health</h2><p class="sub">Tap any that apply. It helps your therapist keep you safe.</p>
<div class="privacy"><span aria-hidden="true">🔒</span><span><b>Private.</b> Only your therapist and the spa manager see this.</span></div>
<div class="tiles" data-many="health">${HEALTH.map(([k, t]) => `<button type="button" class="tile" data-v="${k}" aria-pressed="false"><i>✓</i>${t}</button>`).join('')}</div>
<label for="details">Anything else we should know? <span class="opt">(optional)</span></label><textarea id="details" name="details" rows="2"></textarea>
</div></section>
<section class="step" data-step="2"><div class="card"><h2>Your comfort</h2><p class="sub">All optional. Your therapist will check with you too.</p>
<label>Pressure</label><div class="chips" data-one="pressure"><button type="button" aria-pressed="false">Light</button><button type="button" aria-pressed="false">Medium</button><button type="button" aria-pressed="false">Firm</button></div>
<label>Oil</label><div class="chips" data-one="oil"><button type="button" aria-pressed="false">Unscented</button><button type="button" aria-pressed="false">Scented</button></div>
<label for="focus">Areas to focus on or avoid</label><input id="focus" name="focus" type="text">
<label for="emName">Emergency contact name</label><input id="emName" name="emName" type="text" autocomplete="off">
<label for="emPhone">Emergency contact phone</label><input id="emPhone" name="emPhone" type="tel" inputmode="tel" autocomplete="off">
</div><p class="next"><span>✎</span>Next, you'll see your agreement with these answers filled in. Just add your initials and signature.</p></section>
<p class="err" id="err" role="alert"></p>
</form>
<footer>Unique Spa House · (858) 293-8900</footer></main>
<div class="bar"><div><button class="btn back" id="back" type="button" hidden>Back</button><button class="btn" id="next" type="button">Continue</button></div></div>
<script>
const st={spa:'',pressure:'',oil:'',health:[]};let step=0;const steps=[...document.querySelectorAll('.step')],dots=[...document.querySelectorAll('.steps li')];
const $=id=>document.getElementById(id),err=$('err');
document.querySelectorAll('[data-one]').forEach(g=>g.addEventListener('click',e=>{const b=e.target.closest('button');if(!b)return;const k=g.dataset.one;st[k]=st[k]===b.textContent?'':b.textContent;g.querySelectorAll('button').forEach(x=>x.setAttribute('aria-pressed',x.textContent===st[k]))}));
document.querySelector('[data-many]').addEventListener('click',e=>{const b=e.target.closest('button');if(!b)return;const v=b.dataset.v;let h=st.health;
 if(h.includes(v))h=h.filter(x=>x!==v);else h=v==='none'?['none']:[...h.filter(x=>x!=='none'),v];st.health=h;
 document.querySelectorAll('[data-v]').forEach(x=>x.setAttribute('aria-pressed',h.includes(x.dataset.v)))});
function age(d){if(!d)return null;const [y,m,dd]=d.split('-').map(Number),n=new Date();let a=n.getFullYear()-y;if(n.getMonth()+1<m||(n.getMonth()+1===m&&n.getDate()<dd))a--;return a}
$('dob').addEventListener('change',()=>{const a=age($('dob').value);$('parentBox').hidden=!(a!==null&&a<18)});
function show(){steps.forEach((s,i)=>s.classList.toggle('on',i===step));dots.forEach((d,i)=>d.classList.toggle('on',i<=step));$('back').hidden=step===0;$('next').textContent=step===steps.length-1?'Review and sign':'Continue';err.textContent='';window.scrollTo({top:0,behavior:'smooth'})}
function check(){if(step!==0)return '';const n=$('name').value.trim(),e=$('email').value.trim(),d=$('dob').value,a=age(d);
 if(!n)return 'Please add your full name.';if(!/^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$/.test(e))return 'Please add a valid email.';if(!d)return 'Please add your date of birth.';
 if(a<14)return 'Guests must be 14 or older.';if(a<18&&!$('parentName').value.trim())return 'Please add a parent or guardian name.';return ''}
$('back').onclick=()=>{step--;show()};
$('next').onclick=async()=>{const m=check();if(m){err.textContent=m;return}if(step<steps.length-1){step++;show();return}
 const btn=$('next');btn.disabled=true;btn.textContent='Preparing your agreement…';
 const body={...Object.fromEntries(new FormData($('f'))),...st};
 try{const r=await fetch('/submit',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});const j=await r.json();
  if(j.url){location.href=j.url;return}err.textContent=j.error||'Something went wrong.'}catch(e){err.textContent='No connection. Please try again.'}
 btn.disabled=false;btn.textContent='Review and sign'};
</script></body></html>`;

export default {
  async fetch(request, env) {
    const u = new URL(request.url);
    if (request.method === 'GET' && u.pathname === '/') return new Response(PAGE, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex', 'content-security-policy': "default-src 'self'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'" } });
    if (request.method === 'POST' && u.pathname === '/submit') {
      if (!env.DOCUMENSO_TOKEN) return json({ error: 'Not set up yet.' }, 503);
      return submit(request, env);
    }
    return new Response('Not found', { status: 404 });
  },
};