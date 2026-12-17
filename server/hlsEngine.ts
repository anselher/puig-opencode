import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import net from 'node:net';
import { spawn, execFile } from 'node:child_process';
import type {
  AdAvailTemplate,
  CompiledSchedule,
  ExternalAdConnectorConfig,
  ExternalAdSpotResponse,
  LoopConfig,
  MediaAsset,
  MetadataConfig,
  PlayoutQueueItem,
  SlateInfo,
} from '../src/types/playout.ts';
import { getChannelClockParts } from '../src/utils/channelClock.ts';
import { readPlantaConfig, resolvePlantaSlateDir } from './plantaSlates.ts';

const WORKSPACE_ROOT = path.resolve(process.cwd());
const LAB_DIR = path.resolve(WORKSPACE_ROOT, 'lab');
const VOD_LAB_DIR = path.resolve(WORKSPACE_ROOT, 'vod-lab');
const HLS_CACHE_DIR = path.resolve(LAB_DIR, 'hls-cache');
const HLS_SPECS_DIR = path.resolve(HLS_CACHE_DIR, 'specs');
const MEDIA_UPLOADS_DIR = path.resolve(WORKSPACE_ROOT, 'media-uploads');
export const MEDIA_MASTERS_DIR = path.resolve(WORKSPACE_ROOT, 'media-masters');
// Videoteca HLS que ya vive en este servidor. Se lee en sitio: nunca se copia.
const SERVER_VIDEO_LIBRARY_DIR =
  process.env.PUIG_VOD_LIBRARY_DIR || '/home/hypertv/hypertv/vod';

// 3000 segmentos ≈ 3 h de emisión (~4 GB): la tanda precalentada (5 min), el
// slate del feed limpio, el programa siguiente precalentado entero y la ventana
// viva caben a la vez. Con 520 el cap purgaba material ya precalentado y se
// volvía a transcodificar justo al aire (imagen negra/congelada en la tanda).
const MAX_CACHED_SEGMENTS = 3000;
const MAX_CONCURRENT_FFMPEG = 2;

export interface SegmentEncodeSpec {
  segFile: string;
  title: string;
  badge: string;
  accentHex: string;
  channelName: string;
  targetResolution: string;
  targetFps: number;
  rateMode: 'CFR' | 'VFR';
  durationSec: number;
  ptsOffset: number;
  srcStartSec: number;
  localFilePath: string | null;
  externalMediaUrl: string | null;
  assetSlug?: string | null;
  hlsPresegmentedBy?: 'auto' | 'imported' | null;
  /**
   * Carpeta HLS local (con index.m3u8) para copiar segmentos sin depender de un
   * slug de videoteca, p. ej. el material de planta en vod/planta/cont/<slug>.
   */
  localHlsDir?: string | null;
  inSecLabel: number;
  outSecLabel: number;
  /**
   * El segmento se sirve tal cual desde el HLS origen (localFilePath), sin
   * ffmpeg. Solo se usa cuando el bucket completo coincide con un segmento
   * entero del clip; el PTS es el del origen y el manifiesto lleva
   * EXT-X-PROGRAM-DATE-TIME por segmento para anclarlo al reloj del canal.
   */
  serveDirect?: boolean;
  /**
   * Conserva el PTS del origen al re-encodear. Necesario en los bordes
   * recortados de un ítem servido en directo: si el fragmento anterior es una
   * copia tal cual (PTS del origen, p. ej. 129 s) y el borde se encodea con
   * `-output_ts_offset` epoch, hls.js ve un salto de ~40000 s y congela la
   * reproducción. Con `-copyts` y sin offset, el borde continúa la línea de
   * tiempo del origen y el empalme es invisible.
   */
  preservePts?: boolean;
}

export interface ExternalAdCacheEntry {
  fetchedAt: number;
  expiresAt: number;
  spots: ExternalAdSpotResponse[];
  usedFallback: boolean;
  decisionId?: string;
  breakStartSecOfDay: number;
  breakEndSecOfDay: number;
  availId?: string;
  eventId?: string;
}

/** Clave estable de la decisión: pausa concreta, no solo el evento. */
export function adDecisionCacheKey(
  gridSlotId: string,
  eventId: string,
  breakStartSecOfDay: number
): string {
  return `${gridSlotId}:${eventId}:${Math.round(breakStartSecOfDay)}`;
}

/** Decisión ya congelada para una pausa. La usa `/api/onair`. */
export function getCachedAdDecision(cacheKey: string): ExternalAdCacheEntry | null {
  return externalAdCache.get(cacheKey) ?? null;
}

/**
 * Decisión cacheada para una pausa concreta. Primero prueba la clave exacta del
 * player y la de canal; si la parrilla se recompiló y el inicio de la pausa se
 * movió unos segundos (la clave lleva el segundo de inicio), acepta la decisión
 * del mismo evento más cercana. Nunca devuelve la decisión de otra pausa: el
 * evento tiene que coincidir y el inicio estar a menos de 30 s.
 */
export function findCachedAdDecisionForBreak(params: {
  gridSlotId: string;
  eventId: string;
  breakStartSecOfDay: number;
  playerSuffix?: string;
}): { entry: ExternalAdCacheEntry; match: 'player' | 'channel' | 'near' } | null {
  const suffix = params.playerSuffix ?? '';
  const baseKey = adDecisionCacheKey(params.gridSlotId, params.eventId, params.breakStartSecOfDay);
  if (suffix) {
    const forPlayer = externalAdCache.get(`${baseKey}${suffix}`);
    if (forPlayer) return { entry: forPlayer, match: 'player' };
  }
  const channel = externalAdCache.get(baseKey);
  if (channel) return { entry: channel, match: 'channel' };
  const now = Date.now();
  let best: ExternalAdCacheEntry | null = null;
  let bestDelta = Infinity;
  for (const entry of externalAdCache.values()) {
    if (entry.eventId !== params.eventId) continue;
    if (!(entry.expiresAt > now)) continue;
    const delta = Math.abs(entry.breakStartSecOfDay - params.breakStartSecOfDay);
    if (delta > 0.5 && delta <= 30 && delta < bestDelta) {
      best = entry;
      bestDelta = delta;
    }
  }
  return best ? { entry: best, match: 'near' } : null;
}

export interface EncoderStatus {
  active: number;
  queued: number;
  inFlight: number;
  at: number;
}

/**
 * Actividad real de ffmpeg. El monitor la muestra para distinguir una
 * codificación de verdad de un simple reintento de red del HLS.
 */
export function getEncoderStatus(): EncoderStatus {
  return {
    active: activeFfmpegCount,
    queued: ffmpegWaiters.length,
    inFlight: inFlightEncodes.size,
    at: Date.now(),
  };
}

const segmentSpecMemory = new Map<string, SegmentEncodeSpec>();
const segmentSpecTouchedAt = new Map<string, number>();
const inFlightEncodes = new Map<string, Promise<Buffer>>();
const audioProbeCache = new Map<string, boolean>();
const externalAdCache = new Map<string, ExternalAdCacheEntry>();
const inFlightAdPrefetches = new Set<string>();
const remoteManifestCache = new Map<
  string,
  { fetchedAtMs: number; parsed: ParsedRemoteHlsManifest }
>();

let activeFfmpegCount = 0;
interface FfmpegWaiter {
  prio: number;
  seq: number;
  /** Hora de aire del segmento (epoch s). Ordena la cola por urgencia real. */
  deadline: number;
  start: () => void;
}
const ffmpegWaiters: FfmpegWaiter[] = [];
let ffmpegWaiterSeq = 0;

function ensureCacheDirs(): void {
  if (!fs.existsSync(HLS_CACHE_DIR)) fs.mkdirSync(HLS_CACHE_DIR, { recursive: true });
  if (!fs.existsSync(HLS_SPECS_DIR)) fs.mkdirSync(HLS_SPECS_DIR, { recursive: true });
}

/**
 * Semáforo de ffmpeg con prioridad: 0 = lo que pide el reproductor, 1 = trabajo
 * de precalentado. Sin esto, un precalentado en curso retrasaba 2-4 s el
 * segmento que el player necesitaba justo en ese momento y se veía el tirón.
 */
function ffmpegSlotLimit(priority: number): number {
  // El precalentado (prio 1) deja siempre un slot libre para el segmento que el
  // reproductor pide en ese instante (prio 0). Sin esto, dos precargas en curso
  // bloqueaban hasta ~4,5 s el segmento del vivo y la imagen se congelaba.
  return priority > 0 ? Math.max(1, MAX_CONCURRENT_FFMPEG - 1) : MAX_CONCURRENT_FFMPEG;
}

function acquireFfmpegSlot(priority = 0, deadline = Number.POSITIVE_INFINITY): Promise<void> {
  if (activeFfmpegCount < ffmpegSlotLimit(priority)) {
    activeFfmpegCount++;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    ffmpegWaiters.push({
      prio: priority,
      seq: ffmpegWaiterSeq++,
      deadline,
      start: () => {
        activeFfmpegCount++;
        resolve();
      },
    });
    // Misma prioridad: primero el segmento que sale antes al aire. Si el
    // precalentado arranca tarde (reinicio, recompilación de la parrilla), al
    // menos entrega en orden el principio de la tanda en vez de un segmento
    // cualquiera de la mitad.
    ffmpegWaiters.sort((a, b) => a.prio - b.prio || a.deadline - b.deadline || a.seq - b.seq);
  });
}

function releaseFfmpegSlot(): void {
  activeFfmpegCount = Math.max(0, activeFfmpegCount - 1);
  const idx = ffmpegWaiters.findIndex((w) => activeFfmpegCount < ffmpegSlotLimit(w.prio));
  if (idx < 0) return;
  const [next] = ffmpegWaiters.splice(idx, 1);
  if (next) next.start();
}

/** Cuántos de esos segmentos ya están en disco (para el log de precalentado). */
export function countReadySegments(segFiles: string[]): number {
  let ready = 0;
  for (const segFile of segFiles) {
    try {
      if (fs.existsSync(path.join(HLS_CACHE_DIR, segFile))) ready++;
    } catch {
      // ignore
    }
  }
  return ready;
}

export function clearHlsCache(
  options: { specs?: boolean; force?: boolean; keepBehindSec?: number } = {}
): { deleted: number; kept: number } {
  let deleted = 0;
  let kept = 0;
  try {
    const nowSec = Date.now() / 1000;
    // Por defecto sólo se borra lo YA EMITIDO. Vaciar la caché mientras hay algo
    // al aire (o una tanda precalentada a minutos del CUE-OUT) deja al
    // reproductor sin segmentos: imagen congelada y silencio hasta que se
    // vuelven a fabricar. Con force=1 se vacía todo, como antes.
    const keepBehindSec = options.keepBehindSec ?? 10;
    if (fs.existsSync(HLS_CACHE_DIR)) {
      for (const name of fs.readdirSync(HLS_CACHE_DIR)) {
        if (!name.endsWith('.ts')) continue;
        if (!options.force) {
          let pts = 0;
          let dur = 0;
          try {
            const spec = JSON.parse(
              fs.readFileSync(path.join(HLS_SPECS_DIR, `${name}.json`), 'utf-8')
            ) as SegmentEncodeSpec;
            pts = spec.ptsOffset || 0;
            dur = spec.durationSec || 0;
          } catch {
            // sin spec no se puede saber si está al aire: se conserva
            kept++;
            continue;
          }
          if (pts + dur > nowSec - keepBehindSec) {
            kept++;
            continue;
          }
        }
        fs.unlinkSync(path.join(HLS_CACHE_DIR, name));
        deleted++;
      }
    }
    // Los specs NO se borran por defecto: describen la geometría del segmento y
    // permiten regenerar el .ts que un reproductor ya tiene en su manifiesto. Si
    // se borraban ambos, ese manifiesto pedía segmentos inexistentes (404 →
    // "Cargando segmentos FFmpeg HLS...") hasta que caducaba la ventana.
    if (options.specs) {
      if (fs.existsSync(HLS_SPECS_DIR)) {
        for (const name of fs.readdirSync(HLS_SPECS_DIR)) {
          if (name.endsWith('.json')) {
            fs.unlinkSync(path.join(HLS_SPECS_DIR, name));
          }
        }
      }
      segmentSpecMemory.clear();
      segmentSpecTouchedAt.clear();
    }
  } catch {
    // ignore cleanup errors
  }
  return { deleted, kept };
}

/**
 * Poda specs que ya no pueden estar en la ventana viva:
 * - En memoria: libera el Map `segmentSpecMemory`, que antes crecía sin tope
 *   con cada refresco de manifiesto (los segmentos no directos llevan
 *   `ptsOffset` en la clave y el precalentado genera claves nuevas cada 3 s).
 * - En disco: borra los `.json` antiguos que no tienen un `.ts` cacheado
 *   asociado. Si un manifiesto vuelve a pedir ese segmento, se registra de
 *   nuevo. Se ejecuta en lotes async para no bloquear el event loop.
 */
let specPruneRunning = false;
export async function pruneStaleHlsSpecs(maxAgeMs = 30 * 60 * 1000): Promise<number> {
  if (specPruneRunning) return 0;
  specPruneRunning = true;
  try {
    const cutoff = Date.now() - maxAgeMs;
    for (const [key, touchedAt] of [...segmentSpecTouchedAt]) {
      if (touchedAt >= cutoff) continue;
      segmentSpecMemory.delete(key);
      segmentSpecTouchedAt.delete(key);
    }

    let names: string[];
    try {
      names = await fs.promises.readdir(HLS_SPECS_DIR);
    } catch {
      return 0;
    }
    let removed = 0;
    const batchSize = 400;
    for (let i = 0; i < names.length; i += batchSize) {
      const batch = names.slice(i, i + batchSize);
      await Promise.all(
        batch.map(async (name) => {
          if (!name.endsWith('.ts.json')) return;
          const segFile = name.slice(0, -'.json'.length);
          if ((segmentSpecTouchedAt.get(segFile) ?? 0) >= cutoff) return;
          const full = path.join(HLS_SPECS_DIR, name);
          try {
            const st = await fs.promises.stat(full);
            if (st.mtimeMs >= cutoff) return;
            // Un .ts cacheado todavía puede ser pedido por un player: su spec
            // se conserva hasta que enforceCacheCap los retire juntos.
            if (fs.existsSync(path.join(HLS_CACHE_DIR, segFile))) return;
            await fs.promises.unlink(full);
            removed++;
          } catch {
            // ignore (otro proceso/limpieza pudo borrarlo)
          }
        })
      );
    }
    if (removed > 0) {
      console.log(`[cache] poda specs: ${removed} eliminados (>${Math.round(maxAgeMs / 60000)} min sin .ts)`);
    }
    return removed;
  } finally {
    specPruneRunning = false;
  }
}

function enforceCacheCap(): void {
  try {
    if (!fs.existsSync(HLS_CACHE_DIR)) return;
    const nowSec = Date.now() / 1000;
    const files = fs
      .readdirSync(HLS_CACHE_DIR)
      .filter((f) => f.endsWith('.ts'))
      .map((f) => {
        const full = path.join(HLS_CACHE_DIR, f);
        const st = fs.statSync(full);
        return { name: f, full, mtimeMs: st.mtimeMs };
      })
      .sort((a, b) => a.mtimeMs - b.mtimeMs);

    // Un segmento con PTS futuro es contenido que todavía no salió al aire: la
    // tanda precalentada entera vive aquí. Si el cap lo borrase, volvería a
    // transcodificarse justo al entrar y la imagen se congelaría.
    // Tras un reinicio la memoria de specs está vacía y el .ts precalentado
    // seguiría en disco: se lee del spec en disco para no perder el pin.
    const isFuture = (name: string): boolean => {
      let spec = segmentSpecMemory.get(name);
      if (!spec) {
        try {
          const specPath = path.join(HLS_SPECS_DIR, `${name}.json`);
          if (!fs.existsSync(specPath)) return false;
          spec = JSON.parse(fs.readFileSync(specPath, 'utf-8')) as SegmentEncodeSpec;
          segmentSpecMemory.set(name, spec);
        } catch {
          return false;
        }
      }
      return spec.ptsOffset + spec.durationSec > nowSec + 5;
    };
    let excess = files.length - MAX_CACHED_SEGMENTS;
    for (let i = 0; i < files.length && excess > 0; i++) {
      const target = files[i];
      if (!target || isFuture(target.name)) continue;
      excess--;
      try {
        fs.unlinkSync(target.full);
        const specPath = path.join(HLS_SPECS_DIR, `${target.name}.json`);
        if (fs.existsSync(specPath)) fs.unlinkSync(specPath);
        segmentSpecMemory.delete(target.name);
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
}

/**
 * Validate external HTTP/HTTPS URLs to prevent SSRF against localhost or private network ranges.
 * Origins explicitly listed as trusted media origins (the local videoteca server) are allowed,
 * because PUIG is designed to pull HLS from a server on the same LAN.
 */
const DEFAULT_VIDEO_LIBRARY_ORIGIN = 'http://192.168.1.150:9000';

const VOD_LIBRARY_ORIGIN = (() => {
  try {
    return new URL(process.env.PUIG_VOD_BASE_URL || DEFAULT_VIDEO_LIBRARY_ORIGIN).origin.toLowerCase();
  } catch {
    return DEFAULT_VIDEO_LIBRARY_ORIGIN;
  }
})();

/** True when the URL points at the server videoteca (read in place, no copy). */
function isVodLibraryUrl(rawUrl: string | null | undefined): boolean {
  if (!rawUrl) return false;
  try {
    return new URL(rawUrl.trim()).origin.toLowerCase() === VOD_LIBRARY_ORIGIN;
  } catch {
    return false;
  }
}

/**
 * Deriva el slug de videoteca a partir de una URL del servidor VOD
 * (http://host:9000/<slug>/index.m3u8 -> <slug>). Los spots se añaden al
 * catálogo como URL externa sin slug; sin esto no se podían leer en sitio y
 * cada segmento se re-codificaba en 720p (~4,5 s de CPU por 4 s de vídeo).
 */
function resolveVodLibrarySlug(rawUrl: string | null | undefined): string | null {
  if (!isVodLibraryUrl(rawUrl)) return null;
  try {
    const parsed = new URL(String(rawUrl).trim());
    const parts = parsed.pathname.split('/').filter(Boolean).map((p) => {
      try {
        return decodeURIComponent(p);
      } catch {
        return p;
      }
    });
    if (parts.length > 0 && /\.[A-Za-z0-9]+$/.test(parts[parts.length - 1])) parts.pop();
    const slug = parts[parts.length - 1];
    if (!slug) return null;
    if (!/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,120}$/.test(slug) || slug.includes('..')) return null;
    return slug;
  } catch {
    return null;
  }
}

/**
 * Devuelve el slug de videoteca que REALMENTE existe en disco y su manifiesto.
 * El catálogo puede guardar el slug con otra capitalización que la carpeta
 * (`bumper_mitv_15s_720p` vs `Bumper_mitv_15s_720p`) y en Linux eso basta para
 * que no se encuentre: el clip acabaría transcodificándose desde la URL. La URL
 * de la videoteca respeta el nombre real, así que se prueba primero.
 */
function resolveLibraryHls(
  assetSlug: string | null | undefined,
  ...urls: Array<string | null | undefined>
): { slug: string; parsed: ParsedVodHlsManifest } | null {
  const urlSlug = urls.map((u) => resolveVodLibrarySlug(u)).find(Boolean) ?? null;
  const seen = new Set<string>();
  for (const candidate of [urlSlug, assetSlug ?? null]) {
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    const parsed = parseVodHlsManifest(candidate);
    if (parsed) return { slug: candidate, parsed };
  }
  return null;
}

const TRUSTED_MEDIA_ORIGINS = new Set(
  [
    process.env.PUIG_VOD_BASE_URL || DEFAULT_VIDEO_LIBRARY_ORIGIN,
    process.env.PUIG_TRUSTED_MEDIA_ORIGINS || '',
  ]
    .join(',')
    .split(',')
    .map((value) => {
      try {
        return new URL(value.trim()).origin.toLowerCase();
      } catch {
        return '';
      }
    })
    .filter(Boolean)
);

export function validateSafeExternalHttpUrl(rawUrl: string): { ok: true; url: URL } | { ok: false; reason: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, reason: 'URL inválida.' };
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { ok: false, reason: 'Solo se permiten URLs http:// o https://.' };
  }

  if (TRUSTED_MEDIA_ORIGINS.has(parsed.origin.toLowerCase())) {
    return { ok: true, url: parsed };
  }

  const host = parsed.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host === '0.0.0.0' ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return { ok: false, reason: 'Host local o interno bloqueado por seguridad SSRF.' };
  }

  const ipVersion = net.isIP(host);
  if (ipVersion === 4) {
    const parts = host.split('.').map(Number);
    const [a, b] = parts;
    if (
      a === 10 ||
      a === 127 ||
      a === 0 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    ) {
      return { ok: false, reason: 'Dirección IP privada o metadata link-local bloqueada.' };
    }
  } else if (ipVersion === 6) {
    if (host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80') || host === '::1') {
      return { ok: false, reason: 'Dirección IPv6 privada/loopback bloqueada.' };
    }
  }

  return { ok: true, url: parsed };
}

