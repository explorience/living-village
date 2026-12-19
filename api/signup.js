import { renderTemplate, fromAddrFor } from './_lib/emails.js';

const SHEET_ID = '16TL2Bqa4gl8H5R8nQe0JvhQa2IwajeuzLvlcka8l3dI';

// Registration closed after the August 2026 gathering. While it is closed nobody can reach
// the join flow (it is `inert`), so the only real POSTs are the landing page's `interest`
// form: anything else is a script. Flip to true if the join flow ever reopens (that also
// brings back the applicant confirmation email).
const REGISTRATION_OPEN = false;

// Bot-prevention limits (see "Signup bot prevention" in CLAUDE.md).
const MIN_FILL_MS = 3000;                      // a person cannot fill the form faster than this
const MAX_FILL_MS = 365 * 24 * 60 * 60 * 1000; // anything older is not a real page load
const MAX_LEN = { name: 200, email: 254, vow: 200, text: 10000, body: 100000 };
const EMAIL_RE = /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/;
// Fields that only exist for bot checks: stripped before anything is written or emailed.
const CHECK_FIELDS = ['website', '_t', '_s', 'turnstileToken'];

export default async function handler(req, res) {
  const origin = requestOrigin(req);
  const originOk = isAllowedOrigin(origin);
  // CORS: the forms are same-origin, so this only matters for preview/localhost hosts.
  // Echo the origin back only when it is ours; never a wildcard.
  if (originOk) res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();

  // GET hands the page the public Turnstile site key, only when Turnstile is fully configured.
  if (req.method === 'GET') {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json({ turnstileSiteKey: turnstileEnabled() ? process.env.TURNSTILE_SITE_KEY : null });
  }
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const raw = req.body || {};

  // Silent drops: answer exactly like a success so a bot has no signal it was caught, but
  // write nothing and send nothing.
  // The body is the exact shape of a recorded signup.
  const drop = (why) => {
    console.warn('Signup dropped (' + why + '):', origin || '(no origin)');
    return res.status(200).json({ success: true, message: 'Welcome to the village.', sheet: true, email: true });
  };
  if (typeof raw !== 'object' || Array.isArray(raw)) return drop('bad_body');
  if (typeof raw.website === 'string' && raw.website.trim() !== '') return drop('honeypot');
  if (!REGISTRATION_OPEN && raw.stage !== 'interest') return drop('registration_closed');
  if (!originOk) return drop('origin');
  const timing = fillTiming(raw._t, raw._s);
  if (timing === 'missing') return drop('timing');
  // Present but too quick is answered out loud: a fast human gets told to try again.
  if (timing === 'too_fast') return res.status(400).json({ error: 'too_fast' });

  // Turnstile: off unless both keys are set (fail open); when on, a missing or failed
  // token is refused out loud so a real person sees an error and can retry.
  if (turnstileEnabled()) {
    const verified = await verifyTurnstile(raw.turnstileToken, clientIp(req)).catch(err => {
      console.error('Turnstile verify error:', err.message);
      return false;
    });
    if (!verified) return res.status(403).json({ error: 'verification_failed' });
  }

  const payload = { ...raw };
  CHECK_FIELDS.forEach(k => delete payload[k]);
  const { email, stage } = payload;

  // Partial saves (stage starts with 'partial') are orphan rows captured mid-flow,
  // before the user has reached the Vow moment where email is collected.
  const isPartial = typeof stage === 'string' && stage.startsWith('partial');
  if (!isPartial && !email) return res.status(400).json({ error: 'Email is required' });
  if (email && (typeof email !== 'string' || email.length > MAX_LEN.email || !EMAIL_RE.test(email.trim()))) {
    return res.status(400).json({ error: 'invalid_email' });
  }
  if (tooLong(payload)) return res.status(413).json({ error: 'too_long' });

  // Run Sheets write and backup email in parallel. Either succeeding is enough to
  // count as success. Email always sends (when RESEND_API_KEY is configured) so the
  // team has redundant visibility and a fallback if Sheets ever breaks.
  const tasks = [
    writeToSheet(payload).catch(err => ({ ok: false, reason: 'exception', error: err.message })),
    sendBackupEmail(payload).catch(err => ({ ok: false, reason: 'exception', error: err.message })),
  ];
  // Send a warm confirmation to the applicant only on a real final submission while
  // registration is open: not partial saves, not the post-welcome "big question" follow-up
  // (which sends no stage), and not the post-gathering `interest` form, whose address is
  // unverified (the team's backup email covers that one).
  if (REGISTRATION_OPEN && stage === 'final' && email) {
    tasks.push(sendApplicantConfirmation(payload).catch(err => ({ ok: false, reason: 'exception', error: err.message })));
  }
  const [sheetResult, emailResult] = await Promise.all(tasks);

  // The applicant confirmation never affects success — the signup is recorded if Sheets or the backup email worked.
  const success = sheetResult.ok || emailResult.ok;
  if (success) {
    console.log('Signup recorded:', email || '(no email)', 'sheet=' + sheetResult.ok, 'email=' + emailResult.ok);
    return res.status(200).json({
      success: true,
      message: 'Welcome to the village.',
      sheet: sheetResult.ok,
      email: emailResult.ok,
    });
  }

  console.error('Both paths failed for:', email || '(no email)', 'sheet=', sheetResult, 'email=', emailResult);
  return res.status(502).json({
    error: 'all_paths_failed',
    sheet: sheetResult,
    email: emailResult,
  });
}

