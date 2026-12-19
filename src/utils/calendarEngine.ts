import type {
  AsRunHistoryEntry,
  CalendarEpisode,
  CalendarEpisodeSource,
  CalendarException,
  CalendarProgram,
  CalendarRule,
  CalendarStore,
  GridSlot,
  MediaAsset,
  ProgramContainer,
  VodCueMap,
} from '../types/playout.ts';
import {
  CATEGORY_PALETTE,
  PLATFORM_DEFAULT_CATEGORIES,
  categoryColorFor,
} from './categories.ts';

/* ==========================================================================
   Motor del calendario de programación.
   Funciones puras compartidas por el servidor (que materializa la parrilla
   diaria) y por la interfaz (que dibuja mes / semana / programas). Toda la
   aritmética de fechas va en UTC para evitar saltos de horario.
   ========================================================================== */

export const CAL_DAY_SHORT = ['D', 'L', 'M', 'X', 'J', 'V', 'S'];
export const CAL_DAY_LONG = [
  'Domingo',
  'Lunes',
  'Martes',
  'Miércoles',
  'Jueves',
  'Viernes',
  'Sábado',
];
export const CAL_DAY_PLURAL = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'];
export const CAL_DAY_ORDER = [1, 2, 3, 4, 5, 6, 0];
export const CAL_MONTHS = [
  'enero',
  'febrero',
  'marzo',
  'abril',
  'mayo',
  'junio',
  'julio',
  'agosto',
  'septiembre',
  'octubre',
  'noviembre',
  'diciembre',
];
export const CAL_MONTHS_SHORT = [
  'ene',
  'feb',
  'mar',
  'abr',
  'may',
  'jun',
  'jul',
  'ago',
  'sep',
  'oct',
  'nov',
  'dic',
];

export const CAL_PALETTE = CATEGORY_PALETTE;

/** Categorías base de la plataforma (mismo catálogo que usa la videoteca). */
export const CAL_CATEGORIES: Array<{ name: string; color: string }> =
  PLATFORM_DEFAULT_CATEGORIES;

const COLOR_RE = /^#[0-9a-fA-F]{3,6}$/;

export function calPad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function calHexToRgba(hex: string, alpha: number): string {
  let h = String(hex || '#2b6e95').replace('#', '');
  if (h.length === 3) {
    h = h
      .split('')
      .map((c) => c + c)
      .join('');
  }
  const n = parseInt(h, 16);
  if (Number.isNaN(n)) return `rgba(43,110,149,${alpha})`;
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${alpha})`;
}

export function calCategoryColor(name: string): string {
  return categoryColorFor(name);
}

export function calProgramColor(program: CalendarProgram | null | undefined): string {
  if (program && COLOR_RE.test(program.color || '')) return program.color;
  return calCategoryColor(program?.category || '');
}

export function calUid(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/* ---- Fechas ISO (UTC) ---------------------------------------------------- */

export function parseISO(iso: string): number {
  const [y, m, d] = String(iso).split('-').map(Number);
  return Date.UTC(y, (m || 1) - 1, d || 1);
}

export function isoOf(ms: number): string {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${calPad2(d.getUTCMonth() + 1)}-${calPad2(d.getUTCDate())}`;
}

export function addDays(iso: string, n: number): string {
  return isoOf(parseISO(iso) + n * 86400000);
}

export function diffDays(a: string, b: string): number {
  return Math.round((parseISO(b) - parseISO(a)) / 86400000);
}

export function dowOf(iso: string): number {
  return new Date(parseISO(iso)).getUTCDay();
}

