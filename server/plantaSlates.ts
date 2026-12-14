import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const WORKSPACE_ROOT = path.resolve(process.cwd());
const VOD_LIBRARY_DIR = process.env.PUIG_VOD_LIBRARY_DIR || '/home/hypertv/hypertv/vod';
// Material de imagen de planta del canal, aparte del material programático.
export const PLANTA_CONT_DIR = path.join(VOD_LIBRARY_DIR, 'planta', 'cont');
// Fondos subidos por el operador (imagen o vídeo).
export const PLANTA_BG_DIR = path.join(WORKSPACE_ROOT, 'vod-lab', 'planta-bg');
const FONTS_DIR = path.join(WORKSPACE_ROOT, 'vod-lab', 'fonts');

const SLATE_W = 1280;
const SLATE_H = 720;
const SLATE_FPS = 30;
const SEG_DUR = 4;

export interface SlateElement {
  id: string;
  kind: 'text' | 'countdown';
  /** Texto fijo, o prefijo de la cuenta atrás (p. ej. "vuelve en "). */
  text: string;
  /** Sufijo de la cuenta atrás (p. ej. "s"). */
  suffix?: string;
  font: string;
  sizePx: number;
  color: string;
  /** Punto de anclaje del elemento, en porcentaje del lienzo. */
  xPct: number;
  yPct: number;
  align?: 'left' | 'center' | 'right';
  /** Cronómetro: cifra desde la que cuenta hacia 0. */
  fromSec?: number;
}

export type SlateBackground =
  | { kind: 'color'; color: string }
  | { kind: 'template'; templateId: string }
  | { kind: 'image'; fileName: string }
  | { kind: 'video'; fileName: string };

export interface SlateDraft {
  name: string;
  durationSec: number;
  background: SlateBackground;
  elements: SlateElement[];
  renderPreset?: 'rapido' | 'equilibrado' | 'calidad' | 'maxima';
}

// El render es único (luego solo se copia): se puede pagar calidad a cambio de
// CPU. El equipo comparte núcleos con el canal en vivo, así que no se usa la
// más lenta por defecto.
const RENDER_PRESETS: Record<string, string> = {
  rapido: 'ultrafast',
  equilibrado: 'veryfast',
  calidad: 'medium',
  maxima: 'slow',
};

export interface SlateSummary {
  slug: string;
  name: string;
  durationSec: number;
  segmentCount: number;
  playlistUrl: string;
  updatedAt: string;
}

// Fondo animado generado por ffmpeg (sin ficheros): id -> fuente lavfi.
export const BG_TEMPLATES: Record<string, string> = {
  degradado: 'gradients=s=1280x720:c0=0x0F172A:c1=0x1E3A8A:speed=0.03',
  aurora: 'gradients=s=1280x720:c0=0x052E2B:c1=0x1E3A8A:speed=0.02,hue=h=t*18',
  pulso: 'gradients=s=1280x720:c0=0x0F172A:c1=0x2F6FED:speed=0.06,hue=h=20*sin(2*PI*t/8)',
  grano: 'color=c=0x0F172A:s=1280x720:r=30,noise=alls=8:allf=t',
};

export function slugifySlateName(raw: string): string {
  const slug = String(raw || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return slug || `slate-${Date.now()}`;
}

function isHexColor(v: unknown): v is string {
  return typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v);
}

function sanitizeFamily(raw: string): string {
  return String(raw || '')
    .replace(/[^A-Za-z0-9 ]/g, '')
    .trim()
    .slice(0, 48);
}

function validateBackground(input: unknown): SlateBackground {
  const b = (input ?? {}) as Partial<SlateBackground> & { color?: string; templateId?: string; fileName?: string };
  // Compatibilidad con el primer formato (solo color como string no aplica aquí).
  if (b.kind === 'template') {
    const templateId = String(b.templateId || '');
    if (!BG_TEMPLATES[templateId]) throw new Error(`Plantilla de fondo desconocida: ${templateId}`);
    return { kind: 'template', templateId };
  }
  if (b.kind === 'image' || b.kind === 'video') {
    const fileName = path.basename(String(b.fileName || ''));
    if (!fileName || !/^[A-Za-z0-9._-]+$/.test(fileName)) throw new Error('Archivo de fondo inválido.');
    const full = path.join(PLANTA_BG_DIR, fileName);
    if (!full.startsWith(PLANTA_BG_DIR + path.sep) || !fs.existsSync(full)) {
      throw new Error(`No se encontró el fondo subido: ${fileName}`);
    }
    return { kind: b.kind, fileName };
  }
  return { kind: 'color', color: isHexColor(b.color) ? b.color : '#0F172A' };
}

