import { useState } from 'react';
import { AlertTriangle, Check, Star } from 'lucide-react';
import type { CalendarAiring, CalendarWeekExpansion, AiringAiredSummary } from '../utils/calendarEngine';
import {
  CAL_DAY_PLURAL,
  CAL_MONTHS_SHORT,
  calPad2,
  calProgramColor,
  dowOf,
  episodeLabel,
  filterCalendarAirings,
  fmtTime,
  monthLabelTitle,
} from '../utils/calendarEngine';
import { calAlpha } from './calendarUi';

interface Props {
  expansion: CalendarWeekExpansion;
  search: string;
  category: string;
  todayIso: string;
  nowMin: number;
  airedByAiring?: Map<string, AiringAiredSummary>;
  onOpenAiring: (id: string) => void;
  onNewProgram: () => void;
  onClearFilters: () => void;
}

function weekTitleText(startISO: string, endISO: string): string {
  const da = Number(startISO.slice(8, 10));
  const db = Number(endISO.slice(8, 10));
  const ma = Number(startISO.slice(5, 7));
  const mb = Number(endISO.slice(5, 7));
  const ya = startISO.slice(0, 4);
  const yb = endISO.slice(0, 4);
  if (ya === yb && ma === mb) {
    return `${da} – ${db} de ${CAL_MONTHS_SHORT[ma - 1]} ${ya}`;
  }
  if (ya === yb) {
    return `${da} ${CAL_MONTHS_SHORT[ma - 1]} – ${db} ${CAL_MONTHS_SHORT[mb - 1]} ${ya}`;
  }
  return `${da} ${CAL_MONTHS_SHORT[ma - 1]} ${ya} – ${db} ${CAL_MONTHS_SHORT[mb - 1]} ${yb}`;
}

