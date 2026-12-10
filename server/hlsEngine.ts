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

// 400 segmentos ≈ 26 min. Una tanda de 5 min con transcode exacto son ~75
// segmentos que deben seguir en caché hasta el CUE-OUT (8 min de antelación)
// sin que el cap los borre por la actividad del vivo.
const MAX_CACHED_SEGMENTS = 520;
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
}

interface ExternalAdCacheEntry {
  fetchedAt: number;
  expiresAt: number;
  spots: ExternalAdSpotResponse[];
  usedFallback: boolean;
}

const segmentSpecMemory = new Map<string, SegmentEncodeSpec>();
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

function acquireFfmpegSlot(priority = 0): Promise<void> {
  if (activeFfmpegCount < ffmpegSlotLimit(priority)) {
    activeFfmpegCount++;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    ffmpegWaiters.push({
      prio: priority,
      seq: ffmpegWaiterSeq++,
      start: () => {
        activeFfmpegCount++;
        resolve();
      },
    });
    ffmpegWaiters.sort((a, b) => a.prio - b.prio || a.seq - b.seq);
  });
}

function releaseFfmpegSlot(): void {
  activeFfmpegCount = Math.max(0, activeFfmpegCount - 1);
  const idx = ffmpegWaiters.findIndex((w) => activeFfmpegCount < ffmpegSlotLimit(w.prio));
  if (idx < 0) return;
  const [next] = ffmpegWaiters.splice(idx, 1);
  if (next) next.start();
}

export function clearHlsCache(options: { specs?: boolean } = {}): void {
  try {
    if (fs.existsSync(HLS_CACHE_DIR)) {
      for (const name of fs.readdirSync(HLS_CACHE_DIR)) {
        if (name.endsWith('.ts')) {
          fs.unlinkSync(path.join(HLS_CACHE_DIR, name));
        }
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
    }
  } catch {
    // ignore cleanup errors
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
  await acquireFfmpegSlot(priority);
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
      '-t', spec.durationSec.toFixed(3),
      '-output_ts_offset', offset,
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
              exactArgs.push(...encodeCommonArgs);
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
        Number(spec.ptsOffset.toFixed(3)),
        spec.srcStartSec,
        spec.assetSlug || '',
        spec.hlsPresegmentedBy || '',
        spec.localFilePath || '',
        spec.externalMediaUrl || '',
        spec.localHlsDir || '',
        spec.serveDirect ? 'direct' : '',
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
      } catch {
        return null;
      }
    }
  }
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

