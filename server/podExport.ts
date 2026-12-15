import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type {
  AdAvailSlotItem,
  AdAvailTemplate,
  AdPod,
  AdPodItem,
  LabWorkspaceState,
  MediaAsset,
  MetadataConfig,
} from '../src/types/playout';
import {
  parseHlsDirManifest,
  parseVodHlsManifest,
  resolveLocalMediaFile,
  type ParsedVodHlsSegment,
} from './hlsEngine';
import { resolvePlantaSlateDir } from './plantaSlates';
import { LAB_DIR, getWorkspaceState } from './playoutStore';

/**
 * Enlace `.m3u8` de una tanda completa, para usarla fuera de PUIG como si
 * fuera un solo clip.
 *
 * Al aire la tanda no existe como archivo: el player pide el manifiesto de cada
 * creativo y lo recorta en `inSec`/`durationSec`. Aquí se arma un único
 * manifiesto VOD con una línea de tiempo contigua:
 *
 *   - los tramos que coinciden con un segmento entero de la videoteca se
 *     remultan (copia de flujo, sin recodificar) y su PTS se coloca en la
 *     posición exacta que ocupa dentro de la tanda;
 *   - solo se recodifican los bordes que caen a mitad de segmento, que son
 *     como mucho dos por tanda (el primer recorte y el sobrante del final).
 *
 * Al quedar una sola línea de tiempo, cualquier reproductor (navegador, VLC,
 * ffmpeg) puede buscar dentro del enlace como en un clip normal.
 *
 * Es de solo lectura: no guarda estado, no recompila la parrilla y no toca el
 * camino de emisión. Los fragmentos se renderizan bajo demanda y se cachean.
 *
 * Los fundidos a negro NO forman parte de la tanda: al aire se aplican a los
 * clips vecinos del programa. Por eso el enlace sale sin fundido.
 */

const POD_EXPORT_DIR = path.join(LAB_DIR, 'ad', 'pod-export');
const POD_FRAG_DIR = path.join(POD_EXPORT_DIR, 'fragments');
const POD_SPECS_DIR = path.join(POD_EXPORT_DIR, 'specs');
const MAX_POD_FRAGMENTS = 400;

export interface PodExportFragment {
  /** Nombre del fragmento cacheado (`<hash>.ts`). */
  file: string;
  durationSec: number;
  /** Posición del fragmento dentro de la tanda exportada. */
  offsetSec: number;
  title: string;
  /** true = copia de flujo del segmento de la videoteca (sin recodificar). */
  copied: boolean;
}

export interface PodExportItem {
  itemId: string;
  title: string;
  inSec: number;
  requestedSec: number;
  deliveredSec: number;
  fragments: PodExportFragment[];
}

export interface PodExportResult {
  podId: string;
  name: string;
  targetSec: number;
  contentSec: number;
  /** Hueco sin cubrir si los creativos suman menos que el objetivo. */
  missingSec: number;
  /** El último spot se recortó para no pasarse del objetivo. */
  trimmedLastItem: boolean;
  items: PodExportItem[];
  m3u8: string;
}

export interface PodExportOptions {
  /** Objetivo en segundos; si falta se usa el de la tanda. */
  durationSec?: number;
}

const round3 = (value: number): number => Math.round(value * 1000) / 1000;

// === Procesos externos =====================================================

function runProcess(
  command: string,
  args: string[],
  timeoutMs: number
): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(command, args, { windowsHide: true });
    } catch (err) {
      reject(err);
      return;
    }
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }, timeoutMs);
    child.stdout?.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, code: code ?? 0 });
    });
  });
}

// === Fragmentos cacheados ==================================================

interface PodFragmentSpec {
  hash: string;
  sourcePath: string;
  /** Recorte dentro del segmento de origen, en segundos. */
  srcOffsetSec: number;
  durationSec: number;
  /** Posición absoluta dentro de la tanda exportada. */
  globalStartSec: number;
  copied: boolean;
  targetResolution: string;
  targetFps: number;
  rateMode: 'CFR' | 'VFR';
}