function validateDraft(input: unknown): SlateDraft {
  const d = (input ?? {}) as Partial<SlateDraft>;
  const name = String(d.name || '').trim();
  if (!name) throw new Error('Falta el nombre del slate.');
  const durationSec = Math.round(Number(d.durationSec) || 0);
  if (durationSec < SEG_DUR || durationSec > 900) {
    throw new Error(`Duración inválida: ${durationSec}s (entre ${SEG_DUR} y 900).`);
  }
  const background = validateBackground(d.background);
  const elements = Array.isArray(d.elements) ? d.elements.slice(0, 12) : [];
  if (elements.length === 0) throw new Error('El slate no tiene textos ni cronómetro.');
  const clean: SlateElement[] = elements.map((raw, i) => {
    const el = raw as Partial<SlateElement>;
    const kind = el.kind === 'countdown' ? 'countdown' : 'text';
    const font = sanitizeFamily(el.font || 'Inter') || 'Inter';
    const text = String(el.text ?? '').slice(0, 120);
    if (kind === 'text' && !text.trim()) throw new Error(`El texto ${i + 1} está vacío.`);
    const fromSec = Math.max(0, Math.min(3600, Math.round(Number(el.fromSec ?? durationSec) || 0)));
    return {
      id: String(el.id || `el-${i}`),
      kind,
      text,
      suffix: String(el.suffix ?? '').slice(0, 12),
      font,
      sizePx: Math.max(8, Math.min(220, Math.round(Number(el.sizePx) || 48))),
      color: isHexColor(el.color) ? el.color : '#FFFFFF',
      xPct: Math.max(0, Math.min(100, Number(el.xPct) || 0)),
      yPct: Math.max(0, Math.min(100, Number(el.yPct) || 0)),
      align: el.align === 'left' || el.align === 'right' ? el.align : 'center',
      fromSec: kind === 'countdown' ? fromSec : undefined,
    };
  });
  return {
    name,
    durationSec,
    background,
    elements: clean,
    renderPreset: d.renderPreset && RENDER_PRESETS[d.renderPreset] ? d.renderPreset : 'equilibrado',
  };
}

const fontUrlCache = new Map<string, string>();

async function resolveFontTtfUrl(family: string): Promise<string> {
  const cached = fontUrlCache.get(family);
  if (cached) return cached;
  // La API vieja de Google Fonts devuelve .ttf si el User-Agent no es un navegador
  // moderno; la nueva (css2) solo da woff2, que freetype no sabe leer.
  const url = `https://fonts.googleapis.com/css?family=${encodeURIComponent(family).replace(/%20/g, '+')}`;
  const resp = await fetch(url, { headers: { 'User-Agent': 'Wget/1.12' } });
  if (!resp.ok) throw new Error(`Google Fonts respondió ${resp.status} para "${family}".`);
  const css = await resp.text();
  const m = /src:\s*url\((https:\/\/[^)]+\.ttf)\)/.exec(css);
  if (!m) throw new Error(`No se encontró un .ttf para la fuente "${family}".`);
  fontUrlCache.set(family, m[1]);
  return m[1];
}

async function ensureFontFile(family: string): Promise<string> {
  if (!fs.existsSync(FONTS_DIR)) fs.mkdirSync(FONTS_DIR, { recursive: true });
  const safe = family.replace(/[^A-Za-z0-9]+/g, '_');
  const file = path.join(FONTS_DIR, `${safe}.ttf`);
  if (fs.existsSync(file) && fs.statSync(file).size > 1024) return file;
  const ttfUrl = await resolveFontTtfUrl(family);
  const resp = await fetch(ttfUrl);
  if (!resp.ok) throw new Error(`No se pudo descargar la fuente "${family}" (${resp.status}).`);
  const buf = Buffer.from(await resp.arrayBuffer());
  fs.writeFileSync(file, buf);
  return file;
}