function triggerNonBlockingAdPrefetch(params: {
  cacheKey: string;
  availId: string;
  availName: string;
  scteEventId: string;
  durationSec: number;
  rating: string;
  category: string;
  channelSlug: string;
  connector: ExternalAdConnectorConfig;
}): void {
  if (!params.connector.enabled || params.connector.mode !== 'external_api' || !params.connector.endpointUrl.trim()) {
    return;
  }
  const existing = externalAdCache.get(params.cacheKey);
  if (existing && existing.expiresAt > Date.now()) return;
  if (inFlightAdPrefetches.has(params.cacheKey)) return;

  const urlCheck = validateSafeExternalHttpUrl(params.connector.endpointUrl);
  if (!urlCheck.ok) return;

  inFlightAdPrefetches.add(params.cacheKey);
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (params.connector.apiKeyHeader?.trim()) {
    headers['Authorization'] = params.connector.apiKeyHeader.trim();
  }

  const timeoutMs = Math.max(250, Math.min(5000, params.connector.timeoutMs || 1500));

  fetch(urlCheck.url.toString(), {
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
      scheduledAt: new Date().toISOString(),
    }),
    signal: AbortSignal.timeout(timeoutMs),
  })
    .then(async (resp) => {
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const json = (await resp.json()) as { spots?: ExternalAdSpotResponse[] };
      const validSpots: ExternalAdSpotResponse[] = [];
      let total = 0;
      for (const s of Array.isArray(json.spots) ? json.spots : []) {
        const dur = Math.max(1, Math.round(Number(s.durationSec) || 0));
        if (dur <= 0 || total + dur > params.durationSec) continue;
        const safeUrl = s.mediaUrl ? validateSafeExternalHttpUrl(s.mediaUrl) : { ok: false as const };
        if (!safeUrl.ok) continue;
        validSpots.push({
          spotId: String(s.spotId || `spot-${validSpots.length + 1}`),
          title: String(s.title || 'Spot Comercial Externo'),
          mediaUrl: safeUrl.url.toString(),
          durationSec: dur,
          creativeUpid: s.creativeUpid ? String(s.creativeUpid) : undefined,
        });
        total += dur;
      }
      externalAdCache.set(params.cacheKey, {
        fetchedAt: Date.now(),
        expiresAt: Date.now() + 90_000,
        spots: validSpots,
        usedFallback: validSpots.length === 0,
      });
    })
    .catch(() => {
      externalAdCache.set(params.cacheKey, {
        fetchedAt: Date.now(),
        expiresAt: Date.now() + 30_000,
        spots: [],
        usedFallback: true,
      });
    })
    .finally(() => {
      inFlightAdPrefetches.delete(params.cacheKey);
    });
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
    const loopItems = (loop.items.length > 0 ? loop.items : [fallbackLoopItem])
      .map((item) => ({
        ...item,
        durationSec: Math.floor(Math.max(1, Math.round(item.durationSec)) / segDur) * segDur,
      }))
      .filter((item) => item.durationSec >= segDur);
    if (loopItems.length === 0) {
      loopItems.push({ ...fallbackLoopItem, durationSec: segDur });
    }
    const totalLoopDur = loopItems.reduce((sum, li) => sum + li.durationSec, 0);
    lines.push(`#EXT-X-SLATE-REASON:${loop.reason || 'Contingencia Activa'}`);

    let prevLoopItemId: string | null = null;
    for (let s = 0; s < windowSegCount; s++) {
      const bucket = mediaSequence + s;
      const offsetInLoop = (bucket * segDur) % totalLoopDur;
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
    return lines.join('\n');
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
    return lines.join('\n');
  }

  // Trigger non-blocking prefetch if an external ad server is configured and an avail item is playing/upcoming
  if (adConnector?.enabled && adConnector.mode === 'external_api' && adConnector.endpointUrl.trim()) {
    const upcomingScte = schedule.queue.find(
      (q) => q.endSecOfDay > clock.secOfDay && q.startSecOfDay <= clock.secOfDay + 90 && q.scte35?.eventId
    );
    if (upcomingScte && upcomingScte.scte35?.eventId) {
      const matchedAvail = avails?.find((a) => String(a.scte35.spliceEventId) === upcomingScte.scte35?.eventId);
      triggerNonBlockingAdPrefetch({
        cacheKey: `${upcomingScte.gridSlotId}:${upcomingScte.scte35.eventId}`,
        availId: matchedAvail?.id ?? `avail-${upcomingScte.scte35.eventId}`,
        availName: matchedAvail?.name ?? upcomingScte.title,
        scteEventId: upcomingScte.scte35.eventId,
        durationSec: upcomingScte.scte35.availSec ?? upcomingScte.durationSec,
        rating: upcomingScte.rating,
        category: upcomingScte.programTitle,
        channelSlug: metadataConfig.channelSlug,
        connector: adConnector,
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
  const adBlockIdx = new Set<number>();
  {
    let inBlock = false;
    schedule.queue.forEach((q, qi) => {
      if (q.scte35?.signal === 'CUE-OUT') inBlock = true;
      if (inBlock) adBlockIdx.add(qi);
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
      result.set(Math.round((bucketStart - gridStart) / segDur), best);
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

      // Check if there is a prefetched external ad spot overriding this item
      let activeTitle = item.title;
      let externalUrl: string | null = item.externalMediaUrl || null;
      if (item.scte35?.eventId && !externalUrl) {
        const cachedAd = externalAdCache.get(`${item.gridSlotId}:${item.scte35.eventId}`);
        if (cachedAd && cachedAd.spots.length > 0 && item.itemType === 'ad_creative') {
          const spot = cachedAd.spots[0];
          activeTitle = `${spot.title} [External Ad]`;
          externalUrl = spot.mediaUrl;
        }
      }

      const isNewItem = prevQueueId !== null && prevQueueId !== item.id;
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
      if (params.replaceAdsWithSlate && itemIndex >= 0) {
        // Hacia atrás: el CUE-OUT del pod actual; si topamos un CUE-IN antes, el
        // pod anterior ya terminó y este ítem no es de tanda.
        for (let k = itemIndex; k >= 0 && k >= itemIndex - 200; k--) {
          const sig = schedule.queue[k].scte35?.signal;
          if (sig === 'CUE-IN') break;
          if (sig === 'CUE-OUT') {
            adBlockStart = k;
            break;
          }
        }
        if (adBlockStart >= 0) {
          for (let k = itemIndex; k < schedule.queue.length && k <= itemIndex + 200; k++) {
            const sig = schedule.queue[k].scte35?.signal;
            if (sig === 'CUE-OUT' && k !== adBlockStart) break; // empieza otro pod
            if (sig === 'CUE-IN') {
              adBlockEnd = k;
              break;
            }
          }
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
        const remainingSec = Math.max(0, Math.round(blockEndSec - targetSecOfDay));
        const slateSegDur = Math.max(
          0.04,
          Math.round(Math.min(segDur - cursorOffsetInWin, itemGridEnd - targetSecOfDay) * 1000) / 1000
        );
        let title = `Tanda en curso · vuelve en ${remainingSec}s`;
        let localFilePath: string | null = resolveLocalMediaFile(slateAsset);
        let localHlsDir: string | null = null;
        let slateSrcStart = 0;
        const cfgSlug = readPlantaConfig().tandaSlateSlug;
        const slateDir = resolvePlantaSlateDir(cfgSlug);
        const slateManifest = slateDir ? parseHlsDirManifest(slateDir) : null;
        if (slateManifest && slateManifest.segments.length > 0) {
          // El slate tiene su cuenta atrás horneada: se entra desplazado para que
          // termine en 0 justo con la tanda (si el slate es más largo que la pausa).
          const slateEnd = slateManifest.segments[slateManifest.segments.length - 1].endSec;
          const wanted = Math.max(0, slateEnd - remainingSec);
          let chosen = slateManifest.segments[0];
          for (const sg of slateManifest.segments) {
            if (sg.startSec <= wanted + 1e-6) chosen = sg;
          }
          if (chosen.startSec + slateSegDur > slateEnd + 0.001) {
            chosen = slateManifest.segments[slateManifest.segments.length - 1];
          }
          title = `TANDA · ${cfgSlug}`;
          localFilePath = null;
          localHlsDir = slateDir;
          slateSrcStart = chosen.startSec;
        }
        const segFile = registerSegmentSpec({
          title,
          badge: 'TANDA PUBLICITARIA',
          accentHex: slateInfo.accentHex || '#F59E0B',
          channelName: metadataConfig.channelName,
          targetResolution: targetRes,
          targetFps,
          rateMode,
          durationSec: slateSegDur,
          ptsOffset: Math.round((bucket * segDur + cursorOffsetInWin) * 1000) / 1000,
          srcStartSec: slateSrcStart,
          localFilePath,
          localHlsDir,
          externalMediaUrl: null,
          inSecLabel: slateSrcStart,
          outSecLabel: slateSrcStart + slateSegDur,
        });
        createdSegFiles.push(segFile);
        lines.push(`#EXTINF:${slateSegDur.toFixed(3)},[${item.startClock}] ${title}`);
        lines.push(`/api/hls/segments/${segFile}`);
        prevQueueId = item.id;
        cursorOffsetInWin = Math.round((cursorOffsetInWin + slateSegDur) * 1000) / 1000;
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
        const trimmedStart = (item.inSec ?? 0) > 0.001;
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
            // Nunca retroceder por debajo de lo ya emitido de este ítem.
            if (trimmedStart && Math.abs(bestStart - srcStartRaw) > 0.002) {
              // Recorte exacto: no se mueve el punto de entrada.
              bestStart = -1;
            } else if (bestStart < (srcHighWater.get(item.id) ?? 0) - 0.001) {
              bestStart = -1;
            } else if (adBlockIdx.has(itemIndex) && bestStart > srcStartRaw + 0.12) {
              // En tanda no se salta contenido: si alinear obliga a saltar hacia
              // adelante, se corta exacto (transcode de ese único bucket).
              bestStart = -1;
            } else {
              srcStart = Math.round(bestStart * 1000) / 1000;
            }
          }
        }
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
      const directSeg = ptMap?.get(Math.round(itemOffset / segDur)) ?? null;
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
  return lines.join('\n');
}
