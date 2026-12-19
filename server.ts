import express from 'express';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { execFile } from 'node:child_process';
import multer from 'multer';
import { createServer as createViteServer } from 'vite';
import { getChannelClockParts } from './src/utils/channelClock.ts';
import {
  MEDIA_UPLOADS_DIR,
  LAB_DIR,
  buildEpgJson,
  buildEpgXml,
  buildExternalAdBundle,
  buildHlsManifest,
  archiveMediaAsset,
  createCheckpoint,
  deleteMediaAsset,
  ensurePlayerAdDecision,
  forgetMediaAsset,
  getAssetReferences,
  getAdPoolSyncStatus,
  getCachedWorkspaceState,
  getServerClockInfo,
  getWorkspaceState,
  importPlatformProgrammingToCalendar,
  onAirStateAt,
  ingestMediaAsset,
  ingestPresegmentedHlsPackage,
  ingestRemoteMediaAsset,
  getLibraryHealth,
  importServerVodLibrary,
  listAsRunHistory,
  listServerLocalMediaFiles,
  listServerVodLibrary,
  logAiredLoopItem,
  logAiredQueueItem,
  sweepAiredItems,
  normalizeAssetsToChannelProfile,
  purgeMediaAsset,
  readRawLabFile,
  recompileAndSaveSchedule,
  deleteChannelBugLogo,
  deleteProgramContainer,
  relinkMediaAsset,
  renameAndUpdateAssetWithoutBreakingLinks,
  renameProject,
  resolveChannelBugLogo,
  resolveConfinedPath,
  restoreBackupOrCheckpoint,
  restoreMediaAsset,
  saveChannelBugLogo,
  saveAdAvail,
  saveAdCampaignsAndTriggers,
  saveAdConnectorConfig,
  saveAdPod,
  saveCalendar,
  saveEngineSettings,
  saveGridSlots,
  saveLoopAndSlate,
  saveProgramContainer,
  saveVodCues,
  scanRemoteMediaFolder,
  simulateAdRotationServe,
  syncAdPoolOrderNow,
  testExternalAdDecision,
  triggerAssetPresegmentation,
} from './server/playoutStore.ts';
import {
  MEDIA_MASTERS_DIR,
  buildNativePlayerManifest,
  clearHlsCache,
  countReadySegments,
  getDirectSegmentPath,
  getEncoderStatus,
  getOrEncodeHlsSegment,
  getVodHlsDir,
  probeMediaTechnicalMeta,
  pruneStaleHlsSpecs,
} from './server/hlsEngine.ts';
import {
  listPlantaSlates,
  renderPlantaSlate,
  readPlantaConfig,
  savePlantaConfig,
  slugifySlateName,
  PLANTA_BG_DIR,
  PLANTA_CONT_DIR,
} from './server/plantaSlates.ts';
import { buildPodExport, ensurePodFragment } from './server/podExport.ts';
import type { ServerSystemStats } from './src/types/playout.ts';

const PORT = Number(process.env.PORT) || 3000;

// === Autenticación del admin ===
// Cookie firmada con HMAC (httpOnly, SameSite=Lax). Sin dependencias nuevas:
// node:crypto basta y el secreto se persiste para que las sesiones sobrevivan
// a un reinicio. La contraseña sale de PUIG_ADMIN_PASSWORD; si no está definida,
// se genera una y se guarda en lab/admin-password.txt (se imprime la ruta).
const ADMIN_COOKIE = 'puig_admin';
const ADMIN_SESSION_MS = 12 * 60 * 60 * 1000;

function readOrCreateSecret(fileName: string, generate: () => string): string {
  const filePath = path.join(LAB_DIR, fileName);
  try {
    if (fs.existsSync(filePath)) {
      const value = fs.readFileSync(filePath, 'utf-8').trim();
      if (value) return value;
    }
  } catch {
    // si no se puede leer, se genera uno efímero
  }
  const value = generate();
  try {
    fs.mkdirSync(LAB_DIR, { recursive: true });
    fs.writeFileSync(filePath, value, { mode: 0o600 });
  } catch {
    // el valor efímero sigue sirviendo hasta el próximo reinicio
  }
  return value;
}

const ADMIN_SECRET =
  process.env.PUIG_ADMIN_SECRET?.trim() ||
  readOrCreateSecret('admin-secret.txt', () => crypto.randomBytes(32).toString('hex'));

const ADMIN_PASSWORD =
  process.env.PUIG_ADMIN_PASSWORD?.trim() ||
  readOrCreateSecret('admin-password.txt', () =>
    crypto.randomBytes(9).toString('base64url')
  );

function signAdminSession(expiresAtMs: number): string {
  const payload = String(expiresAtMs);
  const sig = crypto.createHmac('sha256', ADMIN_SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function readCookie(req: express.Request, name: string): string | null {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) {
      return decodeURIComponent(part.slice(eq + 1).trim());
    }
  }
  return null;
}

function isAdminAuthenticated(req: express.Request): boolean {
  const token = readCookie(req, ADMIN_COOKIE);
  if (!token) return false;
  const dot = token.lastIndexOf('.');
  if (dot <= 0) return false;
  const payload = token.slice(0, dot);
  const provided = token.slice(dot + 1);
  const expected = crypto
    .createHmac('sha256', ADMIN_SECRET)
    .update(payload)
    .digest('base64url');
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
  const expiresAt = Number(payload);
  return Number.isFinite(expiresAt) && expiresAt > Date.now();
}

// Límite simple de intentos de login: 8 fallos por IP cada 10 minutos.
const loginAttempts = new Map<string, { count: number; resetAt: number }>();
function loginRateLimited(ip: string): boolean {
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (!entry || entry.resetAt <= now) {
    loginAttempts.set(ip, { count: 1, resetAt: now + 10 * 60 * 1000 });
    return false;
  }
  entry.count += 1;
  return entry.count > 8;
}

// Rutas públicas: el player y las integraciones HLS no llevan cookie.
const PUBLIC_API_PATHS = new Set([
  '/api/auth/login',
  '/api/auth/me',
  '/api/auth/logout',
  '/api/onair',
  '/api/epg',
  '/api/ads/impression',
  '/api/ads/media',
  '/api/ads/vast',
]);
// Rutas públicas solo en lectura (el logo de la mosca lo sube/borra el admin con cookie).
const PUBLIC_GET_API_PATHS = new Set(['/api/branding/bug']);
function isPublicApiPath(pathname: string, method: string): boolean {
  if (PUBLIC_API_PATHS.has(pathname)) return true;
  if ((method === 'GET' || method === 'HEAD') && PUBLIC_GET_API_PATHS.has(pathname)) return true;
  return pathname.startsWith('/api/hls/');
}

// Hosts desde los que el player puede pedir media publicitaria. Por defecto la
// videoteca local; se puede ampliar con PUIG_AD_MEDIA_HOSTS.
const AD_MEDIA_HOSTS = (
  process.env.PUIG_AD_MEDIA_HOSTS || '192.168.1.150:9000,127.0.0.1:9000,localhost:9000'
)
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);

// Hosts de tags VAST que el player puede resolver (Google Ads y similares).
// Se amplía con PUIG_AD_VAST_HOSTS (coma). El fetch lo hace el servidor, así
// que el navegador no sufre CORS y no hace falta exponer credenciales.
const AD_VAST_HOSTS = (
  process.env.PUIG_AD_VAST_HOSTS ||
  'pubads.g.doubleclick.net,securepubads.g.doubleclick.net,googleads.g.doubleclick.net,ads.stickyadstv.com'
)
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);

function resolveAllowedVastUrl(raw: string): URL | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    const host = url.hostname.toLowerCase();
    return AD_VAST_HOSTS.some((h) => host === h || host.endsWith(`.${h}`)) ? url : null;
  } catch {
    return null;
  }
}

function resolveAllowedAdMediaUrl(raw: string): URL | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    const port = url.port || (url.protocol === 'https:' ? '443' : '80');
    const host = `${url.hostname}:${port}`.toLowerCase();
    return AD_MEDIA_HOSTS.includes(host) ? url : null;
  } catch {
    return null;
  }
}

// Muestreo de CPU para /api/system/stats: tiempos acumulados de todos los
// núcleos; el % se obtiene comparando con la muestra anterior.
function readCpuTimes(): { idle: number; total: number } {
  let idle = 0;
  let total = 0;
  for (const cpu of os.cpus()) {
    idle += cpu.times.idle;
    total += cpu.times.user + cpu.times.nice + cpu.times.sys + cpu.times.idle + cpu.times.irq;
  }
  return { idle, total };
}

let lastCpuSample = { idle: 0, total: 0 };
let lastCpuSampleAt = 0;
let lastCpuPct = 0;
// Ventana mínima de muestreo: dos peticiones casi simultáneas (panel + otra
// pestaña) daban una diferencia de tiempos de ~0 ms y el cálculo salía 0 % o
// 100 % sin sentido. Por debajo de 1 s se devuelve la última lectura válida.
const CPU_MIN_WINDOW_MS = 5000;

if (!fs.existsSync(MEDIA_UPLOADS_DIR)) {
  fs.mkdirSync(MEDIA_UPLOADS_DIR, { recursive: true });
}
if (!fs.existsSync(MEDIA_MASTERS_DIR)) {
  fs.mkdirSync(MEDIA_MASTERS_DIR, { recursive: true });
}

