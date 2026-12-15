import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || process.env.AD_PORT || 3400);
const DATA_DIR = process.env.AD_DATA_DIR || path.join(__dirname, 'data');
const PUBLIC_DIR = path.join(__dirname, 'public');
const STATE_PATH = path.join(DATA_DIR, 'state.json');
const SECRET_PATH = path.join(DATA_DIR, 'admin-secret.txt');
const PASSWORD_PATH = path.join(DATA_DIR, 'admin-password.txt');
const API_KEY = String(process.env.AD_API_KEY || '').trim();
const COOKIE = 'puig_ad_admin';
const SESSION_MS = 12 * 60 * 60 * 1000;

fs.mkdirSync(DATA_DIR, { recursive: true });

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, file);
}

function readOrCreate(file, generate) {
  try {
    const value = fs.readFileSync(file, 'utf-8').trim();
    if (value) return value;
  } catch {
    // se genera abajo
  }
  const value = generate();
  fs.writeFileSync(file, value, { mode: 0o600 });
  return value;
}

const ADMIN_SECRET =
  String(process.env.AD_ADMIN_SECRET || '').trim() ||
  readOrCreate(SECRET_PATH, () => crypto.randomBytes(32).toString('hex'));
const ADMIN_PASSWORD =
  String(process.env.AD_ADMIN_PASSWORD || '').trim() ||
  readOrCreate(PASSWORD_PATH, () => crypto.randomBytes(9).toString('base64url'));

const EMPTY_STATE = {
  version: 1,
  updatedAt: new Date().toISOString(),
  campaigns: [],
  creatives: [],
  pools: [],
  programs: [],
  cursors: {},
  impressions: {},
  decisions: [],
};

let state = readJson(STATE_PATH, EMPTY_STATE);
if (!state || typeof state !== 'object' || Array.isArray(state)) {
  state = JSON.parse(JSON.stringify(EMPTY_STATE));
}
for (const key of Object.keys(EMPTY_STATE)) {
  if (state[key] === undefined) state[key] = JSON.parse(JSON.stringify(EMPTY_STATE[key]));
}

function saveState() {
  state.updatedAt = new Date().toISOString();
  writeJson(STATE_PATH, state);
}

function todayIso() {
  return new Date().toISOString().slice(0, 10);
}

function matchesTarget(list, value) {
  if (!Array.isArray(list) || list.length === 0) return true;
  const raw = String(value || '').trim();
  if (!raw) return false;
  return list.some((entry) => {
    const t = String(entry || '').trim();
    if (!t) return false;
    return raw === t || raw.includes(t) || t.includes(raw);
  });
}

function campaignOf(creative) {
  return state.campaigns.find((c) => c.id === creative.campaignId);
}

function isCreativeEligible(creative, ctx) {
  if (creative.active === false) return false;
  if (creative.kind === 'vast' && !creative.vastTagUrl) return false;
  if (!(Number(creative.durationSec) > 0)) return false;
  const campaign = campaignOf(creative);
  if (!campaign || campaign.active === false) return false;
  const today = todayIso();
  if (campaign.startDate && today < campaign.startDate) return false;
  if (campaign.endDate && today > campaign.endDate) return false;
  const target = Number(campaign.targetImpressions) || 0;
  const delivered = Number(campaign.deliveredImpressions) || 0;
  if (target > 0 && delivered >= target) return false;
  if (!matchesTarget(creative.targetChannels, ctx.channelSlug)) return false;
  if (!matchesTarget(creative.targetPlayerUrls, ctx.playerUrl)) return false;
  return true;
}

function weightOf(creative) {
  const campaign = campaignOf(creative);
  const weight = Math.max(1, Number(creative.weight) || 1);
  const priority = Math.max(1, Number(campaign?.priority) || 1);
  return weight * (1 + priority / 10);
}

function pickPool(payload) {
  const availId = String(payload.availId || '').trim();
  const eventId = String(payload.scteEventId || '').trim();
  const channel = String(payload.channelSlug || '').trim();
  const programName = String(payload.programName || '').trim();
  const programId = String(payload.programId || '').trim();
  // Una ventana Avail de PUIG llega con availId/poolId explícito: ese pool
  // manda. Un targeting de programa viejo en el módulo no debe hacer que la
  // pausa caiga en otro pool (spots de otra tanda y hueco negro al final).
  const direct = availId
    ? state.pools.find((p) => p.id === availId && p.enabled !== false)
    : null;
  if (direct) return direct;
  const enabled = state.pools.filter(
    (p) =>
      p.enabled !== false &&
      matchesTarget(p.targetChannels, channel) &&
      (matchesTarget(p.targetPrograms, programName) || matchesTarget(p.targetPrograms, programId))
  );
  return (
    (eventId ? enabled.find((p) => String(p.scteEventId || '') === eventId) : null) ||
    enabled[0] ||
    null
  );
}