export function isRemoteHttpUrl(url?: string | null): boolean {
  if (!url) return false;
  return /^https?:\/\//i.test(url.trim());
}

export function isM3u8Url(url?: string | null): boolean {
  if (!url) return false;
  return url.split(/[?#]/)[0].trim().toLowerCase().endsWith('.m3u8');
}

export interface ParsedRemoteHlsSegment {
  url: string;
  durationSec: number;
  startSec: number;
  endSec: number;
}

export interface ParsedRemoteHlsManifest {
  manifestUrl: string;
  segments: ParsedRemoteHlsSegment[];
  totalDurationSec: number;
  segmentDurationSec: number;
}

const MAX_REMOTE_TEXT_BYTES = 2 * 1024 * 1024;
const REMOTE_MANIFEST_TTL_MS = 5 * 60 * 1000;

export async function fetchSafeExternalText(
  rawUrl: string,
  timeoutMs = 8000
): Promise<{ text: string; finalUrl: string; contentType: string }> {
  const initialCheck = validateSafeExternalHttpUrl(rawUrl);
  if (!initialCheck.ok) {
    throw new Error(initialCheck.reason);
  }
  const res = await fetch(initialCheck.url.toString(), {
    method: 'GET',
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs),
    headers: { Accept: 'application/vnd.apple.mpegurl, application/x-mpegurl, application/json, text/html, text/plain, */*' },
  });
  const finalCheck = validateSafeExternalHttpUrl(res.url || initialCheck.url.toString());
  if (!finalCheck.ok) {
    throw new Error(finalCheck.reason);
  }
  if (!res.ok) {
    throw new Error(`Servidor externo respondió HTTP ${res.status}.`);
  }
  const contentLength = Number(res.headers.get('content-length') || 0);
  if (Number.isFinite(contentLength) && contentLength > MAX_REMOTE_TEXT_BYTES) {
    throw new Error('La respuesta remota excede el tamaño máximo permitido (2 MB).');
  }
  const text = await res.text();
  if (Buffer.byteLength(text, 'utf-8') > MAX_REMOTE_TEXT_BYTES) {
    throw new Error('La respuesta remota excede el tamaño máximo permitido (2 MB).');
  }
  return {
    text,
    finalUrl: finalCheck.url.toString(),
    contentType: (res.headers.get('content-type') || '').toLowerCase(),
  };
}

function parseMediaPlaylistText(
  playlistText: string,
  baseUrl: string
): Omit<ParsedRemoteHlsManifest, 'manifestUrl'> | null {
  const lines = playlistText.split(/\r?\n/);
  const segments: ParsedRemoteHlsSegment[] = [];
  let pendingDur = 4;
  let targetDur = 0;
  let cursor = 0;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('#EXT-X-TARGETDURATION:')) {
      const val = Number(line.slice('#EXT-X-TARGETDURATION:'.length));
      if (Number.isFinite(val) && val > 0) targetDur = Math.round(val);
      continue;
    }
    if (line.startsWith('#EXTINF:')) {
      const val = Number(line.slice('#EXTINF:'.length).split(',')[0]);
      if (Number.isFinite(val) && val > 0) pendingDur = val;
      continue;
    }
    if (line.startsWith('#')) continue;
    // A master playlist can list its variant playlists (index.m3u8) on a bare
    // line. Those are NOT media segments: never turn them into fake segments.
    if (/\.m3u8(?:[?#]|$)/i.test(line)) continue;

    let resolvedUrl: string;
    try {
      resolvedUrl = new URL(line, baseUrl).toString();
    } catch {
      continue;
    }
    const segCheck = validateSafeExternalHttpUrl(resolvedUrl);
    if (!segCheck.ok) continue;

    const dur = Math.max(0.25, pendingDur);
    segments.push({
      url: segCheck.url.toString(),
      durationSec: dur,
      startSec: cursor,
      endSec: cursor + dur,
    });
    cursor += dur;
    pendingDur = targetDur || 4;
  }

  if (segments.length === 0) return null;
  return {
    segments,
    totalDurationSec: Math.max(1, Math.round(cursor)),
    segmentDurationSec: Math.max(2, Math.round(targetDur || segments[0]?.durationSec || 4)),
  };
}

function pickMasterVariantUrl(masterText: string, baseUrl: string): string | null {
  const lines = masterText.split(/\r?\n/);
  let pendingBandwidth = 0;
  let bestUrl: string | null = null;
  let bestBandwidth = -1;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const bwMatch = /BANDWIDTH=(\d+)/i.exec(line);
      pendingBandwidth = bwMatch ? Number(bwMatch[1]) : 0;
      continue;
    }
    if (line.startsWith('#')) continue;
    try {
      const candidate = new URL(line, baseUrl).toString();
      const check = validateSafeExternalHttpUrl(candidate);
      if (!check.ok) continue;
      if (!bestUrl || pendingBandwidth > bestBandwidth) {
        bestUrl = check.url.toString();
        bestBandwidth = pendingBandwidth;
      }
    } catch {
      // ignore invalid variant uri
    }
    pendingBandwidth = 0;
  }
  return bestUrl;
}

export async function parseRemoteHlsManifest(
  manifestUrl: string,
  forceRefresh = false
): Promise<ParsedRemoteHlsManifest | null> {
  const urlCheck = validateSafeExternalHttpUrl(manifestUrl);
  if (!urlCheck.ok) return null;
  const canonicalUrl = urlCheck.url.toString();

  const cached = remoteManifestCache.get(canonicalUrl);
  if (!forceRefresh && cached && Date.now() - cached.fetchedAtMs < REMOTE_MANIFEST_TTL_MS) {
    return cached.parsed;
  }

  try {
    const { text, finalUrl } = await fetchSafeExternalText(canonicalUrl, 8000);
    const isMasterPlaylist = /#EXT-X-STREAM-INF:/i.test(text);
    let parsedMedia = isMasterPlaylist ? null : parseMediaPlaylistText(text, finalUrl);
    if (isMasterPlaylist) {
      const variantUrl = pickMasterVariantUrl(text, finalUrl);
      if (variantUrl) {
        const sub = await fetchSafeExternalText(variantUrl, 8000);
        parsedMedia = parseMediaPlaylistText(sub.text, sub.finalUrl);
      }
    }
    if (!parsedMedia) return null;

    const result: ParsedRemoteHlsManifest = {
      manifestUrl: finalUrl,
      ...parsedMedia,
    };
    if (remoteManifestCache.size > 100) {
      const firstKey = remoteManifestCache.keys().next().value;
      if (firstKey) remoteManifestCache.delete(firstKey);
    }
    remoteManifestCache.set(canonicalUrl, { fetchedAtMs: Date.now(), parsed: result });
    return result;
  } catch {
    return null;
  }
}

export async function probeRemoteHlsManifest(manifestUrl: string): Promise<{
  durationSec: number;
  segmentDurationSec: number;
  segmentsCount: number;
  resolvedUrl: string;
}> {
  const urlCheck = validateSafeExternalHttpUrl(manifestUrl);
  if (!urlCheck.ok) {
    throw new Error(urlCheck.reason);
  }
  const { text, finalUrl } = await fetchSafeExternalText(urlCheck.url.toString(), 8000);
  if (!text.includes('#EXTM3U')) {
    throw new Error('La URL remota no devolvió un manifiesto HLS (#EXTM3U) válido.');
  }

  const isMaster = /#EXT-X-STREAM-INF:/i.test(text);
  let parsed = isMaster ? null : parseMediaPlaylistText(text, finalUrl);
  if (isMaster) {
    const variantUrl = pickMasterVariantUrl(text, finalUrl);
    if (!variantUrl) {
      throw new Error('El master .m3u8 remoto no contiene variantes reproducibles.');
    }
    const sub = await fetchSafeExternalText(variantUrl, 8000);
    parsed = parseMediaPlaylistText(sub.text, sub.finalUrl);
  }

  if (!parsed || parsed.segments.length === 0) {
    throw new Error('El manifiesto .m3u8 remoto no contiene segmentos de video válidos.');
  }

  const full: ParsedRemoteHlsManifest = {
    manifestUrl: finalUrl,
    ...parsed,
  };
  remoteManifestCache.set(urlCheck.url.toString(), { fetchedAtMs: Date.now(), parsed: full });
  return {
    durationSec: parsed.totalDurationSec,
    segmentDurationSec: parsed.segmentDurationSec,
    segmentsCount: parsed.segments.length,
    resolvedUrl: finalUrl,
  };
}

export function resolveLocalMediaFile(asset: MediaAsset | undefined): string | null {
  if (!asset) return null;
  const candidateNames: string[] = [];
  if (asset.masterBackupPath) candidateNames.push(path.basename(asset.masterBackupPath));
  const candidateUrl = asset.mediaUrl || asset.filePath;
  if (candidateUrl && candidateUrl.startsWith('/api/media/')) {
    candidateNames.push(path.basename(candidateUrl));
  }
  if (asset.fileName) {
    candidateNames.push(path.basename(asset.fileName));
  }

  for (const baseName of candidateNames) {
    if (!baseName) continue;
    const inUploads = path.resolve(MEDIA_UPLOADS_DIR, baseName);
    if (inUploads.startsWith(MEDIA_UPLOADS_DIR + path.sep) && fs.existsSync(inUploads)) {
      return inUploads;
    }
    const inMasters = path.resolve(MEDIA_MASTERS_DIR, baseName);
    if (inMasters.startsWith(MEDIA_MASTERS_DIR + path.sep) && fs.existsSync(inMasters)) {
      return inMasters;
    }
  }
  return null;
}

function parseResolution(resStr: string): { width: number; height: number } {
  const m = /^(\d{3,4})x(\d{3,4})$/.exec(resStr.trim());
  if (!m) return { width: 1280, height: 720 };
  const width = Math.max(320, Math.min(3840, Number(m[1]) || 1280));
  const height = Math.max(240, Math.min(2160, Number(m[2]) || 720));
  return { width: width - (width % 2), height: height - (height % 2) };
}

function escapeDrawtext(text: string): string {
  return String(text ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/:/g, '\\:')
    .replace(/'/g, '')
    .replace(/%/g, '\\%')
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]')
    .slice(0, 72);
}

export function getVodHlsDir(slug: string): string {
  const safeSlug = String(slug || '').replace(/[^a-z0-9-]/gi, '').toLowerCase();
  if (!safeSlug) throw new Error('Slug inválido para carpeta HLS.');
  const vodFolder = path.resolve(VOD_LAB_DIR, safeSlug);
  if (!vodFolder.startsWith(VOD_LAB_DIR + path.sep)) {
    throw new Error('Ruta HLS fuera del directorio VOD.');
  }
  const hlsDir = path.resolve(vodFolder, 'hls');
  if (!hlsDir.startsWith(vodFolder + path.sep)) {
    throw new Error('Subcarpeta HLS inválida.');
  }
  return hlsDir;
}

export interface ParsedVodHlsSegment {
  fileName: string;
  fullPath: string;
  durationSec: number;
  startSec: number;
  endSec: number;
}

export interface ParsedVodHlsManifest {
  hlsDir: string;
  indexPath: string;
  segments: ParsedVodHlsSegment[];
  totalDurationSec: number;
  segmentDurationSec: number;
}

function readHlsSegmentsFromDir(
  hlsDir: string
): { segments: ParsedVodHlsSegment[]; targetDur: number; totalSec: number } | null {
  const indexPath = path.resolve(hlsDir, 'index.m3u8');
  if (!fs.existsSync(indexPath)) return null;
  const raw = fs.readFileSync(indexPath, 'utf-8');
  const lines = raw.split(/\r?\n/);
  const segments: ParsedVodHlsSegment[] = [];
  let pendingDur = 4;
  let targetDur = 0;
  let cursor = 0;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('#EXT-X-TARGETDURATION:')) {
      const parsedTarget = Number(line.slice('#EXT-X-TARGETDURATION:'.length));
      if (Number.isFinite(parsedTarget) && parsedTarget > 0) targetDur = Math.round(parsedTarget);
      continue;
    }
    if (line.startsWith('#EXTINF:')) {
      const val = Number(line.slice('#EXTINF:'.length).split(',')[0]);
      if (Number.isFinite(val) && val > 0) pendingDur = val;
      continue;
    }
    if (line.startsWith('#')) continue;

    const cleanSegName = path.basename(line.split('?')[0]);
    if (!/^[a-zA-Z0-9._-]+\.ts$/i.test(cleanSegName)) continue;
    const fullPath = path.resolve(hlsDir, cleanSegName);
    if (!fullPath.startsWith(hlsDir + path.sep) || !fs.existsSync(fullPath)) continue;

    const dur = Math.max(0.25, pendingDur);
    segments.push({
      fileName: cleanSegName,
      fullPath,
      durationSec: dur,
      startSec: cursor,
      endSec: cursor + dur,
    });
    cursor += dur;
    pendingDur = targetDur || 4;
  }

  if (segments.length === 0) return null;
  return { segments, targetDur, totalSec: cursor };
}

const vodManifestCache = new Map<string, { stamp: string; parsed: ParsedVodHlsManifest }>();

function fileStamp(target: string): string | null {
  try {
    const st = fs.statSync(target);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return null;
  }
}

/**
 * Reads a VOD HLS manifest in place. First looks in the lab's own vod-lab/hls output,
 * then in the server videoteca folder (imported clips link to it; nothing is copied).
 *
 * El resultado se cachea por ruta + mtime: `readHlsSegmentsFromDir` valida con
 * existsSync CADA segmento (801 en un programa de 1 h) y esto se llamaba una vez
 * por bucket y por petición de manifiesto (>20 000 stat/s), lo que por sí solo
 * consumía un núcleo del servidor.
 */
export function parseHlsDirManifest(hlsDir: string): ParsedVodHlsManifest | null {
  try {
    const indexPath = path.resolve(hlsDir, 'index.m3u8');
    const stamp = fileStamp(indexPath);
    if (!stamp) return null;
    const cachedEntry = vodManifestCache.get(indexPath);
    if (cachedEntry && cachedEntry.stamp === stamp) return cachedEntry.parsed;
    const parsed = readHlsSegmentsFromDir(hlsDir);
    if (!parsed) return null;
    const result: ParsedVodHlsManifest = {
      hlsDir,
      indexPath,
      segments: parsed.segments,
      totalDurationSec: Math.max(1, Math.round(parsed.totalSec)),
      segmentDurationSec: Math.max(
        2,
        Math.round(parsed.targetDur || parsed.segments[0]?.durationSec || 4)
      ),
    };
    if (vodManifestCache.size > 60) {
      const oldest = vodManifestCache.keys().next().value;
      if (oldest) vodManifestCache.delete(oldest);
    }
    vodManifestCache.set(indexPath, { stamp, parsed: result });
    return result;
  } catch {
    return null;
  }
}

