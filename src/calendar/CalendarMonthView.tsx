import { useEffect, useState } from 'react';
import { AlertTriangle, Check, Plus, Star, X } from 'lucide-react';
import type {
  AiringAiredSummary,
  CalendarAiring,
  CalendarMonthExpansion,
} from '../utils/calendarEngine';
import {
  CAL_DAY_PLURAL,
  calProgramColor,
  dayLong,
  episodeLabel,
  filterCalendarAirings,
  fmtDurMin,
  fmtRange,
  fmtTime,
  monthLabelTitle,
} from '../utils/calendarEngine';
import { calAlpha, CAL_GHOST_BTN, CAL_PRIMARY_BTN } from './calendarUi';

interface Props {
  expansion: CalendarMonthExpansion;
  ym: string;
  todayIso: string;
  search: string;
  category: string;
  airedByAiring?: Map<string, AiringAiredSummary>;
  onOpenAiring: (id: string) => void;
  onNewSpecial: (date: string) => void;
  onNewProgram: () => void;
  onClearFilters: () => void;
}

function EpisodeLine({ airing }: { airing: CalendarAiring }) {
  if (airing.skipped) {
    return (
      <span className="truncate text-[10px] italic text-slate-500 dark:text-slate-400">
        Cancelada{airing.note ? ` · ${airing.note}` : ''}
      </span>
    );
  }
  if (airing.episode) {
    return (
      <span className="flex items-center gap-1 truncate text-[10px] text-slate-600 dark:text-slate-300">
        <span className="truncate">
          {airing.episode.number ? (
            <b className="font-semibold text-slate-800 dark:text-slate-100">{airing.episode.number}</b>
          ) : null}
          {airing.episode.number && airing.episode.title ? ' · ' : ''}
          {airing.episode.title || ''}
        </span>
        {airing.kind === 'rule' && airing.isOverride && (
          <span
            className="shrink-0 rounded-sm border border-slate-400/70 dark:border-slate-500/70 px-1 text-[8.5px] font-bold uppercase tracking-wide text-slate-600 dark:text-slate-300"
            title="Episodio fijado con una excepción"
          >
            fijado
          </span>
        )}
      </span>
    );
  }
  const hasEpisodes = (airing.program?.episodes.length ?? 0) > 0;
  return (
    <span className="truncate text-[10px] italic text-amber-700 dark:text-amber-300">
      {hasEpisodes ? 'Sin episodio (secuencia agotada) · relleno' : 'Sin episodios · relleno'}
    </span>
  );
}

function AiringRow({
  airing,
  aired,
  onOpen,
}: {
  airing: CalendarAiring;
  aired?: AiringAiredSummary;
  onOpen: (id: string) => void;
}) {
  const color = calProgramColor(airing.program);
  const title = airing.program ? airing.program.title : 'Programa eliminado';
  return (
    <button
      type="button"
      onClick={() => onOpen(airing.id)}
      className={`w-full overflow-hidden rounded-[2px] border-l-[3px] px-2 py-1.5 text-left leading-tight transition-colors hover:brightness-95 dark:hover:brightness-125 ${
        airing.skipped ? 'cal-skipped opacity-70' : ''
      }`}
      style={{ borderLeftColor: color, backgroundColor: calAlpha(color, 0.12) }}
      title={`${fmtRange(airing.startMin, airing.endMin)} · ${title}${
        airing.episode ? ` · ${episodeLabel(airing.episode)}` : airing.skipped ? ' · Cancelada' : ' · Sin episodio'
      }${aired ? ` · Emitido (${aired.count} registro${aired.count === 1 ? '' : 's'} as-run)` : ''}`}
    >
      <span className="flex items-baseline gap-1.5">
        <span className="shrink-0 font-mono text-[10.5px] font-bold tabular-nums text-slate-700 dark:text-slate-200">
          {fmtTime(airing.startMin)}
        </span>
        <span
          className={`min-w-0 flex-1 truncate text-[11.5px] font-semibold text-slate-900 dark:text-slate-50 ${
            airing.skipped ? 'line-through opacity-75' : ''
          }`}
        >
          {title}
        </span>
        {aired && (
          <span
            className="inline-flex shrink-0 items-center rounded-full bg-emerald-500/90 p-[1px] text-white"
            aria-label="Emitido"
            title={`Emitido según as-run (${aired.count} registro${aired.count === 1 ? '' : 's'}, ${aired.firstClock.slice(0, 5)}–${aired.lastClock.slice(0, 5)})`}
          >
            <Check className="h-2.5 w-2.5" />
          </span>
        )}
        {airing.kind === 'special' && (
          <Star className="h-2.5 w-2.5 shrink-0 fill-amber-400 text-amber-500" aria-label="Emisión especial" />
        )}
        {airing.hasClash && (
          <AlertTriangle className="h-3 w-3 shrink-0 text-orange-600 dark:text-orange-400" aria-label="Choque de horario" />
        )}
      </span>
      <span className="mt-0.5 flex items-baseline justify-between gap-2 pl-[36px]">
        <span className="min-w-0 flex-1">
          <EpisodeLine airing={airing} />
        </span>
        <span className="shrink-0 font-mono text-[9.5px] tabular-nums text-slate-500 dark:text-slate-400">
          {fmtTime(airing.startMin)}–{fmtTime(airing.endMin)}
        </span>
      </span>
    </button>
  );
}