// ---------- bot checks ----------

// Browsers send Origin on every POST; fall back to Referer for the odd one that doesn't.
// Scripts usually send neither, and a request with neither is refused.
function requestOrigin(req) {
  const h = req.headers || {};
  if (h.origin && h.origin !== 'null') return h.origin;
  try { return h.referer ? new URL(h.referer).origin : ''; } catch (e) { return ''; }
}

function isAllowedOrigin(origin) {
  if (!origin) return false;
  let u;
  try { u = new URL(origin); } catch (e) { return false; }
  const host = u.hostname;
  if (u.protocol === 'https:' && (host === 'livingvillage.ca' || host === 'www.livingvillage.ca')) return true;
  // This deployment's own preview/branch URLs (Vercel sets these per deployment).
  const own = [process.env.VERCEL_URL, process.env.VERCEL_BRANCH_URL, process.env.VERCEL_PROJECT_PRODUCTION_URL];
  if (u.protocol === 'https:' && own.includes(host)) return true;
  // `vercel dev` and local static servers, never on the production deployment.
  if (process.env.VERCEL_ENV !== 'production' && u.protocol === 'http:' && (host === 'localhost' || host === '127.0.0.1')) return true;
  return false;
}

// `_t` = when the page rendered, `_s` = when the form was sent, both from the visitor's
// own clock, so a wrong system clock can't push a real person under the limit.
// Returns 'ok', 'too_fast', or 'missing' (absent, non-numeric or absurd).
function fillTiming(t, s) {
  if (t == null || s == null || t === '' || s === '') return 'missing';
  const rendered = Number(t), sent = Number(s);
  if (!Number.isFinite(rendered) || !Number.isFinite(sent)) return 'missing';
  const elapsed = sent - rendered;
  if (elapsed > MAX_FILL_MS) return 'missing';
  return elapsed >= MIN_FILL_MS ? 'ok' : 'too_fast';
}

function tooLong(p) {
  if (JSON.stringify(p).length > MAX_LEN.body) return true;
  if (String(p.name ?? '').length > MAX_LEN.name) return true;
  if (String(p.vow ?? '').length > MAX_LEN.vow) return true;
  return Object.values(p).some(v => typeof v === 'string' && v.length > MAX_LEN.text);
}

function turnstileEnabled() {
  return !!(process.env.TURNSTILE_SECRET && process.env.TURNSTILE_SITE_KEY);
}