export function parseVodHlsManifest(slug: string): ParsedVodHlsManifest | null {
  try {
    const candidates: string[] = [];
    try {
      candidates.push(getVodHlsDir(slug));
    } catch {
      // ignore invalid slug for the lab folder; the videoteca path is validated below
    }

    const rawSlug = String(slug || '').trim();
    const safeLibrarySlug =
      /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,120}$/.test(rawSlug) && !rawSlug.includes('..')
        ? rawSlug
        : null;
    if (safeLibrarySlug) {
      const libraryFolder = path.resolve(SERVER_VIDEO_LIBRARY_DIR, safeLibrarySlug);
      if (libraryFolder.startsWith(SERVER_VIDEO_LIBRARY_DIR + path.sep)) {
        candidates.push(libraryFolder);
      }
    }

    for (const hlsDir of candidates) {
      const parsed = parseHlsDirManifest(hlsDir);
      if (parsed) return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

export function probeMediaTechnicalMeta(filePath: string): Promise<{
  durationSec?: number;
  resolution?: string;
  fps?: number;
}> {
  return new Promise((resolve) => {
    execFile(
      'ffprobe',
      [
        '-v', 'error',
        '-select_streams', 'v:0',
        '-show_entries', 'stream=width,height,r_frame_rate:format=duration',
        '-of', 'json',
        filePath,
      ],
      { timeout: 6000 },
      (err, stdout) => {
        if (err || !stdout) {
          resolve({});
          return;
        }
        try {
          const parsed = JSON.parse(stdout) as {
            streams?: Array<{ width?: number; height?: number; r_frame_rate?: string }>;
            format?: { duration?: string };
          };
          const stream = parsed.streams?.[0];
          const durRaw = Number(parsed.format?.duration);
          const durationSec = Number.isFinite(durRaw) && durRaw > 0 ? Math.max(1, Math.round(durRaw)) : undefined;
          const resolution =
            stream?.width && stream?.height ? `${stream.width}x${stream.height}` : undefined;
          let fps: number | undefined;
          if (stream?.r_frame_rate) {
            const [num, den] = stream.r_frame_rate.split('/').map(Number);
            if (num > 0 && den > 0) {
              fps = Math.round((num / den) * 100) / 100;
            }
          }
          resolve({ durationSec, resolution, fps });
        } catch {
          resolve({});
        }
      }
    );
  });
}

/**
 * Primer PTS de vídeo de un .ts del origen. Los segmentos directos conservan el
 * PTS del archivo, así que un borde re-encodeado debe empezar exactamente ahí
 * (y no en el epoch) para que hls.js no vea un salto dentro del mismo ítem.
 * Se cachea por ruta: los HLS de videoteca no cambian.
 */
const videoStartProbeCache = new Map<string, number | null>();
function probeVideoStartSec(filePath: string): Promise<number | null> {
  if (videoStartProbeCache.has(filePath)) {
    return Promise.resolve(videoStartProbeCache.get(filePath) ?? null);
  }
  return new Promise((resolve) => {
    execFile(
      'ffprobe',
      [
        '-v', 'error',
        '-select_streams', 'v:0',
        '-show_entries', 'stream=start_time',
        '-of', 'csv=p=0',
        filePath,
      ],
      { timeout: 4000 },
      (err, stdout) => {
        const value = err ? NaN : Number(String(stdout).trim().split('\n')[0]);
        const result = Number.isFinite(value) ? value : null;
        videoStartProbeCache.set(filePath, result);
        resolve(result);
      }
    );
  });
}

function hasAudioStream(filePath: string): Promise<boolean> {
  if (audioProbeCache.has(filePath)) {
    return Promise.resolve(audioProbeCache.get(filePath)!);
  }
  return new Promise((resolve) => {
    execFile(
      'ffprobe',
      ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', filePath],
      { timeout: 4000 },
      (err, stdout) => {
        const hasAudio = !err && stdout.trim().includes('audio');
        audioProbeCache.set(filePath, hasAudio);
        resolve(hasAudio);
      }
    );
  });
}

function runFfmpegToFile(args: string[], outPath: string, timeoutMs = 20000): Promise<void> {
  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    const timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore
      }
      reject(new Error('FFmpeg timeout generando segmento HLS.'));
    }, timeoutMs);

    proc.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 4096) stderr += chunk.toString('utf-8');
    });

    proc.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    proc.on('close', (code) => {
      clearTimeout(timer);
      if (process.env.PUIG_DEBUG_ENC === '1') {
        const mode = args.includes('copy') ? 'copy' : 'trans';
        console.log(`[ff] ${mode} ${Date.now() - startedAt}ms code=${code} out=${path.basename(outPath)}`);
      }
      if (code === 0 && fs.existsSync(outPath) && fs.statSync(outPath).size > 0) {
        resolve();
      } else {
        reject(new Error(`FFmpeg salió con código ${code}: ${stderr.slice(-400)}`));
      }
    });
  });
}

async function encodeSegmentBuffer(spec: SegmentEncodeSpec, priority = 0): Promise<Buffer> {
  ensureCacheDirs();
  const cachedTsPath = path.join(HLS_CACHE_DIR, spec.segFile);
  if (fs.existsSync(cachedTsPath) && fs.statSync(cachedTsPath).size > 0) {
    return fs.readFileSync(cachedTsPath);
  }

  const requestStartedAt = Date.now();
  await acquireFfmpegSlot(priority, spec.ptsOffset);
  const slotWaitMs = Date.now() - requestStartedAt;
  if (process.env.PUIG_DEBUG_ENC === '1' && slotWaitMs > 120) {
    console.log(`[slot] wait=${slotWaitMs}ms prio=${priority} ${spec.segFile}`);
  }
  try {
    if (fs.existsSync(cachedTsPath) && fs.statSync(cachedTsPath).size > 0) {
      return fs.readFileSync(cachedTsPath);
    }

    const tmpOut = path.join(HLS_CACHE_DIR, `.tmp-${process.pid}-${Date.now()}-${spec.segFile}`);
    const { width, height } = parseResolution(spec.targetResolution);
    const fps = spec.targetFps > 0 ? spec.targetFps : 30;
    const gop = Math.max(2, Math.round(fps * Math.max(0.1, spec.durationSec)));
    const vsync = spec.rateMode === 'CFR' ? 'cfr' : 'vfr';
    const preserve = spec.preservePts === true;
    // tpad: si el origen se acaba antes que el segmento (duración real menor
    // que la declarada, típico en spots de videoteca), se repite el último
    // frame hasta completar. Sin esto el EXTINF promete más de lo que dura el
    // .ts y el reproductor se queda esperando el siguiente → microcorte.
    const scaleChain = `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:black,fps=${fps},setsar=1,tpad=stop_mode=clone:stop_duration=2`;

    const makeEncodeCommonArgs = (outPath: string, offset: string) => [
      '-c:v', 'libx264',
      '-profile:v', 'main',
      '-level', '4.0',
      '-pix_fmt', 'yuv420p',
      '-preset', 'ultrafast',
      '-tune', 'zerolatency',
      '-vsync', vsync,
      '-g', String(gop),
      '-keyint_min', String(gop),
      '-sc_threshold', '0',
      '-c:a', 'aac',
      '-b:a', '128k',
      '-ar', '48000',
      '-ac', '2',
      '-muxdelay', '0',
      '-muxpreload', '0',
      // Cada .ts arranca su propio contador de continuidad TS. Al encadenarlos
      // (el player los pide uno tras otro), ffmpeg/VLC ven el salto del contador
      // como "Packet corrupt" y cortan entre spots. Marcando discontinuidad
      // inicial, el demuxer reinicia su estado en cada segmento en vez de
      // reportar paquetes corruptos.
      '-mpegts_flags', '+initial_discontinuity',
      // El PTS está anclado a una rejilla fija de 4 s, así que cada .ts debe
      // durar EXACTAMENTE lo que declara el EXTINF. Sin este -t de salida, el
      // último frame AAC (1024 muestras = 21,3 ms) se pasaba del corte y cada
      // segmento acababa ~32 ms más largo que el siguiente inicio.
      ...(offset ? ['-t', spec.durationSec.toFixed(3)] : []),
      ...(offset ? ['-output_ts_offset', offset] : []),
      '-f', 'mpegts',
      outPath,
    ];
    const encodeCommonArgs = makeEncodeCommonArgs(tmpOut, spec.ptsOffset.toFixed(3));

    const mediaSource = spec.localFilePath || spec.externalMediaUrl;
    let encodedFromMedia = false;

    // Fast low-CPU stream-copy path for aligned VOD HLS segments; frame-exact slice transcode at sub-second cut boundaries
    const vodHls = spec.localHlsDir
      ? parseHlsDirManifest(spec.localHlsDir)
      : spec.assetSlug && !spec.externalMediaUrl
        ? parseVodHlsManifest(spec.assetSlug)
        : null;
    if (vodHls && vodHls.segments.length > 0) {
        const winStart = Math.max(0, spec.srcStartSec);
        const winEnd = winStart + Math.max(0.04, spec.durationSec);
        const covering = vodHls.segments.filter(
          (seg) => seg.endSec > winStart + 0.02 && seg.startSec < winEnd - 0.02
        );
        if (covering.length > 0) {
          const offsetInFirst = Math.max(0, winStart - covering[0].startSec);
          // Stream copy only when the requested cut lands on the source segment grid
          // (0-120 ms tolerance). On this hardware a real-time 720p transcode is not
          // possible, so aligned segments are remuxed with zero decode cost.
          // Un segmento que empieza a mitad de un .ts de origen NO se puede copiar:
          // con -c copy, -t no corta dentro de un paquete (ffmpeg solo corta en
          // keyframe), así que se copiaba el segmento entero —hasta 188 ms de más—
          // y se comía el inicio del spot siguiente. Eso es lo que el player
          // externo marca como packet corrupt al cambiar de spot.
          const inputArg =
            covering.length === 1
              ? covering[0].fullPath
              : `concat:${covering.slice(0, 2).map((s) => s.fullPath).join('|')}`;
          // Copia solo si la ventana ES exactamente el segmento completo del origen.
          const canStreamCopy =
            covering.length === 1 &&
            offsetInFirst < 0.12 &&
            winEnd >= covering[0].endSec - 0.001 &&
            spec.durationSec >= covering[0].durationSec - 0.001;
          // Si el bucket ES el segmento completo del origen, la copia ya deja
          // vídeo y audio continuos entre buckets, sin recortar con -t.
          if (canStreamCopy) {
            try {
              // Segments are read in place from the videoteca; -copyts + -start_at_zero
              // rebases each source segment to its own playlist origin so consecutive
              // buckets keep a continuous absolute PTS after -output_ts_offset.
              const copyArgs = [
                '-y',
                '-hide_banner',
                '-loglevel', 'error',
                '-copyts',
                '-start_at_zero',
                '-i', inputArg,
                '-c', 'copy',
                '-muxdelay', '0',
                '-muxpreload', '0',
                '-mpegts_flags', '+initial_discontinuity',
                '-output_ts_offset', spec.ptsOffset.toFixed(3),
                '-f', 'mpegts',
                tmpOut,
              ];
              await runFfmpegToFile(copyArgs, tmpOut, 10000);
              encodedFromMedia = true;
            } catch {
              if (fs.existsSync(tmpOut)) {
                try { fs.unlinkSync(tmpOut); } catch { /* ignore */ }
              }
              encodedFromMedia = false;
            }
          } else {
            // Frame-accurate transcode using only the 1-3 covering boundary .ts files (very low CPU)
            try {
              const segHasAudio = await hasAudioStream(covering[0].fullPath);
              const exactArgs = [
                '-y',
                '-hide_banner',
                '-loglevel', 'error',
                '-i', inputArg,
                ...(offsetInFirst > 0.01 ? ['-ss', offsetInFirst.toFixed(3)] : []),
                '-t', spec.durationSec.toFixed(3),
              ];
              if (!segHasAudio) {
                exactArgs.push('-f', 'lavfi', '-t', spec.durationSec.toFixed(3), '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000');
                exactArgs.push('-vf', scaleChain, '-map', '0:v:0', '-map', '1:a:0');
              } else {
                exactArgs.push('-vf', scaleChain, '-map', '0:v:0', '-map', '0:a:0?');
                exactArgs.push('-af', 'apad', '-shortest');
              }
              // Borde recortado de un ítem servido en directo: se re-encoda en
              // su propio PTS de origen (no el epoch), para que el empalme con
              // la copia tal cual anterior no salte en hls.js. -ss como opción
              // de salida rebasa el corte a 0; el offset recoloca el primer
              // frame en el instante exacto del origen.
              let edgeCommon = encodeCommonArgs;
              if (preserve) {
                const basePts = await probeVideoStartSec(covering[0].fullPath);
                if (basePts !== null) {
                  edgeCommon = makeEncodeCommonArgs(
                    tmpOut,
                    (basePts + offsetInFirst).toFixed(3)
                  );
                }
              }
              exactArgs.push(...edgeCommon);
              await runFfmpegToFile(exactArgs, tmpOut, 15000);
              encodedFromMedia = true;
            } catch {
              if (fs.existsSync(tmpOut)) {
                try { fs.unlinkSync(tmpOut); } catch { /* ignore */ }
              }
              encodedFromMedia = false;
            }
          }
        }
    }

    if (!encodedFromMedia && spec.externalMediaUrl && isM3u8Url(spec.externalMediaUrl)) {
      const safeExternalCheck = validateSafeExternalHttpUrl(spec.externalMediaUrl);
      if (safeExternalCheck.ok) {
        const remoteHls = await parseRemoteHlsManifest(safeExternalCheck.url.toString());
        if (remoteHls && remoteHls.segments.length > 0) {
          const winStart = Math.max(0, spec.srcStartSec);
          const winEnd = winStart + Math.max(0.04, spec.durationSec);
          const covering = remoteHls.segments.filter(
            (seg) => seg.endSec > winStart + 0.02 && seg.startSec < winEnd - 0.02
          );
          if (covering.length === 1) {
            const singleSeg = covering[0];
            const offsetInFirst = Math.max(0, winStart - singleSeg.startSec);
            try {
              const segArgs = [
                '-y',
                '-hide_banner',
                '-loglevel', 'error',
                ...(offsetInFirst > 0.01 ? ['-ss', offsetInFirst.toFixed(3)] : []),
                '-t', spec.durationSec.toFixed(3),
                '-i', singleSeg.url,
                '-vf', scaleChain,
                '-map', '0:v:0',
                '-map', '0:a:0?',
                '-af', 'apad',
                '-shortest',
                ...encodeCommonArgs,
              ];
              await runFfmpegToFile(segArgs, tmpOut, 18000);
              encodedFromMedia = true;
            } catch {
              if (fs.existsSync(tmpOut)) {
                try { fs.unlinkSync(tmpOut); } catch { /* ignore */ }
              }
              encodedFromMedia = false;
            }
          }
        }
      }
    }

    if (!encodedFromMedia && mediaSource) {
      const externalValid = spec.externalMediaUrl ? validateSafeExternalHttpUrl(spec.externalMediaUrl).ok : true;
      if (externalValid) {
        try {
          const mp4HasAudio = spec.localFilePath ? await hasAudioStream(spec.localFilePath) : true;
          const args = [
            '-y',
            '-hide_banner',
            '-loglevel', 'error',
            '-ss', spec.srcStartSec.toFixed(3),
            '-t', spec.durationSec.toFixed(3),
            '-i', mediaSource,
          ];
          if (!mp4HasAudio) {
            args.push('-f', 'lavfi', '-t', spec.durationSec.toFixed(3), '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000');
            args.push('-vf', scaleChain, '-map', '0:v:0', '-map', '1:a:0');
          } else {
            args.push('-vf', scaleChain, '-map', '0:v:0', '-map', '0:a:0?');
            args.push('-af', 'apad');
            args.push('-shortest');
          }
          args.push(...encodeCommonArgs);
          await runFfmpegToFile(args, tmpOut);
          encodedFromMedia = true;
        } catch {
          if (fs.existsSync(tmpOut)) {
            try { fs.unlinkSync(tmpOut); } catch { /* ignore */ }
          }
          encodedFromMedia = false;
        }
      }
    }

    if (!encodedFromMedia) {
      // Synthesize a broadcast continuity card matching the exact technical profile
      const accentColor = /^#[0-9a-fA-F]{6}$/.test(spec.accentHex) ? spec.accentHex : '#F59E0B';
      const titleTxt = escapeDrawtext(spec.title);
      const badgeTxt = escapeDrawtext(`${spec.channelName} | ${spec.badge}`);
      const tcTxt = escapeDrawtext(
        `SEG ${spec.durationSec.toFixed(1)}s  |  ${width}x${height} ${fps}fps ${spec.rateMode}  |  IN ${spec.inSecLabel}s`
      );

      const drawVf = [
        `drawbox=x=0:y=0:w=iw:h=8:color=${accentColor}:t=fill`,
        `drawbox=x=48:y=56:w=360:h=36:color=${accentColor}@0.9:t=fill`,
        `drawtext=text='${badgeTxt}':x=60:y=66:fontsize=20:fontcolor=black`,
        `drawtext=text='${titleTxt}':x=(w-text_w)/2:y=(h-text_h)/2-14:fontsize=34:fontcolor=white`,
        `drawtext=text='${tcTxt}':x=(w-text_w)/2:y=(h-text_h)/2+38:fontsize=18:fontcolor=#94A3B8`,
        'setsar=1',
      ].join(',');

      // La tarjeta es idéntica para todos los buckets (solo cambia el PTS) y
      // drawtext cuesta ~3 s por segmento de 4 s en este equipo. Se renderiza
      // UNA vez y cada segmento se obtiene con una copia de flujo que reescribe
      // el PTS (~0,05 s). Sin esto, un día en continuidad quema medio núcleo.
      const graphicsDir = path.join(HLS_CACHE_DIR, 'graphics');
      const graphicsKey = crypto
        .createHash('sha1')
        .update(
          JSON.stringify([
            spec.title,
            spec.badge,
            spec.channelName,
            accentColor,
            width,
            height,
            fps,
            spec.durationSec.toFixed(3),
            spec.inSecLabel,
            spec.outSecLabel,
          ])
        )
        .digest('hex')
        .slice(0, 16);
      const graphicsPath = path.join(graphicsDir, `card_${graphicsKey}.ts`);

      const remuxCard = async (): Promise<boolean> => {
        if (!fs.existsSync(graphicsPath) || fs.statSync(graphicsPath).size === 0) return false;
        try {
          await runFfmpegToFile(
            [
              '-y',
              '-hide_banner',
              '-loglevel', 'error',
              '-copyts',
              '-start_at_zero',
              '-i', graphicsPath,
              '-t', spec.durationSec.toFixed(3),
              '-c', 'copy',
              '-muxdelay', '0',
              '-muxpreload', '0',
              '-mpegts_flags', '+initial_discontinuity',
              '-output_ts_offset', spec.ptsOffset.toFixed(3),
              '-f', 'mpegts',
              tmpOut,
            ],
            tmpOut,
            10000
          );
          return true;
        } catch {
          if (fs.existsSync(tmpOut)) {
            try { fs.unlinkSync(tmpOut); } catch { /* ignore */ }
          }
          return false;
        }
      };

      let cardReady = await remuxCard();
      if (!cardReady) {
        if (!fs.existsSync(graphicsDir)) fs.mkdirSync(graphicsDir, { recursive: true });
        const cardTmp = path.join(graphicsDir, `.card-${process.pid}-${Date.now()}.ts`);
        const cardArgs = [
          '-y',
          '-hide_banner',
          '-loglevel', 'error',
          '-f', 'lavfi',
          '-i', `color=c=#0F172A:s=${width}x${height}:r=${fps}:d=${spec.durationSec.toFixed(3)}`,
          '-f', 'lavfi',
          '-i', `anullsrc=channel_layout=stereo:sample_rate=48000`,
          '-t', spec.durationSec.toFixed(3),
          '-vf', drawVf,
          '-map', '0:v:0',
          '-map', '1:a:0',
          ...makeEncodeCommonArgs(cardTmp, '0'),
        ];
        try {
          await runFfmpegToFile(cardArgs, cardTmp, 30000);
          fs.renameSync(cardTmp, graphicsPath);
          cardReady = await remuxCard();
        } catch {
          if (fs.existsSync(cardTmp)) {
            try { fs.unlinkSync(cardTmp); } catch { /* ignore */ }
          }
        }
      }

      if (!cardReady) {
        // Guaranteed fallback without drawtext in case fontconfig isn't present
        const safeArgs = [
          '-y',
          '-hide_banner',
          '-loglevel', 'error',
          '-f', 'lavfi',
          '-i', `color=c=#111827:s=${width}x${height}:r=${fps}:d=${spec.durationSec.toFixed(3)}`,
          '-f', 'lavfi',
          '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000',
          '-t', spec.durationSec.toFixed(3),
          '-vf', `drawbox=x=0:y=0:w=iw:h=10:color=${accentColor}:t=fill,setsar=1`,
          '-map', '0:v:0',
          '-map', '1:a:0',
          ...encodeCommonArgs,
        ];
        await runFfmpegToFile(safeArgs, tmpOut);
      }
    }

    fs.renameSync(tmpOut, cachedTsPath);
    enforceCacheCap();
    return fs.readFileSync(cachedTsPath);
  } finally {
    releaseFfmpegSlot();
  }
}