function escapeDrawtext(raw: string): string {
  return String(raw)
    .replace(/\\/g, '\\\\')
    .replace(/:/g, '\\:')
    .replace(/'/g, '')
    .replace(/,/g, '\\,')
    .replace(/%/g, '\\%')
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]');
}

function buildDrawtext(el: SlateElement, fontFile: string, durationSec: number): string {
  const anchorX = `w*${(el.xPct / 100).toFixed(4)}`;
  const x =
    el.align === 'left' ? anchorX : el.align === 'right' ? `${anchorX}-text_w` : `${anchorX}-text_w/2`;
  const y = `h*${(el.yPct / 100).toFixed(4)}-text_h/2`;
  let text: string;
  if (el.kind === 'countdown') {
    const from = Math.max(0, Math.round(el.fromSec ?? durationSec));
    // Expresión de ffmpeg: cifra restante, evaluada por frame.
    text = `${escapeDrawtext(el.text)}%{eif\\:max(0\\,${from}-t)\\:d}${escapeDrawtext(el.suffix ?? '')}`;
  } else {
    text = escapeDrawtext(el.text);
  }
  return [
    `drawtext=fontfile='${fontFile.replace(/'/g, '')}'`,
    `text='${text}'`,
    `fontsize=${el.sizePx}`,
    `fontcolor=${el.color}`,
    `x=${x}`,
    `y=${y}`,
  ].join(':');
}

let renderBusy = false;