function clientIp(req) {
  const fwd = (req.headers || {})['x-forwarded-for'];
  return typeof fwd === 'string' ? fwd.split(',')[0].trim() : '';
}

async function verifyTurnstile(token, ip) {
  if (!token || typeof token !== 'string') return false;
  const body = new URLSearchParams({ secret: process.env.TURNSTILE_SECRET, response: token });
  if (ip) body.set('remoteip', ip);
  const r = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
    // A hung siteverify must not hang the signup: give up after 5s and refuse (fail closed).
    signal: AbortSignal.timeout(5000),
  });
  if (!r.ok) return false;
  const data = await r.json();
  return data.success === true;
}

async function writeToSheet(payload) {
  const {
    email, name, roles, comment, timestamp,
    micro, amount, vow, dietary, accessibility, paymentIntentId,
    why, pathPosition, pathNote,
    topicsYes, topicsCurious, topicsSkip,
    topicCoCreator, topicOther,
    spectrums, orientation,
    bravePrompt, bigQuestion, solsticeRsvp,
    stage,
  } = payload;

  const formatTopicCoCreator = (entries) => {
    if (!entries || typeof entries !== 'object') return '';
    return Object.entries(entries)
      .filter(([, note]) => note && String(note).trim())
      .map(([topic, note]) => `${topic} — ${String(note).trim()}`)
      .join('; ');
  };

  const rowData = [
    timestamp || new Date().toISOString(),
    email || '',
    name || '',
    (roles || []).join(', '),
    comment || '',
    amount != null ? String(amount) : '',
    (micro || []).join(', '),
    vow || '',
    dietary || '',
    accessibility || '',
    paymentIntentId || '',
    why || '',
    pathPosition || '',
    pathNote || '',
    (topicsYes || []).join(', '),
    (topicsCurious || []).join(', '),
    (topicsSkip || []).join(', '),
    formatTopicCoCreator(topicCoCreator),
    topicOther || '',
    spectrums ? JSON.stringify(spectrums) : '',
    bravePrompt || '',
    bigQuestion || '',
    solsticeRsvp ? 'yes' : '',
    orientation && Object.keys(orientation).length ? JSON.stringify(orientation) : '',
    stage || 'final',
  ];

  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: process.env.GCLIENT_ID,
      client_secret: process.env.GCLIENT_SECRET,
      refresh_token: process.env.GREFRESH_TOKEN,
      grant_type: 'refresh_token',
    }).toString(),
  });

  if (!tokenRes.ok) {
    const errText = await tokenRes.text();
    let googleError = null;
    try { googleError = JSON.parse(errText); } catch (e) { googleError = { raw: errText.substring(0, 200) }; }
    console.error('Sheet auth failed:', tokenRes.status, errText.substring(0, 200));
    return { ok: false, reason: 'auth_failed', stage: 'token_refresh', google: googleError };
  }

  const tokenData = await tokenRes.json();
  if (!tokenData.access_token) {
    console.error('Sheet auth: no access_token in response');
    return { ok: false, reason: 'auth_failed', stage: 'no_access_token' };
  }

  // Anchor the append to a single cell (A1) + INSERT_ROWS so Sheets always writes a full
  // row starting at column A. Appending to a wide range (A:Y) let Sheets' table auto-detection
  // drift on sparse rows and start writing at column Y — this prevents that. Keep %21 = '!'.
  const sheetUrl = `https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}/values/Signups%21A1:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`;
  const sheetRes = await fetch(sheetUrl, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${tokenData.access_token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ values: [rowData] }),
  });

  if (!sheetRes.ok) {
    const errText = await sheetRes.text();
    console.error('Sheet write error:', sheetRes.status, errText.substring(0, 300));
    return { ok: false, reason: 'sheet_write_failed', status: sheetRes.status };
  }

  return { ok: true };
}