const ALLOWED_MEDIA_EXTS = new Set(['.mp4', '.webm', '.mov', '.m4v', '.ts']);

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    cb(null, MEDIA_UPLOADS_DIR);
  },
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const safeExt = ALLOWED_MEDIA_EXTS.has(ext) ? ext : '.mp4';
    const base = path
      .basename(file.originalname, ext)
      .toLowerCase()
      .replace(/[^a-z0-9-_]+/g, '-')
      .slice(0, 48);
    cb(null, `${base || 'media'}-${Date.now()}${safeExt}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 250 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (!ALLOWED_MEDIA_EXTS.has(ext)) {
      cb(new Error('Extensión no soportada. Usa .mp4, .webm, .mov, .m4v o .ts.'));
      return;
    }
    cb(null, true);
  },
});

async function startServer(): Promise<void> {
  const app = express();
  app.use(express.json({ limit: '5mb' }));

  const corsForPublicJson: express.RequestHandler = (req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  };
  app.use(['/api/onair', '/api/epg', '/api/branding/bug', '/api/ads/media', '/api/ads/vast'], corsForPublicJson);

  // Todo /api salvo el player y las rutas públicas exige cookie de admin.
  app.use('/api', (req, res, next) => {
    if (req.method === 'OPTIONS') {
      next();
      return;
    }
    const pathname = (req.originalUrl || req.url).split('?')[0];
    if (isPublicApiPath(pathname, req.method) || isAdminAuthenticated(req)) {
      next();
      return;
    }
    res.status(401).json({ error: 'Sesión de administrador requerida.' });
  });

  app.post('/api/auth/login', (req, res) => {
    const ip = req.ip || req.socket.remoteAddress || 'desconocida';
    if (loginRateLimited(ip)) {
      res.status(429).json({ error: 'Demasiados intentos. Espera 10 minutos.' });
      return;
    }
    const provided = Buffer.from(String(req.body?.password ?? ''));
    const expected = Buffer.from(ADMIN_PASSWORD);
    const ok =
      provided.length === expected.length && crypto.timingSafeEqual(provided, expected);
    if (!ok) {
      res.status(401).json({ error: 'Contraseña incorrecta.' });
      return;
    }
    res.cookie(ADMIN_COOKIE, signAdminSession(Date.now() + ADMIN_SESSION_MS), {
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      maxAge: ADMIN_SESSION_MS,
      secure: false,
    });
    res.json({ ok: true });
  });

  app.post('/api/auth/logout', (_req, res) => {
    res.clearCookie(ADMIN_COOKIE, { path: '/' });
    res.json({ ok: true });
  });

  app.get('/api/auth/me', (req, res) => {
    res.json({ authenticated: isAdminAuthenticated(req) });
  });

  // Initialize workspace on startup
  getWorkspaceState();

  app.get('/api/workspace', (_req, res) => {
    try {
      res.json(getWorkspaceState());
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // Estado del player: se calcula sobre la copia en memoria, sin escribir
  // archivos ni encolar manifiestos. Es la única ruta que el player sondea.
  app.get('/api/onair', (req, res) => {
    try {
      const player = String(req.query.player ?? '').trim().slice(0, 200);
      const state = getCachedWorkspaceState();
      if (player) ensurePlayerAdDecision(state, player);
      res.setHeader('Cache-Control', 'no-store');
      res.json(onAirStateAt(state, Date.now(), player || undefined));
    } catch (err) {
      console.error(`[onair] ${new Date().toISOString()} ${(err as Error).message}`);
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.get('/api/epg', (_req, res) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      res.json(buildEpgJson(getCachedWorkspaceState()));
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // Proxy de media publicitaria: el player pide los clips al mismo origen y
  // este servidor los trae de la videoteca. Sin esto, un HLS en :9000 falla por
  // CORS en el navegador. Reescribe las URI del playlist para que los segmentos
  // también pasen por aquí.
  app.get('/api/ads/media', async (req, res) => {
    const source = String(req.query.src ?? '');
    const target = resolveAllowedAdMediaUrl(source);
    if (!target) {
      res.status(400).json({ error: 'Media publicitaria no permitida.' });
      return;
    }
    // Si el creativo vive en la carpeta compartida de la videoteca, se sirve
    // desde disco (misma fuente que usa el motor), sin depender de :9000.
    if (target.port === '9000') {
      try {
        const libraryRoot = process.env.PUIG_VOD_LIBRARY_DIR || '/home/hypertv/hypertv/vod';
        const parts = target.pathname.split('/').filter(Boolean).map((s) => decodeURIComponent(s));
        const slug = parts[0];
        const fileName = path.basename(parts[parts.length - 1] || 'index.m3u8');
        if (slug) {
          const localFile = path.resolve(libraryRoot, slug, fileName);
          if (localFile.startsWith(libraryRoot + path.sep) && fs.existsSync(localFile)) {
            const ext = path.extname(localFile).toLowerCase();
            if (ext === '.m3u8') {
              const text = fs.readFileSync(localFile, 'utf-8');
              const rewritten = text
                .split('\n')
                .map((line) => {
                  const trimmed = line.trim();
                  if (!trimmed || trimmed.startsWith('#')) return line;
                  const absolute = new URL(trimmed, target);
                  return `/api/ads/media?src=${encodeURIComponent(absolute.toString())}`;
                })
                .join('\n');
              res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
              res.setHeader('Cache-Control', 'no-store');
              res.send(rewritten);
              return;
            }
            res.setHeader('Content-Type', ext === '.ts' ? 'video/mp2t' : 'application/octet-stream');
            res.setHeader('Cache-Control', 'public, max-age=3600');
            fs.createReadStream(localFile).pipe(res);
            return;
          }
        }
      } catch {
        // cae al proxy HTTP de abajo
      }
    }
    try {
      const upstreamHeaders: Record<string, string> = {};
      if (req.headers.range) upstreamHeaders.Range = String(req.headers.range);
      const upstream = await fetch(target, {
        headers: upstreamHeaders,
        signal: AbortSignal.timeout(8000),
      });
      if (!upstream.ok && upstream.status !== 206) {
        res.status(upstream.status).end();
        return;
      }
      const contentType = upstream.headers.get('content-type') || '';
      const isPlaylist =
        /mpegurl/i.test(contentType) || /\.m3u8(\?|$)/i.test(target.pathname);
      if (isPlaylist) {
        const text = await upstream.text();
        const rewritten = text
          .split('\n')
          .map((line) => {
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith('#')) return line;
            try {
              const absolute = new URL(trimmed, target);
              return `/api/ads/media?src=${encodeURIComponent(absolute.toString())}`;
            } catch {
              return line;
            }
          })
          .join('\n');
        res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.send(rewritten);
        return;
      }
      res.status(upstream.status === 206 ? 206 : 200);
      if (contentType) res.setHeader('Content-Type', contentType);
      const contentLength = upstream.headers.get('content-length');
      if (contentLength) res.setHeader('Content-Length', contentLength);
      const contentRange = upstream.headers.get('content-range');
      if (contentRange) res.setHeader('Content-Range', contentRange);
      res.setHeader('Accept-Ranges', upstream.headers.get('accept-ranges') || 'bytes');
      res.setHeader('Cache-Control', 'public, max-age=3600');
      if (!upstream.body) {
        res.end();
        return;
      }
      Readable.fromWeb(upstream.body as unknown as import('node:stream/web').ReadableStream).pipe(res);
    } catch {
      res.status(502).end();
    }
  });

  // Proxy de tags VAST (Google Ads, etc.): el player pide el tag al mismo
  // origen, el servidor lo descarga (sin CORS ni claves en el navegador) y
  // devuelve el XML. Los hosts permitidos vienen de PUIG_AD_VAST_HOSTS.
  app.get('/api/ads/vast', async (req, res) => {
    const src = String(req.query.src ?? '');
    const target = resolveAllowedVastUrl(src);
    if (!target) {
      res.status(400).json({ error: 'Tag VAST no permitido.' });
      return;
    }
    try {
      const upstream = await fetch(target, {
        headers: { Accept: 'application/xml,text/xml,*/*' },
        signal: AbortSignal.timeout(4000),
      });
      if (!upstream.ok) {
        res.status(upstream.status).end();
        return;
      }
      const xml = await upstream.text();
      res.setHeader('Content-Type', 'application/xml; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.send(xml);
    } catch {
      res.status(502).end();
    }
  });

  // Beacon de impresión del player. Se reenvía server-side al módulo externo:
  // así la API key no queda en el navegador y no hace falta CORS.
  app.post('/api/ads/impression', async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const decisionId = String(body.decisionId ?? '').trim();
    const spotId = String(body.spotId ?? '').trim();
    if (!decisionId || !spotId) {
      res.status(400).json({ ok: false, error: 'decisionId y spotId son obligatorios.' });
      return;
    }
    const state = getCachedWorkspaceState();
    const connector = state.adConnector;
    const endpoint = String(connector.endpointUrl || '').trim();
    if (!endpoint) {
      res.json({ ok: false, error: 'Conector sin endpoint.' });
      return;
    }
    let target: URL;
    try {
      target = new URL('/impression', endpoint);
    } catch {
      res.json({ ok: false, error: 'Endpoint inválido.' });
      return;
    }
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (connector.apiKeyHeader?.trim()) headers.Authorization = connector.apiKeyHeader.trim();
    try {
      const upstream = await fetch(target, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          decisionId,
          spotId,
          campaignId: String(body.campaignId ?? ''),
          eventType: String(body.eventType ?? 'start'),
          playedSec: Number(body.playedSec) || 0,
          playerUrl: String(body.playerUrl ?? ''),
        }),
        signal: AbortSignal.timeout(Math.min(1200, connector.timeoutMs || 1200)),
      });
      res.json({ ok: upstream.ok });
    } catch {
      res.json({ ok: false });
    }
  });

  app.get('/api/system/clock', (_req, res) => {
    try {
      const state = getWorkspaceState();
      res.json(getServerClockInfo(state.metadataConfig));
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // Estado de CPU/RAM del servidor para el panel lateral. El % de CPU se
  // calcula por diferencia entre muestras (la primera petición da 0), así se
  // ve el uso real durante los últimos segundos y no la media desde el arranque.
  app.get('/api/system/stats', (_req, res) => {
    try {
      const sample = readCpuTimes();
      const nowMs = Date.now();
      let cpuLoadPct = lastCpuPct;
      if (lastCpuSample.total === 0) {
        // Primera lectura: solo sirve de referencia.
        lastCpuSample = sample;
        lastCpuSampleAt = nowMs;
        cpuLoadPct = 0;
      } else if (nowMs - lastCpuSampleAt >= CPU_MIN_WINDOW_MS) {
        const deltaTotal = sample.total - lastCpuSample.total;
        const deltaIdle = sample.idle - lastCpuSample.idle;
        cpuLoadPct =
          deltaTotal > 0
            ? Math.max(0, Math.min(100, Math.round((1 - deltaIdle / deltaTotal) * 100)))
            : 0;
        lastCpuSample = sample;
        lastCpuSampleAt = nowMs;
        lastCpuPct = cpuLoadPct;
      }
      const totalMem = os.totalmem();
      const freeMem = os.freemem();
      const usedMem = Math.max(0, totalMem - freeMem);
      res.json({
        cpuLoadPct,
        cpuCores: os.cpus().length,
        loadAvg1: Math.round(os.loadavg()[0] * 100) / 100,
        ramUsedPct: Math.round((usedMem / totalMem) * 100),
        ramUsedMb: Math.round(usedMem / 1024 / 1024),
        ramTotalMb: Math.round(totalMem / 1024 / 1024),
        uptimeSec: Math.round(os.uptime()),
        encoder: getEncoderStatus(),
      } satisfies ServerSystemStats);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.post(
    '/api/media/upload-chunk',
    express.raw({ type: 'application/octet-stream', limit: '8mb' }),
    (req, res) => {
      try {
        const uploadId = String(req.query.uploadId ?? '');
        const chunkIndex = Number(req.query.chunkIndex);
        const totalChunks = Number(req.query.totalChunks);
        const originalName = String(req.query.fileName ?? 'video.mp4');

        if (!/^[a-zA-Z0-9_-]{8,64}$/.test(uploadId)) {
          res.status(400).json({ error: 'uploadId inválido.' });
          return;
        }
        if (
          !Number.isInteger(chunkIndex) ||
          !Number.isInteger(totalChunks) ||
          chunkIndex < 0 ||
          totalChunks <= 0 ||
          chunkIndex >= totalChunks ||
          totalChunks > 120
        ) {
          res.status(400).json({ error: 'Índices de fragmento inválidos.' });
          return;
        }

        const ext = path.extname(originalName).toLowerCase();
        if (!ALLOWED_MEDIA_EXTS.has(ext)) {
          res.status(400).json({ error: 'Extensión no soportada. Usa .mp4, .webm, .mov, .m4v o .ts.' });
          return;
        }

        const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        if (buf.length === 0) {
          res.status(400).json({ error: 'Fragmento vacío.' });
          return;
        }

        const tempName = `.part-${uploadId}${ext}`;
        const tempPath = resolveConfinedPath(MEDIA_UPLOADS_DIR, tempName);

        if (chunkIndex === 0) {
          fs.writeFileSync(tempPath, buf);
        } else {
          if (!fs.existsSync(tempPath)) {
            res.status(400).json({ error: 'Sesión de subida no encontrada o expirada.' });
            return;
          }
          const stat = fs.statSync(tempPath);
          if (stat.size + buf.length > 260 * 1024 * 1024) {
            fs.unlinkSync(tempPath);
            res.status(400).json({ error: 'El video excede el máximo permitido de 250 MB.' });
            return;
          }
          fs.appendFileSync(tempPath, buf);
        }

        if (chunkIndex === totalChunks - 1) {
          const base = path
            .basename(originalName, ext)
            .toLowerCase()
            .replace(/[^a-z0-9-_]+/g, '-')
            .slice(0, 48);
          const finalFileName = `${base || 'media'}-${Date.now()}${ext}`;
          const finalPath = resolveConfinedPath(MEDIA_UPLOADS_DIR, finalFileName);
          fs.renameSync(tempPath, finalPath);
          res.json({
            completed: true,
            uploadedFileName: finalFileName,
            originalFileName: path.basename(originalName),
          });
          return;
        }

        res.json({ completed: false, chunkIndex });
      } catch (err) {
        res.status(400).json({ error: (err as Error).message });
      }
    }
  );

  app.post('/api/media/ingest', upload.single('file'), async (req, res) => {
    try {
      const body = req.body as Record<string, string | undefined>;
      const title = String(body.title ?? '').trim();
      if (!title) {
        res.status(400).json({ error: 'El título del medio es obligatorio.' });
        return;
      }

      const tags = String(body.tags ?? '')
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean);

      const uploadedFile = req.file;
      let resolvedFileName = uploadedFile?.originalname;
      let mediaUrl = uploadedFile ? `/api/media/${uploadedFile.filename}` : undefined;
      let uploadedPath: string | undefined = uploadedFile?.path;

      if (!uploadedFile && body.uploadedFileName) {
        const safeUploaded = path.basename(String(body.uploadedFileName));
        const target = resolveConfinedPath(MEDIA_UPLOADS_DIR, safeUploaded);
        if (!fs.existsSync(target)) {
          res.status(400).json({ error: 'No se encontró el archivo subido en el servidor.' });
          return;
        }
        mediaUrl = `/api/media/${safeUploaded}`;
        resolvedFileName = body.originalFileName ? path.basename(body.originalFileName) : safeUploaded;
        uploadedPath = target;
      }

      // La duración se detecta automáticamente del archivo cuando el usuario no la fuerza.
      const probed = uploadedPath ? await probeMediaTechnicalMeta(uploadedPath) : {};
      const requestedDuration = Number(body.durationSec);
      const durationSec =
        Number.isFinite(requestedDuration) && requestedDuration > 0
          ? Math.round(requestedDuration)
          : probed.durationSec;
      if (!durationSec || durationSec <= 0) {
        res.status(400).json({
          error: 'No se pudo detectar la duración del archivo. Escríbela manualmente en segundos.',
        });
        return;
      }

      const state = ingestMediaAsset({
        title,
        slug: body.slug,
        kind: (body.kind as 'program' | 'long_vod' | 'ad' | 'promo' | 'bumper' | 'slate') || 'program',
        category: body.category || 'General',
        tags,
        rating: (body.rating as 'ATP' | '+13' | '+16' | '+18') || 'ATP',
        durationSec,
        fileName: resolvedFileName,
        mediaUrl,
        resolution: body.resolution || probed.resolution,
        fps: body.fps ? Number(body.fps) : probed.fps,
        frameRateMode: body.frameRateMode === 'VFR' ? 'VFR' : body.frameRateMode === 'CFR' ? 'CFR' : undefined,
        segmentDurationSec: body.segmentDurationSec ? Number(body.segmentDurationSec) : undefined,
      });

      res.json(state);
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.post(
    '/api/media/hls-upload-piece',
    express.raw({ type: 'application/octet-stream', limit: '8mb' }),
    (req, res) => {
      try {
        const stagingId = String(req.query.stagingId ?? '');
        const rawFileName = String(req.query.fileName ?? '');
        const chunkIndex = Number(req.query.chunkIndex ?? 0);

        if (!/^[a-zA-Z0-9_-]{8,64}$/.test(stagingId)) {
          res.status(400).json({ error: 'stagingId inválido.' });
          return;
        }
        const safeFileName = path.basename(rawFileName);
        if (!/^[a-zA-Z0-9._-]+\.(m3u8|ts)$/i.test(safeFileName)) {
          res.status(400).json({ error: 'Solo se permiten archivos .m3u8 o .ts dentro del paquete HLS.' });
          return;
        }
        if (!Number.isInteger(chunkIndex) || chunkIndex < 0) {
          res.status(400).json({ error: 'Índice de fragmento inválido.' });
          return;
        }

        const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        if (buf.length === 0) {
          res.status(400).json({ error: 'Archivo vacío.' });
          return;
        }

        const stagingDir = resolveConfinedPath(MEDIA_UPLOADS_DIR, `.hls-staging-${stagingId}`);
        if (!fs.existsSync(stagingDir)) fs.mkdirSync(stagingDir, { recursive: true });
        const targetPath = resolveConfinedPath(stagingDir, safeFileName);

        if (chunkIndex === 0) {
          fs.writeFileSync(targetPath, buf);
        } else {
          if (!fs.existsSync(targetPath)) {
            res.status(400).json({ error: 'Sesión de archivo HLS no encontrada.' });
            return;
          }
          fs.appendFileSync(targetPath, buf);
        }

        res.json({ ok: true, fileName: safeFileName, bytes: buf.length });
      } catch (err) {
        res.status(400).json({ error: (err as Error).message });
      }
    }
  );

  app.post('/api/media/ingest-hls-package', async (req, res) => {
    try {
      const body = req.body ?? {};
      const title = String(body.title ?? '').trim();
      if (!title) {
        res.status(400).json({ error: 'El título del clip HLS es obligatorio.' });
        return;
      }
      const tags = Array.isArray(body.tags)
        ? body.tags.map(String)
        : String(body.tags ?? '')
            .split(',')
            .map((t) => t.trim())
            .filter(Boolean);

      const state = await ingestPresegmentedHlsPackage({
        title,
        slug: body.slug ? String(body.slug) : undefined,
        kind: (body.kind as 'program' | 'long_vod' | 'ad' | 'promo' | 'bumper' | 'slate') || 'program',
        category: String(body.category || 'General'),
        tags,
        rating: (body.rating as 'ATP' | '+13' | '+16' | '+18') || 'ATP',
        stagingId: String(body.stagingId ?? ''),
        manifestFileName: String(body.manifestFileName ?? ''),
        durationSec: body.durationSec ? Number(body.durationSec) : undefined,
        resolution: body.resolution ? String(body.resolution) : undefined,
        fps: body.fps ? Number(body.fps) : undefined,
        frameRateMode: body.frameRateMode === 'VFR' ? 'VFR' : 'CFR',
        segmentDurationSec: body.segmentDurationSec ? Number(body.segmentDurationSec) : undefined,
      });
      res.json(state);
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.get('/api/media/server-files', (_req, res) => {
    try {
      res.json({ items: listServerLocalMediaFiles() });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.get('/api/media/vod-library', (req, res) => {
    try {
      const force = String(req.query.force ?? '') === '1';
      res.json(listServerVodLibrary(force));
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.post('/api/media/vod-library/import', (req, res) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const slugs = Array.isArray(body.slugs)
        ? body.slugs.map(String).map((s) => s.trim()).filter(Boolean)
        : [];
      if (slugs.length === 0) {
        res.status(400).json({ error: 'Selecciona al menos un clip de la videoteca.' });
        return;
      }
      const validKinds = ['program', 'long_vod', 'ad', 'promo', 'bumper', 'slate'];
      const kind = validKinds.includes(String(body.kind)) ? String(body.kind) : 'program';
      const validRatings = ['ATP', '+13', '+16', '+18', 'TV-Y', 'TV-G', 'TV-PG', 'TV-14', 'TV-MA'];
      const rating = validRatings.includes(String(body.rating)) ? String(body.rating) : 'ATP';
      const tags = Array.isArray(body.tags)
        ? body.tags.map(String)
        : String(body.tags ?? '')
            .split(',')
            .map((t) => t.trim())
            .filter(Boolean);
      const state = importServerVodLibrary({
        slugs,
        kind: kind as 'program' | 'long_vod' | 'ad' | 'promo' | 'bumper' | 'slate',
        category: String(body.category ?? 'General'),
        rating: rating as 'ATP' | '+13' | '+16' | '+18' | 'TV-Y' | 'TV-G' | 'TV-PG' | 'TV-14' | 'TV-MA',
        tags,
      });
      res.json(state);
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.post('/api/media/:assetId/relink', upload.single('file'), async (req, res) => {
    try {
      const assetId = String(req.params.assetId ?? '').trim();
      if (!assetId) {
        res.status(400).json({ error: 'assetId requerido para re-vincular.' });
        return;
      }
      const body = (req.body ?? {}) as Record<string, unknown>;
      const uploadedFile = req.file;
      let mediaUrl: string | undefined;
      let resolvedFileName: string | undefined = uploadedFile?.originalname;

      if (uploadedFile) {
        mediaUrl = `/api/media/${uploadedFile.filename}`;
      } else if (typeof body.uploadedFileName === 'string' && body.uploadedFileName.trim()) {
        const safeUploaded = path.basename(body.uploadedFileName.trim());
        const target = resolveConfinedPath(MEDIA_UPLOADS_DIR, safeUploaded);
        if (!fs.existsSync(target)) {
          res.status(400).json({ error: 'No se encontró el archivo subido en el servidor.' });
          return;
        }
        mediaUrl = `/api/media/${safeUploaded}`;
        resolvedFileName =
          typeof body.originalFileName === 'string' && body.originalFileName.trim()
            ? path.basename(body.originalFileName.trim())
            : safeUploaded;
      }

      const explicitMode = typeof body.mode === 'string' ? body.mode.trim() : '';
      const mode: 'single_file' | 'hls_package' | 'remote_url' | 'existing_asset' | 'server_file' =
        explicitMode === 'server_file' ||
        (typeof body.serverFileName === 'string' && body.serverFileName.trim()) ||
        (typeof body.serverHlsSlug === 'string' && body.serverHlsSlug.trim())
          ? 'server_file'
          : explicitMode === 'existing_asset' || (typeof body.sourceAssetId === 'string' && body.sourceAssetId.trim())
            ? 'existing_asset'
            : explicitMode === 'hls_package' || (body.stagingId && body.manifestFileName)
              ? 'hls_package'
              : explicitMode === 'remote_url' || (typeof body.externalUrl === 'string' && body.externalUrl.trim())
                ? 'remote_url'
                : 'single_file';

      const state = await relinkMediaAsset({
        assetId,
        mode,
        fileName: resolvedFileName,
        mediaUrl,
        stagingId: typeof body.stagingId === 'string' ? body.stagingId : undefined,
        manifestFileName: typeof body.manifestFileName === 'string' ? body.manifestFileName : undefined,
        externalUrl: typeof body.externalUrl === 'string' ? body.externalUrl.trim() : undefined,
        sourceAssetId: typeof body.sourceAssetId === 'string' ? body.sourceAssetId.trim() : undefined,
        deleteSourceAsset: Boolean(body.deleteSourceAsset),
        serverFileName: typeof body.serverFileName === 'string' ? body.serverFileName.trim() : undefined,
        serverHlsSlug: typeof body.serverHlsSlug === 'string' ? body.serverHlsSlug.trim() : undefined,
        durationSec: body.durationSec ? Number(body.durationSec) : undefined,
        resolution: typeof body.resolution === 'string' && body.resolution ? body.resolution : undefined,
        fps: body.fps ? Number(body.fps) : undefined,
        frameRateMode: body.frameRateMode === 'VFR' ? 'VFR' : body.frameRateMode === 'CFR' ? 'CFR' : undefined,
        segmentDurationSec: body.segmentDurationSec ? Number(body.segmentDurationSec) : undefined,
      });
      res.json(state);
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.get('/api/media/:assetId/references', (req, res) => {
    try {
      const assetId = String(req.params.assetId ?? '').trim();
      if (!assetId) {
        res.status(400).json({ error: 'assetId requerido.' });
        return;
      }
      res.json(getAssetReferences(assetId));
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.post('/api/media/:assetId/archive', (req, res) => {
    try {
      const assetId = String(req.params.assetId ?? '').trim();
      if (!assetId) {
        res.status(400).json({ error: 'assetId requerido para archivar.' });
        return;
      }
      const body = (req.body ?? {}) as Record<string, unknown>;
      const note = typeof body.note === 'string' ? body.note : undefined;
      res.json(archiveMediaAsset(assetId, note));
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.post('/api/media/:assetId/restore', (req, res) => {
    try {
      const assetId = String(req.params.assetId ?? '').trim();
      if (!assetId) {
        res.status(400).json({ error: 'assetId requerido para restaurar.' });
        return;
      }
      res.json(restoreMediaAsset(assetId));
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.delete('/api/media/:assetId', (req, res) => {
    try {
      const assetId = String(req.params.assetId ?? '').trim();
      if (!assetId) {
        res.status(400).json({ error: 'assetId requerido para eliminar.' });
        return;
      }
      const mode = String(req.query.mode ?? '').toLowerCase();
      if (mode === 'purge') {
        res.json(purgeMediaAsset(assetId));
        return;
      }
      if (mode === 'forget') {
        res.json(forgetMediaAsset(assetId));
        return;
      }
      // Por defecto: borrado lógico (archivar + registro histórico).
      res.json(deleteMediaAsset(assetId));
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.post('/api/media/ingest-remote', async (req, res) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const title = String(body.title ?? '').trim();
      const externalUrl = String(body.externalUrl ?? '').trim();
      if (!title) {
        res.status(400).json({ error: 'El título del medio remoto es obligatorio.' });
        return;
      }
      if (!externalUrl || externalUrl.length > 2048) {
        res.status(400).json({ error: 'Debes proporcionar una URL HTTP/HTTPS válida.' });
        return;
      }
      const tags = Array.isArray(body.tags)
        ? body.tags.map(String)
        : String(body.tags ?? '')
            .split(',')
            .map((t) => t.trim())
            .filter(Boolean);

      const state = await ingestRemoteMediaAsset({
        title,
        slug: typeof body.slug === 'string' ? body.slug : undefined,
        kind: (body.kind as 'program' | 'long_vod' | 'ad' | 'promo' | 'bumper' | 'slate') || 'program',
        category: String(body.category || 'General'),
        tags,
        rating: (body.rating as 'ATP' | '+13' | '+16' | '+18') || 'ATP',
        externalUrl,
        durationSec: body.durationSec ? Number(body.durationSec) : undefined,
        resolution: typeof body.resolution === 'string' && body.resolution ? body.resolution : undefined,
        fps: body.fps ? Number(body.fps) : undefined,
        frameRateMode: body.frameRateMode === 'VFR' ? 'VFR' : body.frameRateMode === 'CFR' ? 'CFR' : undefined,
        segmentDurationSec: body.segmentDurationSec ? Number(body.segmentDurationSec) : undefined,
      });
      res.json(state);
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.post('/api/media/remote-scan', async (req, res) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const folderUrl = String(body.folderUrl ?? '').trim();
      if (!folderUrl || folderUrl.length > 2048) {
        res.status(400).json({ error: 'Debes indicar la URL de la carpeta en tu servidor o CDN.' });
        return;
      }
      const saveAsDefault = body.saveAsDefault !== false;
      const result = await scanRemoteMediaFolder(folderUrl, saveAsDefault);
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.post('/api/media/presegment', (req, res) => {
    try {
      const { assetIds, force } = req.body ?? {};
      const list = Array.isArray(assetIds) ? assetIds.map(String) : undefined;
      res.json(triggerAssetPresegmentation(list, Boolean(force)));
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.post('/api/media/rename', (req, res) => {
    try {
      const {
        assetId,
        title,
        slug,
        kind,
        category,
        tags,
        rating,
        durationSec,
        resolution,
        fps,
        frameRateMode,
        segmentDurationSec,
      } = req.body ?? {};
      if (!assetId || typeof assetId !== 'string') {
        res.status(400).json({ error: 'assetId requerido.' });
        return;
      }
      const state = renameAndUpdateAssetWithoutBreakingLinks({
        assetId,
        title: String(title ?? ''),
        slug: String(slug ?? ''),
        kind: typeof kind === 'string' ? kind : undefined,
        category: String(category ?? 'General'),
        tags: Array.isArray(tags) ? tags.map(String) : [],
        rating: rating || 'ATP',
        durationSec: durationSec ? Number(durationSec) : undefined,
        resolution: typeof resolution === 'string' ? resolution : undefined,
        fps: fps ? Number(fps) : undefined,
        frameRateMode: frameRateMode === 'VFR' ? 'VFR' : frameRateMode === 'CFR' ? 'CFR' : undefined,
        segmentDurationSec: segmentDurationSec ? Number(segmentDurationSec) : undefined,
      });
      res.json(state);
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.post('/api/media/normalize-profile', (req, res) => {
    try {
      const { assetIds } = req.body ?? {};
      const list = Array.isArray(assetIds) ? assetIds.map(String) : undefined;
      res.json(normalizeAssetsToChannelProfile(list));
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.post('/api/cues/:assetId', (req, res) => {
    try {
      const assetId = req.params.assetId;
      const { segments, nodes, hiddenRanges, boundaries } = req.body ?? {};
      const hasBoundaries = Array.isArray(boundaries) && boundaries.length >= 2;
      if (!Array.isArray(segments) && !hasBoundaries) {
        res.status(400).json({ error: 'Enviá segments o boundaries.' });
        return;
      }
      if (!Array.isArray(nodes)) {
        res.status(400).json({ error: 'nodes debe ser un arreglo.' });
        return;
      }
      res.json(
        saveVodCues(
          assetId,
          Array.isArray(segments) ? segments : [],
          nodes,
          Array.isArray(hiddenRanges) ? hiddenRanges : [],
          hasBoundaries ? boundaries.map(Number) : undefined
        )
      );
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.get('/api/library/health', (_req, res) => {
    try {
      res.json(getLibraryHealth());
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // Estado del orden del editor frente al pool del módulo de publicidad.
  app.get('/api/ad/pool-sync', async (_req, res) => {
    try {
      res.json(await getAdPoolSyncStatus());
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // Botón «Reenviar orden»: empuja y devuelve el estado ya actualizado.
  app.post('/api/ad/pool-sync', async (_req, res) => {
    try {
      const pushed = await syncAdPoolOrderNow();
      res.json({ ...(await getAdPoolSyncStatus()), pushed });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.post('/api/programs', (req, res) => {
    try {
      res.json(saveProgramContainer(req.body));
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.delete('/api/programs/:programId', (req, res) => {
    try {
      res.json(deleteProgramContainer(req.params.programId));
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.post('/api/avails', (req, res) => {
    try {
      res.json(saveAdAvail(req.body));
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.post('/api/ad/pods', (req, res) => {
    try {
      res.json(saveAdPod(req.body));
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.post('/api/ad/config', (req, res) => {
    try {
      res.json(saveAdCampaignsAndTriggers(req.body ?? {}));
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.post('/api/ad-connector/config', (req, res) => {
    try {
      const body = req.body ?? {};
      res.json(
        saveAdConnectorConfig({
          adConnector: body.adConnector,
          triggers: body.triggers ?? body.scteTriggers,
        })
      );
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.post('/api/ad-connector/test-decision', async (req, res) => {
    try {
      const body = req.body ?? {};
      const out = await testExternalAdDecision(
        String(body.availId || ''),
        body.connector?.endpointUrl ? String(body.connector.endpointUrl) : undefined
      );
      res.json(out.result);
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.get('/api/migration/ad-bundle', (_req, res) => {
    try {
      const bundle = buildExternalAdBundle();
      res.setHeader('Content-Disposition', 'attachment; filename="puig-ad-migration-bundle.json"');
      res.json(bundle);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.post('/api/ad/serve-test', (req, res) => {
    try {
      const { podId } = req.body ?? {};
      if (!podId) {
        res.status(400).json({ error: 'podId requerido.' });
        return;
      }
      res.json(simulateAdRotationServe(String(podId)));
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.post('/api/grid', (req, res) => {
    try {
      const { slots, backupLabel, date, gridSettings } = req.body ?? {};
      if (!Array.isArray(slots)) {
        res.status(400).json({ error: 'slots debe ser un arreglo.' });
        return;
      }
      res.json(saveGridSlots(slots, backupLabel, { date, gridSettings }));
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.post('/api/compile', (_req, res) => {
    try {
      res.json(recompileAndSaveSchedule());
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // Calendario de programación: guarda programas con episodios, horarios
  // semanales y excepciones; materializa la parrilla diaria y recompila.
  app.post('/api/calendar', (req, res) => {
    try {
      res.json(saveCalendar(req.body?.calendar ?? req.body));
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  // Importa al calendario las parrillas diarias guardadas (días pasados
  // recientes, hoy y futuras materializadas) como emisiones importadas.
  app.post('/api/calendar/import', (req, res) => {
    try {
      res.json(importPlatformProgrammingToCalendar(req.body ?? {}));
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  // Historial de reproducción (as-run) por rango de fechas del canal.
  app.get('/api/asrun/history', (req, res) => {    try {
      const from = typeof req.query.from === 'string' ? req.query.from : undefined;
      const to = typeof req.query.to === 'string' ? req.query.to : undefined;
      const limit = typeof req.query.limit === 'string' ? Number(req.query.limit) : undefined;
      res.json(listAsRunHistory({ from, to, limit }));
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.post('/api/contingency', (req, res) => {
    try {
      res.json(saveLoopAndSlate(req.body ?? {}));
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.post('/api/engine/settings', (req, res) => {
    try {
      res.json(saveEngineSettings(req.body ?? {}));
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  // === Mosca / bug del canal (overlay del player) ===
  // El logo vive en lab/branding/channel-bug.(png|jpg|webp) y se sirve por una
  // ruta pública con CORS, porque el player la carga sin cookie de admin.
  function detectChannelBugExt(buf: Buffer): '.png' | '.jpg' | '.webp' | null {
    if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
      return '.png';
    }
    if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg';
    if (
      buf.length >= 12 &&
      buf.toString('ascii', 0, 4) === 'RIFF' &&
      buf.toString('ascii', 8, 12) === 'WEBP'
    ) {
      return '.webp';
    }
    return null;
  }
  const channelBugUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 2 * 1024 * 1024, files: 1 },
  });

  app.get('/api/branding/bug', (req, res) => {
    const logo = resolveChannelBugLogo();
    if (!logo) {
      res.status(404).json({ error: 'Sin logo de canal cargado.' });
      return;
    }
    try {
      const st = fs.statSync(logo.fullPath);
      const mime =
        logo.ext === '.png' ? 'image/png' : logo.ext === '.webp' ? 'image/webp' : 'image/jpeg';
      res.setHeader('Content-Type', mime);
      res.setHeader('Content-Length', String(st.size));
      // La URL del player lleva ?v=<mtime>: cuando cambia el logo cambia la URL.
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      fs.createReadStream(logo.fullPath).pipe(res);
    } catch {
      res.status(404).json({ error: 'Sin logo de canal cargado.' });
    }
  });

  app.post('/api/branding/bug', (req, res) => {
    channelBugUpload.single('file')(req, res, (err) => {
      if (err) {
        const msg =
          (err as { code?: string }).code === 'LIMIT_FILE_SIZE'
            ? 'El logo supera el máximo de 2 MB.'
            : (err as Error).message || 'No se pudo subir el logo.';
        res.status(400).json({ error: msg });
        return;
      }
      const file = req.file;
      if (!file || !file.buffer?.length) {
        res.status(400).json({ error: 'Falta el archivo de logo.' });
        return;
      }
      const ext = detectChannelBugExt(file.buffer);
      if (!ext) {
        res.status(400).json({ error: 'El archivo no es una imagen PNG, JPG o WebP válida.' });
        return;
      }
      try {
        res.json(saveChannelBugLogo(file.buffer, ext));
      } catch (saveErr) {
        res.status(400).json({ error: (saveErr as Error).message });
      }
    });
  });

  app.delete('/api/branding/bug', (_req, res) => {
    try {
      res.json(deleteChannelBugLogo());
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.post('/api/project/rename', (req, res) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const channelName = String(body.channelName ?? '').trim();
      if (!channelName) {
        res.status(400).json({ error: 'El nombre del proyecto/canal es obligatorio.' });
        return;
      }
      res.json(
        renameProject({
          channelName,
          channelSlug: typeof body.channelSlug === 'string' ? body.channelSlug : undefined,
          internalBaseName: typeof body.internalBaseName === 'string' ? body.internalBaseName : undefined,
          syncEpg: typeof body.syncEpg === 'boolean' ? body.syncEpg : true,
          syncSlate: typeof body.syncSlate === 'boolean' ? body.syncSlate : true,
        })
      );
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.post('/api/backups/checkpoint', (req, res) => {
    try {
      const { label } = req.body ?? {};
      res.json(createCheckpoint(String(label ?? 'Snapshot Manual')));
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.post('/api/backups/restore', (req, res) => {
    try {
      const { backupId } = req.body ?? {};
      if (!backupId) {
        res.status(400).json({ error: 'backupId requerido.' });
        return;
      }
      res.json(restoreBackupOrCheckpoint(String(backupId)));
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.get('/api/raw-file', (req, res) => {
    try {
      const relPath = String(req.query.path ?? '');
      res.json(readRawLabFile(relPath));
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.use('/api/hls', (req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Range, Content-Type');
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  // Playlist para players:
  //   live.m3u8        = camino legacy con anuncios locales y cues.
  //   live-clean.m3u8  = slate sin anuncios y SIN cues (compatibilidad).
  //   live-player.m3u8 = feed oficial: programa + ventana de slate con cues.
  // El player llena la pausa; el playout no monta spots en este feed.
  const serveLivePlaylist = (
    res: import('express').Response,
    opts: { replaceAdsWithSlate: boolean; emitScte35: boolean; usePlayerSlate?: boolean }
  ) => {
    const state = getCachedWorkspaceState();
    const planta = readPlantaConfig();
    const slateSlug = opts.usePlayerSlate
      ? (planta.playerSlateSlug ?? planta.tandaSlateSlug)
      : planta.tandaSlateSlug;
    const m3u8 = buildHlsManifest(
      state.schedule,
      state.loop,
      state.metadataConfig,
      state.slateInfo,
      state.sources,
      state.avails,
      state.adConnector,
      (item) => logAiredQueueItem(item, state.activeGridDate),
      (info) => logAiredLoopItem(info, state.activeGridDate),
      {
        replaceAdsWithSlate: opts.replaceAdsWithSlate,
        emitScte35: opts.emitScte35,
        slateSlugOverride: slateSlug,
      }
    );
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(m3u8);
  };

  app.get('/api/hls/live.m3u8', (_req, res) =>
    serveLivePlaylist(res, { replaceAdsWithSlate: false, emitScte35: true })
  );
  app.get('/api/hls/live-clean.m3u8', (_req, res) =>
    serveLivePlaylist(res, { replaceAdsWithSlate: true, emitScte35: false })
  );
  app.get('/api/hls/live-player.m3u8', (_req, res) => {
    const state = getCachedWorkspaceState();
    const native = buildNativePlayerManifest({
      schedule: state.schedule,
      metadataConfig: state.metadataConfig,
      slateInfo: state.slateInfo,
      loop: state.loop,
      sources: state.sources,
    });
    if (native) {
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.send(native);
      return;
    }
    serveLivePlaylist(res, {
      replaceAdsWithSlate: true,
      emitScte35: true,
      usePlayerSlate: true,
    });
  });


  // Línea de tiempo nativa: segmentos del origen tal cual, cola corta incluida.
  // Si algún ítem no tiene HLS local, cae al motor legacy.
  app.get('/api/hls/live-native.m3u8', (_req, res) => {
    const state = getCachedWorkspaceState();
    const native = buildNativePlayerManifest({
      schedule: state.schedule,
      metadataConfig: state.metadataConfig,
      slateInfo: state.slateInfo,
      loop: state.loop,
      sources: state.sources,
    });
    if (!native) {
      serveLivePlaylist(res, {
        replaceAdsWithSlate: true,
        emitScte35: true,
        usePlayerSlate: true,
      });
      return;
    }
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(native);
  });

  // Enlace de una tanda completa como manifiesto HLS (VOD), para usarla fuera
  // de PUIG:
  //   /api/hls/pod/<id-tanda>/index.m3u8              -> spots recortados al objetivo
  //   /api/hls/pod/<id-tanda>/index.m3u8?duration=300 -> otro objetivo
  // Es de solo lectura: no toca la emisión ni guarda nada. No lleva fundido,
  // porque al aire el fundido a negro es de los clips vecinos del programa.
  app.get('/api/hls/pod/:podId/index.m3u8', async (req, res) => {
    try {
      const durationSec = Math.max(0, Number(req.query.duration ?? req.query.target) || 0);
      const result = await buildPodExport(decodeURIComponent(req.params.podId), { durationSec });
      if (!result) {
        res.status(404).json({ error: 'Tanda no encontrada.' });
        return;
      }
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.send(result.m3u8);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // Resumen del enlace (duraciones reales, spots y huecos) para el panel.
  app.get('/api/hls/pod/:podId/summary.json', async (req, res) => {
    try {
      const durationSec = Math.max(0, Number(req.query.duration ?? req.query.target) || 0);
      const result = await buildPodExport(decodeURIComponent(req.params.podId), { durationSec });
      if (!result) {
        res.status(404).json({ error: 'Tanda no encontrada.' });
        return;
      }
      const { m3u8: _m3u8, ...summary } = result;
      res.json(summary);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // Fragmento del enlace de tanda: se genera la primera vez y queda cacheado por
  // contenido. No interfiere con /api/hls/segments (que es el camino al aire).
  app.get('/api/hls/pod-frag/:file', async (req, res) => {
    const name = String(req.params.file || '');
    const match = /^([a-f0-9]{16,32})\.ts$/.exec(name);
    if (!match) {
      res.status(400).json({ error: 'Fragmento inválido.' });
      return;
    }
    try {
      const filePath = await ensurePodFragment(match[1]);
      if (!filePath) {
        res.status(404).json({ error: 'Fragmento no disponible.' });
        return;
      }
      const stat = fs.statSync(filePath);
      res.setHeader('Content-Type', 'video/mp2t');
      res.setHeader('Content-Length', String(stat.size));
      res.setHeader('Cache-Control', 'public, max-age=86400');
      const stream = fs.createReadStream(filePath);
      res.on('close', () => stream.destroy());
      stream.on('error', () => {
        if (!res.headersSent) res.status(500).end();
        else res.destroy();
      });
      stream.pipe(res);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // Regenera los segmentos con el código actual (la caché se indexa por contenido,
  // no por versión del motor). Por defecto sólo borra lo ya emitido: vaciar todo
  // mientras hay algo al aire congela la imagen y deja sin audio al reproductor.
  app.post('/api/hls/clear-cache', (req, res) => {
    const force = String(req.query.force ?? '') === '1';
    const result = clearHlsCache({ force });
    console.log(
      `[cache] limpiar force=${force ? 1 : 0}: ${result.deleted} borrados, ${result.kept} conservados`
    );
    res.json({ ok: true, ...result });
  });

  // Precalentado por delante del borde vivo: cada 3 s se construye la ventana
  // como si fuera 2 min más tarde y se generan los .ts que el reproductor pedirá
  // en ese momento. Sin esto, un spot cuya rejilla de origen no es de 4 s se
  // transcodifica justo cuando el player lo pide (~4 s de CPU por 4 s de vídeo)
  // y la imagen se queda congelada unos instantes al entrar la tanda.
  const LIVE_WARM_INTERVAL_MS = 3000;
  // 2 min de antelación: un clip recortado por la izquierda ya no se puede
  // stream-copy (el corte cae a mitad de segmento del origen) y necesita
  // transcodificación exacta de todos sus segmentos. Con 24 s no daba tiempo y
  // la imagen se congelaba justo al entrar la tanda.
  const LIVE_WARM_LOOKAHEAD_MS = 120000;
  // El precalentado de los spots locales (camino legacy live.m3u8) consume ~1 s
  // de CPU por segundo de tanda en este equipo. El player oficial no los usa:
  // emite slate. Se deja apagado salvo que se pida explícitamente para rollback.
  const LEGACY_POD_WARM = process.env.PUIG_LEGACY_POD_WARM === '1';
  let warmTick = 0;
  let podWarmLogTick = 0;
  let lastIdleRefresh = 0;
  let lastSpecPruneAt = 0;
  let lastAsRunSweepAt = 0;
  setInterval(() => {
    const warmStartedAt = Date.now();
    try {
      // Poda periódica de specs (memoria + .json viejos sin .ts). Evita que
      // cada refresco de manifiesto en emisión lineal deje miles de archivos
      // huérfanos y haga crecer el Map de specs sin tope.
      if (Date.now() - lastSpecPruneAt >= 5 * 60 * 1000) {
        lastSpecPruneAt = Date.now();
        void pruneStaleHlsSpecs().catch(() => {});
      }
      // Fuera de aire no se construyen manifiestos ni se precalienta nada. Solo
      // se refresca el estado cada 15 s para detectar el cambio de día/parrilla.
      const cached = getCachedWorkspaceState();
      // As-run autoritativo: antes solo se anotaba lo que veía quien pedía el
      // manifiesto legacy, así que las horas sin espectadores no quedaban en el
      // log y al volver una petición entraban varios ítems con la misma hora.
      if (Date.now() - lastAsRunSweepAt >= 10000) {
        lastAsRunSweepAt = Date.now();
        sweepAiredItems(cached);
      }
      const idleClock = getChannelClockParts(cached.metadataConfig.channelTimezone || 'UTC');
      const idleHasItem = cached.schedule.queue.some(
        (item) =>
          idleClock.secOfDay >= item.startSecOfDay &&
          idleClock.secOfDay < item.endSecOfDay
      );
      const idleOffAir = !cached.loop.active && !idleHasItem;
      // El loop y el off-air usan el feed nativo: no hay que precalentar el
      // motor legacy. Solo se refresca el estado cada 30 s.
      const skipLegacyWarm = idleOffAir || cached.loop.active;
      if (skipLegacyWarm && Date.now() - lastIdleRefresh < 30000) {
        return;
      }
      if (skipLegacyWarm) lastIdleRefresh = Date.now();

      const state = getWorkspaceState({ skipManifestPreview: true });
      if (skipLegacyWarm) return;
      const stateMs = Date.now() - warmStartedAt;
      const planta = readPlantaConfig();
      buildHlsManifest(
        state.schedule,
        state.loop,
        state.metadataConfig,
        state.slateInfo,
        state.sources,
        state.avails,
        state.adConnector,
        undefined,
        undefined,
        { nowMsOverride: Date.now() + LIVE_WARM_LOOKAHEAD_MS, warmAhead: true }
      );
      // La playlist limpia (proveedores) también se precalienta: sus segmentos
      // de slate no deben generarse justo cuando el reproductor los pide.
      // Prioridad 3 (la más baja): es un slate que solo ve el proveedor y, si
      // compite con la tanda que entra al aire, el pod llega frío. Ese fue el
      // motivo de que la tanda de las 20:40 entrara sin segmentos: el slate de
      // 5 min se estaba fabricando con prioridad 1 y ganaba el único slot.
      if (planta.tandaSlateSlug) {
        buildHlsManifest(
          state.schedule,
          state.loop,
          state.metadataConfig,
          state.slateInfo,
          state.sources,
          undefined,
          undefined,
          undefined,
          undefined,
          {
            nowMsOverride: Date.now() + LIVE_WARM_LOOKAHEAD_MS,
            warmAhead: true,
            replaceAdsWithSlate: true,
            prewarmPriority: 3,
            slateSlugOverride: planta.tandaSlateSlug,
          }
        );
      }
      // El slate del player es otro asset (neutro) y también debe estar listo.
      if (planta.playerSlateSlug && planta.playerSlateSlug !== planta.tandaSlateSlug) {
        buildHlsManifest(
          state.schedule,
          state.loop,
          state.metadataConfig,
          state.slateInfo,
          state.sources,
          undefined,
          undefined,
          undefined,
          undefined,
          {
            nowMsOverride: Date.now() + LIVE_WARM_LOOKAHEAD_MS,
            warmAhead: true,
            replaceAdsWithSlate: true,
            prewarmPriority: 3,
            slateSlugOverride: planta.playerSlateSlug,
          }
        );
      }
      if (process.env.PUIG_DEBUG_ENC === '1') {
        console.log(`[warm] state=${stateMs}ms total=${Date.now() - warmStartedAt}ms`);
      }

      // === Precalentado MASIVO de la próxima tanda ===
      // El precalentado del borde avanza al ritmo del reloj, así que solo puede
      // fabricar un segmento por cada 4 s de contenido. Una tanda de 5 min con
      // recortes exactos necesita ~75 segmentos transcodificados (~5 min de CPU
      // en este equipo): si se empiezan a fabricar al ritmo del vivo, la mitad
      // final llega tarde y la imagen se congela. Aquí se encolan TODOS los
      // segmentos de la tanda de golpe, 9 min antes del CUE-OUT.
      //
      // Prioridad 2: por detrás del borde vivo (1), que es lo que el player pide
      // en los próximos 2 min, y por delante del slate de la playlist limpia
      // (3). Si el slate de 5 min gana el único slot de precalentado, la tanda
      // entra al aire sin un solo segmento listo (pasó a las 20:40: los 69
      // segmentos del pod se registraron a las 20:36 pero el primer .ts no se
      // creó hasta las 20:40:57, ya al aire).
      if (warmTick++ % 5 === 0) {
        try {
          const clock = getChannelClockParts(state.metadataConfig.channelTimezone);
          const nowSecOfDay = clock.secOfDay;
          const queue = state.schedule.queue;
          for (let i = 0; i < queue.length; i++) {
            const q = queue[i];
            if (q.scte35?.signal !== 'CUE-OUT') continue;
            if (q.startSecOfDay < nowSecOfDay - 1) continue;
            const leadSec = q.startSecOfDay - nowSecOfDay;
            let blockEnd = q.endSecOfDay;
            for (let k = i; k < queue.length && k <= i + 400; k++) {
              blockEnd = queue[k].endSecOfDay;
              if (queue[k].scte35?.signal === 'CUE-IN') break;
            }
            const blockDur = Math.max(4, blockEnd - q.startSecOfDay);
            // La tanda necesita ~1,05 s de CPU por segundo de contenido (transcode
            // exacto a 720p en este equipo). El margen se escala con su duración,
            // con un mínimo de 15 min: con 9 min, una compilación con poco margen
            // dejaba el final de la tanda y el slate del proveedor fabricándose
            // cuando la pausa ya estaba al aire (ffmpeg y CPU durante la publicidad).
            if (leadSec > Math.max(900, blockDur * 1.35 + 180)) break;
            const segDur = Math.max(
              2,
              Math.min(10, state.metadataConfig.hlsSegmentDurationSec || 4)
            );
            const warmOverride = Date.now() + (blockEnd - nowSecOfDay) * 1000 + segDur * 1000;
            const warmWindow = Math.ceil(blockDur / segDur) + 8;
            // Primero el slate que verá el proveedor. Son copias cortas (~0,35 s
            // cada una) y deben quedar listas antes del CUE-OUT; si se dejan al
            // borde de live-clean (2 min antes), la pausa ya está al aire y el
            // slate se sigue fabricando durante la tanda → ffmpeg y CPU justo
            // cuando no debería haber ninguno.
            if (planta.tandaSlateSlug) {
              buildHlsManifest(
                state.schedule,
                state.loop,
                state.metadataConfig,
                state.slateInfo,
                state.sources,
                undefined,
                undefined,
                undefined,
                undefined,
                {
                  nowMsOverride: warmOverride,
                  warmAhead: true,
                  prewarmPriority: 2,
                  windowSegmentsOverride: warmWindow,
                  replaceAdsWithSlate: true,
                  slateSlugOverride: planta.tandaSlateSlug,
                }
              );
            }
            if (planta.playerSlateSlug && planta.playerSlateSlug !== planta.tandaSlateSlug) {
              buildHlsManifest(
                state.schedule,
                state.loop,
                state.metadataConfig,
                state.slateInfo,
                state.sources,
                undefined,
                undefined,
                undefined,
                undefined,
                {
                  nowMsOverride: warmOverride,
                  warmAhead: true,
                  prewarmPriority: 3,
                  windowSegmentsOverride: warmWindow,
                  replaceAdsWithSlate: true,
                  slateSlugOverride: planta.playerSlateSlug,
                }
              );
            }
            // Programa que entra al terminar la pausa: hasta ahora se codificaba
            // en vivo y el player se quedaba unos segundos en negro al volver.
            // Se dejan listos sus primeros ~2 min, por debajo del borde vivo.
            buildHlsManifest(
              state.schedule,
              state.loop,
              state.metadataConfig,
              state.slateInfo,
              state.sources,
              undefined,
              undefined,
              undefined,
              undefined,
              {
                nowMsOverride: warmOverride + 120000,
                warmAhead: true,
                prewarmPriority: 2,
                windowSegmentsOverride: 40,
              }
            );
            if (LEGACY_POD_WARM) {
              const podManifest = buildHlsManifest(
                state.schedule,
                state.loop,
                state.metadataConfig,
                state.slateInfo,
                state.sources,
                undefined,
                undefined,
                undefined,
                undefined,
                {
                  nowMsOverride: warmOverride,
                  warmAhead: true,
                  prewarmPriority: 2,
                  windowSegmentsOverride: warmWindow,
                }
              );
              // Estado del precalentado de la tanda en el log: si a T-2min no está
              // al 100 %, el aire se va a congelar y hay que saberlo antes.
              if (podWarmLogTick++ % 4 === 0) {
                const uris = [...podManifest.matchAll(/\/api\/hls\/segments\/(seg_[a-z0-9]+\.ts)/g)].map((m) => m[1]);
                const ready = countReadySegments(uris);
                console.log(
                  `[warm] tanda en ${Math.round(leadSec)}s: ${ready}/${uris.length} segmentos listos`
                );
              }
            }
            break;
          }
        } catch {
          // El precalentado masivo tampoco debe tumbar el servidor.
        }
      }
    } catch {
      // El precalentado nunca debe tumbar el servidor.
    }
  }, LIVE_WARM_INTERVAL_MS).unref();

  app.head('/api/hls/segments/:segFile', async (req, res) => {
    try {
      const direct = getDirectSegmentPath(req.params.segFile);
      if (direct) {
        const stat = fs.statSync(direct);
        res.setHeader('Content-Type', 'video/mp2t');
        res.setHeader('Content-Length', String(stat.size));
        res.setHeader('Cache-Control', 'public, max-age=3600');
        res.end();
        return;
      }
      const segWork = getOrEncodeHlsSegment(req.params.segFile);
      if (!segWork) {
        res.status(404).end();
        return;
      }
      const buf = await segWork;
      res.setHeader('Content-Type', 'video/mp2t');
      res.setHeader('Content-Length', String(buf.length));
      res.setHeader('Cache-Control', 'public, max-age=300');
      res.end();
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.get('/api/hls/segments/:segFile', async (req, res) => {
    const debugEnc = process.env.PUIG_DEBUG_ENC === '1';
    const reqAt = Date.now();
    if (debugEnc) console.log(`[req] ${reqAt} ${req.params.segFile}`);
    try {
      // Segmento nativo: se transmite el archivo del origen sin cargarlo entero
      // en memoria. El readFileSync anterior bloqueaba el event loop con cada
      // segmento de 1 MB y disparaba el CPU del servidor.
      const direct = getDirectSegmentPath(req.params.segFile);
      if (direct) {
        const stat = fs.statSync(direct);
        res.setHeader('Content-Type', 'video/mp2t');
        res.setHeader('Content-Length', String(stat.size));
        res.setHeader('Cache-Control', 'public, max-age=3600');
        const stream = fs.createReadStream(direct);
        res.on('close', () => stream.destroy());
        stream.on('error', () => {
          if (!res.headersSent) res.status(500).end();
          else res.destroy();
        });
        stream.pipe(res);
        if (debugEnc) console.log(`[direct] ${Date.now() - reqAt}ms ${req.params.segFile} ${stat.size}b`);
        return;
      }
      const segWork = getOrEncodeHlsSegment(req.params.segFile);
      if (!segWork) {
        console.warn(`[404] segmento ${req.params.segFile} (spec ausente o caducado)`);
        res.status(404).json({ error: 'Segmento HLS no encontrado o expirado.' });
        return;
      }
      const buf = await segWork;
      const tookMs = Date.now() - reqAt;
      if (tookMs > 1500) {
        // Un segmento que tarda esto se fabricó en el momento: el reproductor se
        // queda sin datos y/o sin audio mientras espera.
        console.warn(`[slow] ${tookMs}ms ${req.params.segFile}`);
      }
      if (debugEnc) {
        console.log(`[got] ${Date.now() - reqAt}ms ${req.params.segFile} ${buf.length}b`);
      }
      res.setHeader('Content-Type', 'video/mp2t');
      res.setHeader('Content-Length', String(buf.length));
      res.setHeader('Cache-Control', 'public, max-age=300');
      res.send(buf);
      if (debugEnc) console.log(`[sent] ${Date.now() - reqAt}ms ${req.params.segFile}`);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.get('/api/hls/epg.xml', (_req, res) => {
    const state = getWorkspaceState();
    const xml = buildEpgXml(state);
    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.send(xml);
  });

  // === Editor de Slates: material de planta (vod/planta/cont) ===
  const plantaBgUpload = multer({
    storage: multer.diskStorage({
      destination: (_req, _file, cb) => {
        fs.mkdirSync(PLANTA_BG_DIR, { recursive: true });
        cb(null, PLANTA_BG_DIR);
      },
      filename: (_req, file, cb) => {
        const ext = path.extname(file.originalname).toLowerCase();
        const allowed = ['.mp4', '.webm', '.mov', '.m4v', '.png', '.jpg', '.jpeg'];
        const safeExt = allowed.includes(ext) ? ext : '.mp4';
        const base = path
          .basename(file.originalname, ext)
          .toLowerCase()
          .replace(/[^a-z0-9-_]+/g, '-')
          .slice(0, 40);
        cb(null, `${base || 'fondo'}-${Date.now()}${safeExt}`);
      },
    }),
    limits: { fileSize: 200 * 1024 * 1024 },
    fileFilter: (_req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase();
      if (!['.mp4', '.webm', '.mov', '.m4v', '.png', '.jpg', '.jpeg'].includes(ext)) {
        cb(new Error('Formato no soportado. Usa vídeo (.mp4/.webm/.mov/.m4v) o imagen (.png/.jpg).'));
        return;
      }
      cb(null, true);
    },
  });

  app.post('/api/planta/background', plantaBgUpload.single('file'), (req, res) => {
    const file = req.file;
    if (!file) {
      res.status(400).json({ error: 'Falta el archivo de fondo.' });
      return;
    }
    const ext = path.extname(file.filename).toLowerCase();
    const kind = ['.png', '.jpg', '.jpeg'].includes(ext) ? 'image' : 'video';
    res.json({ kind, fileName: file.filename });
  });

  app.get('/api/planta/slates', (_req, res) => {
    res.json({ slates: listPlantaSlates() });
  });

  app.get('/api/planta/config', (_req, res) => {
    res.json(readPlantaConfig());
  });

  app.post('/api/planta/config', (req, res) => {
    try {
      res.json(savePlantaConfig(req.body));
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.post('/api/planta/slates', async (req, res) => {
    try {
      const result = await renderPlantaSlate(req.body);
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  // Importa un HLS ya creado (en otra máquina) a planta/cont/<slug>.
  const plantaHlsUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 100 * 1024 * 1024, files: 400 },
  });

  app.post('/api/planta/upload-hls', plantaHlsUpload.array('files', 400), (req, res) => {
    try {
      const files = (req.files as Express.Multer.File[]) || [];
      if (files.length === 0) throw new Error('No se recibió ningún archivo.');
      const totalBytes = files.reduce((sum, f) => sum + f.size, 0);
      if (totalBytes > 300 * 1024 * 1024) throw new Error('El paquete supera 300 MB.');
      const playlist = files.find((f) => /\.m3u8$/i.test(f.originalname));
      if (!playlist) throw new Error('Falta el archivo .m3u8.');
      const playlistText = playlist.buffer.toString('utf-8');
      const refs = playlistText
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith('#'));
      const byName = new Map(files.map((f) => [path.basename(f.originalname), f]));
      for (const ref of refs) {
        const base = path.basename(ref.split('?')[0]);
        if (!byName.has(base)) throw new Error(`Falta el segmento ${base}.`);
      }
      const slug = slugifySlateName(playlist.originalname.replace(/\.m3u8$/i, ''));
      const dir = path.join(PLANTA_CONT_DIR, slug);
      fs.mkdirSync(dir, { recursive: true });
      for (const f of files) {
        const base = path.basename(f.originalname);
        if (/\.m3u8$/i.test(base)) {
          // La playlist siempre se guarda como index.m3u8, venga con el nombre que venga.
          fs.writeFileSync(path.join(dir, 'index.m3u8'), f.buffer);
        } else if (/\.json$/i.test(base)) {
          // El diseño exportado se guarda como slate.json sin importar su nombre.
          fs.writeFileSync(path.join(dir, 'slate.json'), f.buffer);
        } else if (/^[A-Za-z0-9._-]+$/.test(base)) {
          fs.writeFileSync(path.join(dir, base), f.buffer);
        }
      }
      res.json({ slug, segmentCount: refs.length });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  // Sirve el HLS de un slate para el player de la UI (mismo origen, sin CORS).
  app.get('/api/planta/hls/:slug/:fileName', (req, res) => {
    const slug = path.basename(req.params.slug);
    const fileName = path.basename(req.params.fileName);
    if (!/^[a-z0-9-]+$/.test(slug) || !/^(index\.m3u8|seg_\d+\.ts)$/.test(fileName)) {
      res.status(404).end();
      return;
    }
    const full = path.join(PLANTA_CONT_DIR, slug, fileName);
    if (!full.startsWith(PLANTA_CONT_DIR + path.sep) || !fs.existsSync(full)) {
      res.status(404).end();
      return;
    }
    res.setHeader(
      'Content-Type',
      fileName.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : 'video/mp2t'
    );
    res.setHeader('Cache-Control', 'no-store');
    fs.createReadStream(full).pipe(res);
  });

  app.use('/api/vod-hls', (req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Range, Content-Type');
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  const vodPosterJobs = new Map<string, Promise<string | null>>();
  const ensureLocalVodPoster = (hlsDir: string): Promise<string | null> => {
    let target: string;
    try {
      target = resolveConfinedPath(hlsDir, 'poster.jpg');
    } catch {
      return Promise.resolve(null);
    }
    if (fs.existsSync(target)) return Promise.resolve(target);
    const indexPath = path.join(hlsDir, 'index.m3u8');
    if (!fs.existsSync(indexPath)) return Promise.resolve(null);
    const pending = vodPosterJobs.get(hlsDir);
    if (pending) return pending;
    const job = new Promise<string | null>((resolve) => {
      try {
        execFile(
          'ffmpeg',
          [
            '-hide_banner',
            '-loglevel',
            'error',
            '-ss',
            '5',
            '-i',
            indexPath,
            '-frames:v',
            '1',
            '-vf',
            'scale=320:-2',
            '-q:v',
            '4',
            '-y',
            target,
          ],
          { timeout: 20000 },
          (err) => resolve(!err && fs.existsSync(target) ? target : null)
        );
      } catch {
        resolve(null);
      }
    }).finally(() => {
      vodPosterJobs.delete(hlsDir);
    });
    vodPosterJobs.set(hlsDir, job);
    return job;
  };

  app.get('/api/vod-hls/:slug/:fileName', async (req, res) => {
    try {
      const safeFileName = path.basename(req.params.fileName);
      const isPoster = /^poster\.(jpe?g|png|webp)$/i.test(safeFileName);
      if (safeFileName !== 'index.m3u8' && !/^[a-zA-Z0-9._-]+\.ts$/i.test(safeFileName) && !isPoster) {
        res.status(404).end();
        return;
      }
      // Primero el HLS propio del lab (vod-lab/<slug>/hls); si no está, la
      // videoteca del servidor (el mismo material que copia el motor).
      const libraryRoot = process.env.PUIG_VOD_LIBRARY_DIR || '/home/hypertv/hypertv/vod';
      const dirs: string[] = [];
      let ownHlsDir: string | null = null;
      try {
        ownHlsDir = getVodHlsDir(req.params.slug);
        dirs.push(ownHlsDir);
      } catch {
        // slug inválido para el lab; la videoteca se valida abajo
      }
      const libraryDir = path.resolve(libraryRoot, req.params.slug);
      if (libraryDir.startsWith(libraryRoot + path.sep) && fs.existsSync(libraryDir)) {
        dirs.push(libraryDir);
      }
      let target: string | null = null;
      for (const dir of dirs) {
        if (!fs.existsSync(dir)) continue;
        const candidate = resolveConfinedPath(dir, safeFileName);
        if (fs.existsSync(candidate)) {
          target = candidate;
          break;
        }
      }
      if (!target && isPoster && ownHlsDir && fs.existsSync(ownHlsDir)) {
        target = await ensureLocalVodPoster(ownHlsDir);
      }
      if (!target) {
        res.status(404).end();
        return;
      }
      const isPlaylist = safeFileName.endsWith('.m3u8');
      const posterMime = safeFileName.toLowerCase().endsWith('.png')
        ? 'image/png'
        : safeFileName.toLowerCase().endsWith('.webp')
          ? 'image/webp'
          : 'image/jpeg';
      res.setHeader(
        'Content-Type',
        isPoster ? posterMime : isPlaylist ? 'application/vnd.apple.mpegurl; charset=utf-8' : 'video/mp2t'
      );
      res.setHeader('Cache-Control', isPoster ? 'public, max-age=86400' : isPlaylist ? 'no-cache' : 'public, max-age=3600');
      if (req.method === 'HEAD') {
        const st = fs.statSync(target);
        res.setHeader('Content-Length', String(st.size));
        res.end();
        return;
      }
      fs.createReadStream(target).pipe(res);
    } catch {
      res.status(400).json({ error: 'Ruta VOD HLS inválida.' });
    }
  });

  const MAX_MEDIA_CHUNK_BYTES = 4 * 1024 * 1024;
  const MEDIA_MIME_TYPES: Record<string, string> = {
    '.mp4': 'video/mp4',
    '.m4v': 'video/mp4',
    '.webm': 'video/webm',
    '.mov': 'video/quicktime',
    '.ts': 'video/mp2t',
  };

  app.get('/api/media/:fileName', (req, res) => {
    try {
      const safeName = path.basename(req.params.fileName);
      const uploadTarget = resolveConfinedPath(MEDIA_UPLOADS_DIR, safeName);
      const masterTarget = resolveConfinedPath(MEDIA_MASTERS_DIR, safeName);
      const target = fs.existsSync(uploadTarget) ? uploadTarget : masterTarget;
      if (!fs.existsSync(target)) {
        res.status(404).json({ error: 'Archivo no encontrado.' });
        return;
      }

      const stat = fs.statSync(target);
      const fileSize = stat.size;
      const ext = path.extname(safeName).toLowerCase();
      const contentType = MEDIA_MIME_TYPES[ext] || 'application/octet-stream';
      const rangeHeader = req.headers.range;

      if (rangeHeader) {
        const match = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader.trim());
        if (!match) {
          res.status(416).setHeader('Content-Range', `bytes */${fileSize}`).end();
          return;
        }
        const start = Number(match[1]);
        const requestedEnd = match[2] ? Number(match[2]) : fileSize - 1;
        if (!Number.isFinite(start) || start < 0 || start >= fileSize) {
          res.status(416).setHeader('Content-Range', `bytes */${fileSize}`).end();
          return;
        }
        const end = Math.min(
          fileSize - 1,
          Number.isFinite(requestedEnd) && requestedEnd >= start ? requestedEnd : fileSize - 1,
          start + MAX_MEDIA_CHUNK_BYTES - 1
        );
        const chunkSize = end - start + 1;

        res.status(206);
        res.setHeader('Content-Range', `bytes ${start}-${end}/${fileSize}`);
        res.setHeader('Accept-Ranges', 'bytes');
        res.setHeader('Content-Length', String(chunkSize));
        res.setHeader('Content-Type', contentType);
        res.setHeader('Cache-Control', 'public, max-age=3600');

        if (req.method === 'HEAD') {
          res.end();
          return;
        }

        const stream = fs.createReadStream(target, { start, end });
        stream.on('error', () => {
          if (!res.headersSent) res.status(500).end();
          else res.destroy();
        });
        res.on('close', () => {
          if (!res.writableEnded) stream.destroy();
        });
        stream.pipe(res);
        return;
      }

      if (fileSize > MAX_MEDIA_CHUNK_BYTES) {
        const end = MAX_MEDIA_CHUNK_BYTES - 1;
        res.status(206);
        res.setHeader('Content-Range', `bytes 0-${end}/${fileSize}`);
        res.setHeader('Accept-Ranges', 'bytes');
        res.setHeader('Content-Length', String(end + 1));
        res.setHeader('Content-Type', contentType);
        res.setHeader('Cache-Control', 'public, max-age=3600');
        if (req.method === 'HEAD') {
          res.end();
          return;
        }
        const stream = fs.createReadStream(target, { start: 0, end });
        stream.on('error', () => {
          if (!res.headersSent) res.status(500).end();
          else res.destroy();
        });
        res.on('close', () => {
          if (!res.writableEnded) stream.destroy();
        });
        stream.pipe(res);
        return;
      }

      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Content-Length', String(fileSize));
      res.setHeader('Content-Type', contentType);
      res.setHeader('Cache-Control', 'public, max-age=3600');
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      const stream = fs.createReadStream(target);
      stream.on('error', () => {
        if (!res.headersSent) res.status(500).end();
        else res.destroy();
      });
      res.on('close', () => {
        if (!res.writableEnded) stream.destroy();
      });
      stream.pipe(res);
    } catch {
      res.status(400).json({ error: 'Ruta inválida.' });
    }
  });

  app.use(
    '/api',
    (
      err: unknown,
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction
    ) => {
      const msg = err instanceof Error ? err.message : 'Error en la petición al servidor.';
      res.status(400).json({ error: msg });
    }
  );

  // Panel del módulo de publicidad servido a través de PUIG (:3300), porque el
  // puerto 3400 no está abierto en el firewall. El servicio sigue en 3400 y
  // PUIG le habla por loopback; aquí solo se reenvía el panel y su API.
  const AD_SERVER_ORIGIN = process.env.AD_SERVER_ORIGIN || 'http://127.0.0.1:3400';
  app.all(/^\/admodule(?:\/.*)?$/, async (req, res) => {
    const subPath = (req.originalUrl || '/').replace(/^\/admodule/, '') || '/';
    try {
      const headers: Record<string, string> = {};
      for (const name of ['cookie', 'content-type', 'accept', 'authorization']) {
        const value = req.headers[name];
        if (value) headers[name] = Array.isArray(value) ? value.join(', ') : value;
      }
      const init: RequestInit = { method: req.method, headers };
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        if (req.body !== undefined) {
          // express.json() ya consumió el stream; se reenvía el objeto parseado.
          init.body = JSON.stringify(req.body);
        } else {
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(Buffer.from(chunk));
          if (chunks.length > 0) init.body = Buffer.concat(chunks);
        }
      }
      const upstream = await fetch(AD_SERVER_ORIGIN + subPath, init);
      const body = Buffer.from(await upstream.arrayBuffer());
      res.status(upstream.status);
      for (const name of ['content-type', 'cache-control']) {
        const value = upstream.headers.get(name);
        if (value) res.setHeader(name, value);
      }
      const setCookies = (
        upstream.headers as unknown as { getSetCookie?: () => string[] }
      ).getSetCookie?.();
      if (setCookies && setCookies.length > 0) res.setHeader('Set-Cookie', setCookies);
      res.send(body);
    } catch {
      res.status(502).json({ error: 'Módulo de publicidad no disponible.' });
    }
  });

  const isProd = process.env.NODE_ENV === 'production';
  const distDir = path.resolve(process.cwd(), 'dist');

  // /admin sirve el dashboard (entrada admin.html). El player queda en /.
  // Debe ir antes del catch-all, que si no devolvería index.html.
  const serveAdminPage: import('express').RequestHandler = (_req, res) => {
    if (isProd) {
      res.sendFile(path.resolve(distDir, 'admin.html'));
      return;
    }
    res.redirect('/admin.html');
  };
  app.get('/admin', serveAdminPage);
  app.get('/admin/*', serveAdminPage);

  if (!isProd) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.resolve(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Playout Lab (PUIG) escuchando en http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Error iniciando Playout Lab:', err);
  process.exit(1);
});