function buildSegmentKey(spec: Omit<SegmentEncodeSpec, 'segFile'>): string {
  const hash = crypto
    .createHash('sha1')
    .update(
      JSON.stringify([
        spec.targetResolution,
        spec.targetFps,
        spec.rateMode,
        spec.durationSec,
        // En los segmentos directos (sin ffmpeg) el ptsOffset es la hora de la
        // petición del manifiesto. Si entra en el hash, cada refresco del
        // live-player.m3u8 cambia la URI de los mismos fragmentos y hls.js lo
        // rechaza con "media sequence mismatch" (cortaba cada 4 s). La clave
        // debe depender solo del contenido servido, no de cuándo se pidió.
        // Los bordes con preservePts se anclan al PTS del origen, así que
        // tampoco dependen de la hora de emisión: misma clave en cada pase.
        spec.serveDirect || spec.preservePts ? '' : Number(spec.ptsOffset.toFixed(3)),
        spec.srcStartSec,
        spec.assetSlug || '',
        spec.hlsPresegmentedBy || '',
        spec.localFilePath || '',
        spec.externalMediaUrl || '',
        spec.localHlsDir || '',
        spec.serveDirect ? 'direct' : '',
        spec.preservePts ? 'copyts-v3' : '',
        spec.localFilePath ? '' : spec.title,
        spec.localFilePath ? '' : spec.badge,
      ])
    )
    .digest('hex')
    .slice(0, 20);
  return `seg_${hash}.ts`;
}

// === Background 1-by-1 VOD Pre-segmentation Worker (Home Server Friendly) ===
export interface PresegStatusPatch {
  hlsStatus: 'queued' | 'processing' | 'ready' | 'error';
  hlsProgressPct: number;
  hlsPlaylistUrl?: string;
  hlsSegmentsCount?: number;
  hlsPresegmentedBy?: 'auto' | 'imported';
  hlsError?: string;
  masterBackupPath?: string;
}

interface PresegJob {
  asset: MediaAsset;
  targetResolution: string;
  targetFps: number;
  rateMode: 'CFR' | 'VFR';
  segmentDurationSec: number;
  onUpdate: (assetId: string, patch: PresegStatusPatch) => void;
}

const presegQueue: PresegJob[] = [];
const queuedAssetIds = new Set<string>();
let presegWorkerRunning = false;

async function runSinglePresegJob(job: PresegJob): Promise<void> {
  const { asset, targetResolution, targetFps, rateMode, segmentDurationSec, onUpdate } = job;
  const sourceFile = resolveLocalMediaFile(asset);
  const existingHls = parseVodHlsManifest(asset.slug);

  const effectiveSource = sourceFile || existingHls?.indexPath;
  if (!effectiveSource) {
    onUpdate(asset.id, {
      hlsStatus: 'error',
      hlsProgressPct: 0,
      hlsError: 'Archivo multimedia físico no disponible para pre-segmentar.',
    });
    return;
  }

  onUpdate(asset.id, {
    hlsStatus: 'processing',
    hlsProgressPct: 2,
    hlsError: undefined,
  });

  const hlsDir = getVodHlsDir(asset.slug);
  const vodFolder = path.dirname(hlsDir);
  if (!fs.existsSync(vodFolder)) fs.mkdirSync(vodFolder, { recursive: true });
  const tmpDir = path.resolve(vodFolder, `.tmp-hls-${Date.now()}`);
  fs.mkdirSync(tmpDir, { recursive: true });

  const { width, height } = parseResolution(targetResolution);
  const fps = targetFps > 0 ? targetFps : 30;
  const gop = Math.max(10, Math.round(fps)); // 1s IDR keyframes for accurate Ocultador stream-copy slicing
  const vsync = rateMode === 'CFR' ? 'cfr' : 'vfr';
  const segDur = Math.max(2, Math.min(10, Math.round(segmentDurationSec || 4)));
  const scaleChain = `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:black,fps=${fps},setsar=1`;

  const hasAudio = sourceFile ? await hasAudioStream(sourceFile) : true;
  const tmpPlaylist = path.join(tmpDir, 'index.m3u8');
  const tmpSegPattern = path.join(tmpDir, 'seg_%05d.ts');

  const args: string[] = [
    '-y',
    '-hide_banner',
    '-loglevel', 'error',
    '-progress', 'pipe:1',
    '-i', effectiveSource,
  ];

  if (!hasAudio) {
    args.push('-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000');
    args.push('-vf', scaleChain, '-map', '0:v:0', '-map', '1:a:0', '-shortest');
  } else {
    args.push('-vf', scaleChain, '-map', '0:v:0', '-map', '0:a:0?');
  }

  args.push(
    '-c:v', 'libx264',
    '-profile:v', 'main',
    '-level', '4.0',
    '-pix_fmt', 'yuv420p',
    '-preset', 'veryfast',
    '-crf', '23',
    '-vsync', vsync,
    '-g', String(gop),
    '-keyint_min', String(gop),
    '-sc_threshold', '0',
    '-force_key_frames', 'expr:gte(t,n_forced*1)',
    '-c:a', 'aac',
    '-b:a', '128k',
    '-ar', '48000',
    '-ac', '2',
    '-f', 'hls',
    '-hls_time', String(segDur),
    '-hls_playlist_type', 'vod',
    '-hls_flags', 'independent_segments',
    '-hls_segment_filename', tmpSegPattern,
    tmpPlaylist
  );

  await new Promise<void>((resolve, reject) => {
    const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    let lastPct = 2;
    const totalMs = Math.max(1000, (asset.durationSec || 30) * 1000);

    proc.stdout.on('data', (chunk: Buffer) => {
      const txt = chunk.toString('utf-8');
      const m = /out_time_us=(\d+)/.exec(txt);
      if (m) {
        const outMs = Number(m[1]) / 1000;
        const pct = Math.max(2, Math.min(98, Math.round((outMs / totalMs) * 100)));
        if (pct >= lastPct + 8) {
          lastPct = pct;
          onUpdate(asset.id, {
            hlsStatus: 'processing',
            hlsProgressPct: pct,
          });
        }
      }
    });

    proc.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 4096) stderr += chunk.toString('utf-8');
    });

    const timeout = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch { /* ignore */ }
      reject(new Error('Tiempo agotado pre-segmentando video.'));
    }, 20 * 60 * 1000);

    proc.on('error', (err) => {
      clearTimeout(timeout);
      reject(err);
    });

    proc.on('close', (code) => {
      clearTimeout(timeout);
      if (code === 0 && fs.existsSync(tmpPlaylist)) {
        resolve();
      } else {
        reject(new Error(`FFmpeg pre-segmentación salió con código ${code}: ${stderr.slice(-300)}`));
      }
    });
  });

  if (fs.existsSync(hlsDir)) {
    fs.rmSync(hlsDir, { recursive: true, force: true });
  }
  fs.renameSync(tmpDir, hlsDir);
  // Aquí sí cambia el contenido del origen: los specs anteriores apuntarían a
  // archivos que ya no existen.
  clearHlsCache({ specs: true });

  // Archive complete master file from media-uploads/ to media-masters/ backup folder
  let masterBackupPath = asset.masterBackupPath;
  if (sourceFile && sourceFile.startsWith(MEDIA_UPLOADS_DIR + path.sep) && fs.existsSync(sourceFile)) {
    try {
      if (!fs.existsSync(MEDIA_MASTERS_DIR)) {
        fs.mkdirSync(MEDIA_MASTERS_DIR, { recursive: true });
      }
      const backupFileName = path.basename(sourceFile);
      const destMaster = path.resolve(MEDIA_MASTERS_DIR, backupFileName);
      if (destMaster.startsWith(MEDIA_MASTERS_DIR + path.sep)) {
        fs.renameSync(sourceFile, destMaster);
        masterBackupPath = `/media-masters/${backupFileName}`;
      }
    } catch {
      // Non-fatal if filesystem move fails
    }
  }

  const parsed = parseVodHlsManifest(asset.slug);
  onUpdate(asset.id, {
    hlsStatus: 'ready',
    hlsProgressPct: 100,
    hlsPlaylistUrl: `/api/vod-hls/${asset.slug}/index.m3u8`,
    hlsSegmentsCount: parsed?.segments.length ?? 0,
    hlsPresegmentedBy: 'auto',
    hlsError: undefined,
    masterBackupPath,
  });
}

async function pumpPresegQueue(): Promise<void> {
  if (presegWorkerRunning) return;
  presegWorkerRunning = true;
  try {
    while (presegQueue.length > 0) {
      const nextJob = presegQueue.shift();
      if (!nextJob) continue;
      queuedAssetIds.delete(nextJob.asset.id);
      try {
        await runSinglePresegJob(nextJob);
      } catch (err) {
        const tmpPrefix = '.tmp-hls-';
        try {
          const vodFolder = path.dirname(getVodHlsDir(nextJob.asset.slug));
          if (fs.existsSync(vodFolder)) {
            for (const entry of fs.readdirSync(vodFolder)) {
              if (entry.startsWith(tmpPrefix)) {
                fs.rmSync(path.join(vodFolder, entry), { recursive: true, force: true });
              }
            }
          }
        } catch {
          // ignore cleanup
        }
        nextJob.onUpdate(nextJob.asset.id, {
          hlsStatus: 'error',
          hlsProgressPct: 0,
          hlsError: err instanceof Error ? err.message : 'Error generando segmentos HLS.',
        });
      }
    }
  } finally {
    presegWorkerRunning = false;
  }
}

export function enqueueVodPresegmentation(job: PresegJob): boolean {
  const hasSource = Boolean(resolveLocalMediaFile(job.asset) || parseVodHlsManifest(job.asset.slug));
  if (!hasSource) return false;
  if (queuedAssetIds.has(job.asset.id)) return false;

  queuedAssetIds.add(job.asset.id);
  job.onUpdate(job.asset.id, {
    hlsStatus: 'queued',
    hlsProgressPct: 0,
    hlsError: undefined,
  });
  presegQueue.push(job);
  void pumpPresegQueue();
  return true;
}

function registerSegmentSpec(rawSpec: Omit<SegmentEncodeSpec, 'segFile'>): string {
  const segFile = buildSegmentKey(rawSpec);
  const fullSpec: SegmentEncodeSpec = { ...rawSpec, segFile };
  segmentSpecMemory.set(segFile, fullSpec);
  segmentSpecTouchedAt.set(segFile, Date.now());
  try {
    ensureCacheDirs();
    const specFile = path.join(HLS_SPECS_DIR, `${segFile}.json`);
    if (!fs.existsSync(specFile)) {
      fs.writeFileSync(specFile, JSON.stringify(fullSpec), 'utf-8');
    }
  } catch {
    // non-fatal
  }
  return segFile;
}

export function getDirectSegmentPath(segFile: string): string | null {
  const cleanName = path.basename(segFile);
  if (!/^seg_[a-f0-9]{16,32}\.ts$/.test(cleanName)) return null;
  let spec = segmentSpecMemory.get(cleanName) as SegmentEncodeSpec | undefined;
  if (!spec) {
    try {
      const specFile = path.join(HLS_SPECS_DIR, `${cleanName}.json`);
      if (fs.existsSync(specFile)) {
        spec = JSON.parse(fs.readFileSync(specFile, 'utf-8')) as SegmentEncodeSpec;
      }
    } catch {
      return null;
    }
  }
  if (spec) segmentSpecTouchedAt.set(cleanName, Date.now());
  if (!spec || !spec.serveDirect || !spec.localFilePath) return null;
  try {
    return fs.existsSync(spec.localFilePath) ? spec.localFilePath : null;
  } catch {
    return null;
  }
}

export function getOrEncodeHlsSegment(segFile: string, priority = 0): Promise<Buffer> | null {
  const cleanName = path.basename(segFile);
  if (!/^seg_[a-f0-9]{16,32}\.ts$/.test(cleanName)) {
    return null;
  }

  const cachedTsPath = path.join(HLS_CACHE_DIR, cleanName);
  if (fs.existsSync(cachedTsPath) && fs.statSync(cachedTsPath).size > 0) {
    return Promise.resolve(fs.readFileSync(cachedTsPath));
  }

  let spec = segmentSpecMemory.get(cleanName);
  if (!spec) {
    const specFile = path.join(HLS_SPECS_DIR, `${cleanName}.json`);
    if (fs.existsSync(specFile)) {
      try {
        spec = JSON.parse(fs.readFileSync(specFile, 'utf-8')) as SegmentEncodeSpec;
        segmentSpecMemory.set(cleanName, spec);
        segmentSpecTouchedAt.set(cleanName, Date.now());
      } catch {
        return null;
      }
    }
  }
  if (spec) segmentSpecTouchedAt.set(cleanName, Date.now());
  if (!spec) return null;

  // Pase directo: el bucket es un segmento entero del HLS origen. Se entrega el
  // archivo tal cual (sin ffmpeg, sin caché): cero CPU y cero espera.
  if (spec.serveDirect && spec.localFilePath) {
    try {
      return Promise.resolve(fs.readFileSync(spec.localFilePath));
    } catch {
      return null;
    }
  }

  const existing = inFlightEncodes.get(cleanName);
  if (existing) return existing;

  const work = encodeSegmentBuffer(spec, priority).finally(() => {
    inFlightEncodes.delete(cleanName);
  });
  inFlightEncodes.set(cleanName, work);
  if (process.env.PUIG_DEBUG_ENC === '1' && priority === 0) {
    const startedAt = Date.now();
    work
      .then(() => console.log(`[live] total=${Date.now() - startedAt}ms ${cleanName}`))
      .catch(() => {});
  }
  return work;
}

function prewarmSegments(segFiles: string[], warmAhead = false, priority = 1): void {
  // Los últimos son los que el reproductor pedirá a continuación (el vivo
  // avanza hacia el final de la ventana). Precalentar los primeros solo
  // calentaba segmentos ya emitidos y el vivo seguía llegando en frío.
  // warmAhead: el llamador construyó la ventana con un reloj adelantado, así
  // que solo interesan los segmentos cuyo PTS todavía no llegó (el resto ya se
  // emitió y ocupa la caché sin necesidad).
  const nowSec = Date.now() / 1000;
  const targets = warmAhead
    ? segFiles.filter((f) => (segmentSpecMemory.get(f)?.ptsOffset ?? 0) > nowSec + 1)
    : segFiles.slice(-3);
  for (const segFile of targets) {
    if (segmentSpecMemory.get(segFile)?.serveDirect) continue;
    const cachedTsPath = path.join(HLS_CACHE_DIR, segFile);
    if (fs.existsSync(cachedTsPath)) continue;
    if (inFlightEncodes.has(segFile)) continue;
    const p = getOrEncodeHlsSegment(segFile, warmAhead ? priority : 0);
    if (p) p.catch(() => {});
  }
}

/** Sufijo de caché para una decisión dirigida a un player concreto. */
export function adPlayerCacheSuffix(playerUrl: string): string {
  if (!playerUrl) return '';
  const hash = crypto.createHash('sha1').update(playerUrl).digest('hex').slice(0, 12);
  return `:p:${hash}`;
}