async function sendBackupEmail(payload) {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    return { ok: false, reason: 'not_configured' };
  }
  const fromAddr = process.env.RESEND_FROM || 'Living Village <onboarding@resend.dev>';
  const toAddr = process.env.RESEND_TO || 'hello@journeyland.ca';

  const subject = buildSubject(payload);
  const text = buildHumanSummary(payload) + '\n\n--- Raw JSON ---\n' + JSON.stringify(payload, null, 2);

  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: fromAddr,
      to: Array.isArray(toAddr) ? toAddr : [toAddr],
      reply_to: payload.email || undefined,
      subject,
      text,
    }),
  });

  if (!r.ok) {
    const errText = await r.text();
    console.error('Email backup failed:', r.status, errText.substring(0, 300));
    return { ok: false, reason: 'send_failed', status: r.status };
  }
  return { ok: true };
}

// Warm, applicant-facing confirmation sent on a final submission. Failure here is logged
// but never blocks the signup (success is decided by the Sheet + backup-email paths).
async function sendApplicantConfirmation(payload) {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) return { ok: false, reason: 'not_configured' };
  if (!payload.email) return { ok: false, reason: 'no_recipient' };

  // Copy is crew-editable (see _lib/emails.js); the sender stays in env, replies go to
  // whatever the template's reply-to is (default hello@journeyland.ca, a real inbox).
  const { subject, text, html, replyTo } = await renderTemplate('rsvp_confirmation', {
    firstName: firstNameFrom(payload),
  });

  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: fromAddrFor('rsvp_confirmation'),
      to: [payload.email],
      reply_to: replyTo || undefined,
      subject,
      text,
      html,
    }),
  });

  if (!r.ok) {
    const errText = await r.text();
    console.error('Applicant confirmation failed:', r.status, errText.substring(0, 300));
    return { ok: false, reason: 'send_failed', status: r.status };
  }
  return { ok: true };
}

function firstNameFrom(p) {
  const raw = String(p.vow || p.name || '').trim();
  if (!raw) return '';
  return raw.split(/[\s,]+/)[0];
}

function buildSubject(p) {
  const stageTag = !p.stage || p.stage === 'final' ? 'yes' : p.stage;
  const who = p.email || p.name || '(no email yet)';
  return `[Living Village] ${stageTag}: ${who}`;
}

function buildHumanSummary(p) {
  const L = [];
  const add = (label, value) => {
    if (value === undefined || value === null || value === '') return;
    if (Array.isArray(value) && value.length === 0) return;
    if (typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 0) return;
    L.push(`${label}: ${formatValue(value)}`);
  };
  L.push(`Stage: ${p.stage || 'final'}`);
  L.push(`Time:  ${p.timestamp || new Date().toISOString()}`);
  L.push('');
  add('Name', p.name);
  add('Email', p.email);
  add('Vow signature', p.vow);
  L.push('');
  add('Why pulled here', p.why);
  add('Path positions', p.pathPosition);
  add('About where they live', p.pathNote);
  L.push('');
  add('Topics: Yes', p.topicsYes);
  add('Topics: Curious', p.topicsCurious);
  add('Topics: Skip', p.topicsSkip);
  add('Topic co-creator notes', p.topicCoCreator);
  add('Topic: other', p.topicOther);
  L.push('');
  add('Roles', p.roles);
  add('Smaller offerings', p.micro);
  add('Offer', p.comment);
  add('Solstice RSVP', p.solsticeRsvp ? 'YES (June 20 work-bee)' : null);
  L.push('');
  add('Orientation sliders', p.orientation);
  add('Brave-honesty prompt', p.bravePrompt);
  add('Big question reflection', p.bigQuestion);
  L.push('');
  add('Dietary', p.dietary);
  add('Accessibility', p.accessibility);
  return L.join('\n');
}

function formatValue(v) {
  if (Array.isArray(v)) return v.join(', ');
  if (typeof v === 'object') {
    return '\n' + Object.entries(v)
      .map(([k, vv]) => `  - ${k}: ${typeof vv === 'object' ? JSON.stringify(vv) : vv}`)
      .join('\n');
  }
  return String(v);
}