export function CalendarMonthView({
  expansion,
  ym,
  todayIso,
  search,
  category,
  airedByAiring,
  onOpenAiring,
  onNewSpecial,
  onNewProgram,
  onClearFilters,
}: Props) {
  const [openDay, setOpenDay] = useState<string | null>(null);

  // Al cambiar de mes o de filtros, la ventana flotante no debe quedar abierta.
  useEffect(() => {
    setOpenDay(null);
  }, [ym]);

  useEffect(() => {
    if (!openDay) return undefined;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpenDay(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [openDay]);

  const visible = filterCalendarAirings(expansion.airings, search, category);
  const visByDate: Record<string, CalendarAiring[]> = {};
  for (const a of visible) (visByDate[a.date] = visByDate[a.date] || []).push(a);
  const dows = ['Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb', 'Dom'];
  const filtered = !!(search.trim() || category);

  const openDayAll = openDay ? expansion.byDate[openDay] ?? [] : [];
  const openDayVisible = openDay ? visByDate[openDay] ?? [] : [];
  const openDayActive = openDayAll.filter((a) => !a.skipped);
  const openDayAiredCount = openDayActive.filter((a) => airedByAiring?.get(a.id)).length;
  const openDayTotalMin = openDayActive.reduce((sum, a) => sum + a.durationMin, 0);

  return (
    <div className="flex flex-col">
      <div className="grid grid-cols-7 border-b border-slate-300 bg-slate-100 text-center text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:border-[#232D3E] dark:bg-[#121822] dark:text-slate-400">
        {dows.map((d, i) => (
          <div
            key={d}
            className={`py-1 ${i >= 5 ? 'bg-slate-200/60 dark:bg-[#0D1118]' : ''}`}
          >
            {d}
          </div>
        ))}
      </div>
      <div className="grid grid-cols-7 gap-px bg-slate-300 dark:bg-[#232D3E]">
        {expansion.grid.map((cell) => {
          if (!cell.inMonth) {
            return (
              <div
                key={cell.iso}
                className="min-h-[74px] bg-slate-100/70 p-1.5 dark:bg-[#0A0E14]"
                aria-hidden="true"
              >
                <span className="font-mono text-[11px] text-slate-400 dark:text-slate-600">
                  {Number(cell.iso.slice(8, 10))}
                </span>
              </div>
            );
          }
          const iso = cell.iso;
          const weekend = cell.dow === 0 || cell.dow === 6;
          const isToday = iso === todayIso;
          const list = visByDate[iso] || [];
          const all = expansion.byDate[iso] || [];
          const active = all.filter((a) => !a.skipped);
          const clashes = active.some((a) => a.hasClash);
          const missing = active.filter((a) => !a.episode).length;
          const totalMin = active.reduce((sum, a) => sum + a.durationMin, 0);
          const first = list[0];
          const summaryTitle =
            all.length > 0
              ? `${dayLong(iso)} · ${active.length} emisión${active.length === 1 ? '' : 'es'} · ${fmtDurMin(totalMin)}\n` +
                active
                  .slice(0, 12)
                  .map((a) => `${fmtTime(a.startMin)} ${a.program?.title ?? '¿?'}`)
                  .join('\n') +
                (active.length > 12 ? `\n… +${active.length - 12} más` : '')
              : `${dayLong(iso)} · Sin emisiones`;

          return (
            <section
              key={iso}
              role="button"
              tabIndex={0}
              onClick={() => setOpenDay(iso)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  setOpenDay(iso);
                }
              }}
              className={`group flex min-h-[74px] min-w-0 cursor-pointer flex-col gap-1 p-1.5 outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#2F6FED] ${
                weekend ? 'bg-slate-50/70 dark:bg-[#0C1118]' : 'bg-white dark:bg-[#0F141C]'
              } ${isToday ? 'ring-1 ring-inset ring-[#2F6FED]' : ''} hover:bg-blue-50/60 dark:hover:bg-[#131C2B]`}
              aria-label={dayLong(iso)}
              title={summaryTitle}
            >
              <div className="flex items-center gap-1.5">
                <span
                  className={`font-mono text-[12px] font-bold tabular-nums ${
                    isToday ? 'text-[#2F6FED] dark:text-[#6EA4FF]' : 'text-slate-800 dark:text-slate-100'
                  }`}
                >
                  {Number(iso.slice(8, 10))}
                </span>
                <span className="text-[9.5px] uppercase tracking-wide text-slate-400 dark:text-slate-500">
                  {CAL_DAY_PLURAL[cell.dow]}
                </span>
                {isToday && (
                  <span className="rounded-sm bg-[#2F6FED] px-1 text-[8.5px] font-bold uppercase tracking-wide text-white">
                    Hoy
                  </span>
                )}
                <span
                  className={`ml-auto font-mono text-[9.5px] tabular-nums ${
                    clashes ? 'font-bold text-orange-600 dark:text-orange-400' : 'text-slate-400 dark:text-slate-500'
                  }`}
                >
                  {active.length ? `${active.length} em.${clashes ? ' ⚠' : ''}` : '—'}
                </span>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    setOpenDay(null);
                    onNewSpecial(iso);
                  }}
                  className="rounded-sm border border-transparent p-0.5 text-slate-400 hover:border-slate-300 hover:text-slate-700 dark:hover:border-[#2B374C] dark:hover:text-slate-200"
                  title={`Añadir emisión especial el ${dayLong(iso)}`}
                  aria-label={`Añadir emisión especial el ${dayLong(iso)}`}
                >
                  <Plus className="h-3 w-3" />
                </button>
              </div>

              {/* Vista colapsada del día: barra proporcional + adelanto del primer bloque */}
              {all.length > 0 ? (
                <>
                  <div className="flex h-[5px] w-full gap-[1px] overflow-hidden rounded-[2px] bg-slate-200/70 dark:bg-[#1A2230]">
                    {active.slice(0, 24).map((a) => (
                      <span
                        key={a.id}
                        className={`h-full min-w-[2px] flex-1 ${a.skipped ? 'opacity-40' : ''}`}
                        style={{
                          backgroundColor: calProgramColor(a.program),
                          flexGrow: Math.max(1, a.durationMin),
                        }}
                      />
                    ))}
                  </div>
                  {list.length > 0 && first ? (
                    <div className="flex min-w-0 flex-col gap-[1px]">
                      <span className="flex min-w-0 items-baseline gap-1">
                        <span className="shrink-0 font-mono text-[9.5px] font-semibold tabular-nums text-slate-500 dark:text-slate-400">
                          {fmtTime(first.startMin)}
                        </span>
                        <span className="min-w-0 truncate text-[10.5px] font-semibold text-slate-800 dark:text-slate-100">
                          {first.program?.title ?? 'Programa eliminado'}
                        </span>
                      </span>
                      <span className="flex items-center gap-1 text-[9.5px] text-slate-500 dark:text-slate-400">
                        {list.length > 1 && <span>+{list.length - 1} más</span>}
                        {missing > 0 && (
                          <span className="font-semibold text-amber-700 dark:text-amber-300">
                            {missing} sin episodio
                          </span>
                        )}
                        {airedByAiring && active.some((a) => airedByAiring.get(a.id)) && (
                          <span className="inline-flex items-center gap-0.5 text-emerald-700 dark:text-emerald-400">
                            <Check className="h-2.5 w-2.5" />
                            emitido
                          </span>
                        )}
                      </span>
                    </div>
                  ) : (
                    <span className="text-[9.5px] italic text-slate-400 dark:text-slate-600">
                      {filtered ? 'Sin resultados con el filtro' : 'Ver detalle'}
                    </span>
                  )}
                </>
              ) : (
                <p className="text-[10px] italic text-slate-400 dark:text-slate-600">
                  {filtered && all.length ? 'Sin resultados con el filtro' : 'Sin emisiones'}
                </p>
              )}
            </section>
          );
        })}
      </div>

      {/* Ventana aérea del día seleccionado */}
      {openDay && (
        <div className="fixed inset-0 z-30 flex items-center justify-center p-3">
          <div
            className="absolute inset-0 bg-slate-900/25 backdrop-blur-[2px] dark:bg-black/50"
            onClick={() => setOpenDay(null)}
            aria-hidden="true"
          />
          <div
            className="relative z-10 flex max-h-[80vh] w-full max-w-md flex-col overflow-hidden rounded-[6px] border border-slate-300 bg-white/95 text-slate-900 shadow-2xl backdrop-blur dark:border-[#2B374C] dark:bg-[#10151E]/95 dark:text-slate-100"
            role="dialog"
            aria-label={`Emisiones del ${dayLong(openDay)}`}
          >
            <div className="flex shrink-0 items-start gap-2 border-b border-slate-300 px-3.5 py-2.5 dark:border-[#232D3E]">
              <div className="min-w-0">
                <p className="text-[10px] font-bold uppercase tracking-wider text-[#2F6FED] dark:text-[#6EA4FF]">
                  {openDay === todayIso ? 'Hoy · ' : ''}
                  {openDay.slice(0, 4)}
                </p>
                <h3 className="font-display text-base font-bold leading-tight">
                  {dayLong(openDay)}
                </h3>
                <p className="mt-0.5 text-[10.5px] text-slate-500 dark:text-slate-400">
                  {openDayActive.length > 0
                    ? `${openDayActive.length} emisión${openDayActive.length === 1 ? '' : 'es'} · ${fmtDurMin(openDayTotalMin)}${
                        openDayAiredCount > 0 ? ` · ${openDayAiredCount} con registro emitido` : ''
                      }`
                    : 'Sin emisiones'}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setOpenDay(null)}
                className="ml-auto rounded-[3px] p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-900 dark:hover:bg-[#1E2736] dark:hover:text-white"
                aria-label="Cerrar ventana del día"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto p-2.5">
              {openDayVisible.length > 0 ? (
                <div className="flex flex-col gap-1">
                  {openDayVisible.map((a) => (
                    <AiringRow
                      key={a.id}
                      airing={a}
                      aired={airedByAiring?.get(a.id)}
                      onOpen={onOpenAiring}
                    />
                  ))}
                </div>
              ) : openDayAll.length > 0 && filtered ? (
                <div className="flex flex-col items-center gap-2 p-4 text-center text-xs text-slate-500 dark:text-slate-400">
                  <b className="text-slate-800 dark:text-slate-100">Sin resultados con el filtro</b>
                  <p>Las emisiones de este día no coinciden con la búsqueda o la categoría.</p>
                  <button type="button" className={CAL_GHOST_BTN} onClick={onClearFilters}>
                    Limpiar filtros
                  </button>
                </div>
              ) : (
                <div className="flex flex-col items-center gap-2 p-4 text-center text-xs text-slate-500 dark:text-slate-400">
                  <b className="text-slate-800 dark:text-slate-100">Sin emisiones este día</b>
                  <p>Puedes añadir una emisión especial para esta fecha.</p>
                </div>
              )}
            </div>

            <div className="flex shrink-0 items-center justify-between gap-2 border-t border-slate-300 px-3.5 py-2 dark:border-[#232D3E]">
              <button
                type="button"
                className={CAL_PRIMARY_BTN}
                onClick={() => {
                  setOpenDay(null);
                  onNewSpecial(openDay);
                }}
              >
                <Plus className="h-3 w-3" />
                Emisión especial
              </button>
              <button type="button" className={CAL_GHOST_BTN} onClick={() => setOpenDay(null)}>
                Cerrar
              </button>
            </div>
          </div>
        </div>
      )}

      {expansion.airings.length > 0 && visible.length === 0 && (
        <div className="flex flex-col items-center gap-2 border-t border-slate-300 p-4 text-center text-xs text-slate-500 dark:border-[#232D3E] dark:text-slate-400">
          <b className="text-slate-800 dark:text-slate-100">
            Sin resultados en {monthLabelTitle(ym)}
          </b>
          <p>Ninguna emisión coincide con la búsqueda o la categoría seleccionada.</p>
          <button
            type="button"
            onClick={onClearFilters}
            className="rounded-[3px] border border-slate-300 bg-white px-2.5 py-1.5 text-[11px] font-semibold text-slate-700 dark:border-[#2B374C] dark:bg-[#161D29] dark:text-slate-200"
          >
            Limpiar filtros
          </button>
        </div>
      )}
      {expansion.airings.length === 0 && (
        <div className="flex flex-col items-center gap-2 border-t border-slate-300 p-5 text-center text-xs text-slate-500 dark:border-[#232D3E] dark:text-slate-400">
          <b className="text-slate-800 dark:text-slate-100">Sin emisiones en {monthLabelTitle(ym)}</b>
          <p>
            Crea un programa con sus episodios y añádele un horario semanal: la grilla se arma sola y
            cada emisión consume el siguiente episodio de la lista.
          </p>
          <button
            type="button"
            onClick={onNewProgram}
            className="rounded-[3px] border border-slate-300 bg-white px-2.5 py-1.5 text-[11px] font-semibold text-slate-700 dark:border-[#2B374C] dark:bg-[#161D29] dark:text-slate-200"
          >
            + Crear programa
          </button>
        </div>
      )}
    </div>
  );
}
