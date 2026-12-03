import express from 'express';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = 3000;
const HOST = '0.0.0.0';

app.use(express.json({ limit: '512kb' }));

// In-memory presence tracker
const activePresences = new Map();

// API health endpoint
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok' });
});

// Heartbeat ping from clients
app.post('/api/presence/ping', (req, res) => {
  const { sid, page, device, os, browser } = req.body || {};
  if (sid) {
    activePresences.set(sid, {
      sid,
      page: page || 'Startseite',
      device: device || 'desktop',
      os: os || 'Anderes',
      browser: browser || 'Browser',
      lastSeen: Date.now()
    });
  }
  res.json({ ok: true });
});

// Leave notification when tab is closed/hidden
app.post('/api/presence/leave', (req, res) => {
  const { sid } = req.body || {};
  if (sid) {
    activePresences.delete(sid);
  }
  res.json({ ok: true });
});

// Current active count & visitors list
app.get('/api/presence', (req, res) => {
  const now = Date.now();
  const list = [];
  for (const [sid, item] of activePresences.entries()) {
    if (now - item.lastSeen < 75000) {
      list.push({
        sid: item.sid,
        page: item.page,
        device: item.device,
        os: item.os,
        browser: item.browser,
        lastSeenAgoSec: Math.max(1, Math.round((now - item.lastSeen) / 1000))
      });
    } else {
      activePresences.delete(sid);
    }
  }
  res.json({ count: list.length, visitors: list });
});

// ---------- Cloudflare Worker Proxy ----------
const WORKER_BASE = 'https://winterball-worker.kollnerlenny.workers.dev';

async function proxyToWorker(endpoint, req, res) {
  const targetUrl = `${WORKER_BASE}/${endpoint}`;
  try {
    const upstreamHeaders = {
      'Content-Type': req.headers['content-type'] || 'application/json',
      'Origin': 'https://winterball27.de',
      'User-Agent': 'Winterball-Server-Proxy/1.0'
    };
    if (req.headers.authorization) {
      upstreamHeaders['Authorization'] = req.headers.authorization;
    }

    const fetchOptions = {
      method: req.method,
      headers: upstreamHeaders,
      signal: AbortSignal.timeout(35000)
    };

    if (req.method !== 'GET' && req.method !== 'HEAD' && req.body && Object.keys(req.body).length > 0) {
      fetchOptions.body = JSON.stringify(req.body);
    }

    const upstreamRes = await fetch(targetUrl, fetchOptions);
    const contentType = upstreamRes.headers.get('content-type') || 'application/json';
    res.status(upstreamRes.status);
    res.setHeader('Content-Type', contentType);

    const arrayBuf = await upstreamRes.arrayBuffer();
    res.send(Buffer.from(arrayBuf));
  } catch (err) {
    console.error(`Worker proxy error for ${targetUrl}:`, err);
    res.status(502).json({ error: 'Worker upstream error', details: err?.message || String(err) });
  }
}

const ALLOWED_WORKER_ENDPOINTS = new Set([
  'send-confirmation',
  'send-tickets',
  'generate-pdf',
  'generate-invoice',
  'check-status',
  'check-email'
]);

app.all('/api/worker/:endpoint', (req, res) => {
  const endpoint = String(req.params.endpoint || '');
  if (!ALLOWED_WORKER_ENDPOINTS.has(endpoint)) {
    return res.status(404).json({ error: 'Unknown worker endpoint' });
  }
  proxyToWorker(endpoint, req, res);
});