export function triggerNonBlockingAdPrefetch(params: {
  cacheKey: string;
  availId: string;
  availName: string;
  scteEventId: string;
  durationSec: number;
  rating: string;
  category: string;
  /** Programa al aire: identidad para el targeting de tandas. */
  programId?: string;
  programName?: string;
  channelSlug: string;
  connector: ExternalAdConnectorConfig;
  /** URL propia de la ventana; si falta, se usa la del conector. */
  decisionUrl?: string;
  breakStartSecOfDay: number;
  breakEndSecOfDay: number;
  nowSecOfDay: number;
  nowMs: number;
  /** URL del player que pide la decisión; vacío = decisión de canal. */
  playerUrl?: string;
}): void {
  if (params.connector.mode !== 'external_api') return;
  const endpoint = String(params.decisionUrl || params.connector.endpointUrl || '').trim();
  if (!endpoint) return;
  const existing = externalAdCache.get(params.cacheKey);
  if (existing && existing.expiresAt > Date.now()) return;
  if (inFlightAdPrefetches.has(params.cacheKey)) return;

  const urlCheck = (() => {
    try {
      const url = new URL(endpoint);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
      return url;
    } catch {
      return null;
    }
  })();
  if (!urlCheck) return;

  inFlightAdPrefetches.add(params.cacheKey);
  const startedAt = Date.now();
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (params.connector.apiKeyHeader?.trim()) {
    headers['Authorization'] = params.connector.apiKeyHeader.trim();
  }

  const timeoutMs = Math.max(250, Math.min(5000, params.connector.timeoutMs || 1500));
  // La decisión queda congelada hasta 5 s después del CUE-IN. El fin se ancla
  // a la hora absoluta de la pausa, no a "ahora + duración": si se pide antes
  // del CUE-OUT, "ahora + 300s" cae a mitad de la pausa y volvía a decidir.
  const breakEndMs =
    params.nowMs + (params.breakEndSecOfDay - params.nowSecOfDay) * 1000;
  const expiresAt = Math.max(params.nowMs + 30_000, breakEndMs + 5000);

  fetch(urlCheck.toString(), {
    method: 'POST',
    headers,
    body: JSON.stringify({
      channelSlug: params.channelSlug,
      availId: params.availId,
      availName: params.availName,
      scteEventId: params.scteEventId,
      durationSec: params.durationSec,
      rating: params.rating,
      category: params.category,
      programId: params.programId || '',
      programName: params.programName || '',
      scheduledAt: new Date().toISOString(),
      playerUrl: params.playerUrl || '',
    }),
    signal: AbortSignal.timeout(timeoutMs),
  })
    .then(async (resp) => {
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const json = (await resp.json()) as {
        spots?: ExternalAdSpotResponse[];
        decisionId?: string;
        usedFallback?: boolean;
      };
      const validSpots: ExternalAdSpotResponse[] = [];
      let total = 0;
      for (const s of Array.isArray(json.spots) ? json.spots : []) {
        const dur = Math.max(0.04, Math.round((Number(s.durationSec) || 0) * 1000) / 1000);
        if (!(dur > 0) || total + dur > params.durationSec + 0.05) continue;
        const isVast = s.kind === 'vast';
        const safeTag = isVast && s.vastTagUrl ? validateSafeExternalHttpUrl(s.vastTagUrl) : { ok: false as const };
        const safeUrl = !isVast && s.mediaUrl ? validateSafeExternalHttpUrl(s.mediaUrl) : { ok: false as const };
        if (isVast && !safeTag.ok) continue;
        if (!isVast && !safeUrl.ok) continue;
        validSpots.push({
          spotId: String(s.spotId || `spot-${validSpots.length + 1}`),
          title: String(s.title || 'Spot Comercial Externo'),
          mediaUrl: safeUrl.ok ? safeUrl.url.toString() : '',
          durationSec: dur,
          inSec: Number(s.inSec) > 0 ? Number(s.inSec) : undefined,
          creativeUpid: s.creativeUpid ? String(s.creativeUpid) : undefined,
          campaignId: s.campaignId ? String(s.campaignId) : undefined,
          decisionId: json.decisionId ? String(json.decisionId) : s.decisionId ? String(s.decisionId) : undefined,
          role: s.role ? String(s.role) : undefined,
          kind: isVast ? 'vast' : 'hosted',
          vastTagUrl: safeTag.ok ? safeTag.url.toString() : undefined,
        });
        total += dur;
      }
      externalAdCache.set(params.cacheKey, {
        fetchedAt: Date.now(),
        expiresAt,
        spots: validSpots,
        usedFallback: validSpots.length === 0 || json.usedFallback === true,
        decisionId: json.decisionId,
        breakStartSecOfDay: params.breakStartSecOfDay,
        breakEndSecOfDay: params.breakEndSecOfDay,
        availId: params.availId,
        eventId: params.scteEventId,
      });
      console.log(
        `[adprefetch] ${new Date().toISOString()} key=${params.cacheKey} spots=${validSpots.length} recibidos=${Array.isArray(json.spots) ? json.spots.length : 0} fb=${json.usedFallback === true} ${Date.now() - startedAt}ms`
      );
    })
    .catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      console.log(
        `[adprefetch] ${new Date().toISOString()} key=${params.cacheKey} FALLÓ ${message} ${Date.now() - startedAt}ms`
      );
      externalAdCache.set(params.cacheKey, {
        fetchedAt: Date.now(),
        expiresAt: Math.min(expiresAt, Date.now() + 30_000),
        spots: [],
        usedFallback: true,
        breakStartSecOfDay: params.breakStartSecOfDay,
        breakEndSecOfDay: params.breakEndSecOfDay,
        availId: params.availId,
        eventId: params.scteEventId,
      });
    })
    .finally(() => {
      inFlightAdPrefetches.delete(params.cacheKey);
    });
}

/** Duración de segmento HLS efectiva del canal (la misma para todos los feeds). */
export function getLoopSegmentDurationSec(
  metadataConfig: Pick<MetadataConfig, 'hlsSegmentDurationSec'>
): number {
  return Math.max(2, Math.min(10, metadataConfig.hlsSegmentDurationSec || 4));
}

/**
 * Ítems canónicos del loop, compartidos por el motor legacy y el nativo:
 * ordenados por `order` y truncados hacia abajo a segmentos completos para que
 * ambos feeds emitan el mismo ciclo y el corte siga sin re-encodear.
 */
export function normalizeLoopTimelineItems(
  loop: LoopConfig,
  segDur: number
): Array<LoopConfig['items'][number]> {
  return loop.items
    .map((item, idx) => ({ item, idx }))
    .sort((a, b) => a.item.order - b.item.order || a.idx - b.idx)
    .map(({ item }) => ({
      ...item,
      durationSec: Math.floor(Math.max(1, Math.round(item.durationSec)) / segDur) * segDur,
    }))
    .filter((item) => item.durationSec >= segDur);
}

/**
 * Inicio del ciclo del loop anclado a `activatedAt` y alineado a la rejilla de
 * segmentos. Así el loop arranca por el primer ítem al activarse y los dos
 * motores (legacy y nativo) calculan la misma posición.
 */
export function getLoopAnchorSec(loop: LoopConfig, segDur: number): number {
  const activatedAt = loop.activatedAt ? Date.parse(loop.activatedAt) : NaN;
  if (!Number.isFinite(activatedAt)) return 0;
  return Math.floor(activatedAt / 1000 / segDur) * segDur;
}