export async function renderPlantaSlate(input: unknown): Promise<SlateSummary & { dir: string }> {
  const draft = validateDraft(input);
  if (renderBusy) throw new Error('Ya hay un slate en proceso de render; espera a que termine.');
  renderBusy = true;
  try {
    const slug = slugifySlateName(draft.name);
    const dir = path.join(PLANTA_CONT_DIR, slug);
    fs.mkdirSync(dir, { recursive: true });

    const fonts = new Map<string, string>();
    for (const el of draft.elements) {
      if (!fonts.has(el.font)) fonts.set(el.font, await ensureFontFile(el.font));
    }
    // El diseño se guarda ANTES de renderizar: si el render falla o se corta,
    // el slate queda listado con su diseño para poder reintentarlo.
    fs.writeFileSync(path.join(dir, 'slate.json'), JSON.stringify(draft, null, 2), 'utf-8');

    const drawtexts = draft.elements.map((el) =>
      buildDrawtext(el, fonts.get(el.font)!, draft.durationSec)
    );

    let videoInput: string[];
    let vfPrefix = '';
    const bg = draft.background;
    if (bg.kind === 'template') {
      videoInput = ['-f', 'lavfi', '-i', BG_TEMPLATES[bg.templateId]];
    } else if (bg.kind === 'image' || bg.kind === 'video') {
      const full = path.join(PLANTA_BG_DIR, bg.fileName);
      videoInput =
        bg.kind === 'image'
          ? ['-loop', '1', '-i', full]
          : ['-stream_loop', '-1', '-i', full];
      vfPrefix =
        `scale=${SLATE_W}:${SLATE_H}:force_original_aspect_ratio=increase,` +
        `crop=${SLATE_W}:${SLATE_H},fps=${SLATE_FPS},setsar=1`;
    } else {
      videoInput = ['-f', 'lavfi', '-i', `color=c=${bg.color}:s=${SLATE_W}x${SLATE_H}:r=${SLATE_FPS}`];
    }

    const filters = [...(vfPrefix ? [vfPrefix] : []), ...drawtexts].join(',');
    const tmpPlaylist = path.join(dir, `.tmp-${Date.now()}.m3u8`);
    const args = [
      '-y',
      '-hide_banner',
      '-loglevel', 'error',
      ...videoInput,
      '-f', 'lavfi',
      '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000',
      '-t', String(draft.durationSec),
      '-vf', filters,
      '-map', '0:v:0',
      '-map', '1:a:0',
      '-c:v', 'libx264',
      '-profile:v', 'main',
      '-level', '4.0',
      '-pix_fmt', 'yuv420p',
      '-preset', RENDER_PRESETS[draft.renderPreset ?? 'equilibrado'] ?? 'veryfast',
      '-crf', '22',
      '-g', String(SLATE_FPS),
      '-keyint_min', String(SLATE_FPS),
      '-sc_threshold', '0',
      '-force_key_frames', 'expr:gte(t,n_forced*1)',
      '-c:a', 'aac',
      '-b:a', '128k',
      '-ar', '48000',
      '-ac', '2',
      '-f', 'hls',
      '-hls_time', String(SEG_DUR),
      '-hls_playlist_type', 'vod',
      '-hls_flags', 'independent_segments',
      '-hls_segment_filename', path.join(dir, 'seg_%05d.ts'),
      tmpPlaylist,
    ];

    await new Promise<void>((resolve, reject) => {
      const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      // Un slate largo con preset lento puede tardar varios minutos: el límite
      // se escala con la duración (6x por segundo, mínimo 10 min).
      const timeoutMs = Math.max(10, draft.durationSec * 6) * 60 * 1000;
      const timer = setTimeout(() => {
        try { proc.kill('SIGKILL'); } catch { /* ignore */ }
        reject(new Error('Tiempo agotado generando el slate.'));
      }, timeoutMs);
      proc.stderr.on('data', (c: Buffer) => { if (stderr.length < 8192) stderr += c.toString('utf-8'); });
      proc.on('error', (err) => { clearTimeout(timer); reject(err); });
      proc.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0 && fs.existsSync(tmpPlaylist)) resolve();
        else reject(new Error(`ffmpeg salió con código ${code}: ${stderr.slice(-400)}`));
      });
    }).catch((err) => {
      // Render fallido: no dejar segmentos a medias ni playlist temporal.
      fs.rmSync(tmpPlaylist, { force: true });
      if (!fs.existsSync(path.join(dir, 'index.m3u8'))) {
        for (const entry of fs.readdirSync(dir)) {
          if (/^seg_\d+\.ts$/.test(entry)) fs.rmSync(path.join(dir, entry), { force: true });
        }
      }
      throw err;
    });

    // Reemplazo atómico de la playlist y limpieza de los segmentos que la nueva
    // playlist ya no referencia (los de un render anterior más largo).
    fs.writeFileSync(path.join(dir, 'index.m3u8'), fs.readFileSync(tmpPlaylist));
    fs.rmSync(tmpPlaylist, { force: true });
    const newPlaylist = fs.readFileSync(path.join(dir, 'index.m3u8'), 'utf-8');
    const referenced = new Set(
      newPlaylist
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith('#') && l.endsWith('.ts'))
    );
    for (const entry of fs.readdirSync(dir)) {
      if (/^seg_\d+\.ts$/.test(entry) && !referenced.has(entry)) {
        fs.rmSync(path.join(dir, entry), { force: true });
      }
    }
    fs.writeFileSync(path.join(dir, 'slate.json'), JSON.stringify(draft, null, 2), 'utf-8');

    const segmentCount = (newPlaylist.match(/^#EXTINF/gm) || []).length;
    return {
      slug,
      name: draft.name,
      durationSec: draft.durationSec,
      segmentCount,
      playlistUrl: `/planta/cont/${slug}/index.m3u8`,
      updatedAt: new Date().toISOString(),
      dir,
    };
  } finally {
    renderBusy = false;
  }
}

// === Configuración de imagen de planta ===
// Slate que se emite en la playlist limpia (proveedores) durante la tanda.
const PLANTA_CONFIG_PATH = path.join(WORKSPACE_ROOT, 'lab', 'planta-config.json');

export interface PlantaConfig {
  /** Slate legacy de la playlist limpia / proveedores (puede llevar contador grabado). */
  tandaSlateSlug: string | null;
  /** Slate del player oficial: neutro, el contador lo dibuja el player. */
  playerSlateSlug: string | null;
}