app.all(['/api/send-confirmation', '/api/send-tickets', '/api/generate-pdf', '/api/generate-invoice', '/api/check-status', '/api/check-email'], (req, res) => {
  const endpoint = req.path.replace(/^\/api\//, '');
  proxyToWorker(endpoint, req, res);
});

// ---------- Planungshub API Proxy + Lokaler Vorschau-Fallback ----------
const LOCAL_PLANUNG_MEMBERS = [
  { firstName: "Luca", lastName: "Behnert", email: "behnertlu2019@gymwilsdruff.lernsax.de" },
  { firstName: "Lisa", lastName: "Böhmer", email: "boehmerli2019@gymwilsdruff.lernsax.de" },
  { firstName: "Kian", lastName: "Clauß", email: "clausski2019@gymwilsdruff.lernsax.de" },
  { firstName: "Paulina", lastName: "Dornig", email: "dornigpa2019@gymwilsdruff.lernsax.de" },
  { firstName: "Julia", lastName: "Finsterbusch", email: "finsterbuschju2019@gymwilsdruff.lernsax.de" },
  { firstName: "Franziska", lastName: "Freese", email: "freesefr2019@gymwilsdruff.lernsax.de" },
  { firstName: "Isabella", lastName: "Fuchs", email: "fuchsis2019@gymwilsdruff.lernsax.de" },
  { firstName: "Nele", lastName: "Grimmer", email: "grimmerne2019@gymwilsdruff.lernsax.de" },
  { firstName: "Elisabeth Marie", lastName: "Grünberg", email: "gruenbergel2019@gymwilsdruff.lernsax.de" },
  { firstName: "Mary", lastName: "Guhlke", email: "guhlkema2019@gymwilsdruff.lernsax.de" },
  { firstName: "Elenor", lastName: "Heinrich", email: "heinrichel2019@gymwilsdruff.lernsax.de" },
  { firstName: "Anton", lastName: "Herold", email: "heroldan2019@gymwilsdruff.lernsax.de" },
  { firstName: "Mia", lastName: "Heß", email: "hessmi2019@gymwilsdruff.lernsax.de" },
  { firstName: "Rudi", lastName: "Hitschfeld", email: "hitschfeldru2019@gymwilsdruff.lernsax.de" },
  { firstName: "Oskar", lastName: "Jehmlich", email: "jehmlichos2019@gymwilsdruff.lernsax.de" },
  { firstName: "Hans-Peter", lastName: "Kaiser", email: "kaiserha2019@gymwilsdruff.lernsax.de" },
  { firstName: "Melissa", lastName: "Kellner", email: "kellnerme2019@gymwilsdruff.lernsax.de" },
  { firstName: "Lenny", lastName: "Köllner", email: "koellnerle2019@gymwilsdruff.lernsax.de" },
  { firstName: "Pauline", lastName: "Kohl", email: "kohlpa2019@gymwilsdruff.lernsax.de" },
  { firstName: "Noah", lastName: "Krause", email: "krauseno2019@gymwilsdruff.lernsax.de" },
  { firstName: "Moritz", lastName: "Krauß", email: "kraussmo2019@gymwilsdruff.lernsax.de" },
  { firstName: "Erik", lastName: "Kühnemund", email: "kuehnemunder2019@gymwilsdruff.lernsax.de" },
  { firstName: "Jeremy", lastName: "Kunzmann", email: "kunzmannje2019@gymwilsdruff.lernsax.de" },
  { firstName: "Carolin", lastName: "Leipner", email: "leipnerca2019@gymwilsdruff.lernsax.de" },
  { firstName: "Jason", lastName: "Mazur", email: "mazurja2019@gymwilsdruff.lernsax.de" },
  { firstName: "Leonie", lastName: "Meirowski", email: "meirowskile2019@gymwilsdruff.lernsax.de" },
  { firstName: "Marie-Theres", lastName: "Moldenhauer", email: "moldenhauerma2019@gymwilsdruff.lernsax.de" },
  { firstName: "Marielle", lastName: "Morgenstern", email: "morgensternma2019@gymwilsdruff.lernsax.de" },
  { firstName: "Isabel", lastName: "Naumann", email: "naumannis2019@gymwilsdruff.lernsax.de" },
  { firstName: "Carlo", lastName: "Pöthig", email: "poethigca2019@gymwilsdruff.lernsax.de" },
  { firstName: "Johanna", lastName: "Preuß", email: "preussjo2019@gymwilsdruff.lernsax.de" },
  { firstName: "Till", lastName: "Schober", email: "schoberti2019@gymwilsdruff.lernsax.de" },
  { firstName: "Hannah", lastName: "Seifert", email: "seifertha2019@gymwilsdruff.lernsax.de" },
  { firstName: "Aaron", lastName: "Siegmund", email: "siegmundaa2019@gymwilsdruff.lernsax.de" },
  { firstName: "Charlotte", lastName: "Sitar", email: "sitarch2019@gymwilsdruff.lernsax.de" },
  { firstName: "Olivia", lastName: "Sparmann", email: "sparmannol2019@gymwilsdruff.lernsax.de" },
  { firstName: "Johann", lastName: "Stemmler", email: "stemmlerjo2019@gymwilsdruff.lernsax.de" },
  { firstName: "Luise", lastName: "Tanfeld", email: "tanfeldlu2019@gymwilsdruff.lernsax.de" },
  { firstName: "Sarah", lastName: "Thomas", email: "thomassa2019@gymwilsdruff.lernsax.de" },
  { firstName: "Cajus", lastName: "Thümmler", email: "thuemmlerca2019@gymwilsdruff.lernsax.de" },
  { firstName: "Amy", lastName: "Tränkner", email: "traenkneram2019@gymwilsdruff.lernsax.de" },
  { firstName: "Stefan", lastName: "Urban", email: "urbanst2019@gymwilsdruff.lernsax.de" },
  { firstName: "Janina", lastName: "Wache", email: "wacheja2019@gymwilsdruff.lernsax.de" },
  { firstName: "Carlo", lastName: "Wagner", email: "wagnerca2019@gymwilsdruff.lernsax.de" }
].map((m, i) => ({
  id: m.email.split('@')[0] || `member_${i}`,
  firstName: m.firstName,
  lastName: m.lastName,
  fullName: `${m.firstName} ${m.lastName}`.trim(),
  email: m.email,
  createdAt: new Date().toISOString()
}));

const localPlanungLists = new Map();
const localPlanungMembers = new Map(LOCAL_PLANUNG_MEMBERS.map(m => [m.id, m]));
const localLoginAttempts = new Map();

const LOCAL_SESSION_SECRET = process.env.PLANUNG_SESSION_SECRET || crypto.randomBytes(32).toString('hex');
let localCodeRecord = null; // { salt: Buffer, hash: Buffer } when initialized in-memory in preview

function b64Url(input) {
  return Buffer.from(input).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function signLocalToken() {
  const nowSec = Math.floor(Date.now() / 1000);
  const ttl = 12 * 3600;
  const head = b64Url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64Url(JSON.stringify({ scope: 'planung_local', iat: nowSec, exp: nowSec + ttl }));
  const sig = b64Url(crypto.createHmac('sha256', LOCAL_SESSION_SECRET).update(`${head}.${body}`).digest());
  return { token: `${head}.${body}.${sig}`, expiresInSec: ttl };
}

function verifyLocalToken(req) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  const parts = token.split('.');
  if (parts.length !== 3) return false;
  const expected = b64Url(crypto.createHmac('sha256', LOCAL_SESSION_SECRET).update(`${parts[0]}.${parts[1]}`).digest());
  const a = Buffer.from(parts[2]);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return payload?.scope === 'planung_local' && Number(payload?.exp || 0) >= Math.floor(Date.now() / 1000);
  } catch {
    return false;
  }
}