export function isValidISO(value: string | null | undefined): boolean {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export function monthOf(iso: string): string {
  return String(iso).slice(0, 7);
}

export function monthStartISO(ym: string): string {
  return `${ym}-01`;
}

export function monthEndISO(ym: string): string {
  const [y, m] = ym.split('-').map(Number);
  return isoOf(Date.UTC(y, m, 0));
}

export function monthAdd(ym: string, n: number): string {
  const [y, m] = ym.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return `${d.getUTCFullYear()}-${calPad2(d.getUTCMonth() + 1)}`;
}

export function monthLabel(ym: string): string {
  const [y, m] = ym.split('-').map(Number);
  return `${CAL_MONTHS[(m || 1) - 1]} ${y}`;
}

export function monthLabelTitle(ym: string): string {
  const s = monthLabel(ym);
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export function weekStartISO(iso: string): string {
  return addDays(iso, -((dowOf(iso) + 6) % 7));
}

export function weekRange(iso: string): { start: string; end: string; dates: string[] } {
  const start = weekStartISO(iso);
  return {
    start,
    end: addDays(start, 6),
    dates: Array.from({ length: 7 }, (_, i) => addDays(start, i)),
  };
}

export function dayLong(iso: string): string {
  return `${CAL_DAY_LONG[dowOf(iso)]} ${Number(iso.slice(8, 10))} de ${CAL_MONTHS[Number(iso.slice(5, 7)) - 1]}`;
}

export function dayShort(iso: string): string {
  return `${CAL_DAY_PLURAL[dowOf(iso)]} ${Number(iso.slice(8, 10))} ${CAL_MONTHS_SHORT[Number(iso.slice(5, 7)) - 1]}`;
}

/** Rejilla del mes con semanas que empiezan en lunes (35 o 42 celdas). */
export function monthGrid(ym: string): Array<{ iso: string; inMonth: boolean; dow: number }> {
  const first = monthStartISO(ym);
  const lastDay = Number(monthEndISO(ym).slice(8, 10));
  const offset = (dowOf(first) + 6) % 7;
  const total = Math.ceil((offset + lastDay) / 7) * 7;
  const start = addDays(first, -offset);
  return Array.from({ length: total }, (_, i) => {
    const iso = addDays(start, i);
    return { iso, inMonth: monthOf(iso) === ym, dow: dowOf(iso) };
  });
}

/* ---- Horas ---------------------------------------------------------------- */

export function toMin(hhmm: string): number {
  const [h, m] = String(hhmm || '0:0').split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
}

export function fmtTime(min: number): string {
  const r = Math.round(min);
  const m = r === 1440 ? 1440 : ((r % 1440) + 1440) % 1440;
  return `${Math.floor(m / 60)}:${calPad2(m % 60)}`;
}

export function fmtTimePad(min: number): string {
  const r = Math.round(min);
  return `${calPad2(Math.floor(r / 60)).slice(-2)}:${calPad2(r % 60)}`;
}

export function fmtRange(a: number, b: number): string {
  return `${fmtTime(a)} – ${fmtTime(b)}`;
}

export function fmtDurMin(min: number): string {
  const h = Math.floor(min / 60);
  const m = Math.round(min % 60);
  if (h && m) return `${h} h ${m} min`;
  if (h) return `${h} h`;
  return `${m} min`;
}

export function daysLabel(days: number[]): string {
  const set = new Set(days);
  const key = CAL_DAY_ORDER.filter((d) => set.has(d)).join(',');
  if (key === '1,2,3,4,5') return 'Lun – Vie';
  if (key === '6,0') return 'Sáb y Dom';
  if (key === '1,2,3,4,5,6,0') return 'Todos los días';
  if (!key) return 'Sin días';
  return CAL_DAY_ORDER.filter((d) => set.has(d))
    .map((d) => CAL_DAY_PLURAL[d])
    .join(', ');
}

/** Ordena días de la semana en el orden visual Lun..Dom. */
export function sortCalendarDays(days: number[]): number[] {
  const set = new Set(days);
  return CAL_DAY_ORDER.filter((d) => set.has(d));
}

/* ---- Normalización -------------------------------------------------------- */

export function emptyCalendar(): CalendarStore {
  return {
    version: 1,
    sequenceStart: null,
    programs: [],
    rules: [],
    exceptions: [],
    managedDates: [],
    materializedThrough: null,
    updatedAt: new Date().toISOString(),
  };
}

function normalizeSource(raw: unknown): CalendarEpisodeSource | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (r.kind === 'program' && typeof r.programId === 'string' && r.programId) {
    return { kind: 'program', programId: r.programId };
  }
  if (r.kind === 'asset' && typeof r.assetId === 'string' && r.assetId) {
    const src: Extract<CalendarEpisodeSource, { kind: 'asset' }> = {
      kind: 'asset',
      assetId: r.assetId,
    };
    if (typeof r.inSec === 'number' && Number.isFinite(r.inSec)) src.inSec = Math.max(0, r.inSec);
    if (typeof r.outSec === 'number' && Number.isFinite(r.outSec)) src.outSec = Math.max(0, r.outSec);
    return src;
  }
  if (
    r.kind === 'segment' &&
    typeof r.assetId === 'string' &&
    r.assetId &&
    typeof r.segmentId === 'string' &&
    r.segmentId
  ) {
    return { kind: 'segment', assetId: r.assetId, segmentId: r.segmentId };
  }
  return null;
}

/** Devuelve una copia normalizada y segura del calendario (sin validar negocio). */
export function normalizeCalendar(raw: unknown): CalendarStore {
  const base = emptyCalendar();
  if (!raw || typeof raw !== 'object') return base;
  const r = raw as Record<string, unknown>;
  const programs: CalendarProgram[] = [];
  if (Array.isArray(r.programs)) {
    for (const entry of r.programs) {
      if (!entry || typeof entry !== 'object') continue;
      const p = entry as Record<string, unknown>;
      if (typeof p.id !== 'string' || !p.id) continue;
      const episodes: CalendarEpisode[] = [];
      if (Array.isArray(p.episodes)) {
        for (const rawEp of p.episodes) {
          if (!rawEp || typeof rawEp !== 'object') continue;
          const ep = rawEp as Record<string, unknown>;
          const source = normalizeSource(ep.source);
          if (!source) continue;
          episodes.push({
            id: typeof ep.id === 'string' && ep.id ? ep.id : calUid('calep'),
            season: typeof ep.season === 'string' && ep.season.trim() ? ep.season.trim() : undefined,
            number: typeof ep.number === 'string' ? ep.number : '',
            title: typeof ep.title === 'string' ? ep.title : '',
            synopsis: typeof ep.synopsis === 'string' ? ep.synopsis : '',
            source,
          });
        }
      }
      programs.push({
        id: p.id,
        title: typeof p.title === 'string' && p.title.trim() ? p.title.trim() : 'Programa sin título',
        category: typeof p.category === 'string' ? p.category : '',
        color: typeof p.color === 'string' && COLOR_RE.test(p.color) ? p.color : CAL_PALETTE[0],
        description: typeof p.description === 'string' ? p.description : '',
        episodes,
        updatedAt: typeof p.updatedAt === 'string' ? p.updatedAt : undefined,
      });
    }
  }

  const rules: CalendarRule[] = [];
  if (Array.isArray(r.rules)) {
    for (const entry of r.rules) {
      if (!entry || typeof entry !== 'object') continue;
      const s = entry as Record<string, unknown>;
      if (typeof s.id !== 'string' || !s.id || typeof s.programId !== 'string') continue;
      const days = Array.isArray(s.days)
        ? Array.from(
            new Set(
              s.days
                .map(Number)
                .filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
            )
          )
        : [];
      const startMin = Number(s.startMin);
      const durationMin = Number(s.durationMin);
      rules.push({
        id: s.id,
        programId: s.programId,
        days: CAL_DAY_ORDER.filter((d) => days.includes(d)),
        startMin: Number.isFinite(startMin) ? Math.max(0, Math.min(1439, Math.round(startMin))) : 0,
        durationMin: Number.isFinite(durationMin)
          ? Math.max(5, Math.min(720, Math.round(durationMin)))
          : 60,
        from: typeof s.from === 'string' && isValidISO(s.from) ? s.from : null,
        to: typeof s.to === 'string' && isValidISO(s.to) ? s.to : null,
        note: typeof s.note === 'string' ? s.note : '',
      });
    }
  }

  const exceptions: CalendarException[] = [];
  if (Array.isArray(r.exceptions)) {
    for (const entry of r.exceptions) {
      if (!entry || typeof entry !== 'object') continue;
      const e = entry as Record<string, unknown>;
      if (typeof e.id !== 'string' || !e.id) continue;
      const date = typeof e.date === 'string' && isValidISO(e.date) ? e.date : '';
      if (!date) continue;
      const note = typeof e.note === 'string' ? e.note : '';
      if (e.type === 'special') {
        if (typeof e.programId !== 'string' || !e.programId) continue;
        const startMin = Number(e.startMin);
        const durationMin = Number(e.durationMin);
        exceptions.push({
          id: e.id,
          type: 'special',
          date,
          programId: e.programId,
          episodeId: typeof e.episodeId === 'string' && e.episodeId ? e.episodeId : null,
          startMin: Number.isFinite(startMin) ? Math.max(0, Math.min(1439, Math.round(startMin))) : 0,
          durationMin: Number.isFinite(durationMin)
            ? Math.max(5, Math.min(720, Math.round(durationMin)))
            : 60,
          note,
        });
      } else if (e.type === 'skip' && typeof e.ruleId === 'string' && e.ruleId) {
        exceptions.push({ id: e.id, type: 'skip', date, ruleId: e.ruleId, note });
      } else if (
        e.type === 'episode' &&
        typeof e.ruleId === 'string' &&
        e.ruleId &&
        typeof e.episodeId === 'string' &&
        e.episodeId
      ) {
        exceptions.push({
          id: e.id,
          type: 'episode',
          date,
          ruleId: e.ruleId,
          episodeId: e.episodeId,
          note,
        });
      }
    }
  }

  const managedDates = Array.isArray(r.managedDates)
    ? r.managedDates.filter((d): d is string => typeof d === 'string' && isValidISO(d)).sort()
    : [];
  const materializedThrough =
    typeof r.materializedThrough === 'string' && isValidISO(r.materializedThrough)
      ? r.materializedThrough
      : null;

  return {
    version: 1,
    sequenceStart:
      typeof r.sequenceStart === 'string' && isValidISO(r.sequenceStart) ? r.sequenceStart : null,
    programs,
    rules,
    exceptions,
    managedDates,
    materializedThrough,
    updatedAt: typeof r.updatedAt === 'string' ? r.updatedAt : new Date().toISOString(),
  };
}

/* ---- Etiquetas de episodio ------------------------------------------------ */

export function episodeLabel(ep: CalendarEpisode | null | undefined): string {
  if (!ep) return '';
  return [ep.number, ep.title].filter(Boolean).join(' · ') || 'Episodio';
}

export function episodeSourceLabel(source: CalendarEpisodeSource): string {
  if (source.kind === 'program') return 'Contenedor de programa';
  if (source.kind === 'asset') {
    const range =
      source.inSec != null || source.outSec != null
        ? ` (${Math.round(source.inSec ?? 0)}s–${Math.round(source.outSec ?? 0)}s)`
        : '';
    return `Clip completo${range}`;
  }
  return 'Segmento de clip';
}

function roundSec(v: number): number {
  return Math.round(v * 1000) / 1000;
}

/** Duración esperada del episodio (sin contar nodos/tandas del clip). */
export function episodeContentDurationSec(
  episode: CalendarEpisode,
  sources: MediaAsset[],
  cues: VodCueMap,
  programs: ProgramContainer[]
): number | null {
  const src = episode.source;
  if (src.kind === 'program') {
    const p = programs.find((x) => x.id === src.programId);
    return p ? p.targetSec : null;
  }
  if (src.kind === 'asset') {
    const asset = sources.find((a) => a.id === src.assetId);
    if (!asset) return null;
    const inSec = Math.max(0, src.inSec ?? 0);
    const outSec =
      src.outSec != null && src.outSec > inSec
        ? src.outSec
        : Math.max(0, asset.durationSec || 0);
    return roundSec(Math.max(0, outSec - inSec));
  }
  const seg = cues[src.assetId]?.segments?.find((s) => s.id === src.segmentId);
  if (!seg) return null;
  return roundSec(Math.max(0, seg.outSec - seg.inSec));
}

/* ---- Expansión: reglas + excepciones → emisiones reales ------------------- */

export interface CalendarAiring {
  id: string;
  /**
   * Origen de la emisión:
   * - `rule`: horario semanal recurrente del calendario.
   * - `special`: excepción de una sola fecha del calendario.
   * - `grid`: bloque añadido directamente en la parrilla diaria de STUDIO
   *   (no vive en calendar.json; se muestra para que el calendario refleje
   *   siempre lo que realmente está programado).
   */
  kind: 'rule' | 'special' | 'grid';
  date: string;
  startMin: number;
  endMin: number;
  durationMin: number;
  /** Id del programa de calendario. */
  programId: string;
  ruleId: string | null;
  exceptionId: string | null;
  skipped: boolean;
  note: string;
  manualEpisodeId: string | null;
  autoIndex: number | null;
  autoEpisode: CalendarEpisode | null;
  episode: CalendarEpisode | null;
  isOverride: boolean;
  hasClash: boolean;
  program: CalendarProgram | null;
}

export interface CalendarStats {
  airings: number;
  active: number;
  skipped: number;
  specials: number;
  programs: number;
  missing: number;
  overrides: number;
  clashes: number;
  clashAirings: number;
  clashDays: number;
  firstMin: number;
  lastMin: number;
}

export interface CalendarExpansion {
  start: string;
  end: string;
  dates: string[];
  airings: CalendarAiring[];
  airingById: Map<string, CalendarAiring>;
  byDate: Record<string, CalendarAiring[]>;
  clashIds: Set<string>;
  clashDays: Set<string>;
  stats: CalendarStats;
}

export function airingKeySlot(ruleId: string, date: string): string {
  return `${ruleId}|${date}`;
}

export function findRuleException(
  calendar: CalendarStore,
  ruleId: string,
  date: string
): CalendarException | null {
  return (
    calendar.exceptions.find(
      (x): x is Extract<CalendarException, { type: 'skip' | 'episode' }> =>
        x.type !== 'special' && x.ruleId === ruleId && x.date === date
    ) || null
  );
}

export function expandCalendar(
  calendar: CalendarStore,
  startISO: string,
  endISO: string
): CalendarExpansion {
  const { programs, rules, exceptions } = calendar;
  const programById = new Map(programs.map((p) => [p.id, p]));
  const epoch =
    calendar.sequenceStart && calendar.sequenceStart < startISO
      ? calendar.sequenceStart
      : startISO;
  const before = addDays(startISO, -1);

  const excByKey = new Map<string, CalendarException>();
  const specials: Array<Extract<CalendarException, { type: 'special' }>> = [];
  for (const ex of exceptions) {
    if (ex.type === 'special') specials.push(ex);
    else excByKey.set(airingKeySlot(ex.ruleId, ex.date), ex);
  }

  const dates: string[] = [];
  for (let d = startISO; d <= endISO; d = addDays(d, 1)) dates.push(d);

  // 1) Turnos ya consumidos por cada programa antes del rango: la secuencia de
  //    episodios continúa de un mes al siguiente sin depender de la vista.
  const prior = new Map<string, number>();
  for (const rule of rules) {
    if (!programById.has(rule.programId)) continue;
    let a = epoch;
    if (rule.from && rule.from > a) a = rule.from;
    let b = before;
    if (rule.to && rule.to < b) b = rule.to;
    if (a > b) continue;
    const daySet = new Set(rule.days);
    let n = 0;
    for (let d = a; d <= b; d = addDays(d, 1)) {
      if (!daySet.has(dowOf(d))) continue;
      const ex = excByKey.get(airingKeySlot(rule.id, d));
      if (ex && ex.type === 'skip') continue;
      n++;
    }
    prior.set(rule.programId, (prior.get(rule.programId) || 0) + n);
  }

  // 2) Emisiones del rango: reglas semanales + especiales.
  const airings: CalendarAiring[] = [];
  for (const rule of rules) {
    if (!programById.has(rule.programId)) continue;
    const daySet = new Set(rule.days);
    for (const d of dates) {
      if (!daySet.has(dowOf(d))) continue;
      if (rule.from && d < rule.from) continue;
      if (rule.to && d > rule.to) continue;
      const ex = excByKey.get(airingKeySlot(rule.id, d)) || null;
      const skipped = !!(ex && ex.type === 'skip');
      const endMin = Math.min(1440, rule.startMin + rule.durationMin);
      airings.push({
        id: `s:${rule.id}:${d}`,
        kind: 'rule',
        date: d,
        startMin: rule.startMin,
        endMin,
        durationMin: Math.max(0, endMin - rule.startMin),
        programId: rule.programId,
        ruleId: rule.id,
        exceptionId: ex ? ex.id : null,
        skipped,
        note: ex ? ex.note : '',
        manualEpisodeId: ex && ex.type === 'episode' ? ex.episodeId : null,
        autoIndex: null,
        autoEpisode: null,
        episode: null,
        isOverride: false,
        hasClash: false,
        program: null,
      });
    }
  }
  for (const ex of specials) {
    if (ex.date < startISO || ex.date > endISO) continue;
    const prog = programById.get(ex.programId);
    if (!prog) continue;
    const endMin = Math.min(1440, ex.startMin + ex.durationMin);
    airings.push({
      id: `x:${ex.id}`,
      kind: 'special',
      date: ex.date,
      startMin: ex.startMin,
      endMin,
      durationMin: Math.max(0, endMin - ex.startMin),
      programId: ex.programId,
      ruleId: null,
      exceptionId: ex.id,
      skipped: false,
      note: ex.note || '',
      manualEpisodeId: ex.episodeId || null,
      autoIndex: null,
      autoEpisode: null,
      episode: null,
      isOverride: false,
      hasClash: false,
      program: null,
    });
  }

  // 3) Orden cronológico y asignación de episodios:
  //    - Cada programa consume sus episodios en orden (solo emisiones de regla
  //      no canceladas).
  //    - Una excepción «episode» fija un episodio para esa fecha sin alterar el
  //      orden del resto.
  //    - Las emisiones especiales no consumen la secuencia del programa.
  airings.sort((a, b) => {
    const c = a.date.localeCompare(b.date) || a.startMin - b.startMin;
    if (c) return c;
    if (a.kind !== b.kind) return a.kind === 'rule' ? -1 : 1;
    return a.id.localeCompare(b.id);
  });

  for (const a of airings) {
    const prog = programById.get(a.programId) ?? null;
    const eps = prog ? prog.episodes : [];
    a.program = prog;

    if (a.kind === 'rule' && !a.skipped) {
      const idx = prior.get(a.programId) || 0;
      prior.set(a.programId, idx + 1);
      a.autoIndex = idx;
      a.autoEpisode = eps[idx] ?? null;
    }
    if (a.skipped) continue;

    const fixed = a.manualEpisodeId ? eps.find((e) => e.id === a.manualEpisodeId) ?? null : null;
    if (fixed) {
      a.episode = fixed;
      a.isOverride = true;
    } else {
      a.episode = a.autoEpisode || null;
    }
  }

  // 4) Agrupación por día y choques de horario.
  const byDate: Record<string, CalendarAiring[]> = {};
  for (const d of dates) byDate[d] = [];
  const airingById = new Map<string, CalendarAiring>();
  for (const a of airings) {
    byDate[a.date].push(a);
    airingById.set(a.id, a);
  }

  const clashIds = new Set<string>();
  const clashDays = new Set<string>();
  let clashPairs = 0;
  for (const d of dates) {
    const list = byDate[d]
      .filter((a) => !a.skipped)
      .sort((a, b) => a.startMin - b.startMin || a.endMin - b.endMin);
    for (let i = 0; i < list.length; i++) {
      const A = list[i];
      for (let j = i + 1; j < list.length; j++) {
        const B = list[j];
        if (B.startMin >= A.endMin) break;
        if (B.startMin < A.endMin && A.startMin < B.endMin) {
          clashIds.add(A.id);
          clashIds.add(B.id);
          clashDays.add(d);
          clashPairs++;
        }
      }
    }
  }
  for (const id of clashIds) {
    const a = airingById.get(id);
    if (a) a.hasClash = true;
  }

  // 5) Estadísticas del rango.
  const active = airings.filter((a) => !a.skipped);
  const stats: CalendarStats = {
    airings: airings.length,
    active: active.length,
    skipped: airings.filter((a) => a.skipped).length,
    specials: airings.filter((a) => a.kind === 'special').length,
    programs: new Set(airings.map((a) => a.programId)).size,
    missing: active.filter((a) => !a.episode).length,
    overrides: active.filter((a) => a.isOverride).length,
    clashes: clashPairs,
    clashAirings: clashIds.size,
    clashDays: clashDays.size,
    firstMin: active.length ? Math.min(...active.map((a) => a.startMin)) : 7 * 60,
    lastMin: active.length ? Math.max(...active.map((a) => a.endMin)) : 23 * 60,
  };

  return { start: startISO, end: endISO, dates, airings, airingById, byDate, clashIds, clashDays, stats };
}

export interface CalendarGridsContext {
  calendar: CalendarStore;
  programs: ProgramContainer[];
  gridsByDate: Record<string, GridSlot[]>;
}

function gridSlotCalendarRef(
  slot: GridSlot,
  ctx: CalendarGridsContext
): { program: CalendarProgram; episode: CalendarEpisode | null } {
  // Reutiliza el programa de calendario que ya envuelve a este contenedor
  // (por ejemplo los importados de la parrilla existente): así categorías,
  // colores y conteo de programas quedan unificados.
  for (const cp of ctx.calendar.programs) {
    const ep = cp.episodes.find(
      (e) => e.source.kind === 'program' && e.source.programId === slot.programId
    );
    if (ep) return { program: cp, episode: ep };
  }
  const container = ctx.programs.find((p) => p.id === slot.programId);
  const title = (slot.programTitle || container?.title || 'Programa').trim();
  const category = slot.category || container?.category || '';
  return {
    program: {
      id: `grid:${slot.programId || slot.id}`,
      title,
      category,
      color: calCategoryColor(category),
      description: container ? `${container.targetMinutes} min · parrilla diaria` : 'Parrilla diaria',
      episodes: [],
    },
    episode: null,
  };
}

/**
 * Añade a la expansión del calendario los bloques que existen en la parrilla
 * diaria (`lab/grids/<fecha>.json`) pero no provienen del calendario (no
 * tienen `calendar`). Los bloques generados por el calendario ya están en la
 * expansión y los importados se reconocen por fecha/hora/duración/contenedor.
 * Recalcula choques y estadísticas sobre el resultado combinado.
 */
export function mergeGridAirings<T extends CalendarExpansion>(
  expansion: T,
  ctx?: CalendarGridsContext | null
): T {
  if (!ctx || !ctx.gridsByDate) return expansion;
  const represented = new Set<string>();
  for (const a of expansion.airings) {
    if (a.kind === 'grid') continue;
    const src = a.episode?.source;
    if (src && src.kind === 'program') {
      represented.add(`${a.date}|${a.startMin}|${a.endMin}|${src.programId}`);
    }
  }

  const additions: CalendarAiring[] = [];
  for (const date of expansion.dates) {
    const slots = ctx.gridsByDate[date];
    if (!Array.isArray(slots) || slots.length === 0) continue;
    for (const slot of slots) {
      if (!slot || slot.calendar) continue;
      const startMin = Math.max(0, Math.min(1439, Math.round(Number(slot.startMin) || 0)));
      const rawEnd = Number.isFinite(slot.endMin)
        ? Number(slot.endMin)
        : startMin + Number(slot.durationMin || 0);
      const endMin = Math.max(startMin + 1, Math.min(1440, Math.round(rawEnd || 0)));
      if (represented.has(`${date}|${startMin}|${endMin}|${slot.programId}`)) continue;
      const ref = gridSlotCalendarRef(slot, ctx);
      additions.push({
        id: `g:${date}:${slot.id}`,
        kind: 'grid',
        date,
        startMin,
        endMin,
        durationMin: endMin - startMin,
        programId: ref.program.id,
        ruleId: null,
        exceptionId: null,
        skipped: false,
        note: String(slot.notes || '').slice(0, 500),
        manualEpisodeId: null,
        autoIndex: null,
        autoEpisode: null,
        episode: ref.episode,
        isOverride: false,
        hasClash: false,
        program: ref.program,
      });
    }
  }
  if (additions.length === 0) return expansion;

  const kindRank = (k: CalendarAiring['kind']) => (k === 'rule' ? 0 : k === 'special' ? 1 : 2);
  const sorted = [...expansion.airings, ...additions].sort((a, b) => {
    const c = a.date.localeCompare(b.date) || a.startMin - b.startMin;
    if (c) return c;
    const k = kindRank(a.kind) - kindRank(b.kind);
    if (k) return k;
    return a.id.localeCompare(b.id);
  });
  const byDate: Record<string, CalendarAiring[]> = {};
  for (const d of expansion.dates) byDate[d] = [];
  for (const a of sorted) {
    if (!byDate[a.date]) byDate[a.date] = [];
    byDate[a.date].push(a);
  }

  const clashIds = new Set<string>();
  const clashDays = new Set<string>();
  let clashPairs = 0;
  for (const d of expansion.dates) {
    const list = (byDate[d] || [])
      .filter((a) => !a.skipped)
      .sort((a, b) => a.startMin - b.startMin || a.endMin - b.endMin);
    for (let i = 0; i < list.length; i++) {
      const A = list[i];
      for (let j = i + 1; j < list.length; j++) {
        const B = list[j];
        if (B.startMin >= A.endMin) break;
        if (B.startMin < A.endMin && A.startMin < B.endMin) {
          clashIds.add(A.id);
          clashIds.add(B.id);
          clashDays.add(d);
          clashPairs++;
        }
      }
    }
  }
  const airings = sorted.map((a) =>
    clashIds.has(a.id) === a.hasClash ? a : { ...a, hasClash: clashIds.has(a.id) }
  );
  const airingById = new Map<string, CalendarAiring>();
  for (const a of airings) airingById.set(a.id, a);
  const active = airings.filter((a) => !a.skipped);
  const stats: CalendarStats = {
    airings: airings.length,
    active: active.length,
    skipped: airings.filter((a) => a.skipped).length,
    specials: airings.filter((a) => a.kind === 'special').length,
    programs: new Set(airings.map((a) => a.programId)).size,
    missing: active.filter((a) => a.kind !== 'grid' && !a.episode).length,
    overrides: active.filter((a) => a.kind !== 'grid' && a.isOverride).length,
    clashes: clashPairs,
    clashAirings: clashIds.size,
    clashDays: clashDays.size,
    firstMin: active.length ? Math.min(...active.map((a) => a.startMin)) : 7 * 60,
    lastMin: active.length ? Math.max(...active.map((a) => a.endMin)) : 23 * 60,
  };
  return { ...expansion, airings, airingById, byDate, clashIds, clashDays, stats };
}

export interface CalendarMonthExpansion extends CalendarExpansion {
  ym: string;
  grid: Array<{ iso: string; inMonth: boolean; dow: number }>;
  weekCount: number;
}

export function computeCalendarMonth(
  calendar: CalendarStore,
  ym: string,
  gridCtx?: CalendarGridsContext | null
): CalendarMonthExpansion {
  const r = mergeGridAirings(
    expandCalendar(calendar, monthStartISO(ym), monthEndISO(ym)),
    gridCtx
  );
  const grid = monthGrid(ym);
  return { ...r, ym, grid, weekCount: grid.length / 7 };
}

export interface CalendarWeekExpansion extends CalendarExpansion {
  anchor: string;
}

export function computeCalendarWeek(
  calendar: CalendarStore,
  iso: string,
  gridCtx?: CalendarGridsContext | null
): CalendarWeekExpansion {
  const w = weekRange(iso);
  const r = mergeGridAirings(expandCalendar(calendar, w.start, w.end), gridCtx);
  return { ...r, dates: w.dates, anchor: iso };
}

export function filterCalendarAirings(
  airings: CalendarAiring[],
  search: string,
  category: string
): CalendarAiring[] {
  const norm = (v: unknown) =>
    String(v ?? '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '');
  const q = norm(search).trim();
  const cat = category || '';
  return airings.filter((a) => {
    const prog = a.program;
    if (!prog) return false;
    if (cat && prog.category !== cat) return false;
    if (!q) return true;
    const ep = a.episode;
    const hay = norm(
      [
        prog.title,
        prog.category,
        prog.description || '',
        ep ? ep.number : '',
        ep ? ep.title : '',
        ep ? ep.synopsis || '' : '',
        a.note,
        a.skipped ? 'cancelada' : '',
      ].join(' ')
    );
    return q.split(/\s+/).every((tok) => hay.includes(tok));
  });
}

/* ---- Validaciones de formularios (cliente y servidor) --------------------- */

const FIVE_MIN = 5;

export interface CalendarDraftConflict {
  date: string;
  other: CalendarAiring;
}

export interface RuleValidation {
  ok: boolean;
  error: string;
  count: number;
  conflicts: CalendarDraftConflict[];
}

export function validateCalendarRule(
  calendar: CalendarStore,
  draft: CalendarRule,
  rangeStart: string,
  rangeEnd: string
): RuleValidation {
  const res: RuleValidation = { ok: false, error: '', count: 0, conflicts: [] };
  const program = calendar.programs.find((p) => p.id === draft.programId);
  if (!program) {
    res.error = 'Elige un programa.';
    return res;
  }
  if (!Array.isArray(draft.days) || draft.days.length === 0) {
    res.error = 'Marca al menos un día de la semana.';
    return res;
  }
  if (
    !Number.isFinite(draft.startMin) ||
    draft.startMin < 0 ||
    draft.startMin > 1439 ||
    draft.startMin % FIVE_MIN !== 0
  ) {
    res.error = 'La hora de inicio debe caer en un múltiplo de 5 min (:00 / :05).';
    return res;
  }
  if (
    !Number.isFinite(draft.durationMin) ||
    draft.durationMin < 5 ||
    draft.durationMin > 720 ||
    draft.durationMin % FIVE_MIN !== 0
  ) {
    res.error = 'La duración debe ser un múltiplo de 5 min entre 5 y 720.';
    return res;
  }
  const end = draft.startMin + draft.durationMin;
  if (end > 1440) {
    res.error = 'La emisión no puede terminar después de las 24:00. Ajusta la hora o la duración.';
    return res;
  }
  if (draft.from && draft.to && draft.from > draft.to) {
    res.error = 'La fecha «Vigente desde» no puede ser posterior a «Vigente hasta».';
    return res;
  }

  // Repeticiones dentro del rango visible (el mes que se está mirando).
  const daySet = new Set(draft.days);
  const dates: string[] = [];
  for (let d = rangeStart; d <= rangeEnd; d = addDays(d, 1)) {
    if (!daySet.has(dowOf(d))) continue;
    if (draft.from && d < draft.from) continue;
    if (draft.to && d > draft.to) continue;
    dates.push(d);
  }
  res.count = dates.length;

  // Choques con emisiones ya existentes (sin contar las del propio horario).
  const expansion = expandCalendar(calendar, rangeStart, rangeEnd);
  for (const day of dates) {
    for (const a of expansion.byDate[day] || []) {
      if (a.skipped) continue;
      if (a.kind === 'rule' && a.ruleId === draft.id) continue;
      if (a.startMin < end && draft.startMin < a.endMin) {
        res.conflicts.push({ date: day, other: a });
      }
    }
  }
  res.conflicts.sort(
    (x, y) => x.date.localeCompare(y.date) || x.other.startMin - y.other.startMin
  );
  res.ok = true;
  return res;
}

export interface SpecialValidation {
  ok: boolean;
  error: string;
  conflicts: CalendarDraftConflict[];
}

export function validateCalendarSpecial(
  calendar: CalendarStore,
  draft: Extract<CalendarException, { type: 'special' }>,
  editing: boolean
): SpecialValidation {
  const res: SpecialValidation = { ok: false, error: '', conflicts: [] };
  if (!isValidISO(draft.date)) {
    res.error = 'Elige una fecha.';
    return res;
  }
  const prog = calendar.programs.find((p) => p.id === draft.programId);
  if (!prog) {
    res.error = 'Elige un programa para la emisión especial.';
    return res;
  }
  if (
    !Number.isFinite(draft.startMin) ||
    draft.startMin < 0 ||
    draft.startMin > 1439 ||
    draft.startMin % FIVE_MIN !== 0
  ) {
    res.error = 'La hora de inicio debe caer en un múltiplo de 5 min (:00 / :05).';
    return res;
  }
  if (
    !Number.isFinite(draft.durationMin) ||
    draft.durationMin < 5 ||
    draft.durationMin > 720 ||
    draft.durationMin % FIVE_MIN !== 0
  ) {
    res.error = 'La duración debe ser un múltiplo de 5 min entre 5 y 720.';
    return res;
  }
  const end = draft.startMin + draft.durationMin;
  if (end > 1440) {
    res.error = 'La emisión no puede terminar después de las 24:00. Ajusta la hora o la duración.';
    return res;
  }
  if (draft.episodeId && !prog.episodes.some((e) => e.id === draft.episodeId)) {
    res.error = 'El episodio elegido ya no existe en el programa.';
    return res;
  }
  const range = expandCalendar(calendar, draft.date, draft.date);
  for (const a of range.airings) {
    if (a.skipped) continue;
    if (editing && a.kind === 'special' && a.exceptionId === draft.id) continue;
    if (a.startMin < end && draft.startMin < a.endMin) {
      res.conflicts.push({ date: draft.date, other: a });
    }
  }
  res.conflicts.sort((x, y) => x.other.startMin - y.other.startMin);
  res.ok = true;
  return res;
}

export function dayAiringsLabel(a: CalendarAiring): string {
  const p = a.program ? a.program.title : 'Programa eliminado';
  if (a.skipped) return `${p} · Cancelada`;
  if (a.kind === 'grid') {
    return `${p} · Parrilla diaria${a.episode ? ` · ${episodeLabel(a.episode)}` : ''}`;
  }
  if (a.episode) return `${p} · ${episodeLabel(a.episode)}`;
  return `${p} · Sin episodio`;
}

/* ---- Sincronización con el historial de emisión (as-run) ------------------ */

export interface AiringAiredSummary {
  count: number;
  totalSec: number;
  firstClock: string;
  lastClock: string;
  entries: AsRunHistoryEntry[];
}

/**
 * Cruza las emisiones del calendario con el historial real de emisión: una
 * emisión queda marcada como emitida si hay registros as-run dentro de su
 * ventana horaria (misma fecha y hora del canal).
 */
export function buildAiredSummaryMap(
  airings: CalendarAiring[],
  entries: AsRunHistoryEntry[]
): Map<string, AiringAiredSummary> {
  const map = new Map<string, AiringAiredSummary>();
  if (entries.length === 0 || airings.length === 0) return map;
  const byDate = new Map<string, AsRunHistoryEntry[]>();
  for (const e of entries) {
    const list = byDate.get(e.date);
    if (list) list.push(e);
    else byDate.set(e.date, [e]);
  }
  for (const a of airings) {
    if (a.skipped) continue;
    const startSec = a.startMin * 60;
    const endSec = a.endMin * 60;
    const list = (byDate.get(a.date) ?? []).filter(
      (e) => e.secOfDay >= startSec && e.secOfDay < endSec
    );
    if (list.length === 0) continue;
    const sorted = [...list].sort(
      (x, y) => x.secOfDay - y.secOfDay || (x.timestamp < y.timestamp ? -1 : x.timestamp > y.timestamp ? 1 : 0)
    );
    map.set(a.id, {
      count: sorted.length,
      totalSec: Math.round(sorted.reduce((s, e) => s + e.durationSec, 0)),
      firstClock: sorted[0].clock,
      lastClock: sorted[sorted.length - 1].clock,
      entries: sorted,
    });
  }
  return map;
}

/** Busca la emisión del calendario que contiene a un registro as-run. */
export function findAiringForEntry(
  entry: AsRunHistoryEntry,
  airings: CalendarAiring[]
): CalendarAiring | null {
  const sec = entry.secOfDay;
  for (const a of airings) {
    if (a.date !== entry.date || a.skipped) continue;
    if (sec >= a.startMin * 60 && sec < a.endMin * 60) return a;
  }
  return null;
}

/** Etiqueta legible de una emisión (para listas de choques y tooltips). */
export function fmtAiringRange(a: Pick<CalendarAiring, 'startMin' | 'endMin'>): string {
  return fmtRange(a.startMin, a.endMin);
}