export function CalendarWeekView({
  expansion,
  search,
  category,
  todayIso,
  nowMin,
  airedByAiring,
  onOpenAiring,
  onNewProgram,
  onClearFilters,
}: Props) {
  const [zoom, setZoom] = useState<number>(() => {
    try {
      const saved = Number(window.localStorage.getItem('puig-calendar-week-zoom'));
      if (saved === 1 || saved === 1.5 || saved === 2) return saved;
    } catch {
      // sin almacenamiento local
    }
    return 1;
  });
  const changeZoom = (next: number) => {
    setZoom(next);
    try {
      window.localStorage.setItem('puig-calendar-week-zoom', String(next));
    } catch {
      // ignore
    }
  };
  const visible = filterCalendarAirings(expansion.airings, search, category);
  const visByDate: Record<string, CalendarAiring[]> = {};
  for (const a of visible) (visByDate[a.date] = visByDate[a.date] || []).push(a);

  const s = expansion.stats;
  let startHour = Math.max(0, Math.floor(s.firstMin / 60));
  let endHour = Math.min(24, Math.ceil(s.lastMin / 60));
  if (endHour - startHour < 3) endHour = Math.min(24, startHour + 3);
  const pxh = Math.round(140 * zoom);
  const total = (endHour - startHour) * pxh;
  const topPx = (min: number) => Math.round(((min - startHour * 60) / 60) * pxh * 100) / 100;

  const hours: string[] = [];
  for (let h = startHour; h <= endHour; h++) {
    hours.push(
      `<span class="absolute right-1.5 -translate-y-1/2 font-mono text-[10px] tabular-nums text-slate-500 dark:text-slate-400" style="top:${(h - startHour) * pxh}px">${calPad2(h)}:00</span>`
    );
  }

  const nowTop = topPx(nowMin);
  const showNow =
    expansion.dates.includes(todayIso) && nowMin >= startHour * 60 && nowMin <= endHour * 60;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-300 bg-slate-100 px-3 py-1.5 dark:border-[#232D3E] dark:bg-[#121822]">
        <span className="text-[11px] font-bold uppercase tracking-wide text-slate-700 dark:text-slate-200">
          Semana · {weekTitleText(expansion.start, expansion.end)}
        </span>
        <div className="flex flex-wrap items-center gap-2">
          <span className="hidden text-[10px] text-slate-500 lg:inline dark:text-slate-400">
            La altura representa la duración · clic para abrir la emisión
          </span>
          <div className="inline-flex items-center gap-0.5 rounded-[3px] border border-slate-300 bg-white p-0.5 dark:border-[#2B374C] dark:bg-[#161D29]">
            <span className="px-1 text-[9.5px] font-bold uppercase tracking-wide text-slate-500 dark:text-slate-400">
              Zoom
            </span>
            {[1, 1.5, 2].map((z) => (
              <button
                key={z}
                type="button"
                onClick={() => changeZoom(z)}
                aria-pressed={zoom === z}
                title={`Escala vertical ${Math.round(140 * z)} px por hora`}
                className={`rounded-[2px] px-1.5 py-0.5 text-[10px] font-semibold ${
                  zoom === z
                    ? 'bg-[#2F6FED] text-white'
                    : 'text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-[#1E2736]'
                }`}
              >
                {z === 1 ? '1×' : z === 1.5 ? '1,5×' : '2×'}
              </button>
            ))}
          </div>
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        <div className="min-w-[920px]">
          {/* Cabecera de días */}
          <div
            className="sticky top-0 z-20 grid border-b border-slate-300 bg-[#DFE5EE] dark:border-[#232D3E] dark:bg-[#161D28]"
            style={{ gridTemplateColumns: '56px repeat(7, minmax(0, 1fr))' }}
          >
            <div className="border-r border-slate-300 dark:border-[#232D3E]" />
            {expansion.dates.map((iso) => {
              const weekend = dowOf(iso) === 0 || dowOf(iso) === 6;
              const isToday = iso === todayIso;
              return (
                <div
                  key={iso}
                  className={`flex items-baseline gap-1.5 border-l border-slate-300 px-2 py-1.5 dark:border-[#232D3E] ${
                    isToday
                      ? 'bg-[#2F6FED] text-white'
                      : weekend
                        ? 'bg-slate-200/70 dark:bg-[#0D1118]'
                        : ''
                  }`}
                >
                  <span
                    className={`text-[10px] font-bold uppercase tracking-wider ${
                      isToday ? 'text-blue-100' : 'text-slate-500 dark:text-slate-400'
                    }`}
                  >
                    {CAL_DAY_PLURAL[dowOf(iso)]}
                  </span>
                  <span
                    className={`font-mono text-base font-bold leading-none tabular-nums ${
                      isToday ? 'text-white' : 'text-slate-900 dark:text-slate-100'
                    }`}
                  >
                    {Number(iso.slice(8, 10))}
                  </span>
                  <span
                    className={`ml-auto text-[9.5px] uppercase tracking-wide ${
                      isToday ? 'text-blue-100' : 'text-slate-500 dark:text-slate-400'
                    }`}
                  >
                    {CAL_MONTHS_SHORT[Number(iso.slice(5, 7)) - 1]}
                    {isToday ? ' · Hoy' : ''}
                  </span>
                </div>
              );
            })}
          </div>

          {/* Cuerpo: regla horaria + 7 columnas (con aire arriba/abajo para que la primera y última hora no se corten) */}
          <div className="pb-2 pt-2">
          <div
            className="relative grid"
            style={{
              gridTemplateColumns: '56px repeat(7, minmax(0, 1fr))',
              height: total,
            }}
          >
            {/* Regla de horas */}
            <div
              className="relative border-r border-slate-300 bg-slate-50 dark:border-[#232D3E] dark:bg-[#0C1118]"
              style={{
                backgroundImage:
                  'linear-gradient(to bottom, rgba(148,163,184,0.18) 1px, transparent 1px)',
                backgroundSize: `100% ${pxh}px`,
              }}
            >
              <div dangerouslySetInnerHTML={{ __html: hours.join('') }} />
            </div>

            {expansion.dates.map((iso) => {
              const all = expansion.byDate[iso] || [];
              const list = visByDate[iso] || [];
              const weekend = dowOf(iso) === 0 || dowOf(iso) === 6;
              const isToday = iso === todayIso;
              // Reparto en calles: si dos emisiones se pisan en el tiempo se
              // muestran lado a lado en vez de superponerse.
              const laneEnds: number[] = [];
              const laneItems = [...list]
                .sort((x, y) => x.startMin - y.startMin || x.endMin - y.endMin)
                .map((a) => {
                  let lane = laneEnds.findIndex((end) => end <= a.startMin);
                  if (lane === -1) {
                    lane = laneEnds.length;
                    laneEnds.push(a.endMin);
                  } else {
                    laneEnds[lane] = a.endMin;
                  }
                  return { a, lane };
                });
              const laneCount = Math.max(1, laneEnds.length);
              const laneWidth = 100 / laneCount;
              return (
                <div
                  key={iso}
                  className={`relative border-l border-slate-300 dark:border-[#232D3E] ${
                    isToday
                      ? 'bg-blue-50/60 dark:bg-[#12213A]/60'
                      : weekend
                        ? 'bg-slate-50/80 dark:bg-[#0C1118]'
                        : 'bg-white dark:bg-[#0F141C]'
                  }`}
                  style={{
                    backgroundImage:
                      'linear-gradient(to bottom, rgba(148,163,184,0.14) 1px, transparent 1px)',
                    backgroundSize: `100% ${pxh}px`,
                  }}
                >
                  {laneItems.map(({ a, lane }) => {
                    const color = calProgramColor(a.program);
                    const top = topPx(a.startMin);
                    const rawH = ((a.endMin - a.startMin) / 60) * pxh;
                    // Nunca más alto que su duración real (deja 3 px libres): así
                    // dos bloques consecutivos jamás se tocan ni se solapan.
                    const h = Math.max(4, Math.min(total - top, rawH - 3));
                    const tiny = h < 34;
                    const small = h < 58;
                    const title = a.program ? a.program.title : '¿?';
                    return (
                      <button
                        key={a.id}
                        type="button"
                        onClick={() => onOpenAiring(a.id)}
                        className={`absolute z-10 overflow-hidden rounded-[2px] border-l-[3px] text-left leading-tight shadow-sm transition hover:z-20 hover:shadow-md ${
                          tiny ? 'flex items-baseline gap-1 px-1.5 py-0' : 'px-1.5 py-0.5'
                        } ${a.skipped ? 'cal-skipped opacity-60' : ''} ${
                          a.hasClash ? 'outline outline-1 outline-dashed outline-orange-500' : ''
                        }`}
                        style={{
                          top,
                          height: h,
                          left: `calc(${lane * laneWidth}% + 4px)`,
                          width: `calc(${laneWidth}% - 8px)`,
                          borderLeftColor: color,
                          backgroundColor: calAlpha(color, 0.24),
                        }}
                        title={`${fmtTime(a.startMin)}–${fmtTime(a.endMin)} · ${title}${
                          a.episode
                            ? ` · ${episodeLabel(a.episode)}`
                            : a.kind === 'grid'
                              ? ' · Parrilla diaria'
                              : ''
                        }`}
                      >
                        {h >= 11 && (
                          <>
                        <span className="flex min-w-0 items-baseline gap-1">
                          <span
                            className={`shrink-0 font-mono font-bold tabular-nums text-slate-700 dark:text-slate-200 ${
                              tiny ? 'text-[9px]' : 'text-[10px]'
                            }`}
                          >
                            {fmtTime(a.startMin)}
                          </span>
                          <span
                            className={`min-w-0 flex-1 truncate font-semibold text-slate-900 dark:text-slate-50 ${
                              tiny ? 'text-[9.5px]' : 'text-[11px]'
                            } ${a.skipped ? 'line-through opacity-75' : ''}`}
                          >
                            {title}
                          </span>
                          {airedByAiring?.get(a.id) && (
                            <span
                              className="inline-flex shrink-0 items-center rounded-full bg-emerald-500/90 p-[1px] text-white"
                              title={`Emitido según as-run (${airedByAiring.get(a.id)!.count} registro${airedByAiring.get(a.id)!.count === 1 ? '' : 's'})`}
                            >
                              <Check className="h-2.5 w-2.5" />
                            </span>
                          )}
                          {a.kind === 'special' && (
                            <Star className="h-2.5 w-2.5 shrink-0 fill-amber-400 text-amber-500" />
                          )}
                          {a.hasClash && (
                            <AlertTriangle className="h-3 w-3 shrink-0 text-orange-600 dark:text-orange-400" />
                          )}
                        </span>
                        {!tiny && (
                          <span
                            className={`block truncate text-[10px] text-slate-600 dark:text-slate-300 ${
                              small ? '' : 'whitespace-normal'
                            }`}
                          >
                            {a.skipped
                              ? `Cancelada${a.note ? ` · ${a.note}` : ''}`
                              : a.kind === 'grid'
                                ? `Parrilla diaria${
                                    a.note
                                      ? ` · ${a.note}`
                                      : a.episode
                                        ? ` · ${episodeLabel(a.episode)}`
                                        : ''
                                  }`
                                : a.episode
                                  ? `${a.episode.number ? `${a.episode.number} · ` : ''}${a.episode.title || ''}${
                                      a.kind === 'rule' && a.isOverride ? ' (fijado)' : ''
                                    }`
                                  : 'Sin episodio · relleno'}
                          </span>
                        )}
                          </>
                        )}
                      </button>
                    );
                  })}
                  {all.length === 0 && (
                    <p className="pointer-events-none absolute left-2 top-2 text-[10px] italic text-slate-400 dark:text-slate-600">
                      Sin emisiones
                    </p>
                  )}
                </div>
              );
            })}

            {showNow && (
              <div
                className="pointer-events-none absolute left-0 right-0 z-30 flex items-center"
                style={{ top: nowTop }}
                aria-hidden="true"
              >
                <span className="h-2 w-2 rounded-full bg-red-500" />
                <span className="h-px flex-1 bg-red-500/80" />
              </div>
            )}
          </div>
          </div>
        </div>
      </div>
      {expansion.airings.length > 0 && visible.length === 0 && (
        <div className="flex flex-col items-center gap-2 border-t border-slate-300 p-4 text-center text-xs text-slate-500 dark:border-[#232D3E] dark:text-slate-400">
          <b className="text-slate-800 dark:text-slate-100">Sin resultados</b>
          <p>Ninguna emisión de esta semana coincide con el filtro.</p>
          <button
            type="button"
            onClick={onClearFilters}
            className="rounded-[3px] border border-slate-300 dark:border-[#2B374C] bg-white dark:bg-[#161D29] px-2.5 py-1.5 text-[11px] font-semibold text-slate-700 dark:text-slate-200"
          >
            Limpiar filtros
          </button>
        </div>
      )}
      {expansion.airings.length === 0 && (
        <div className="flex flex-col items-center gap-2 border-t border-slate-300 p-5 text-center text-xs text-slate-500 dark:border-[#232D3E] dark:text-slate-400">
          <b className="text-slate-800 dark:text-slate-100">Semana vacía en {monthLabelTitle(expansion.start.slice(0, 7))}</b>
          <p>Crea un programa con sus episodios y asígnale un horario semanal.</p>
          <button
            type="button"
            onClick={onNewProgram}
            className="rounded-[3px] border border-slate-300 dark:border-[#2B374C] bg-white dark:bg-[#161D29] px-2.5 py-1.5 text-[11px] font-semibold text-slate-700 dark:text-slate-200"
          >
            + Crear programa
          </button>
        </div>
      )}
    </div>
  );
}