function decide(payload, options = {}) {
  const mutate = options.mutate !== false;
  const pool = pickPool(payload);
  const requested = Math.max(
    0.04,
    Math.round((Number(payload.durationSec) || pool?.durationSec || 0) * 1000) / 1000
  );
  const ctx = {
    channelSlug: String(payload.channelSlug || ''),
    playerUrl: String(payload.playerUrl || ''),
  };
  const base = {
    decisionId: `dec-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
    at: new Date().toISOString(),
    poolId: pool?.id || null,
    availId: String(payload.availId || ''),
    scteEventId: String(payload.scteEventId || ''),
    channelSlug: ctx.channelSlug,
    playerUrl: ctx.playerUrl,
    requestedDurationSec: requested,
    spots: [],
    usedFallback: true,
    message: '',
  };

  if (!pool) {
    const anyEnabled = state.pools.some((p) => p.enabled !== false);
    base.message = anyEnabled
      ? 'Ninguna tanda coincide con este canal/programa/player.'
      : 'No hay pools configurados.';
    return base;
  }
  if (
    !matchesTarget(pool.targetChannels, ctx.channelSlug) ||
    !matchesTarget(pool.targetPlayerUrls, ctx.playerUrl)
  ) {
    base.message = 'El pool no está dirigido a este canal/player.';
    return base;
  }

  let eligibleCreatives = state.creatives.filter((c) => isCreativeEligible(c, ctx));
  if (Array.isArray(pool.creativeIds) && pool.creativeIds.length > 0) {
    const allowed = new Set(pool.creativeIds);
    eligibleCreatives = eligibleCreatives.filter((c) => allowed.has(c.id));
  }
  if (eligibleCreatives.length === 0) {
    base.message = 'Sin creativos elegibles para esta pausa (fechas, targeting o pacing).';
    return base;
  }
  const candidates = eligibleCreatives.filter(
    (c) => Number(c.durationSec) <= requested + 0.01
  );

  const scores = new Map();
  for (const c of eligibleCreatives) {
    scores.set(c.id, Number(state.cursors[c.id]?.score) || 0);
  }

  let remaining = requested;
  const used = new Set();
  const spots = [];
  const pushSpot = (best) => {
    const duration = Math.max(0.04, Number(best.durationSec));
    spots.push({
      spotId: best.id,
      title: best.title,
      mediaUrl: best.mediaUrl,
      durationSec: duration,
      inSec: Number(best.inSec) || 0,
      creativeUpid: best.creativeUpid || '',
      campaignId: best.campaignId || '',
      role: best.role || 'commercial',
      kind: best.kind === 'vast' ? 'vast' : 'hosted',
      vastTagUrl: best.kind === 'vast' ? best.vastTagUrl : '',
      decisionId: base.decisionId,
    });
    used.add(best.id);
    remaining = Math.round((remaining - duration) * 1000) / 1000;
  };

  // Modo tanda (orden fijo): primero el orden exacto del editor.
  if (pool.mode === 'ordered') {
    // La lista del editor manda: si un creativo aparece dos veces a prop?sito,
    // se emite dos veces. `used` solo frena que la rotaci?n de relleno lo
    // repita por su cuenta. Si el ?ltimo creativo no cabe completo en el
    // objetivo elegido por el operador, se recorta al sobrante exacto.
    for (const cid of pool.creativeIds || []) {
      if (remaining < 0.04) break;
      const c = eligibleCreatives.find((x) => x.id === cid);
      if (!c) continue;
      const dur = Number(c.durationSec) || 0;
      if (dur <= remaining + 0.01) {
        pushSpot(c);
      } else if (remaining >= 0.04) {
        pushSpot({ ...c, durationSec: Math.round(remaining * 1000) / 1000 });
        break;
      }
    }
  }

  while (true) {
    const available = candidates.filter(
      (c) => !used.has(c.id) && Number(c.durationSec) <= remaining + 0.01
    );
    if (available.length === 0) break;
    let total = 0;
    for (const c of available) total += weightOf(c);
    let best = available[0];
    let bestScore = -Infinity;
    for (const c of available) {
      const score = (scores.get(c.id) || 0) + weightOf(c);
      scores.set(c.id, score);
      if (score > bestScore) {
        bestScore = score;
        best = c;
      }
    }
    scores.set(best.id, bestScore - total);
    pushSpot(best);
    if (available.length === 1 && remaining < 1) break;
  }

  // Relleno: si sobran segundos (p. ej. una tanda de 180 s con 167 s de
  // creativos), se repiten creativos hasta cubrir el hueco para que el player
  // no termine mostrando el contador de la pausa. Se puede desactivar con
  // fillRepeat:false en la tanda.
  if (pool.fillRepeat !== false && remaining >= 1) {
    for (let guard = 0; guard < 50; guard += 1) {
      const fitting = candidates.filter(
        (c) => Number(c.durationSec) <= remaining + 0.01
      );
      if (fitting.length === 0) {
        // Hueco menor que cualquier creativo: se deja en negro (el player lo
        // tapa) en vez de recortar un anuncio a medias.
        break;
      }
      // El relleno no debe encadenar el mismo creativo: primero se prefieren
      // los que a?n no salieron en esta decisi?n y, si ya salieron todos, al
      // menos uno distinto del anterior.
      const lastId = spots.length > 0 ? spots[spots.length - 1].spotId : null;
      const fresh = fitting.filter((c) => !used.has(c.id));
      const noRepeat = (fresh.length > 0 ? fresh : fitting).filter((c) => c.id !== lastId);
      const poolChoice = noRepeat.length > 0 ? noRepeat : fitting;
      const fit = poolChoice.sort(
        (a, b) => Number(b.durationSec) - Number(a.durationSec)
      )[0];
      pushSpot(fit);
      if (remaining < 1) break;
    }
  }

  base.spots = spots;
  base.usedFallback = spots.length === 0;
  base.remainingSec = Math.max(0, remaining);
  base.message = spots.length === 0 ? 'No se pudo llenar la pausa.' : '';

  if (mutate && spots.length > 0) {
    for (const [id, score] of scores) {
      const current = state.cursors[id] || { score: 0, serves: 0 };
      current.score = Math.round((score + Number.EPSILON) * 1000) / 1000;
      const served = spots.reduce((n, s) => (s.spotId === id ? n + 1 : n), 0);
      if (served > 0) current.serves = (current.serves || 0) + served;
      current.updatedAt = base.at;
      state.cursors[id] = current;
    }
    state.decisions.unshift(base);
    if (state.decisions.length > 200) state.decisions.length = 200;
    saveState();
  }
  return base;
}

function recordImpression(payload) {
  const decisionId = String(payload.decisionId || '').trim();
  const spotId = String(payload.spotId || '').trim();
  const eventType = ['start', 'complete', 'skip'].includes(payload.eventType)
    ? payload.eventType
    : 'start';
  if (!decisionId || !spotId) return { ok: false, error: 'decisionId y spotId son obligatorios.' };

  const occurrence =
    Number.isInteger(payload.occurrence) && payload.occurrence >= 0 ? payload.occurrence : 0;
  const key = `${decisionId}:${spotId}:${occurrence}:${eventType}`;
  if (state.impressions[key]) {
    return { ok: true, duplicate: true, key };
  }

  const decision = state.decisions.find((d) => d.decisionId === decisionId);
  const spot = decision?.spots?.find((s) => s.spotId === spotId);
  const campaignId = String(payload.campaignId || spot?.campaignId || '').trim();
  const campaign = state.campaigns.find((c) => c.id === campaignId);
  const creative = state.creatives.find((c) => c.id === spotId);

  state.impressions[key] = {
    at: new Date().toISOString(),
    decisionId,
    spotId,
    occurrence,
    campaignId,
    eventType,
    playedSec: Number(payload.playedSec) || 0,
    playerUrl: String(payload.playerUrl || ''),
  };

  if (eventType === 'start') {
    if (campaign) campaign.deliveredImpressions = (Number(campaign.deliveredImpressions) || 0) + 1;
    if (creative) creative.deliveredImpressions = (Number(creative.deliveredImpressions) || 0) + 1;
  }
  if (eventType === 'complete' && creative) {
    creative.completedImpressions = (Number(creative.completedImpressions) || 0) + 1;
  }

  const keys = Object.keys(state.impressions);
  if (keys.length > 5000) {
    for (const k of keys.slice(0, keys.length - 4000)) delete state.impressions[k];
  }
  saveState();
  return { ok: true, key };
}

// === HTTP helpers ===
function json(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(data),
  });
  res.end(data);
}

function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('Cuerpo demasiado grande.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf-8')));
      } catch {
        reject(new Error('JSON inválido.'));
      }
    });
    req.on('error', reject);
  });
}

function readCookie(req, name) {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) return decodeURIComponent(part.slice(eq + 1).trim());
  }
  return null;
}

function sign(expiresAt) {
  const payload = String(expiresAt);
  const sig = crypto.createHmac('sha256', ADMIN_SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function isAdmin(req) {
  const token = readCookie(req, COOKIE);
  if (!token) return false;
  const dot = token.lastIndexOf('.');
  if (dot <= 0) return false;
  const payload = token.slice(0, dot);
  const provided = token.slice(dot + 1);
  const expected = crypto.createHmac('sha256', ADMIN_SECRET).update(payload).digest('base64url');
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
  return Number(payload) > Date.now();
}

function requireApiKey(req, res) {
  if (!API_KEY) return true;
  const header = String(req.headers.authorization || '');
  const bearer = header.replace(/^Bearer\s+/i, '').trim();
  const raw = String(req.headers['x-api-key'] || '').trim();
  if (bearer === API_KEY || raw === API_KEY) return true;
  json(res, 401, { error: 'API key inválida.' });
  return false;
}

/** True solo si hay API key configurada y coincide (no escribe respuesta). */
function hasValidApiKey(req) {
  if (!API_KEY) return false;
  const header = String(req.headers.authorization || '');
  const bearer = header.replace(/^Bearer\s+/i, '').trim();
  const raw = String(req.headers['x-api-key'] || '').trim();
  return bearer === API_KEY || raw === API_KEY;
}

function isLoopback(req) {
  const addr = String(req.socket.remoteAddress || '');
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

// Límite sencillo de intentos de login.
const loginAttempts = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (!entry || entry.resetAt <= now) {
    loginAttempts.set(ip, { count: 1, resetAt: now + 10 * 60 * 1000 });
    return false;
  }
  entry.count += 1;
  return entry.count > 8;
}

function publicState() {
  return {
    campaigns: state.campaigns,
    creatives: state.creatives,
    pools: state.pools,
    programs: state.programs,
    cursors: state.cursors,
    decisions: state.decisions.slice(0, 50),
    stats: {
      campaigns: state.campaigns.length,
      creatives: state.creatives.length,
      pools: state.pools.length,
      programs: state.programs.length,
      impressions: Object.values(state.impressions).filter((i) => i.eventType === 'start').length,
      updatedAt: state.updatedAt,
    },
  };
}

function upsert(list, value) {
  const index = list.findIndex((x) => x.id === value.id);
  if (index >= 0) list[index] = { ...list[index], ...value };
  else list.push(value);
}

function normalizeCampaign(input) {
  const id = String(input.id || `camp-${Date.now().toString(36)}`).trim();
  return {
    id,
    name: String(input.name || 'Campaña sin nombre').trim(),
    advertiser: String(input.advertiser || '').trim(),
    priority: Math.max(1, Number(input.priority) || 1),
    active: input.active !== false,
    startDate: String(input.startDate || '').slice(0, 10),
    endDate: String(input.endDate || '').slice(0, 10),
    targetImpressions: Math.max(0, Number(input.targetImpressions) || 0),
    deliveredImpressions: Math.max(0, Number(input.deliveredImpressions) || 0),
  };
}

function normalizeCreative(input) {
  const id = String(input.id || `crea-${Date.now().toString(36)}`).trim();
  return {
    id,
    campaignId: String(input.campaignId || '').trim(),
    title: String(input.title || 'Spot sin título').trim(),
    mediaUrl: String(input.mediaUrl || '').trim(),
    kind: input.kind === 'vast' ? 'vast' : 'hosted',
    vastTagUrl: String(input.vastTagUrl || '').trim(),
    durationSec: Math.max(0.04, Number(input.durationSec) || 0),
    inSec: Math.max(0, Number(input.inSec) || 0),
    weight: Math.max(1, Number(input.weight) || 1),
    role: ['commercial', 'promo', 'bumper', 'slate'].includes(input.role)
      ? input.role
      : 'commercial',
    active: input.active !== false,
    creativeUpid: String(input.creativeUpid || '').trim(),
    targetChannels: Array.isArray(input.targetChannels)
      ? input.targetChannels.map(String).filter(Boolean)
      : [],
    targetPlayerUrls: Array.isArray(input.targetPlayerUrls)
      ? input.targetPlayerUrls.map(String).filter(Boolean)
      : [],
    deliveredImpressions: Math.max(0, Number(input.deliveredImpressions) || 0),
    completedImpressions: Math.max(0, Number(input.completedImpressions) || 0),
    updatedAt: new Date().toISOString(),
  };
}

function normalizePool(input) {
  const id = String(input.id || `pool-${Date.now().toString(36)}`).trim();
  return {
    id,
    name: String(input.name || 'Tanda sin nombre').trim(),
    durationSec: Math.max(1, Number(input.durationSec) || 60),
    scteEventId: String(input.scteEventId || '').trim(),
    mode: input.mode === 'ordered' ? 'ordered' : 'rotation',
    fillRepeat: input.fillRepeat !== false,
    enabled: input.enabled !== false,
    creativeIds: Array.isArray(input.creativeIds)
      ? input.creativeIds.map(String).filter(Boolean)
      : [],
    targetChannels: Array.isArray(input.targetChannels)
      ? input.targetChannels.map(String).filter(Boolean)
      : [],
    targetPrograms: Array.isArray(input.targetPrograms)
      ? input.targetPrograms.map(String).filter(Boolean)
      : [],
    targetPlayerUrls: Array.isArray(input.targetPlayerUrls)
      ? input.targetPlayerUrls.map(String).filter(Boolean)
      : [],
    // Procedencia del orden: ultima lista que envio PUIG y cuando.
    puigOrder: Array.isArray(input.puigOrder) ? input.puigOrder.map(String).filter(Boolean) : [],
    puigSyncedAt: input.puigSyncedAt ? String(input.puigSyncedAt) : null,
    puigChannel: String(input.puigChannel || ''),
    updatedAt: new Date().toISOString(),
  };
}

function normalizeProgram(input) {
  return {
    id: String(input.id || '').trim(),
    title: String(input.title || input.name || 'Programa').trim(),
    channelSlug: String(input.channelSlug || '').trim(),
    inGrid: input.inGrid === true,
    gridTimes: Array.isArray(input.gridTimes)
      ? input.gridTimes.map(String).filter(Boolean)
      : [],
    nodes: Math.max(0, Number(input.nodes) || 0),
    nodeSec: Math.max(0, Number(input.nodeSec) || 0),
    updatedAt: new Date().toISOString(),
  };
}

function importBundle(bundle) {  const campaigns = Array.isArray(bundle.campaigns) ? bundle.campaigns : [];
  const creatives = Array.isArray(bundle.creatives) ? bundle.creatives : [];
  const avails = Array.isArray(bundle.avails) ? bundle.avails : [];
  const sources = Array.isArray(bundle.sources) ? bundle.sources : [];
  const assetUrl = new Map(
    sources.map((s) => {
      const raw = s.externalMediaUrl || s.mediaUrl || s.hlsPlaylistUrl || '';
      return [s.id, /^https?:\/\//i.test(raw) ? raw : ''];
    })
  );

  let defaultCampaign = state.campaigns.find((c) => c.id === 'camp-local');
  if (!defaultCampaign) {
    defaultCampaign = normalizeCampaign({
      id: 'camp-local',
      name: 'Rotación local',
      advertiser: 'Canal',
      priority: 5,
      active: true,
      targetImpressions: 0,
    });
    state.campaigns.push(defaultCampaign);
  }

  for (const c of campaigns) {
    upsert(state.campaigns, normalizeCampaign(c));
  }

  const creativeById = new Map(state.creatives.map((c) => [c.id, c]));
  for (const c of creatives) {
    const url = String(c.mediaUrl || assetUrl.get(c.assetId) || '');
    const normalized = normalizeCreative({
      ...c,
      mediaUrl: url,
      id: c.id,
      active: Boolean(url) && c.active !== false,
    });
    upsert(state.creatives, normalized);
    creativeById.set(normalized.id, normalized);
  }

  let createdCreatives = 0;
  for (const avail of avails) {
    const pool = normalizePool({
      id: avail.id,
      name: avail.name,
      durationSec: avail.targetDurationSec,
      scteEventId: avail.scte35?.spliceEventId,
      enabled: true,
      // Un bundle de PUIG es una tanda ya montada: el orden del editor manda.
      // La rotaci?n por peso queda como opci?n manual en el panel del adserver.
      mode: 'ordered',
      creativeIds: [],
    });
    const ids = [];
    for (const item of Array.isArray(avail.items) ? avail.items : []) {
      // Solo clips reales y reproducibles. Nada de rellenos automáticos ni
      // colas de menos de un segundo.
      if (item.autoFiller === true) continue;
      if (!(Number(item.durationSec) >= 1)) continue;
      const url = String(assetUrl.get(item.assetId) || '');
      if (!url) continue;
      const existing = creativeById.get(item.id);
      const creative = normalizeCreative({
        id: item.id,
        campaignId: existing?.campaignId || 'camp-local',
        title: item.title,
        mediaUrl: url,
        durationSec: item.durationSec,
        inSec: item.inSec,
        weight: existing?.weight || 1,
        role: item.role,
        active: true,
        creativeUpid: existing?.creativeUpid || `AD-${item.id.slice(-8).toUpperCase()}`,
        targetChannels: existing?.targetChannels || [],
        targetPlayerUrls: existing?.targetPlayerUrls || [],
      });
      if (!existing) createdCreatives++;
      upsert(state.creatives, creative);
      creativeById.set(creative.id, creative);
      ids.push(creative.id);
    }
    pool.creativeIds = ids;
    upsert(state.pools, pool);
  }

  saveState();
  return {
    ok: true,
    campaigns: state.campaigns.length,
    creatives: state.creatives.length,
    createdCreatives,
    pools: state.pools.length,
  };
}

// === Router ===
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;
  const method = req.method || 'GET';

  res.setHeader('X-Content-Type-Options', 'nosniff');

  if (method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Api-Key',
    });
    res.end();
    return;
  }

  try {
    if (pathname === '/health') {
      json(res, 200, {
        ok: true,
        service: 'puig-adserver',
        version: 1,
        pools: state.pools.length,
        creatives: state.creatives.length,
        campaigns: state.campaigns.length,
        uptimeSec: Math.round(process.uptime()),
      });
      return;
    }

    // Lectura de posiciones para el panel de PUIG (loopback, API key o admin).
    if (pathname === '/api/pools/status' && method === 'GET') {
      if (!isAdmin(req) && !hasValidApiKey(req) && !isLoopback(req)) {
        return json(res, 401, { error: 'Sesion requerida.' });
      }
      return json(res, 200, {
        at: new Date().toISOString(),
        pools: state.pools.map((p) => ({
          id: p.id,
          name: p.name,
          mode: p.mode,
          enabled: p.enabled !== false,
          durationSec: p.durationSec,
          scteEventId: p.scteEventId,
          creativeIds: p.creativeIds || [],
          puigOrder: p.puigOrder || [],
          puigSyncedAt: p.puigSyncedAt || null,
          puigChannel: p.puigChannel || '',
          updatedAt: p.updatedAt,
        })),
        creatives: state.creatives.map((c) => ({
          id: c.id,
          title: c.title,
          durationSec: Number(c.durationSec) || 0,
          active: c.active !== false,
          role: c.role || 'commercial',
        })),
      });
    }

    if (pathname === '/ad-decision' && method === 'POST') {
      if (!requireApiKey(req, res)) return;
      const body = await readBody(req);
      const decision = decide(body);
      json(res, 200, decision);
      return;
    }

    if (pathname === '/impression' && method === 'POST') {
      if (!requireApiKey(req, res)) return;
      const body = await readBody(req);
      json(res, 200, recordImpression(body));
      return;
    }

    // Proxy de tags VAST (Google Ads u otras fuentes). Hosts permitidos en AD_VAST_HOSTS.
    if (pathname === '/vast' && method === 'GET') {
      const src = url.searchParams.get('src') || '';
      let target;
      try {
        target = new URL(src);
      } catch {
        return json(res, 400, { error: 'src inválido.' });
      }
      const allowed = String(
        process.env.AD_VAST_HOSTS ||
          'pubads.g.doubleclick.net,securepubads.g.doubleclick.net,googleads.g.doubleclick.net'
      )
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
      const host = target.hostname.toLowerCase();
      const hostOk = allowed.some((h) => host === h || host.endsWith(`.${h}`));
      if (!/^https?:$/.test(target.protocol) || !hostOk) {
        return json(res, 403, { error: 'Host no permitido para VAST.' });
      }
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 4000);
      try {
        const upstream = await fetch(target, {
          headers: { Accept: 'application/xml,text/xml,*/*' },
          signal: ctrl.signal,
        });
        const xml = await upstream.text();
        res.writeHead(upstream.ok ? 200 : 502, {
          'Content-Type': 'application/xml; charset=utf-8',
          'Cache-Control': 'no-store',
          'Access-Control-Allow-Origin': '*',
        });
        res.end(xml);
      } catch {
        json(res, 502, { error: 'No se pudo obtener el VAST.' });
      } finally {
        clearTimeout(timer);
      }
      return;
    }

    // Registro de programas del canal (lo llama PUIG al guardar programas con nodos)
    if (pathname === '/api/programs' && method === 'POST') {
      // Escribe el playout del canal: cookie de admin, API key o loopback.
      if (!isAdmin(req) && !hasValidApiKey(req) && !isLoopback(req)) {
        return json(res, 401, { error: 'Sesión requerida.' });
      }
      const body = await readBody(req);
      const list = Array.isArray(body.programs) ? body.programs : [];
      const channel = String(body.channelSlug || '').trim();
      const incoming = new Set();
      let upserted = 0;
      for (const item of list) {
        const program = normalizeProgram({ ...item, channelSlug: item.channelSlug || channel });
        if (!program.id) continue;
        incoming.add(program.id);
        upsert(state.programs, program);
        upserted++;
      }
      // PUIG manda la lista completa: lo que ya no existe se retira, pero solo
      // del mismo canal (el módulo puede servir a varios canales).
      if (body.replace === true) {
        state.programs = state.programs.filter(
          (p) => !(p.channelSlug === channel && !incoming.has(p.id))
        );
      }
      saveState();
      return json(res, 200, { ok: true, upserted, programs: state.programs.length });
    }

    // Orden de las tandas que manda PUIG al guardar el pod o recompilar.
    // Solo actualiza pools ya importados: no crea pools ni creativos, y no
    // toca el modo (orden fijo / rotaci?n), que es del panel del m?dulo.
    if (pathname === '/api/pools/order' && method === 'POST') {
      if (!isAdmin(req) && !hasValidApiKey(req) && !isLoopback(req)) {
        return json(res, 401, { error: 'Sesi?n requerida.' });
      }
      const body = await readBody(req);
      const list = Array.isArray(body.pools) ? body.pools : [];
      const known = new Set(state.creatives.map((c) => c.id));
      let updated = 0;
      const missing = [];
      for (const item of list) {
        const id = String(item.id || '').trim();
        if (!id) continue;
        const pool = state.pools.find((x) => x.id === id);
        if (!pool) {
          missing.push(id);
          continue;
        }
        if (item.name !== undefined) pool.name = String(item.name || pool.name).trim();
        if (item.durationSec !== undefined) {
          pool.durationSec = Math.max(1, Number(item.durationSec) || pool.durationSec);
        }
        if (item.scteEventId !== undefined) pool.scteEventId = String(item.scteEventId || '');
        if (Array.isArray(item.creativeIds)) {
          // El orden (y las repeticiones intencionales) los fija PUIG. Se
          // descartan ids que a?n no existen como creativo en el m?dulo.
          pool.creativeIds = item.creativeIds.map(String).filter((cid) => known.has(cid));
        }
        if (Array.isArray(item.items)) {
          // Mantiene las duraciones del modulo alineadas con la ventana Avail:
          // un spot recortado en PUIG (bumper 15 -> 13 s) debe caber en la
          // decision del adserver; si no, la pausa termina en negro.
          for (const entry of item.items) {
            const cid = String(entry.id || '').trim();
            const dur = Number(entry.durationSec);
            if (!cid || !Number.isFinite(dur) || dur < 0.04) continue;
            const creative = state.creatives.find((c) => c.id === cid);
            if (creative) {
              creative.durationSec = Math.round(dur * 1000) / 1000;
              if (entry.title !== undefined && String(entry.title).trim()) {
                // El título editado en la videoteca viaja con el clip y manda
                // sobre el nombre original que quedó al importar el creativo.
                creative.title = String(entry.title).trim();
              }
              if (entry.inSec !== undefined) {
                // El punto de entrada lo manda PUIG: un inSec viejo sumado a la
                // duración real hacía que el clip se acabara antes de tiempo.
                const inSec = Math.max(0, Number(entry.inSec) || 0);
                creative.inSec = Math.round(inSec * 1000) / 1000;
              }
              creative.updatedAt = new Date().toISOString();
            }
          }
        }
        pool.puigOrder = [...pool.creativeIds];
        pool.puigSyncedAt = new Date().toISOString();
        pool.puigChannel = String(body.channelSlug || '');
        pool.updatedAt = new Date().toISOString();
        updated++;
      }
      if (updated > 0) saveState();
      return json(res, 200, { ok: true, updated, missing });
    }

    // Auth del panel
    if (pathname === '/api/auth/login' && method === 'POST') {
      const ip = req.socket.remoteAddress || 'desconocida';
      if (rateLimited(ip)) return json(res, 429, { error: 'Demasiados intentos.' });
      const body = await readBody(req);
      const provided = Buffer.from(String(body.password || ''));
      const expected = Buffer.from(ADMIN_PASSWORD);
      const ok =
        provided.length === expected.length && crypto.timingSafeEqual(provided, expected);
      if (!ok) return json(res, 401, { error: 'Contraseña incorrecta.' });
      res.setHeader(
        'Set-Cookie',
        `${COOKIE}=${sign(Date.now() + SESSION_MS)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${Math.floor(
          SESSION_MS / 1000
        )}`
      );
      json(res, 200, { ok: true });
      return;
    }
    if (pathname === '/api/auth/logout' && method === 'POST') {
      res.setHeader('Set-Cookie', `${COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
      return json(res, 200, { ok: true });
    }
    if (pathname === '/api/auth/me') {
      return json(res, 200, { authenticated: isAdmin(req) });
    }

    // Panel privado
    if (pathname.startsWith('/api/') && !isAdmin(req)) {
      return json(res, 401, { error: 'Sesión requerida.' });
    }

    if (pathname === '/api/state' && method === 'GET') {
      return json(res, 200, publicState());
    }

    if (pathname === '/api/campaigns' && method === 'POST') {
      const body = await readBody(req);
      if (!body.id) body.id = `camp-${Date.now().toString(36)}`;
      const campaign = normalizeCampaign(body);
      upsert(state.campaigns, campaign);
      saveState();
      return json(res, 200, { ok: true, campaign });
    }
    if (pathname.startsWith('/api/campaigns/') && method === 'DELETE') {
      const id = decodeURIComponent(pathname.slice('/api/campaigns/'.length));
      state.campaigns = state.campaigns.filter((c) => c.id !== id);
      saveState();
      return json(res, 200, { ok: true });
    }

    if (pathname === '/api/creatives' && method === 'POST') {
      const body = await readBody(req);
      if (!body.id) body.id = `crea-${Date.now().toString(36)}`;
      const creative = normalizeCreative(body);
      if (creative.kind === 'vast' ? !creative.vastTagUrl : !creative.mediaUrl) {
        return json(res, 400, { error: creative.kind === 'vast' ? 'vastTagUrl obligatorio.' : 'mediaUrl obligatorio.' });
      }
      upsert(state.creatives, creative);
      saveState();
      return json(res, 200, { ok: true, creative });
    }
    if (pathname.startsWith('/api/creatives/') && method === 'DELETE') {
      const id = decodeURIComponent(pathname.slice('/api/creatives/'.length));
      state.creatives = state.creatives.filter((c) => c.id !== id);
      for (const pool of state.pools) pool.creativeIds = pool.creativeIds.filter((x) => x !== id);
      saveState();
      return json(res, 200, { ok: true });
    }

    if (pathname === '/api/pools' && method === 'POST') {
      const body = await readBody(req);
      if (!body.id) body.id = `pool-${Date.now().toString(36)}`;
      const pool = normalizePool(body);
      const prevPool = state.pools.find((p) => p.id === pool.id);
      if (prevPool) {
        // La metadata de sincronizacion la escribe PUIG; guardar desde este
        // panel no debe borrarla. Si aqui se cambia el orden, la comparacion
        // con puigOrder lo marca como "Editado aqui".
        if (!pool.puigOrder.length) pool.puigOrder = prevPool.puigOrder || [];
        pool.puigSyncedAt = pool.puigSyncedAt || prevPool.puigSyncedAt || null;
        pool.puigChannel = pool.puigChannel || prevPool.puigChannel || '';
      }
      upsert(state.pools, pool);
      saveState();
      return json(res, 200, { ok: true, pool });
    }
    if (pathname.startsWith('/api/pools/') && method === 'DELETE') {
      const id = decodeURIComponent(pathname.slice('/api/pools/'.length));
      state.pools = state.pools.filter((p) => p.id !== id);
      saveState();
      return json(res, 200, { ok: true });
    }

    if (pathname.startsWith('/api/programs/') && method === 'DELETE') {
      const id = decodeURIComponent(pathname.slice('/api/programs/'.length));
      state.programs = state.programs.filter((p) => p.id !== id);
      saveState();
      return json(res, 200, { ok: true });
    }

    if (pathname === '/api/import' && method === 'POST') {
      const body = await readBody(req, 8 * 1024 * 1024);
      const bundle = body.bundle || body;
      return json(res, 200, importBundle(bundle));
    }

    if (pathname === '/api/simulate' && method === 'POST') {
      const body = await readBody(req);
      return json(res, 200, decide(body, { mutate: false }));
    }

    if (pathname === '/api/decisions' && method === 'GET') {
      return json(res, 200, { decisions: state.decisions.slice(0, 100) });
    }

    if (pathname === '/api/stats' && method === 'GET') {
      const impressions = Object.values(state.impressions);
      return json(res, 200, {
        totals: {
          impressions: impressions.filter((i) => i.eventType === 'start').length,
          completions: impressions.filter((i) => i.eventType === 'complete').length,
          decisions: state.decisions.length,
        },
        byCampaign: state.campaigns.map((c) => ({
          id: c.id,
          name: c.name,
          delivered: Number(c.deliveredImpressions) || 0,
          target: Number(c.targetImpressions) || 0,
        })),
      });
    }

    // Estáticos del panel
    if (method === 'GET') {
      const file = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
      const full = path.resolve(PUBLIC_DIR, file);
      if (full.startsWith(PUBLIC_DIR) && fs.existsSync(full) && fs.statSync(full).isFile()) {
        const ext = path.extname(full).toLowerCase();
        const type =
          ext === '.html'
            ? 'text/html; charset=utf-8'
            : ext === '.js'
              ? 'text/javascript; charset=utf-8'
              : ext === '.css'
                ? 'text/css; charset=utf-8'
                : 'application/octet-stream';
        res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
        fs.createReadStream(full).pipe(res);
        return;
      }
    }

    json(res, 404, { error: 'No encontrado.' });
  } catch (err) {
    json(res, 400, { error: err instanceof Error ? err.message : 'Error.' });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`PUIG Ad Server escuchando en http://0.0.0.0:${PORT}`);
  console.log(`Panel: http://0.0.0.0:${PORT}/  · contraseña en ${PASSWORD_PATH}`);
});