export function buildLiveHlsManifest(params: {
  schedule: CompiledSchedule;
  loop: LoopConfig;
  metadataConfig: MetadataConfig;
  slateInfo: SlateInfo;
  sources: MediaAsset[];
  avails?: AdAvailTemplate[];
  adConnector?: ExternalAdConnectorConfig;
  onItemAired?: (item: PlayoutQueueItem) => void;
  onLoopItemAired?: (info: {
    itemId: string;
    assetId: string;
    title: string;
    durationSec: number;
    unavailable: boolean;
  }) => void;
  /** Construye la ventana como si fuera otra hora (precalentado por delante). */
  nowMsOverride?: number;
  /** Precalienta todos los segmentos futuros, no solo el borde. */
  warmAhead?: boolean;
  /**
   * Prioridad de los encodes de precalentado: 0 = vital (lo pide el player),
   * 1 = borde vivo, 2 = tanda entera por delante, 3 = slate de la playlist
   * limpia (proveedores). Menor número, antes se atiende.
   */
  prewarmPriority?: number;
  /**
   * Ventana más ancha que la del vivo. Se usa para encolar de golpe todos los
   * segmentos de una tanda que entra pronto (precalentado masivo).
   */
  windowSegmentsOverride?: number;
  /**
   * Sustituye los comerciales por un slate con cuenta atrás (segundos que
   * quedan de la tanda). Se usa en la playlist limpia para proveedores externos,
   * que no deben recibir los spots.
   */
  replaceAdsWithSlate?: boolean;
  /**
   * Emite las etiquetas SCTE-35 (`#EXT-X-CUE-OUT`, `#EXT-X-CUE-IN`,
   * `#EXT-X-DATERANGE`). La playlist "clean" lo desactiva; la del player lo
   * mantiene. El filtrado se hace aquí, no en el servidor por líneas de texto.
   */
  emitScte35?: boolean;
  /**
   * Slate a usar en la pausa. Permite separar el slate neutro del player del
   * slate legacy de proveedores. Si es `null`, no hay slate.
   */
  slateSlugOverride?: string | null;
}): string {
  const {
    schedule,
    loop,
    metadataConfig,
    slateInfo,
    sources,
    avails,
    adConnector,
    onItemAired,
    onLoopItemAired,
  } = params;
  const assetMap = new Map(sources.map((a) => [a.id, a]));
  const segDur = Math.max(2, Math.min(10, metadataConfig.hlsSegmentDurationSec || 4));
  const windowSegCount = params.windowSegmentsOverride
    ? Math.max(4, Math.min(400, Math.round(params.windowSegmentsOverride)))
    : Math.max(4, Math.min(18, metadataConfig.hlsWindowSegments || 10));
  const targetRes = metadataConfig.targetResolution || '1280x720';
  const targetFps = metadataConfig.targetFps || 30;
  const rateMode: 'CFR' | 'VFR' = metadataConfig.targetFrameRateMode || 'CFR';

  const nowDate = new Date(params.nowMsOverride ?? Date.now());
  const clock = getChannelClockParts(metadataConfig.channelTimezone, nowDate);
  const absEpochSec = Math.floor(nowDate.getTime() / 1000);
  const currentBucket = Math.floor(absEpochSec / segDur);
  // La ventana DEBE terminar en el bucket actual (live edge = ahora). Con
  // `currentBucket - 1` el manifiesto publicaba hasta 44 s de contenido FUTURO
  // que todavía no existía en disco: el reproductor pedía segmentos que no se
  // habían generado, ffmpeg los fabricaba uno a uno bajo demanda y en este
  // servidor de 2 núcleos no se llegaba al ritmo de 1 segmento / 4 s → corte
  // congelado esperando el .ts. Ahora todo lo publicado ya ocurrió y se puede
  // precalentar por delante del reproductor.
  const mediaSequence = Math.max(1000, currentBucket - windowSegCount);

  const safeChannelAttr = metadataConfig.channelName.replace(/"/g, '');
  const safeBaseAttr = (metadataConfig.internalBaseName || 'PUIG').replace(/"/g, '');

  const lines: string[] = [
    '#EXTM3U',
    '#EXT-X-VERSION:6',
    `#EXT-X-TARGETDURATION:${segDur}`,
    `#EXT-X-MEDIA-SEQUENCE:${mediaSequence}`,
    `#EXT-X-PROGRAM-DATE-TIME:${new Date((mediaSequence * segDur) * 1000).toISOString()}`,
    `#EXT-X-CHANNEL:NAME="${safeChannelAttr}",BASE="${safeBaseAttr}",MODE="${loop.active ? 'CONTINGENCY_LOOP' : 'LINEAR'}",TZ="${clock.timeZone}"`,
    `#EXT-X-PROFILE:RESOLUTION="${targetRes}",FPS=${targetFps},RATE_MODE="${rateMode}",SEGMENT=${segDur}S`,
  ];

  const createdSegFiles: string[] = [];

  /**
   * Cierra el manifiesto. El filtrado de SCTE-35 se hace aquí y no en el
   * servidor: el motor sabe qué etiquetas emitió y no hay que re-parsear texto.
   */
  const finish = (): string => {
    if (params.emitScte35 !== false) return lines.join('\n');
    return lines
      .filter((line) => !/^#EXT-X-(CUE-(OUT|IN)|DATERANGE)/.test(line.trim()))
      .join('\n');
  };

  if (loop.active) {
    const fallbackLoopItem = {
      id: 'loop-fallback',
      assetId: slateInfo.activeSlateId,
      title: slateInfo.title,
      durationSec: 60,
      order: 1,
    };
    // Every loop item must start and end on the HLS segment grid. If not, each
    // block is phase-shifted against the presegmented VOD (so it cannot be
    // stream-copied and needs a real-time 720p transcode) and the last partial
    // block leaves a PTS gap that stalls the player. Round each item down to
    // whole segments; the tail that does not complete a block is not aired.
    const normalized = normalizeLoopTimelineItems(
      { ...loop, items: loop.items.length > 0 ? loop.items : [fallbackLoopItem] },
      segDur
    );
    const loopItems =
      normalized.length > 0
        ? normalized
        : [{ ...fallbackLoopItem, durationSec: segDur }];
    const totalLoopDur = loopItems.reduce((sum, li) => sum + li.durationSec, 0);
    const anchorSec = getLoopAnchorSec(loop, segDur);
    lines.push(`#EXT-X-SLATE-REASON:${loop.reason || 'Contingencia Activa'}`);

    let prevLoopItemId: string | null = null;
    for (let s = 0; s < windowSegCount; s++) {
      const bucket = mediaSequence + s;
      const relSec = bucket * segDur - anchorSec;
      const offsetInLoop = ((relSec % totalLoopDur) + totalLoopDur) % totalLoopDur;
      let acc = 0;
      let picked = loopItems[0];
      let itemOffset = 0;
      for (const li of loopItems) {
        const d = Math.max(1, li.durationSec);
        if (offsetInLoop < acc + d) {
          picked = li;
          itemOffset = offsetInLoop - acc;
          break;
        }
        acc += d;
      }

      if (prevLoopItemId !== null && prevLoopItemId !== picked.id) {
        lines.push('#EXT-X-DISCONTINUITY');
      }
      prevLoopItemId = picked.id;

      const asset = assetMap.get(picked.assetId);
      const assetUnavailable = Boolean(asset && (asset.status ?? 'active') !== 'active');
      const assetRemoteUrl = assetUnavailable
        ? null
        : isRemoteHttpUrl(asset?.externalMediaUrl)
          ? asset!.externalMediaUrl!
          : isRemoteHttpUrl(asset?.mediaUrl)
            ? asset!.mediaUrl!
            : null;
      const library = assetUnavailable
        ? null
        : resolveLibraryHls(asset?.slug, assetRemoteUrl);
      const vodHls = library?.parsed ?? null;
      const librarySlug = library?.slug ?? null;
      const useLocalVod = Boolean(vodHls && assetRemoteUrl && isVodLibraryUrl(assetRemoteUrl));
      const specExternalUrl = useLocalVod ? null : assetRemoteUrl;
      const localFile = assetUnavailable || specExternalUrl
        ? null
        : (useLocalVod ? null : (resolveLocalMediaFile(asset) || vodHls?.indexPath || null));
      const loopTitle = assetUnavailable ? `NO DISPONIBLE · ${picked.title}` : picked.title;
      onLoopItemAired?.({
        itemId: picked.id,
        assetId: picked.assetId,
        title: loopTitle,
        durationSec: picked.durationSec,
        unavailable: assetUnavailable,
      });
      const segDuration = Math.max(1, Math.min(segDur, Math.max(1, picked.durationSec - itemOffset)));
      const segFile = registerSegmentSpec({
        title: loopTitle,
        badge: assetUnavailable ? 'CLIP NO DISPONIBLE' : 'CONTINGENCY LOOP',
        accentHex: slateInfo.accentHex || '#EF4444',
        channelName: metadataConfig.channelName,
        targetResolution: targetRes,
        targetFps,
        rateMode,
        durationSec: segDuration,
        ptsOffset: bucket * segDur,
        srcStartSec: itemOffset,
        localFilePath: specExternalUrl ? null : localFile,
        externalMediaUrl: specExternalUrl,
        assetSlug: specExternalUrl ? null : (librarySlug ?? asset?.slug ?? null),
        hlsPresegmentedBy: specExternalUrl ? null : (asset?.hlsPresegmentedBy ?? (vodHls ? 'auto' : null)),
        inSecLabel: itemOffset,
        outSecLabel: itemOffset + segDuration,
      });
      createdSegFiles.push(segFile);
      lines.push(`#EXTINF:${segDuration.toFixed(3)},[LOOP] ${loopTitle}`);
      lines.push(`/api/hls/segments/${segFile}`);
    }

    prewarmSegments(createdSegFiles, params.warmAhead, params.prewarmPriority ?? 1);
    return finish();
  }

  // LINEAR SCHEDULE MODE
  if (schedule.queue.length === 0) {
    for (let s = 0; s < 4; s++) {
      const bucket = mediaSequence + s;
      const segFile = registerSegmentSpec({
        title: slateInfo.title,
        badge: 'SLATE CONTINUIDAD',
        accentHex: slateInfo.accentHex || '#F59E0B',
        channelName: metadataConfig.channelName,
        targetResolution: targetRes,
        targetFps,
        rateMode,
        durationSec: segDur,
        ptsOffset: bucket * segDur,
        srcStartSec: s * segDur,
        localFilePath: resolveLocalMediaFile(assetMap.get(slateInfo.activeSlateId)),
        externalMediaUrl: null,
        inSecLabel: 0,
        outSecLabel: segDur,
      });
      createdSegFiles.push(segFile);
      lines.push(`#EXTINF:${segDur.toFixed(3)},${slateInfo.title}`);
      lines.push(`/api/hls/segments/${segFile}`);
    }
    prewarmSegments(createdSegFiles, params.warmAhead, params.prewarmPriority ?? 1);
    return finish();
  }

  // Prefetch de la decisión externa. Se pide una sola vez por pausa y queda
  // congelada hasta el CUE-IN; el player la lee de la caché con /api/onair.
  if (adConnector?.mode === 'external_api') {
    const upcomingScte = schedule.queue.find(
      (q) => q.endSecOfDay > clock.secOfDay && q.startSecOfDay <= clock.secOfDay + 90 && q.scte35?.eventId
    );
    if (upcomingScte && upcomingScte.scte35?.eventId) {
      const eventId = upcomingScte.scte35.eventId;
      const matchedAvail = avails?.find(
        (a) =>
          String(a.scte35.spliceEventId) === eventId ||
          (Boolean(upcomingScte.scte35?.upid) && a.scte35.upid === upcomingScte.scte35?.upid)
      );
      const availSec =
        upcomingScte.scte35.availSec ?? matchedAvail?.targetDurationSec ?? upcomingScte.durationSec;
      let breakStart = upcomingScte.startSecOfDay;
      let breakEnd = upcomingScte.endSecOfDay;
      if (upcomingScte.scte35.signal === 'CUE-OUT') {
        breakEnd = breakStart + availSec;
      } else if (upcomingScte.scte35.signal === 'CUE-IN') {
        breakEnd = upcomingScte.endSecOfDay;
        breakStart = breakEnd - availSec;
      }
      triggerNonBlockingAdPrefetch({
        cacheKey: adDecisionCacheKey(upcomingScte.gridSlotId, eventId, breakStart),
        availId: matchedAvail?.id ?? `avail-${eventId}`,
        availName: matchedAvail?.name ?? upcomingScte.title,
        scteEventId: eventId,
        durationSec: availSec,
        rating: upcomingScte.rating,
        category: upcomingScte.programTitle,
        programId: upcomingScte.programId,
        programName: upcomingScte.programTitle,
        channelSlug: metadataConfig.channelSlug,
        connector: adConnector,
        decisionUrl: matchedAvail?.decisionUrl,
        breakStartSecOfDay: breakStart,
        breakEndSecOfDay: breakEnd,
        nowSecOfDay: clock.secOfDay,
        nowMs: nowDate.getTime(),
      });
    }
  }

  const totalDaySec = 86400;
  let prevQueueId: string | null = null;
  let prevItemIndex = -1;
  let prevItemType: string | null = null;
  let prevInAdBlock = false;
  let openCueEventId: string | null = null;
  let prevServeDirect: boolean | null = null;
  // Posición máxima ya emitida por ítem en esta ventana: evita repetir contenido
  // cuando la alineación a la rejilla del origen quisiera retroceder.
  const srcHighWater = new Map<string, number>();
  // Ítems que forman parte de una tanda (delimitada por CUE-OUT/CUE-IN del pod).
  // El bloque NUNCA puede tragarse programa: una tanda de un solo clip no lleva
  // CUE-IN en la cola (isFirst gana a isLast) y antes el bloque se extendía
  // hasta el CUE-IN de la tanda SIGUIENTE, convirtiendo el programa de en medio
  // en slate «volvemos en instantes» durante minutos.
  const adBlockIdx = new Set<number>();
  {
    let inBlock = false;
    schedule.queue.forEach((q, qi) => {
      const isAdItem =
        q.itemType === 'ad_creative' || q.itemType === 'bumper' || q.itemType === 'slate_filler';
      if (q.scte35?.signal === 'CUE-OUT') {
        inBlock = true;
        adBlockIdx.add(qi);
        return;
      }
      if (!inBlock) return;
      if (!isAdItem) {
        inBlock = false;
        return;
      }
      adBlockIdx.add(qi);
      if (q.scte35?.signal === 'CUE-IN') inBlock = false;
    });
    if (adBlockIdx.size === 0) {
      let run: number[] = [];
      const flush = () => {
        if (run.some((k) => schedule.queue[k].itemType === 'ad_creative')) {
          run.forEach((k) => adBlockIdx.add(k));
        }
        run = [];
      };
      schedule.queue.forEach((q, qi) => {
        if (q.itemType === 'ad_creative' || q.itemType === 'bumper' || q.itemType === 'slate_filler') run.push(qi);
        else flush();
      });
      flush();
    }
  }

  // === Pase directo (opcional, PUIG_LIVE_PASSTHROUGH=1) ===
  // EXPERIMENTAL, APAGADO POR DEFECTO. Probado el 2026-12-07 en el canal real y
  // descartado por ahora: con el pase activo la imagen se congeló y el audio
  // siguió. El audio AAC del origen arranca ~53 ms antes que el vídeo, así que
  // el reproductor acaba con un hueco de PTS en la pista de vídeo dentro de un
  // mismo tramo continuo (la discontinuidad en el cambio de modo no lo cubre).
  // Para retomarlo habría que remuxear en Node para reescribir el PTS, o exigir
  // clips con audio y vídeo perfectamente alineados.
  // Cuando un ítem completo se compone de segmentos enteros del HLS origen, se
  // sirve el .ts tal cual: sin proceso ffmpeg por segmento. Se decide por ítem
  // entero para no mezclar dentro del mismo ítem segmentos con PTS del origen y
  // segmentos rebasados al bucket (eso rompería la continuidad del reproductor).
  const passThroughEnabled = process.env.PUIG_LIVE_PASSTHROUGH === '1';
  const passThroughByItem = new Map<string, Map<number, ParsedVodHlsSegment> | null>();
  const getPassThroughMap = (
    it: PlayoutQueueItem,
    gridStart: number,
    gridEnd: number,
    vod: ParsedVodHlsManifest | null
  ): Map<number, ParsedVodHlsSegment> | null => {
    if (!passThroughEnabled || !vod) return null;
    const cached = passThroughByItem.get(it.id);
    if (cached !== undefined) return cached;
    const firstBucket = Math.ceil((gridStart - 1e-6) / segDur);
    const lastBucket = Math.floor((gridEnd + 1e-6) / segDur) - 1;
    let result: Map<number, ParsedVodHlsSegment> | null = new Map();
    if (lastBucket < firstBucket || lastBucket - firstBucket > 3600) result = null;
    for (let b = firstBucket; result && b <= lastBucket; b++) {
      const bucketStart = b * segDur;
      // La cola parcial del último ítem no puede ser directa (habría que cortar):
      // se deja al camino con ffmpeg; el salto de PTS queda al final del ítem.
      if (gridEnd - bucketStart < segDur - 0.001 && b === lastBucket) continue;
      // Misma posición que usa el motor: inSec + offset dentro del ítem, alineada
      // al segmento más cercano del origen (tolerancia 2,5 s, igual que el corte).
      const rawPos = it.inSec + (bucketStart - gridStart);
      let best: ParsedVodHlsSegment | null = null;
      let bestDist = 2.5;
      for (const sg of vod.segments) {
        const d = Math.abs(sg.startSec - rawPos);
        if (d < bestDist) {
          bestDist = d;
          best = sg;
        }
      }
      if (
        !best ||
        Math.abs(best.durationSec - segDur) > 0.05 ||
        best.startSec >= it.outSec - 0.04 ||
        best.startSec + segDur > it.outSec + 0.001
      ) {
        // Un fallo en el borde es tolerable: ese bucket se queda con ffmpeg y el
        // salto de PTS queda junto a la discontinuidad del cambio de ítem. Se
        // tolera el primero y los dos últimos (cola del clip / segmento corto).
        if (b === firstBucket || b >= lastBucket - 1) continue;
        result = null;
        break;
      }
      result.set(Math.round(best.startSec * 1000) / 1000, best);
    }
    passThroughByItem.set(it.id, result);
    return result;
  };

  for (let s = 0; s < windowSegCount; s++) {
    const bucket = mediaSequence + s;
    // El contenido de cada segmento se ancla al mismo reloj absoluto que su PTS y su
    // EXT-X-PROGRAM-DATE-TIME, pero expresado en hora local del canal. Así la ventana es
    // determinista por bucket, no se desfasa por zona horaria y los segmentos remotos
    // alineados (4s/4s) se reutilizan desde caché.
    const bucketStartAbs = bucket * segDur;
    const winStartSecOfDay =
      (((clock.secOfDay + (bucketStartAbs - absEpochSec)) % totalDaySec) + totalDaySec) % totalDaySec;
    let cursorOffsetInWin = 0;
    let guard = 0;

    // Round each program boundary down to the HLS segment grid so every emitted
    // window starts at a source-segment boundary. This is what allows the encoder
    // to stream-copy videoteca HLS instead of transcoding 720p on this CPU.
    const snapToSegGrid = (sec: number): number => Math.floor(sec / segDur + 1e-6) * segDur;
    const snappedStarts = schedule.queue.map((q, qi) => {
      if (adBlockIdx.has(qi)) return q.startSecOfDay;
      const snapped = snapToSegGrid(q.startSecOfDay);
      // Nunca solapar con el ítem anterior: si el bloque previo terminó fuera de
      // rejilla (una tanda), el siguiente empieza en su hora real y no se come
      // los últimos segundos del clip anterior.
      const prevEnd = qi > 0 ? schedule.queue[qi - 1].endSecOfDay : 0;
      return Math.max(snapped, prevEnd);
    });

    while (segDur - cursorOffsetInWin >= 0.04 && guard < 8) {
      guard++;
      const targetSecOfDay =
        ((winStartSecOfDay + cursorOffsetInWin) % totalDaySec + totalDaySec) % totalDaySec;

      let item: PlayoutQueueItem | null = null;
      let itemGridStart = 0;
      let itemGridEnd = 0;
      let itemIndex = -1;
      for (let qi = 0; qi < schedule.queue.length; qi++) {
        const q = schedule.queue[qi];
        const gridStart = snappedStarts[qi];
        const gridEnd =
          qi + 1 < schedule.queue.length ? snappedStarts[qi + 1] : q.endSecOfDay;
        if (targetSecOfDay >= gridStart - 0.001 && targetSecOfDay < gridEnd - 0.001) {
          item = q;
          itemGridStart = gridStart;
          itemGridEnd = gridEnd;
          itemIndex = qi;
          break;
        }
      }

      if (item) {
        onItemAired?.(item);
      }

      const remainingInWindow = Math.max(0.04, Math.round((segDur - cursorOffsetInWin) * 1000) / 1000);
      const itemOffset = item
        ? Math.max(0, Math.round((targetSecOfDay - itemGridStart) * 1000) / 1000)
        : 0;
      // El ítem puede haberse acabado aunque su slot de rejilla siga (outSec no
      // llega a gridEnd, o ya emitimos todo su contenido): ese resto se rellena
      // con slate, no con un segmento fantasma que el reproductor esperaría en vano.
      const itemExhausted = Boolean(
        item &&
          (item.inSec + itemOffset >= item.outSec - 0.001 ||
            (srcHighWater.get(item.id) ?? 0) >= item.outSec - 0.001)
      );
      if (!item || itemExhausted) {
        if (prevQueueId !== null && prevQueueId !== '__slate_gap__') {
          if (openCueEventId) {
            lines.push('#EXT-X-CUE-IN');
            openCueEventId = null;
          }
          lines.push('#EXT-X-DISCONTINUITY');
        }
        prevQueueId = '__slate_gap__';
        const slateAsset = assetMap.get(slateInfo.activeSlateId);
        const segFile = registerSegmentSpec({
          title: slateInfo.title,
          badge: 'SLATE CONTINUIDAD',
          accentHex: slateInfo.accentHex || '#F59E0B',
          channelName: metadataConfig.channelName,
          targetResolution: targetRes,
          targetFps,
          rateMode,
          durationSec: remainingInWindow,
          ptsOffset: Math.round((bucket * segDur + cursorOffsetInWin) * 1000) / 1000,
          srcStartSec: 0,
          localFilePath: resolveLocalMediaFile(slateAsset),
          externalMediaUrl: null,
          inSecLabel: 0,
          outSecLabel: remainingInWindow,
        });
        createdSegFiles.push(segFile);
        lines.push(`#EXTINF:${remainingInWindow.toFixed(3)},${slateInfo.title}`);
        lines.push(`/api/hls/segments/${segFile}`);
        break;
      }

      const remainingInItem = Math.max(0.04, Math.round((itemGridEnd - targetSecOfDay) * 1000) / 1000);
      let segDuration = Math.round(Math.min(remainingInWindow, remainingInItem) * 1000) / 1000;

      // Cola minúscula (< 0.5 s): un .ts de 1-2 frames deja huecos en el buffer
      // MSE y atasca a los reproductores. Se descarta la cola y el siguiente ítem
      // ocupa el resto de la ventana; el reloj sigue continuo porque el cursor
      // avanza igual. Si el ítem descartado cierra la tanda, el CUE-IN se emite
      // igual como etiqueta entre segmentos.
      if (segDuration < 0.5 && remainingInWindow > 0.5 && itemIndex + 1 < schedule.queue.length) {
        if (item.scte35?.signal === 'CUE-IN') {
          lines.push('#EXT-X-CUE-IN');
          openCueEventId = null;
        }
        cursorOffsetInWin = Math.round((cursorOffsetInWin + remainingInItem) * 1000) / 1000;
        continue;
      }

      const isNewItem = prevQueueId !== null && prevQueueId !== item.id;
      // Check if there is a prefetched external ad spot overriding this item.
      // La clave incluye el inicio de la pausa: el mismo evento puede repetirse
      // en otra franja y no debe reutilizar una decisión vieja.
      let activeTitle = item.title;
      let externalUrl: string | null = item.externalMediaUrl || null;
      if (item.scte35?.eventId && !externalUrl) {
        let cueStart = item.startSecOfDay;
        for (let k = itemIndex; k >= 0; k--) {
          const sig = schedule.queue[k].scte35?.signal;
          if (sig === 'CUE-IN') break;
          if (sig === 'CUE-OUT') {
            cueStart = schedule.queue[k].startSecOfDay;
            break;
          }
        }
        // Solo una pausa con un único creativo puede sustituirse por la
        // decisión externa. En una tanda de varios spots el feed base ya lleva
        // sus spots programados; aplicar spots[0] al primer y al último ítem
        // repetía el primer anuncio y dejaba al último con otro clip (o negro
        // si la URL externa no era accesible).
        let blockStart = itemIndex;
        while (blockStart > 0 && adBlockIdx.has(blockStart - 1)) blockStart -= 1;
        let blockEnd = itemIndex;
        while (blockEnd + 1 < schedule.queue.length && adBlockIdx.has(blockEnd + 1)) blockEnd += 1;
        let adCreativeCount = 0;
        for (let k = blockStart; k <= blockEnd; k += 1) {
          if (schedule.queue[k].itemType === 'ad_creative') adCreativeCount += 1;
        }
        const cachedAd = externalAdCache.get(
          adDecisionCacheKey(item.gridSlotId, item.scte35.eventId, cueStart)
        );
        // La decisión debe ser UNA sola pieza: si el módulo devolvió una tanda
        // entera (6 spots) y el pod tiene un único clip, esa decisión es de otra
        // tanda y sustituir por spots[0] dejaría el primer spot pegado al aire
        // durante toda la ventana (lo que el operador ve como "la tanda vieja").
        if (
          cachedAd &&
          cachedAd.spots.length === 1 &&
          item.itemType === 'ad_creative' &&
          adCreativeCount === 1
        ) {
          const spot = cachedAd.spots[0];
          activeTitle = `${spot.title} [External Ad]`;
          externalUrl = spot.mediaUrl;
        }
      }

      // Entre dos ítems de la MISMA tanda (bumper → spot → slate, delimitada por
      // CUE-OUT/CUE-IN) no se marca discontinuidad: el PTS es continuo y cada
      // reset del reproductor se veía como un microcorte o un congelamiento al
      // entrar y al cambiar de spot.
      const suppressDisc =
        (item.itemType === 'ad_creative' && prevItemType === 'ad_creative') ||
        (prevInAdBlock && adBlockIdx.has(itemIndex));
      if (isNewItem) {
        // Solo se cierra la tanda al SALIR del bloque (o si el ítem nuevo ya no
        // pertenece a ella). Antes se cerraba con cualquier ítem intermedio sin
        // señal SCTE (el segundo spot), dejando la tanda marcada como terminada
        // tras el bumper.
        if (openCueEventId && !adBlockIdx.has(itemIndex)) {
          lines.push('#EXT-X-CUE-IN');
          openCueEventId = null;
        }
        if (!suppressDisc) lines.push('#EXT-X-DISCONTINUITY');
      }
      prevItemType = item.itemType;
      prevInAdBlock = adBlockIdx.has(itemIndex);

      // Variante limpia para proveedores externos: en vez de los spots se emite
      // el slate de planta configurado (o una tarjeta con cuenta atrás si no hay).
      // El bloque se delimita con los marcadores SCTE-35 del pod (CUE-OUT en el
      // primer ítem, CUE-IN en el último), no por tipos vecinos: un slate de
      // relleno largo junto a un anuncio NO es la tanda.
      let adBlockStart = -1;
      let adBlockEnd = -1;
      if (params.replaceAdsWithSlate && adBlockIdx.has(itemIndex)) {
        // Se recorre el bloque ya calculado (solo ítems de tanda contiguos), no
        // los marcadores hasta el CUE-IN siguiente: así una tanda sin CUE-IN no
        // absorbe el programa que viene después.
        adBlockStart = itemIndex;
        while (
          adBlockStart > 0 &&
          adBlockIdx.has(adBlockStart - 1) &&
          schedule.queue[adBlockStart - 1].scte35?.signal !== 'CUE-IN'
        ) {
          adBlockStart -= 1;
        }
        adBlockEnd = itemIndex;
        while (
          adBlockEnd + 1 < schedule.queue.length &&
          adBlockIdx.has(adBlockEnd + 1) &&
          schedule.queue[adBlockEnd].scte35?.signal !== 'CUE-IN'
        ) {
          adBlockEnd += 1;
        }
        // Sin CUE-OUT no hay pausa que sustituir (mismo criterio que antes).
        if (schedule.queue[adBlockStart].scte35?.signal !== 'CUE-OUT') {
          adBlockStart = -1;
          adBlockEnd = -1;
        }
      }
      const inAdBlock =
        params.replaceAdsWithSlate &&
        adBlockStart >= 0 &&
        adBlockEnd >= adBlockStart &&
        itemIndex >= adBlockStart &&
        itemIndex <= adBlockEnd;
      if (inAdBlock) {
        const slateAsset = assetMap.get(slateInfo.activeSlateId);
        const blockEndSec = schedule.queue[adBlockEnd].endSecOfDay;
        // El bloque de slate sustituye a los spots pero debe conservar los
        // marcadores SCTE-35: si no, el proveedor ve el CUE-IN del final pero
        // nunca el CUE-OUT del principio y no sabe cuándo empieza la pausa.
        if (itemIndex === adBlockStart) {
          const cueItem = schedule.queue[adBlockStart];
          const evId = cueItem.scte35?.eventId || '4101';
          if (openCueEventId !== evId) {
            const availSec = cueItem.scte35?.availSec ?? (blockEndSec - cueItem.startSecOfDay);
            lines.push(
              `#EXT-X-DATERANGE:ID="scte-${evId}",START-DATE="${new Date((bucket * segDur + cursorOffsetInWin) * 1000).toISOString()}",PLANNED-DURATION=${Math.max(0, Math.round(availSec))}.0,SCTE35-OUT=0xFC3025000000000000FFFF000000000000,UPID="${cueItem.scte35?.upid ?? ''}"`
            );
            lines.push(`#EXT-X-CUE-OUT:${Math.max(0, Math.round(availSec))}`);
            openCueEventId = evId;
          }
        }
        // Se mide contra el FIN DEL BLOQUE, no contra el ítem: el slate es un
        // flujo continuo y partir los segmentos en cada frontera de spot dejaba
        // colas de 1-2 frames (0.04 s, 0.16 s) que atascan al reproductor.
        const remainingExact = Math.max(0, blockEndSec - targetSecOfDay);
        const remainingSec = Math.ceil(remainingExact);
        const slateSegDur = Math.max(
          0.04,
          Math.round(Math.min(segDur - cursorOffsetInWin, remainingExact) * 1000) / 1000
        );
        let title = `Tanda en curso · vuelve en ${remainingSec}s`;
        let localFilePath: string | null = resolveLocalMediaFile(slateAsset);
        let localHlsDir: string | null = null;
        let slateSrcStart = 0;
        const cfgSlug =
          params.slateSlugOverride !== undefined
            ? params.slateSlugOverride
            : readPlantaConfig().tandaSlateSlug;
        const slateDir = resolvePlantaSlateDir(cfgSlug);
        const slateManifest = slateDir ? parseHlsDirManifest(slateDir) : null;
        if (slateManifest && slateManifest.segments.length > 0) {
          // El slate lleva su cuenta atrás horneada: se entra desplazado para que
          // termine en 0 justo con el CUE-IN. El avance es SIEMPRE 1:1 con el
          // reloj del bloque (nunca hacia atrás): alinearlo a la rejilla de 4 s
          // del slate repetía los primeros segundos y dejaba el final 2-4 s corto.
          // Cuesta transcodificar el slate (se precalienta con antelación), pero
          // es la única forma de que no repita y de que acabe exacto.
          const slateEnd = slateManifest.segments[slateManifest.segments.length - 1].endSec;
          const blockStartSec = schedule.queue[adBlockStart].startSecOfDay;
          const blockDurSec = Math.max(0.001, blockEndSec - blockStartSec);
          const elapsed = Math.max(0, targetSecOfDay - blockStartSec);
          // Si el slate es más largo que la pausa, se entra tarde para acabar
          // justo en su final. Si es más corto, se repite en bucle desde 0: así
          // una pausa de cualquier duración sigue emitiéndose sin transcodificar
          // un slate nuevo por cada longitud. Se evita cerrar con una cola de
          // menos de medio segundo, que atasca a los reproductores.
          const loopSlate = blockDurSec > slateEnd + 0.04;
          let wanted: number;
          if (loopSlate) {
            wanted = elapsed % slateEnd;
            if (slateEnd - wanted < 0.5) wanted = 0;
          } else {
            const lead = Math.max(0, slateEnd - blockDurSec);
            wanted = Math.min(Math.max(0, elapsed + lead), Math.max(0, slateEnd - 0.04));
          }
          title = `TANDA · ${cfgSlug}`;
          localFilePath = null;
          localHlsDir = slateDir;
          slateSrcStart = Math.round(wanted * 1000) / 1000;
        }
        const slateSegDurClamped = Math.max(
          0.04,
          Math.min(
            slateSegDur,
            slateManifest && localHlsDir
              ? Math.max(
                  0.04,
                  Math.round(
                    (slateManifest.segments[slateManifest.segments.length - 1].endSec - slateSrcStart) * 1000
                  ) / 1000
                )
              : slateSegDur
          )
        );
        const segFile = registerSegmentSpec({
          title,
          badge: 'TANDA PUBLICITARIA',
          accentHex: slateInfo.accentHex || '#F59E0B',
          channelName: metadataConfig.channelName,
          targetResolution: targetRes,
          targetFps,
          rateMode,
          durationSec: slateSegDurClamped,
          ptsOffset: Math.round((bucket * segDur + cursorOffsetInWin) * 1000) / 1000,
          srcStartSec: slateSrcStart,
          localFilePath,
          localHlsDir,
          externalMediaUrl: null,
          inSecLabel: slateSrcStart,
          outSecLabel: slateSrcStart + slateSegDurClamped,
        });
        createdSegFiles.push(segFile);
        lines.push(`#EXTINF:${slateSegDurClamped.toFixed(3)},[${item.startClock}] ${title}`);
        lines.push(`/api/hls/segments/${segFile}`);
        prevQueueId = item.id;
        // Cierra la pausa en el feed con cues. Sin esto, el bloque de slate
        // conservaba el CUE-OUT pero el CUE-IN solo aparecía al cambiar de ítem,
        // y un player que entra al final de la pausa no lo veía nunca.
        if (
          targetSecOfDay + slateSegDurClamped >= blockEndSec - 0.03 &&
          params.emitScte35 !== false
        ) {
          lines.push('#EXT-X-CUE-IN');
          openCueEventId = null;
        }
        cursorOffsetInWin = Math.round((cursorOffsetInWin + slateSegDurClamped) * 1000) / 1000;
        if (segDur - cursorOffsetInWin >= 0.04 && itemGridEnd <= winStartSecOfDay) break;
        continue;
      }

      if ((prevQueueId === null || isNewItem) && item.scte35?.signal === 'CUE-OUT') {
        const evId = item.scte35.eventId || '4101';
        const availSec = item.scte35.availSec ?? item.durationSec;
        lines.push(
          `#EXT-X-DATERANGE:ID="scte-${evId}",START-DATE="${new Date((bucket * segDur + cursorOffsetInWin) * 1000).toISOString()}",PLANNED-DURATION=${availSec}.0,SCTE35-OUT=0xFC3025000000000000FFFF000000000000,UPID="${item.scte35.upid ?? ''}"`
        );
        lines.push(`#EXT-X-CUE-OUT:${availSec}`);
        openCueEventId = evId;
      }
      prevQueueId = item.id;

      const asset = assetMap.get(item.assetId);
      const assetUnavailable = Boolean(
        item.assetArchived || (asset && (asset.status ?? 'active') !== 'active')
      );
      const assetRemoteUrl =
        !assetUnavailable && isRemoteHttpUrl(asset?.externalMediaUrl)
          ? asset!.externalMediaUrl!
          : !assetUnavailable && isRemoteHttpUrl(asset?.mediaUrl)
            ? asset!.mediaUrl!
            : null;
      if (assetUnavailable) {
        externalUrl = null;
        activeTitle = `NO DISPONIBLE · ${item.title}`;
      } else if (!externalUrl && assetRemoteUrl) {
        externalUrl = assetRemoteUrl;
      }
      // Imported videoteca assets keep their HLS link in the catalog, but the files
      // live on this same server. Read them in place so the segment can be stream-copied
      // (zero decode cost) instead of re-encoded in real time on a 2-core Celeron.
      // Also derives the folder name for clips added as a bare :9000 URL (spots).
      const library = assetUnavailable
        ? null
        : resolveLibraryHls(asset?.slug, externalUrl, assetRemoteUrl);
      const vodHls = library?.parsed ?? null;
      const librarySlug = library?.slug ?? null;
      const useLocalVod = Boolean(vodHls && externalUrl && isVodLibraryUrl(externalUrl));
      const specExternalUrl = useLocalVod ? null : externalUrl;
      const localFile =
        assetUnavailable || specExternalUrl
          ? null
          : (useLocalVod ? null : (resolveLocalMediaFile(asset) || vodHls?.indexPath || null));
      const badge = assetUnavailable
        ? 'CLIP NO DISPONIBLE'
        : item.itemType === 'ad_creative'
          ? 'AD BREAK SCTE-35'
          : item.itemType === 'bumper'
            ? 'BUMPER ID'
            : item.itemType === 'promo'
              ? 'PROMO CANAL'
              : item.itemType === 'slate_filler'
                ? 'SLATE CONTINUIDAD'
                : item.itemType === 'virtual_segment'
                  ? 'SEGMENTO VIRTUAL'
                  : 'PROGRAMA LINEAL';

      const srcStartRaw = Math.round((item.inSec + itemOffset) * 1000) / 1000;
      // Alinear el punto de lectura a la rejilla REAL del HLS de la videoteca.
      // El ítem suele empezar a mitad de un segmento de origen (p.ej. in=192.991
      // → 991 ms dentro del .ts): con ese desfase no se puede copiar el flujo y
      // hay que re-codificar 720p en cada segmento, que en este servidor cuesta
      // más que el tiempo real y congela el canal. Desplazar el corte al inicio
      // de segmento más cercano mueve el contenido <2,5 s (constante dentro del
      // ítem, imperceptible) y permite remuxear con -c copy.
      let srcStart = srcStartRaw;
      if (vodHls && !specExternalUrl && vodHls.segments.length > 0) {
        // Alinear cuando la mayor parte del origen comparte la rejilla del bucket.
        // El umbral no exige el 100 %: un spot con cola de 2,8 s o 3 s (peganga,
        // bumper) sigue calificando.
        const alignedSegs = vodHls.segments.filter(
          (sg) => Math.abs(sg.durationSec - segDur) <= 0.05
        );
        const sameGrid = alignedSegs.length / vodHls.segments.length >= 0.6;
        // Un ítem recortado por la izquierda (inSec > 0) NO puede retroceder al
        // inicio del segmento de origen: volvería a mostrar exactamente los
        // frames que el operador quitó. Solo se acepta la alineación si el corte
        // ya cae en la rejilla del origen (< 2 ms); si no, se transcode exacto.
        // PUIG_ALIGN_TRIMMED=1 relaja esto: alinea también los recortes (desfase
        // constante < segDur) para poder copiar sin re-encodear el clip.
        const trimmedStart = (item.inSec ?? 0) > 0.001 && process.env.PUIG_ALIGN_TRIMMED !== '1';
        if (sameGrid) {
          let bestStart = -1;
          let bestDist = 2.5;
          // Candidatos: TODOS los inicios, no solo los de 4 s. Si el más cercano
          // es una cola corta, se usa igual: el corte se declara con su duración
          // real y el resto del bucket lo llena el siguiente ítem. Retroceder a
          // un segmento anterior repetiría contenido (se veía un tramo dos veces).
          for (const sg of vodHls.segments) {
            const d = Math.abs(sg.startSec - srcStartRaw);
            if (d < bestDist) {
              bestDist = d;
              bestStart = sg.startSec;
            }
          }
          if (bestStart >= 0 && bestStart < item.outSec - 0.04) {
            // Nunca retroceder por debajo del punto pedido: repetir contenido es
            // peor que saltarlo y, sobre todo, hace que el EXTINF/URI de un mismo
            // bucket dependa de dónde empezó la ventana (el reproductor veía
            // cambiar el fragmento que estaba por pedir y se congelaba).
            if (trimmedStart && Math.abs(bestStart - srcStartRaw) > 0.002) {
              // Recorte exacto: no se mueve el punto de entrada.
              bestStart = -1;
            } else if (bestStart < srcStartRaw - 0.002 && process.env.PUIG_ALIGN_TRIMMED !== '1') {
              bestStart = -1;
            } else if (
              adBlockIdx.has(itemIndex) &&
              bestStart > srcStartRaw + 0.12 &&
              process.env.PUIG_ALIGN_TRIMMED !== '1'
            ) {
              // En tanda no se salta contenido: si alinear obliga a saltar hacia
              // adelante, se corta exacto (transcode de ese único bucket).
              bestStart = -1;
            } else {
              srcStart = Math.round(bestStart * 1000) / 1000;
            }
          }
        }
      }
      // Frontera horneada: el ítem arranca fuera de la rejilla del origen. El
      // primer fragmento es corto (lo que resta de ventana), así que se corta
      // exacto en `inSec` y se transcode una sola vez; a partir de ahí el cursor
      // vuelve a caer en la rejilla del origen y todo se copia. Si se dejara la
      // alineación normal, retrocedería ~1-2 s: repetía el final del ítem anterior
      // y dejaba el mismo hueco justo después.
      if (itemOffset <= 0.002 && srcStartRaw > 0.002) {
        const startsOnSourceGrid = Boolean(
          vodHls?.segments.some((sg) => Math.abs(sg.startSec - srcStartRaw) <= 0.002)
        );
        if (!startsOnSourceGrid) srcStart = srcStartRaw;
      }

      const srcOut = Math.round(Math.min(item.outSec, srcStart + segDuration) * 1000) / 1000;
      // Si el ítem se acaba antes que el bucket (cola corta de un bumper, último
      // tramo de un programa), declarar la duración real: un EXTINF de 4 s con
      // 3 s de contenido deja al reproductor esperando 1 s que nunca llega y la
      // imagen se congela. El resto del bucket lo llena el siguiente ítem.
      if (srcOut - srcStart < segDuration - 0.001) {
        segDuration = Math.max(0.04, Math.round((srcOut - srcStart) * 1000) / 1000);
      }

      // Pase directo: el bucket es exactamente un segmento entero del clip y el
      // ítem entero es pasable, así que se sirve el .ts del origen sin ffmpeg.
      const ptMap = getPassThroughMap(item, itemGridStart, itemGridEnd, specExternalUrl ? null : vodHls);
      const directSeg = ptMap?.get(Math.round(srcStart * 1000) / 1000) ?? null;
      const canGoDirect = Boolean(
        directSeg &&
        !specExternalUrl &&
        Math.abs(segDuration - segDur) < 0.001 &&
        Math.abs(srcStart - directSeg.startSec) < 0.002
      );

      if (directSeg && canGoDirect) {
        const segFile = registerSegmentSpec({
          title: activeTitle,
          badge,
          accentHex: item.itemType === 'ad_creative' ? '#F59E0B' : '#3B82F6',
          channelName: metadataConfig.channelName,
          targetResolution: targetRes,
          targetFps,
          rateMode,
          durationSec: directSeg.durationSec,
          ptsOffset: Math.round((bucket * segDur + cursorOffsetInWin) * 1000) / 1000,
          srcStartSec: directSeg.startSec,
          localFilePath: directSeg.fullPath,
          externalMediaUrl: null,
          assetSlug: librarySlug ?? asset?.slug ?? null,
          hlsPresegmentedBy: asset?.hlsPresegmentedBy ?? 'auto',
          inSecLabel: directSeg.startSec,
          outSecLabel: directSeg.endSec,
          serveDirect: true,
        });
        createdSegFiles.push(segFile);
        srcHighWater.set(item.id, Math.max(srcHighWater.get(item.id) ?? 0, directSeg.endSec));
        // El PTS del segmento es el del origen; el PDT lo ancla al reloj del canal.
        // Si venimos de un segmento rebasado dentro del mismo ítem (cola del clip),
        // hay un salto de PTS: se marca como discontinuidad para que el player
        // reinicie su línea de tiempo en vez de quedarse esperando continuidad.
        if (prevServeDirect === false && !isNewItem) lines.push('#EXT-X-DISCONTINUITY');
        prevServeDirect = true;
        lines.push(`#EXT-X-PROGRAM-DATE-TIME:${new Date(bucket * segDur * 1000).toISOString()}`);
        lines.push(
          `#EXTINF:${directSeg.durationSec.toFixed(3)},[${item.startClock}] ${activeTitle} (directo in=${directSeg.startSec}s)`
        );
        lines.push(`/api/hls/segments/${segFile}`);
        if (item.scte35?.signal === 'CUE-IN' && itemOffset + segDuration >= item.durationSec - 0.03) {
          lines.push('#EXT-X-CUE-IN');
          openCueEventId = null;
        }
        cursorOffsetInWin = Math.round((cursorOffsetInWin + segDuration) * 1000) / 1000;
        if (segDur - cursorOffsetInWin >= 0.04 && itemGridEnd <= winStartSecOfDay) {
          break;
        }
        continue;
      }

      const segFile = registerSegmentSpec({
        title: activeTitle,
        badge,
        accentHex: item.itemType === 'ad_creative' ? '#F59E0B' : '#3B82F6',
        channelName: metadataConfig.channelName,
        targetResolution: targetRes,
        targetFps,
        rateMode,
        durationSec: segDuration,
        ptsOffset: Math.round((bucket * segDur + cursorOffsetInWin) * 1000) / 1000,
        srcStartSec: srcStart,
        localFilePath: specExternalUrl ? null : localFile,
        externalMediaUrl: specExternalUrl,
        assetSlug: specExternalUrl ? null : (librarySlug ?? asset?.slug ?? null),
        hlsPresegmentedBy: specExternalUrl ? null : (asset?.hlsPresegmentedBy ?? (vodHls ? 'auto' : null)),
        inSecLabel: srcStart,
        outSecLabel: srcOut,
      });

      createdSegFiles.push(segFile);
      srcHighWater.set(item.id, Math.max(srcHighWater.get(item.id) ?? 0, srcOut));
      if (prevServeDirect === true && !isNewItem) lines.push('#EXT-X-DISCONTINUITY');
      prevServeDirect = false;
      lines.push(
        `#EXTINF:${segDuration.toFixed(3)},[${item.startClock}] ${activeTitle} (in=${srcStart}s out=${srcOut}s)`
      );
      lines.push(`/api/hls/segments/${segFile}`);

      if (item.scte35?.signal === 'CUE-IN' && itemOffset + segDuration >= item.durationSec - 0.03) {
        lines.push('#EXT-X-CUE-IN');
        openCueEventId = null;
      }

      cursorOffsetInWin = Math.round((cursorOffsetInWin + segDuration) * 1000) / 1000;
      if (segDur - cursorOffsetInWin >= 0.04 && itemGridEnd <= winStartSecOfDay) {
        break;
      }
    }
  }

  prewarmSegments(createdSegFiles, params.warmAhead, params.prewarmPriority ?? 1);
  return finish();
}

// === Línea de tiempo nativa por ítem (feed del player) ===
// No usa la rejilla global de 4 s: emite los segmentos del origen tal cual,
// incluida la cola corta del clip, y el siguiente clip empieza en su propio
// segmento con discontinuidad. Los clips nunca se recortan ni se re-encodean;
// el único relleno es el slate del contenedor/parrilla.
interface NativeSegment {
  startSec: number;
  durationSec: number;
  localFilePath: string;
  sourceStartSec: number;
  itemId: string;
  title: string;
  assetSlug: string | null;
  kind: 'program' | 'slate';
  discontinuity: boolean;
  /**
   * El fragmento coincide exactamente con un segmento del origen. Cuando el
   * corte del ítem cae dentro de un segmento, se marca `false` y el servidor
   * recorta (una sola vez, queda en caché) en vez de emitirlo entero.
   */
  exact?: boolean;
  /** Carpeta HLS del slate, para que el recorte del borde la resuelva. */
  localHlsDir?: string | null;
  /** Sin HLS local: la ventana que lo incluya debe caer al motor legacy. */
  unsupported?: boolean;
  cueOut?: { eventId: string; upid: string; availSec: number };
  cueIn?: boolean;
  cueInBefore?: boolean;
  sequence: number;
}

interface NativeTimelineCache {
  key: string;
  builtAt: number;
  segments: NativeSegment[];
}
let nativeTimelineCache: NativeTimelineCache | null = null;

function nativeClockLabel(secOfDay: number): string {
  const s = Math.max(0, Math.floor(secOfDay)) % 86400;
  return `${String(Math.floor(s / 3600)).padStart(2, '0')}:${String(
    Math.floor((s % 3600) / 60)
  ).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

function buildNativeTimeline(
  schedule: CompiledSchedule,
  metadataConfig: MetadataConfig,
  slateInfo: SlateInfo
): NativeSegment[] | null {
  const cfg = readPlantaConfig();
  // El feed del player no crea un slate de marca al aire: si no hay un slate
  // neutro asignado, usa el HLS negro ya pre-renderizado.
  const slateSlug = cfg.playerSlateSlug ?? 'slate-negro';
  const slateDir = resolvePlantaSlateDir(slateSlug);
  const slateManifest = slateDir
    ? parseHlsDirManifest(slateDir)
    : parseVodHlsManifest(slateSlug);
  if (!slateManifest || slateManifest.segments.length === 0) return null;

  const segments: NativeSegment[] = [];
  let pendingCueIn = false;

  const pushSlate = (
    startSec: number,
    endSec: number,
    cueOut?: { eventId: string; upid: string; availSec: number }
  ) => {
    if (endSec <= startSec + 0.001) return;
    let cursor = startSec;
    let index = 0;
    let first = true;
    while (cursor < endSec - 0.001 && index < 20000) {
      const source = slateManifest.segments[index % slateManifest.segments.length];
      // El último tramo se recorta al final exacto del bloque: dejar un hueco
      // movía el PDT del ítem siguiente respecto al reloj del contenedor y el
      // reproductor veía un salto de 2-4 s justo al volver del negro.
      const remain = Math.round((endSec - cursor) * 1000) / 1000;
      const dur = Math.round(Math.min(source.durationSec, remain) * 1000) / 1000;
      if (dur < 0.04) break;
      const exact = Math.abs(dur - source.durationSec) < 0.002;
      const seg: NativeSegment = {
        startSec: cursor,
        durationSec: dur,
        localFilePath: source.fullPath,
        sourceStartSec: source.startSec,
        itemId: `slate-${Math.round(startSec)}`,
        title: slateInfo.title || 'Continuidad',
        assetSlug: slateSlug,
        localHlsDir: slateDir,
        kind: 'slate',
        discontinuity: first,
        exact,
        sequence: 0,
      };
      if (first && cueOut) seg.cueOut = cueOut;
      if (cueOut && cursor + dur >= endSec - 0.001) seg.cueIn = true;
      if (pendingCueIn) {
        seg.cueInBefore = true;
        pendingCueIn = false;
      }
      segments.push(seg);
      cursor = Math.round((cursor + dur) * 1000) / 1000;
      first = false;
      index += 1;
    }
    if (cueOut && cursor < endSec - 0.001) pendingCueIn = true;
  };

  const queue = [...schedule.queue].sort((a, b) => a.startSecOfDay - b.startSecOfDay);
  let cursorSec = 0;

  for (let i = 0; i < queue.length; i++) {
    const item = queue[i];
    const start = item.startSecOfDay;

    if (item.scte35?.signal === 'CUE-OUT') {
      // La pausa termina en el último ítem de tanda CONTIGUO, no en el CUE-IN
      // siguiente: una tanda de un solo clip no lleva CUE-IN en la cola
      // (isFirst gana a isLast) y antes este bloque se tragaba el programa de
      // en medio. El feed del player lo sustituía por slate y el player index
      // se quedaba en negro hasta el CUE-IN de la tanda siguiente.
      let endIdx = i;
      for (let k = i + 1; k < queue.length && k <= i + 400; k++) {
        const next = queue[k];
        const isAdItem =
          next.itemType === 'ad_creative' ||
          next.itemType === 'bumper' ||
          next.itemType === 'slate_filler';
        if (!isAdItem) break;
        endIdx = k;
        if (next.scte35?.signal === 'CUE-IN') break;
      }
      const end = queue[endIdx].endSecOfDay;
      if (start > cursorSec + 0.001) pushSlate(cursorSec, start);
      pushSlate(start, end, {
        eventId: item.scte35.eventId || '4101',
        upid: item.scte35.upid || '',
        availSec: item.scte35.availSec ?? Math.max(1, Math.round(end - start)),
      });
      cursorSec = Math.max(cursorSec, end);
      i = endIdx;
      continue;
    }

    // Si el ítem es interior de una pausa sin CUE-OUT visible, se salta.
    if (item.scte35?.signal === 'CUE-IN') continue;

    if (start > cursorSec + 0.001) pushSlate(cursorSec, start);

    // Un relleno de slate no tiene por qué ser un clip HLS: se rellena con el
    // slate del player, no se re-encodea el programa entero por él.
    if (item.itemType === 'slate_filler') {
      pushSlate(start, item.endSecOfDay);
      cursorSec = Math.max(cursorSec, item.endSecOfDay);
      continue;
    }

    const library = resolveLibraryHls(item.slug, item.filePath);
    const parsed = library?.parsed ?? parseVodHlsManifest(item.slug);
    if (!parsed || parsed.segments.length === 0) {
      // Sin HLS local no se puede copiar directo. Se marca la ventana para que
      // el llamador use el motor legacy SOLO si este ítem cae en ella; un ítem
      // no-HLS en otra franja no invalida el resto del día.
      const placeholder: NativeSegment = {
        startSec: item.startSecOfDay,
        durationSec: Math.max(0.04, item.durationSec),
        localFilePath: '',
        sourceStartSec: item.inSec,
        itemId: item.id,
        title: item.title,
        assetSlug: item.slug,
        kind: 'program',
        discontinuity: true,
        sequence: 0,
        unsupported: true,
      };
      if (pendingCueIn) {
        placeholder.cueInBefore = true;
        pendingCueIn = false;
      }
      segments.push(placeholder);
      cursorSec = Math.max(cursorSec, item.endSecOfDay);
      continue;
    }

    let firstItemSeg = true;
    for (const source of parsed.segments) {
      if (source.endSec <= item.inSec + 0.001) continue;
      if (source.startSec >= item.outSec - 0.001) break;
      // El corte del ítem manda: si `inSec`/`outSec` caen dentro de un segmento
      // del origen, se recorta ese fragmento en vez de emitirlo entero. Emitirlo
      // entero metía hasta 4 s de contenido del ítem siguiente o solapaba dos
      // PDT consecutivos, y el reproductor veía un salto de reloj en el corte
      // (el fundido se disparaba antes de tiempo y se repetía).
      const segIn = Math.max(source.startSec, item.inSec);
      const segOut = Math.min(source.endSec, item.outSec);
      const segDur = Math.round((segOut - segIn) * 1000) / 1000;
      if (segDur < 0.04) continue;
      const segStart = item.startSecOfDay + (segIn - item.inSec);
      const seg: NativeSegment = {
        startSec: Math.round(segStart * 1000) / 1000,
        durationSec: segDur,
        localFilePath: source.fullPath,
        sourceStartSec: segIn,
        itemId: item.id,
        title: item.title,
        assetSlug: library?.slug ?? item.slug,
        kind: 'program',
        discontinuity: firstItemSeg,
        // Solo el fragmento que es exactamente el del origen se copia tal cual;
        // el borde recortado se corta al aire una vez y queda en caché.
        exact:
          Math.abs(segIn - source.startSec) < 0.002 &&
          Math.abs(segOut - source.endSec) < 0.002,
        sequence: 0,
      };
      if (pendingCueIn) {
        seg.cueInBefore = true;
        pendingCueIn = false;
      }
      segments.push(seg);
      firstItemSeg = false;
    }
    cursorSec = Math.max(cursorSec, item.endSecOfDay);
  }

  if (cursorSec < 86400) pushSlate(cursorSec, 86400);
  if (segments.length === 0) return null;

  segments.sort((a, b) => a.startSec - b.startSec);
  // Rellena el hueco inicial (madrugada sin parrilla) con slate.
  if (segments[0].startSec > 0.001) {
    const initial: NativeSegment[] = [];
    const saved = segments.splice(0, segments.length);
    let c = 0;
    let idx = 0;
    while (c < saved[0].startSec - 0.001 && idx < 20000) {
      const source = slateManifest.segments[idx % slateManifest.segments.length];
      if (saved[0].startSec - c < source.durationSec - 0.001) break;
      initial.push({
        startSec: c,
        durationSec: source.durationSec,
        localFilePath: source.fullPath,
        sourceStartSec: source.startSec,
        itemId: `slate-${Math.round(c)}`,
        title: slateInfo.title || 'Continuidad',
        assetSlug: slateSlug,
        kind: 'slate',
        discontinuity: idx === 0,
        sequence: 0,
      });
      c = Math.round((c + source.durationSec) * 1000) / 1000;
      idx += 1;
    }
    segments.push(...initial, ...saved);
  }

  for (let i = 0; i < segments.length; i++) segments[i].sequence = i;
  return segments;
}

/**
 * Manifiesto del player oficial: ventana deslizante de segmentos nativos.
 * Devuelve null si no hay HLS local/slate y el llamador debe usar el motor
 * legacy.
 */
let nativeLoopCache: { key: string; builtAt: number; cycle: NativeSegment[] } | null = null;

function buildNativeLoopCycle(
  loop: LoopConfig,
  sources: MediaAsset[],
  segDur: number
): NativeSegment[] | null {
  const items = normalizeLoopTimelineItems(loop, segDur);
  if (items.length === 0) return null;
  const cycle: NativeSegment[] = [];
  let cursor = 0;
  for (const item of items) {
    const asset = sources.find((a) => a.id === item.assetId);
    if (!asset) return null;
    const library = resolveLibraryHls(asset.slug, asset.mediaUrl, asset.externalMediaUrl);
    const parsed = library?.parsed ?? parseVodHlsManifest(asset.slug);
    if (!parsed || parsed.segments.length === 0) return null;
    let itemCursor = 0;
    let firstOfItem = true;
    for (const source of parsed.segments) {
      if (itemCursor >= item.durationSec - 0.001) break;
      // Solo segmentos completos dentro de la duración canónica del ítem:
      // así el ciclo del motor nativo dura lo mismo que el legacy y no mezcla
      // colas parciales que descuadrarían la fase entre feeds.
      if (itemCursor + source.durationSec > item.durationSec + 0.001) break;
      cycle.push({
        startSec: Math.round(cursor * 1000) / 1000,
        durationSec: source.durationSec,
        localFilePath: source.fullPath,
        sourceStartSec: source.startSec,
        itemId: item.id,
        title: item.title,
        assetSlug: library?.slug ?? asset.slug,
        kind: 'program',
        discontinuity: firstOfItem,
        sequence: 0,
      });
      cursor = Math.round((cursor + source.durationSec) * 1000) / 1000;
      itemCursor = Math.round((itemCursor + source.durationSec) * 1000) / 1000;
      firstOfItem = false;
    }
    if (firstOfItem) return null;
  }
  return cycle.length > 0 ? cycle : null;
}

export function buildNativePlayerManifest(params: {
  schedule: CompiledSchedule;
  metadataConfig: MetadataConfig;
  slateInfo: SlateInfo;
  loop: LoopConfig;
  sources: MediaAsset[];
  nowMs?: number;
  windowSegments?: number;
}): string | null {
  const nowMs = params.nowMs ?? Date.now();
  const windowSegments = Math.max(4, Math.min(30, params.windowSegments ?? 12));
  const cfg = readPlantaConfig();
  const slateSlug = cfg.playerSlateSlug ?? 'slate-negro';

  let nowSec: number;
  let window: NativeSegment[] | null = null;

  if (params.loop.active) {
    const segDur = getLoopSegmentDurationSec(params.metadataConfig);
    const loopKey = `loop|${normalizeLoopTimelineItems(params.loop, segDur)
      .map((item) => `${item.assetId}:${item.durationSec}`)
      .join('|')}|${segDur}`;
    let cycle =
      nativeLoopCache && nativeLoopCache.key === loopKey && Date.now() - nativeLoopCache.builtAt < 15000
        ? nativeLoopCache.cycle
        : null;
    if (!cycle) {
      cycle = buildNativeLoopCycle(params.loop, params.sources, segDur);
      if (!cycle) return null;
      nativeLoopCache = { key: loopKey, builtAt: Date.now(), cycle };
    }
    const total = Math.round(cycle.reduce((sum, seg) => sum + seg.durationSec, 0) * 1000) / 1000;
    if (total <= 0) return null;
    // Misma fase que el motor legacy: anclada a la activación del loop y a la
    // rejilla de segmentos (no al epoch de 1970).
    const anchorSec = getLoopAnchorSec(params.loop, segDur);
    const nowBucketSec =
      Math.floor(Math.floor(nowMs / 1000) / segDur) * segDur;
    const elapsedSinceAnchor = Math.max(0, nowBucketSec - anchorSec);
    const cycleCount = Math.floor(elapsedSinceAnchor / total);
    const pos = Math.round((elapsedSinceAnchor - cycleCount * total) * 1000) / 1000;
    let currentIdx = cycle.findIndex(
      (seg) => pos >= seg.startSec - 0.0005 && pos < seg.startSec + seg.durationSec - 0.0005
    );
    if (currentIdx < 0) currentIdx = cycle.length - 1;
    const len = cycle.length;
    const anchorSequence = Math.floor(anchorSec / segDur);
    const loopWindow: NativeSegment[] = [];
    // Si el primer fragmento de la ventana es el inicio de un ítem, la etiqueta
    // #EXT-X-DISCONTINUITY caería en el índice 0 (no se emite) y hls.js vería
    // cambiar el cc del mismo fragmento entre refrescos. Se retrocede un
    // segmento para que la frontera quede en el índice 1 y la etiqueta exista.
    let firstK = currentIdx - (windowSegments - 1);
    const firstWrapped = ((firstK % len) + len) % len;
    if (cycle[firstWrapped].discontinuity) firstK -= 1;
    for (let k = firstK; k <= currentIdx; k++) {
      const wrapped = ((k % len) + len) % len;
      const turns = Math.floor(k / len);
      const source = cycle[wrapped];
      const absStartSec =
        anchorSec + (cycleCount + turns) * total + source.startSec;
      loopWindow.push({
        ...source,
        startSec: Math.round(absStartSec * 1000) / 1000,
        sequence: anchorSequence + (cycleCount + turns) * len + wrapped,
      });
    }
    window = loopWindow;
    nowSec = nowBucketSec;
  } else {
    const key = `${params.schedule.compiledAt}|${slateSlug}|${params.metadataConfig.hlsSegmentDurationSec}|${params.schedule.queue.length}`;
    let segments: NativeSegment[] | null = null;
    if (
      nativeTimelineCache &&
      nativeTimelineCache.key === key &&
      Date.now() - nativeTimelineCache.builtAt < 15000
    ) {
      segments = nativeTimelineCache.segments;
    } else {
      segments = buildNativeTimeline(params.schedule, params.metadataConfig, params.slateInfo);
      if (segments) {
        nativeTimelineCache = { key, builtAt: Date.now(), segments };
      }
    }
    if (!segments || segments.length === 0) return null;
    const clock = getChannelClockParts(params.metadataConfig.channelTimezone, new Date(nowMs));
    nowSec = clock.secOfDay;
    let currentIdx = -1;
    for (let i = segments.length - 1; i >= 0; i--) {
      if (segments[i].startSec <= nowSec) {
        currentIdx = i;
        break;
      }
    }
    if (currentIdx < 0) currentIdx = 0;
    let firstIdx = Math.max(0, currentIdx - (windowSegments - 1));
    // Mismo motivo que en el loop: una frontera al inicio de la ventana no
    // llevaría su #EXT-X-DISCONTINUITY y cambiaría el cc del fragmento.
    if (firstIdx > 0 && segments[firstIdx].discontinuity) firstIdx -= 1;
    window = segments.slice(firstIdx, currentIdx + 1);
  }

  if (!window || window.length === 0) return null;
  if (window.some((s) => s.unsupported)) return null;

  const targetDuration = Math.max(
    4,
    Math.ceil(Math.max(...window.map((s) => s.durationSec)))
  );
  const lines: string[] = [
    '#EXTM3U',
    '#EXT-X-VERSION:6',
    `#EXT-X-TARGETDURATION:${targetDuration}`,
    `#EXT-X-MEDIA-SEQUENCE:${window[0].sequence}`,
    `#EXT-X-CHANNEL:NAME="${params.metadataConfig.channelName.replace(/"/g, '')}",MODE="NATIVE"`,
    `#EXT-X-PROFILE:RESOLUTION="${params.metadataConfig.targetResolution || '1280x720'}",FPS=${params.metadataConfig.targetFps || 30},RATE_MODE="${params.metadataConfig.targetFrameRateMode || 'CFR'}"`,
  ];

  // El PDT de un fragmento debe ser el mismo en cada refresco del manifiesto.
  // Si se calcula con nowMs, el mismo segmento cambia de instante entre
  // peticiones y el player reacciona como si la ventana se hubiera movido.
  // En loop, seg.startSec ya es tiempo epoch absoluto; en lineal es la hora
  // del canal, así que se ancla al inicio del día de ese reloj.
  const pdtDayStartMs = params.loop.active
    ? 0
    : Math.floor(nowMs / 1000) * 1000 - Math.floor(nowSec) * 1000;

  window.forEach((seg, idx) => {
    const startEpochMs = pdtDayStartMs + Math.round(seg.startSec * 1000);
    if (idx > 0 && seg.discontinuity) {
      lines.push('#EXT-X-DISCONTINUITY');
    }
    if (idx === 0 || seg.discontinuity) {
      lines.push(`#EXT-X-PROGRAM-DATE-TIME:${new Date(startEpochMs).toISOString()}`);
    }
    if (seg.cueInBefore) lines.push('#EXT-X-CUE-IN');
    if (seg.cueOut) {
      lines.push(
        `#EXT-X-DATERANGE:ID="scte-${seg.cueOut.eventId}",START-DATE="${new Date(startEpochMs).toISOString()}",PLANNED-DURATION=${Math.max(0, Math.round(seg.cueOut.availSec))}.0,SCTE35-OUT=0xFC3025000000000000FFFF000000000000,UPID="${seg.cueOut.upid}"`
      );
      lines.push(`#EXT-X-CUE-OUT:${Math.max(0, Math.round(seg.cueOut.availSec))}`);
    }

    const segFile = registerSegmentSpec({
      title: seg.title,
      badge: seg.kind === 'slate' ? 'CONTINUIDAD' : 'PROGRAMA',
      accentHex: seg.kind === 'slate' ? params.slateInfo.accentHex || '#F59E0B' : '#3B82F6',
      channelName: params.metadataConfig.channelName,
      targetResolution: params.metadataConfig.targetResolution || '1280x720',
      targetFps: params.metadataConfig.targetFps || 30,
      rateMode: params.metadataConfig.targetFrameRateMode || 'CFR',
      durationSec: seg.durationSec,
      ptsOffset: Math.round(startEpochMs) / 1000,
      srcStartSec: seg.sourceStartSec,
      localFilePath: seg.localFilePath,
      externalMediaUrl: null,
      assetSlug: seg.assetSlug,
      hlsPresegmentedBy: 'auto',
      localHlsDir: seg.localHlsDir ?? null,
      inSecLabel: seg.sourceStartSec,
      outSecLabel: seg.sourceStartSec + seg.durationSec,
      serveDirect: seg.exact !== false,
      preservePts: seg.exact === false,
    });
    lines.push(
      `#EXTINF:${seg.durationSec.toFixed(3)},[${nativeClockLabel(seg.startSec)}] ${seg.title}`
    );
    lines.push(`/api/hls/segments/${segFile}`);
    if (seg.cueIn) lines.push('#EXT-X-CUE-IN');
  });

  return lines.join('\n');
}