function normalizeSlateSlug(raw: unknown): string | null {
  const slug = raw ? String(raw).trim() : '';
  return slug && /^[a-z0-9-]+$/.test(slug) ? slug : null;
}

export function readPlantaConfig(): PlantaConfig {
  try {
    const raw = JSON.parse(fs.readFileSync(PLANTA_CONFIG_PATH, 'utf-8')) as {
      tandaSlateSlug?: unknown;
      playerSlateSlug?: unknown;
    };
    return {
      tandaSlateSlug: normalizeSlateSlug(raw.tandaSlateSlug),
      playerSlateSlug: normalizeSlateSlug(raw.playerSlateSlug),
    };
  } catch {
    return { tandaSlateSlug: null, playerSlateSlug: null };
  }
}

export function savePlantaConfig(input: unknown): PlantaConfig {
  const raw = (input ?? {}) as { tandaSlateSlug?: unknown; playerSlateSlug?: unknown };
  const current = readPlantaConfig();
  const hasTanda = Object.prototype.hasOwnProperty.call(raw, 'tandaSlateSlug');
  const hasPlayer = Object.prototype.hasOwnProperty.call(raw, 'playerSlateSlug');
  const check = (value: unknown) => {
    const text = value ? String(value).trim() : '';
    if (text && !/^[a-z0-9-]+$/.test(text)) throw new Error('Slug de slate inválido.');
  };
  if (hasTanda) check(raw.tandaSlateSlug);
  if (hasPlayer) check(raw.playerSlateSlug);
  const tanda = hasTanda ? normalizeSlateSlug(raw.tandaSlateSlug) : current.tandaSlateSlug;
  const player = hasPlayer ? normalizeSlateSlug(raw.playerSlateSlug) : current.playerSlateSlug;
  for (const slug of [tanda, player]) {
    if (slug && !fs.existsSync(path.join(PLANTA_CONT_DIR, slug, 'index.m3u8'))) {
      throw new Error(`El slate "${slug}" no existe en planta/cont.`);
    }
  }
  const cfg: PlantaConfig = { tandaSlateSlug: tanda, playerSlateSlug: player };
  fs.mkdirSync(path.dirname(PLANTA_CONFIG_PATH), { recursive: true });
  fs.writeFileSync(PLANTA_CONFIG_PATH, JSON.stringify(cfg, null, 2), 'utf-8');
  return cfg;
}

/** Carpeta HLS del slate configurado (null si no existe). */
export function resolvePlantaSlateDir(slug: string | null): string | null {
  if (!slug || !/^[a-z0-9-]+$/.test(slug)) return null;
  const dir = path.join(PLANTA_CONT_DIR, slug);
  return fs.existsSync(path.join(dir, 'index.m3u8')) ? dir : null;
}

export function listPlantaSlates(): SlateSummary[] {  if (!fs.existsSync(PLANTA_CONT_DIR)) return [];
  const out: SlateSummary[] = [];
  for (const entry of fs.readdirSync(PLANTA_CONT_DIR)) {
    const dir = path.join(PLANTA_CONT_DIR, entry);
    const playlistPath = path.join(dir, 'index.m3u8');
    const metaPath = path.join(dir, 'slate.json');
    if (!fs.statSync(dir).isDirectory()) continue;
    // Se listan también los que quedaron sin render (solo slate.json): así el
    // diseño no desaparece de la vista aunque ffmpeg haya fallado.
    if (!fs.existsSync(playlistPath) && !fs.existsSync(metaPath)) continue;
    const segmentCount = fs.existsSync(playlistPath)
      ? (fs.readFileSync(playlistPath, 'utf-8').match(/^#EXTINF/gm) || []).length
      : 0;
    let name = entry;
    let durationSec = 0;
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8')) as SlateDraft;
      name = meta.name || entry;
      durationSec = meta.durationSec || 0;
    } catch {
      // sin metadata: se usa el nombre de la carpeta
    }
    out.push({
      slug: entry,
      name,
      durationSec,
      segmentCount,
      playlistUrl: `/planta/cont/${entry}/index.m3u8`,
      updatedAt: fs.statSync(fs.existsSync(playlistPath) ? playlistPath : metaPath).mtime.toISOString(),
    });
  }
  return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}