function verifyLocalPasscode(submitted) {
  const envCode = String(process.env.PLANUNG_ACCESS_CODE || '').trim();
  if (envCode) {
    const a = Buffer.from(String(submitted || ''));
    const b = Buffer.from(envCode);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }
  if (!localCodeRecord) return false;
  const derived = crypto.scryptSync(String(submitted || ''), localCodeRecord.salt, 32);
  return crypto.timingSafeEqual(derived, localCodeRecord.hash);
}

function sanitizeLocalList(raw = {}, existingCreatedAt = null) {
  const nowIso = new Date().toISOString();
  const id = String(raw.id || `list_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
  const type = raw.type === 'table' ? 'table' : 'shifts';
  const title = String(raw.title || 'Unbenannte Liste').trim().slice(0, 140) || 'Unbenannte Liste';
  const subtitle = String(raw.subtitle || '').trim().slice(0, 240);
  const sections = (Array.isArray(raw.sections) ? raw.sections.slice(0, 25) : []).map((sec, sIdx) => ({
    id: String(sec?.id || `sec_${sIdx}_${Date.now().toString(36)}`).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64),
    heading: String(sec?.heading || 'Abschnitt').trim().slice(0, 140),
    rows: (Array.isArray(sec?.rows) ? sec.rows.slice(0, 60) : []).map((r, rIdx) => ({
      id: String(r?.id || `row_${rIdx}_${Date.now().toString(36)}`).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64),
      task: String(r?.task || '').trim().slice(0, 140),
      area: String(r?.area || '').trim().slice(0, 140),
      timeFrom: String(r?.timeFrom || '').trim().slice(0, 20),
      timeTo: String(r?.timeTo || '').trim().slice(0, 20),
      maxPeople: Math.max(1, Math.min(50, Math.round(Number(r?.maxPeople || 1)))),
      signups: (Array.isArray(r?.signups) ? r.signups.slice(0, 50) : [])
        .filter(s => s && String(s.name || '').trim())
        .map(s => ({
          memberId: String(s.memberId || '').trim().slice(0, 80),
          name: String(s.name || '').trim().slice(0, 120),
          email: String(s.email || '').trim().toLowerCase().slice(0, 254),
          signedAt: String(s.signedAt || nowIso).slice(0, 40)
        }))
    }))
  }));

  const columnsRaw = Array.isArray(raw.columns) ? raw.columns.slice(0, 12) : ['Aufgabe', 'Zuständig', 'Info / Menge', 'Status'];
  const columns = columnsRaw.map(c => String(c || '').trim().slice(0, 80)).filter(Boolean);
  if (columns.length === 0) columns.push('Eintrag');
  const tableRows = (Array.isArray(raw.tableRows) ? raw.tableRows.slice(0, 150) : []).map((tr, idx) => ({
    id: String(tr?.id || `tr_${idx}_${Date.now().toString(36)}`).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64),
    sectionHeading: String(tr?.sectionHeading || '').trim().slice(0, 140),
    cells: columns.map((_, cIdx) => String(Array.isArray(tr?.cells) ? (tr.cells[cIdx] ?? '') : '').slice(0, 300))
  }));

  return {
    id,
    title,
    subtitle,
    type,
    createdBy: String(raw.createdBy || 'Orga-Team').trim().slice(0, 100),
    updatedBy: String(raw.updatedBy || 'Orga-Team').trim().slice(0, 100),
    createdAt: existingCreatedAt || String(raw.createdAt || nowIso).slice(0, 40),
    updatedAt: nowIso,
    sections,
    columns,
    tableRows
  };
}

function handleLocalPlanung(subPath, req, res) {
  if (subPath === 'auth-status' && req.method === 'GET') {
    const hasEnv = Boolean(String(process.env.PLANUNG_ACCESS_CODE || '').trim());
    return res.json({
      configured: hasEnv || Boolean(localCodeRecord),
      canSelfInitialize: !hasEnv && !localCodeRecord,
      previewMode: true
    });
  }

  if (subPath === 'setup' && req.method === 'POST') {
    const hasEnv = Boolean(String(process.env.PLANUNG_ACCESS_CODE || '').trim());
    if (hasEnv || localCodeRecord) {
      return res.status(409).json({ error: 'Zugangscode ist bereits eingerichtet.' });
    }
    const code = String(req.body?.code || '').trim();
    if (code.length < 4) {
      return res.status(400).json({ error: 'Bitte mindestens 4 Zeichen als Code wählen.' });
    }
    const salt = crypto.randomBytes(16);
    const hash = crypto.scryptSync(code, salt, 32);
    localCodeRecord = { salt, hash };
    return res.json({ success: true, ...signLocalToken(), previewMode: true });
  }

  if (subPath === 'login' && req.method === 'POST') {
    const clientIp = req.ip || 'local';
    const now = Date.now();
    const rec = localLoginAttempts.get(clientIp);
    if (rec && now - rec.firstAt < 5 * 60 * 1000 && rec.count >= 12) {
      const waitSec = Math.max(1, Math.ceil((5 * 60 * 1000 - (now - rec.firstAt)) / 1000));
      return res.status(429).json({ error: `Zu viele Fehlversuche. Bitte warte ${waitSec} Sekunden.` });
    }
    const code = String(req.body?.code || '').trim();
    if (!verifyLocalPasscode(code)) {
      if (!rec || now - rec.firstAt >= 5 * 60 * 1000) {
        localLoginAttempts.set(clientIp, { count: 1, firstAt: now });
      } else {
        rec.count += 1;
      }
      return res.status(401).json({ error: 'Zugangscode ist falsch.' });
    }
    localLoginAttempts.delete(clientIp);
    return res.json({ success: true, ...signLocalToken(), previewMode: true });
  }

  if (!verifyLocalToken(req)) {
    return res.status(401).json({ error: 'Sitzung abgelaufen — bitte neu anmelden.' });
  }

  if (subPath === 'bootstrap' && req.method === 'GET') {
    const members = Array.from(localPlanungMembers.values()).sort((a, b) =>
      String(a.lastName).localeCompare(String(b.lastName), 'de', { sensitivity: 'base' })
    );
    const lists = Array.from(localPlanungLists.values());
    return res.json({
      members,
      lists,
      guestData: {
        registrations: [],
        tickets: [],
        settings: { pricing: { u18: 10, ue18: 15, capacity: 250 } },
        ratings: [],
        vorabstimmung: []
      },
      previewMode: true,
      generatedAt: new Date().toISOString()
    });
  }

  if (subPath === 'lists/save' && req.method === 'POST') {
    const existing = req.body?.id ? localPlanungLists.get(String(req.body.id)) : null;
    const saved = sanitizeLocalList(req.body, existing?.createdAt || null);
    localPlanungLists.set(saved.id, saved);
    return res.json({ success: true, list: saved });
  }

  if (subPath === 'lists/delete' && req.method === 'POST') {
    const listId = String(req.body?.listId || '');
    localPlanungLists.delete(listId);
    return res.json({ success: true });
  }

  if (subPath === 'shifts/signup' && req.method === 'POST') {
    const { listId, sectionId, rowId, action, member } = req.body || {};
    const list = localPlanungLists.get(String(listId || ''));
    if (!list) return res.status(404).json({ error: 'Liste nicht gefunden' });
    const sec = (list.sections || []).find(s => s.id === sectionId);
    const row = sec && (sec.rows || []).find(r => r.id === rowId);
    if (!row) return res.status(404).json({ error: 'Dienst-Zeile nicht gefunden' });

    const mName = String(member?.name || '').trim();
    const mEmail = String(member?.email || '').trim().toLowerCase();
    const mId = String(member?.id || '').trim();
    if (!mName) return res.status(400).json({ error: 'Name fehlt' });

    const signups = Array.isArray(row.signups) ? [...row.signups] : [];
    const idx = signups.findIndex(s =>
      (mEmail && s.email && s.email.toLowerCase() === mEmail) ||
      (mId && s.memberId && s.memberId === mId) ||
      s.name.toLowerCase() === mName.toLowerCase()
    );
    if (action === 'leave') {
      if (idx !== -1) signups.splice(idx, 1);
    } else {
      if (idx === -1) {
        if (signups.length >= Number(row.maxPeople || 1)) {
          return res.status(409).json({ error: `Dieser Dienst ist bereits voll (${signups.length}/${row.maxPeople}).` });
        }
        signups.push({ memberId: mId, name: mName, email: mEmail, signedAt: new Date().toISOString() });
      }
    }
    row.signups = signups;
    list.updatedAt = new Date().toISOString();
    list.updatedBy = mName;
    localPlanungLists.set(list.id, list);
    return res.json({ success: true, list });
  }

  if (subPath === 'members/save' && req.method === 'POST') {
    const firstName = String(req.body?.firstName || '').trim().slice(0, 80);
    const lastName = String(req.body?.lastName || '').trim().slice(0, 80);
    const email = String(req.body?.email || '').trim().toLowerCase().slice(0, 254);
    if (!firstName || !lastName) return res.status(400).json({ error: 'Vorname und Nachname erforderlich.' });
    const id = String(req.body?.id || (email ? email.split('@')[0] : `m_${Date.now()}`)).replace(/[^a-zA-Z0-9_-]/g, '_');
    const saved = {
      id,
      firstName,
      lastName,
      fullName: `${firstName} ${lastName}`.trim(),
      email,
      createdAt: String(req.body?.createdAt || new Date().toISOString())
    };
    localPlanungMembers.set(id, saved);
    return res.json({ success: true, member: saved });
  }

  if (subPath === 'members/delete' && req.method === 'POST') {
    const memberId = String(req.body?.memberId || '');
    localPlanungMembers.delete(memberId);
    return res.json({ success: true });
  }

  return res.status(404).json({ error: 'Unknown planung endpoint' });
}

const ALLOWED_PLANUNG_ROUTES = new Set([
  'auth-status',
  'setup',
  'login',
  'bootstrap',
  'lists/save',
  'lists/delete',
  'shifts/signup',
  'members/save',
  'members/delete'
]);

app.all(/^\/api\/planung\/(.+)$/, async (req, res) => {
  const subPath = String(req.params[0] || '').replace(/^\/+|\/+$/g, '');
  if (!ALLOWED_PLANUNG_ROUTES.has(subPath)) {
    return res.status(404).json({ error: 'Unknown planung endpoint' });
  }

  // setup ist nur im lokalen Vorschau-Fallback relevant
  if (subPath === 'setup') {
    return handleLocalPlanung(subPath, req, res);
  }

  // Wenn lokaler Vorschau-Code gesetzt ist (und upstream noch nicht aktualisiert oder Token lokal ist), prüfe zuerst lokal bei aktivem Local-Token
  const authHeader = req.headers.authorization || '';
  if (authHeader.startsWith('Bearer ') && verifyLocalToken(req)) {
    return handleLocalPlanung(subPath, req, res);
  }

  const targetUrl = `${WORKER_BASE}/planung/${subPath}`;
  try {
    const upstreamHeaders = {
      'Content-Type': req.headers['content-type'] || 'application/json',
      'Origin': 'https://planung.winterball27.de',
      'User-Agent': 'Winterball-Server-Proxy/1.0'
    };
    if (req.headers.authorization) {
      upstreamHeaders['Authorization'] = req.headers.authorization;
    }

    const fetchOptions = {
      method: req.method,
      headers: upstreamHeaders,
      signal: AbortSignal.timeout(20000)
    };
    if (req.method !== 'GET' && req.method !== 'HEAD' && req.body && Object.keys(req.body).length > 0) {
      fetchOptions.body = JSON.stringify(req.body);
    }

    const upstreamRes = await fetch(targetUrl, fetchOptions);
    // Falls Worker noch nicht neu deployed ist (404 / 405) oder lokal ein Vorschau-Code aktiv ist und Worker 503 meldet
    if (upstreamRes.status === 404 || upstreamRes.status === 405 || (upstreamRes.status === 503 && (localCodeRecord || process.env.PLANUNG_ACCESS_CODE))) {
      return handleLocalPlanung(subPath, req, res);
    }

    // Falls Worker 503 needsSecretSetup liefert und lokal nicht explizit blockiert, im lokalen Preview erlauben falls localCodeRecord aktiv
    if (subPath === 'auth-status' && upstreamRes.ok) {
      const upstreamData = await upstreamRes.json().catch(() => null);
      if (upstreamData && upstreamData.configured) {
        return res.json(upstreamData);
      }
      return handleLocalPlanung(subPath, req, res);
    }

    const contentType = upstreamRes.headers.get('content-type') || 'application/json';
    res.status(upstreamRes.status);
    res.setHeader('Content-Type', contentType);
    const arrayBuf = await upstreamRes.arrayBuffer();
    return res.send(Buffer.from(arrayBuf));
  } catch {
    return handleLocalPlanung(subPath, req, res);
  }
});

// Subdomain-Routing lokal (planung.localhost / planung.winterball27.de)
app.get('/', (req, res, next) => {
  const host = String(req.headers.host || '').split(':')[0].toLowerCase();
  if (host.startsWith('planung.')) {
    return res.sendFile(path.join(__dirname, 'planung.html'));
  }
  return next();
});

// Serve static files with html extension fallback
app.use(express.static(__dirname, { extensions: ['html'] }));

// Fallback to index.html for unrecognized routes
app.use((req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.listen(PORT, HOST, () => {
  console.log(`Server running at http://${HOST}:${PORT}`);
});