const inFlight = new Map<string, Promise<string | null>>();

function ensureDirs(): void {
  for (const dir of [POD_FRAG_DIR, POD_SPECS_DIR]) {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  }
}

function specHash(spec: Omit<PodFragmentSpec, 'hash'>): string {
  return crypto
    .createHash('sha1')
    .update(
      JSON.stringify([
        // Cambiar la versión invalida los fragmentos cacheados por una versión
        // anterior del generador (p. ej. al corregir el corte de los bordes).
        'pod-export-v2',
        spec.sourcePath,
        spec.srcOffsetSec.toFixed(3),
        spec.durationSec.toFixed(3),
        spec.globalStartSec.toFixed(3),
        spec.copied ? 'copy' : 'reencode',
        spec.targetResolution,
        spec.targetFps,
        spec.rateMode,
      ])
    )
    .digest('hex')
    .slice(0, 20);
}

function readSpec(hash: string): PodFragmentSpec | null {
  if (!/^[a-f0-9]{16,32}$/.test(hash)) return null;
  try {
    const raw = fs.readFileSync(path.join(POD_SPECS_DIR, `${hash}.json`), 'utf-8');
    const parsed = JSON.parse(raw) as PodFragmentSpec;
    if (!parsed || parsed.hash !== hash || !parsed.sourcePath) return null;
    if (!fs.existsSync(parsed.sourcePath)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function pruneFragments(): void {
  try {
    const entries = fs.readdirSync(POD_FRAG_DIR).filter((name) => name.endsWith('.ts'));
    if (entries.length <= MAX_POD_FRAGMENTS) return;
    const stats = entries
      .map((name) => {
        const full = path.join(POD_FRAG_DIR, name);
        try {
          return { full, mtime: fs.statSync(full).mtimeMs };
        } catch {
          return null;
        }
      })
      .filter((entry): entry is { full: string; mtime: number } => entry !== null)
      .sort((a, b) => a.mtime - b.mtime);
    const removeCount = stats.length - MAX_POD_FRAGMENTS + 50;
    for (const entry of stats.slice(0, Math.max(0, removeCount))) {
      try {
        fs.unlinkSync(entry.full);
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
}

/**
 * Coloca los timestamps del fragmento en su posición dentro de la tanda.
 *
 * `-start_at_zero` rebasa el primer PTS del archivo de entrada a 0 y el offset
 * lo deja exactamente en el segundo que le toca, sin importar el PTS que traía
 * la videoteca (cada clip empieza en un valor distinto).
 */
function rebaseArgs(
  inputPath: string,
  globalStartSec: number,
  outPath: string,
  limitSec?: number
): string[] {
  return [
    '-y',
    '-hide_banner',
    '-loglevel',
    'error',
    '-copyts',
    '-start_at_zero',
    '-i',
    inputPath,
    ...(limitSec && limitSec > 0 ? ['-t', limitSec.toFixed(3)] : []),
    '-c',
    'copy',
    '-muxdelay',
    '0',
    '-muxpreload',
    '0',
    '-mpegts_flags',
    '+initial_discontinuity',
    '-output_ts_offset',
    globalStartSec.toFixed(3),
    '-f',
    'mpegts',
    outPath,
  ];
}

async function renderFragment(spec: PodFragmentSpec): Promise<string | null> {
  ensureDirs();
  const outPath = path.join(POD_FRAG_DIR, `${spec.hash}.ts`);
  if (fs.existsSync(outPath) && fs.statSync(outPath).size > 0) return outPath;

  const { width, height } = (() => {
    const match = /^(\d+)x(\d+)$/.exec(spec.targetResolution || '');
    const w = Number(match?.[1]) || 1280;
    const h = Number(match?.[2]) || 720;
    return { width: w % 2 === 0 ? w : w + 1, height: h % 2 === 0 ? h : h + 1 };
  })();
  const fps = spec.targetFps > 0 ? spec.targetFps : 30;
  const gop = Math.max(2, Math.round(fps * Math.min(4, Math.max(0.5, spec.durationSec))));
  const tmpOut = path.join(
    POD_FRAG_DIR,
    `.tmp-${process.pid}-${Date.now()}-${spec.hash}.ts`
  );
  const rawOut = path.join(POD_FRAG_DIR, `.raw-${process.pid}-${Date.now()}-${spec.hash}.ts`);

  try {
    if (spec.copied) {
      // Copia de flujo: el segmento ya empieza en keyframe. Se corta al tiempo
      // declarado en el manifiesto: el archivo de la videoteca suele traer un
      // cuadro extra al final (repetido) que, sin este corte, choca con el
      // primer cuadro del fragmento siguiente.
      const copy = await runProcess(
        'ffmpeg',
        rebaseArgs(spec.sourcePath, spec.globalStartSec, tmpOut, spec.durationSec),
        20000
      );
      if (copy.code !== 0) throw new Error(copy.stderr.trim() || 'copia del segmento falló.');
    } else {
      // Borde recortado: re-encode exacto de 1-4 s, mismo perfil que el canal.
      const scaleChain = `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:black,fps=${fps},setsar=1`;
      const encode = await runProcess(
        'ffmpeg',
        [
          '-y',
          '-hide_banner',
          '-loglevel',
          'error',
          '-i',
          spec.sourcePath,
          ...(spec.srcOffsetSec > 0.001 ? ['-ss', spec.srcOffsetSec.toFixed(3)] : []),
          '-t',
          spec.durationSec.toFixed(3),
          '-vf',
          scaleChain,
          '-map',
          '0:v:0',
          '-map',
          '0:a:0?',
          '-c:v',
          'libx264',
          '-profile:v',
          'main',
          '-level',
          '4.0',
          '-pix_fmt',
          'yuv420p',
          '-preset',
          'ultrafast',
          '-tune',
          'zerolatency',
          '-vsync',
          spec.rateMode === 'CFR' ? 'cfr' : 'vfr',
          '-g',
          String(gop),
          '-keyint_min',
          String(gop),
          '-sc_threshold',
          '0',
          '-c:a',
          'aac',
          '-b:a',
          '128k',
          '-ar',
          '48000',
          '-ac',
          '2',
          '-af',
          'apad',
          '-shortest',
          '-muxdelay',
          '0',
          '-muxpreload',
          '0',
          '-mpegts_flags',
          '+initial_discontinuity',
          '-f',
          'mpegts',
          rawOut,
        ],
        30000
      );
      if (encode.code !== 0) throw new Error(encode.stderr.trim() || 'recorte del borde falló.');
      const rebase = await runProcess('ffmpeg', rebaseArgs(rawOut, spec.globalStartSec, tmpOut), 20000);
      if (rebase.code !== 0) throw new Error(rebase.stderr.trim() || 'rebase del borde falló.');
    }

    if (!fs.existsSync(tmpOut) || fs.statSync(tmpOut).size === 0) {
      throw new Error('ffmpeg no generó el fragmento.');
    }
    fs.renameSync(tmpOut, outPath);
    pruneFragments();
    return outPath;
  } catch (err) {
    console.warn(`[pod-export] fragmento ${spec.hash} falló: ${(err as Error).message}`);
    return null;
  } finally {
    for (const leftover of [tmpOut, rawOut]) {
      try {
        if (fs.existsSync(leftover)) fs.unlinkSync(leftover);
      } catch {
        // ignore
      }
    }
  }
}

/** Ruta del fragmento ya renderizado (lo crea si hace falta). */
export async function ensurePodFragment(hash: string): Promise<string | null> {
  if (!/^[a-f0-9]{16,32}$/.test(hash)) return null;
  ensureDirs();
  const outPath = path.join(POD_FRAG_DIR, `${hash}.ts`);
  if (fs.existsSync(outPath) && fs.statSync(outPath).size > 0) return outPath;
  const running = inFlight.get(hash);
  if (running) return running;
  const spec = readSpec(hash);
  if (!spec) return null;
  const work = renderFragment(spec).finally(() => {
    inFlight.delete(hash);
  });
  inFlight.set(hash, work);
  return work;
}

// === Resolución de la tanda ================================================

interface ItemSource {
  title: string;
  sourcePath: string | null;
  segments: ParsedVodHlsSegment[] | null;
}

/** Posibles nombres de carpeta del clip: el slug puede diferir en mayúsculas. */
function sourceSlugCandidates(asset: MediaAsset | null): string[] {
  const out = new Set<string>();
  const pushFromUrl = (raw?: string) => {
    const value = String(raw || '').trim();
    if (!value) return;
    try {
      if (/^https?:\/\//i.test(value)) {
        const first = new URL(value).pathname.split('/').filter(Boolean)[0];
        if (first) out.add(decodeURIComponent(first));
      } else if (value.startsWith('/api/vod-hls/')) {
        const first = value
          .slice('/api/vod-hls/'.length)
          .split('?')[0]
          .split('/')
          .filter(Boolean)[0];
        if (first) out.add(decodeURIComponent(first));
      }
    } catch {
      // URL inválida: se ignora
    }
  };
  const slug = String(asset?.slug || '').trim();
  if (slug) out.add(slug);
  pushFromUrl(asset?.hlsPlaylistUrl);
  pushFromUrl(asset?.mediaUrl);
  pushFromUrl(asset?.filePath);
  return Array.from(out).filter(Boolean);
}

function resolveItemSource(state: LabWorkspaceState, item: AdPodItem | AdAvailSlotItem): ItemSource {
  const asset: MediaAsset | null =
    state.sources.find((entry) => entry.id === item.assetId) ??
    (item.creativeId
      ? state.sources.find(
          (entry) =>
            entry.id ===
            (state.ad.creatives.find((creative) => creative.id === item.creativeId)?.assetId ?? '')
        ) ?? null
      : null);
  const title = String(asset?.title || item.title || '').trim() || item.title;

  for (const slug of sourceSlugCandidates(asset)) {
    const parsed = parseVodHlsManifest(slug);
    if (parsed?.segments?.length) {
      return { title, sourcePath: null, segments: parsed.segments };
    }
  }

  const playlist = String(asset?.hlsPlaylistUrl || '').trim();
  const plantaMatch = playlist.match(/\/planta\/cont\/([^/?#]+)\//i);
  if (plantaMatch) {
    const dir = resolvePlantaSlateDir(decodeURIComponent(plantaMatch[1]));
    const parsed = dir ? parseHlsDirManifest(dir) : null;
    if (parsed?.segments?.length) {
      return { title, sourcePath: null, segments: parsed.segments };
    }
  }

  return { title, sourcePath: asset ? resolveLocalMediaFile(asset) : null, segments: null };
}

interface PlannedItem {
  item: AdPodItem | AdAvailSlotItem;
  source: ItemSource;
  inSec: number;
  durationSec: number;
}

/**
 * Orden del editor recortado al objetivo del operador. Es la misma regla del
 * adserver en modo `ordered`: el último creativo que no cabe se corta al
 * sobrante exacto, y si el objetivo sube entra completo.
 */
function planItems(
  avail: AdAvailTemplate | AdPod,
  state: LabWorkspaceState,
  targetSec: number
): { planned: PlannedItem[]; trimmedLastItem: boolean } {
  const playable = (avail.items ?? []).filter(
    (item) => item.autoFiller !== true && Number(item.durationSec) >= 0.04
  );
  const planned: PlannedItem[] = [];
  let remaining = targetSec > 0 ? targetSec : Number.POSITIVE_INFINITY;
  let trimmedLastItem = false;
  for (const item of playable) {
    if (remaining < 0.04) break;
    const declared = round3(Number(item.durationSec) || 0);
    const useSec = declared <= remaining + 0.01 ? declared : round3(remaining);
    if (useSec < 0.04) break;
    if (useSec < declared - 0.001) {
      trimmedLastItem = true;
      planned.push({
        item,
        source: resolveItemSource(state, item),
        inSec: Math.max(0, round3(Number(item.inSec) || 0)),
        durationSec: useSec,
      });
      break;
    }
    planned.push({
      item,
      source: resolveItemSource(state, item),
      inSec: Math.max(0, round3(Number(item.inSec) || 0)),
      durationSec: useSec,
    });
    remaining = round3(remaining - useSec);
  }
  return { planned, trimmedLastItem };
}

// === Construcción del manifiesto ===========================================

function writeSpec(input: {
  sourcePath: string;
  srcOffsetSec: number;
  durationSec: number;
  globalStartSec: number;
  copied: boolean;
  metadata: MetadataConfig;
}): string {
  ensureDirs();
  const base: Omit<PodFragmentSpec, 'hash'> = {
    sourcePath: input.sourcePath,
    srcOffsetSec: round3(input.srcOffsetSec),
    durationSec: Math.max(0.04, round3(input.durationSec)),
    globalStartSec: round3(input.globalStartSec),
    copied: input.copied,
    targetResolution: input.metadata.targetResolution || '1280x720',
    targetFps: input.metadata.targetFps || 30,
    rateMode: input.metadata.targetFrameRateMode === 'VFR' ? 'VFR' : 'CFR',
  };
  const hash = specHash(base);
  const specPath = path.join(POD_SPECS_DIR, `${hash}.json`);
  if (!fs.existsSync(specPath)) {
    fs.writeFileSync(specPath, JSON.stringify({ hash, ...base }), 'utf-8');
  }
  return hash;
}

/**
 * Fragmentos de un tramo [inSec, inSec+dur) del creativo, sin pasarse de
 * `maxContentSec` (objetivo de la tanda).
 */
async function fragmentsForItem(
  metadata: MetadataConfig,
  planned: PlannedItem,
  globalOffsetSec: number,
  maxContentSec: number
): Promise<{ fragments: PodExportFragment[]; deliveredSec: number }> {
  const { source, inSec } = planned;
  const segments = source.segments;
  const fragments: PodExportFragment[] = [];
  let deliveredSec = 0;

  const room = () =>
    maxContentSec > 0 ? round3(maxContentSec - deliveredSec) : Number.POSITIVE_INFINITY;
  const pushFragment = (file: string, durationSec: number, offsetSec: number, copied: boolean) => {
    fragments.push({
      file,
      durationSec: round3(durationSec),
      offsetSec: round3(offsetSec),
      title: source.title,
      copied,
    });
    deliveredSec = round3(deliveredSec + durationSec);
  };

  if (!segments || segments.length === 0) {
    if (!source.sourcePath) return { fragments: [], deliveredSec: 0 };
    const useSec = Math.min(planned.durationSec, room());
    if (useSec < 0.04) return { fragments: [], deliveredSec: 0 };
    // Sin rejilla HLS: se re-encoda el tramo completo desde el archivo maestro.
    const hash = writeSpec({
      sourcePath: source.sourcePath,
      srcOffsetSec: inSec,
      durationSec: useSec,
      globalStartSec: globalOffsetSec,
      copied: false,
      metadata,
    });
    pushFragment(`${hash}.ts`, useSec, 0, false);
    return { fragments, deliveredSec };
  }

  const winEnd = inSec + planned.durationSec;
  for (const seg of segments) {
    const segStart = seg.startSec;
    const segEnd = seg.endSec;
    const declared = round3(seg.durationSec);
    if (segEnd <= inSec + 0.02 || segStart >= winEnd - 0.02) continue;

    const wantedStart = Math.max(inSec, segStart);
    const wantedEnd = Math.min(winEnd, segEnd);
    const wantedDur = round3(wantedEnd - wantedStart);
    if (wantedDur < 0.04) continue;
    if (room() < 0.04) break;

    const fragStartOffset = round3(wantedStart - segStart);
    const fragDur = round3(Math.min(wantedDur, room()));
    // Se sirve tal cual cuando el tramo pedido es el segmento entero tal como
    // lo declara el manifiesto del clip. Es el caso normal: los cortes de tanda
    // caen siempre en frontera de spot.
    const coversWhole = fragStartOffset < 0.02 && fragDur >= declared - 0.02;

    const hash = writeSpec({
      sourcePath: seg.fullPath,
      srcOffsetSec: coversWhole ? 0 : fragStartOffset,
      durationSec: coversWhole ? declared : fragDur,
      globalStartSec: round3(globalOffsetSec + deliveredSec),
      copied: coversWhole,
      metadata,
    });
    pushFragment(`${hash}.ts`, coversWhole ? declared : fragDur, fragStartOffset, coversWhole);
    if (fragDur < wantedDur - 0.001) break;
  }

  return { fragments, deliveredSec };
}

function playlistLineTitle(raw: string): string {
  return raw
    .replace(/[\r\n]+/g, ' ')
    .replace(/,/g, ' ')
    .trim()
    .slice(0, 100);
}

function buildManifest(
  podId: string,
  targetSec: number,
  contentSec: number,
  items: PodExportItem[]
): string {
  const allFragments = items.flatMap((item) => item.fragments);
  const maxDur = allFragments.reduce((max, frag) => Math.max(max, frag.durationSec), 1);
  const lines: string[] = [
    '#EXTM3U',
    '#EXT-X-VERSION:6',
    '#EXT-X-PLAYLIST-TYPE:VOD',
    `#EXT-X-TARGETDURATION:${Math.ceil(maxDur)}`,
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXT-X-INDEPENDENT-SEGMENTS',
    // Etiqueta propia (los players la ignoran): sirve para depurar el enlace.
    `#EXT-X-PUIG-POD:ID="${podId.replace(/"/g, '')}",TARGET="${targetSec}",CONTENT="${contentSec}",ITEMS="${items.length}"`,
  ];
  for (const frag of allFragments) {
    lines.push(`#EXTINF:${frag.durationSec.toFixed(3)},${playlistLineTitle(frag.title)}`);
    lines.push(`/api/hls/pod-frag/${frag.file}`);
  }
  lines.push('#EXT-X-ENDLIST');
  return `${lines.join('\n')}\n`;
}

export async function buildPodExport(
  podId: string,
  options: PodExportOptions = {}
): Promise<PodExportResult | null> {
  const state = getWorkspaceState({ skipManifestPreview: true });
  const avail =
    (state.avails ?? []).find((entry) => entry.id === podId) ??
    state.ad.pods.find((entry) => entry.id === podId) ??
    null;
  if (!avail) return null;

  const metadata = state.metadataConfig;
  const targetSec =
    Number(options.durationSec) > 0
      ? round3(Number(options.durationSec))
      : round3(Number(avail.targetDurationSec) || 0);
  const { planned, trimmedLastItem } = planItems(avail, state, targetSec);

  const items: PodExportItem[] = [];
  let globalOffsetSec = 0;
  for (const entry of planned) {
    const { fragments, deliveredSec } = await fragmentsForItem(
      metadata,
      entry,
      globalOffsetSec,
      targetSec
    );
    if (fragments.length === 0) continue;
    items.push({
      itemId: String(entry.item.id),
      title: entry.source.title,
      inSec: entry.inSec,
      requestedSec: entry.durationSec,
      deliveredSec,
      fragments,
    });
    globalOffsetSec = round3(globalOffsetSec + deliveredSec);
  }

  const contentSec = globalOffsetSec;
  const missingSec = targetSec > 0 ? round3(Math.max(0, targetSec - contentSec)) : 0;

  return {
    podId: String(avail.id),
    name: avail.name,
    targetSec,
    contentSec,
    missingSec,
    trimmedLastItem,
    items,
    m3u8: buildManifest(String(avail.id), targetSec, contentSec, items),
  };
}
