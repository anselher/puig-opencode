import { AlertTriangle, Check, Plus, Star } from 'lucide-react';
import type { CalendarMonthExpansion, CalendarAiring, AiringAiredSummary } from '../utils/calendarEngine';
import {
  CAL_DAY_PLURAL,
  calProgramColor,
  dayLong,
  episodeLabel,
  filterCalendarAirings,
  fmtTime,
  monthLabelTitle,
} from '../utils/calendarEngine';
import { calAlpha } from './calendarUi';

interface Props {
  expansion: CalendarMonthExpansion;
  ym: string;
  todayIso: string;
  search: string;
  category: string;
  density: 'detalle' | 'compacta';
  airedByAiring?: Map<string, AiringAiredSummary>;
  onOpenAiring: (id: string) => void;
  onNewSpecial: (date: string) => void;
  onNewProgram: () => void;
  onClearFilters: () => void;
}

function EpisodeLine({ airing, compact }: { airing: CalendarAiring; compact: boolean }) {
  if (airing.skipped) {
    return (
      <span className="truncate text-[10px] italic text-slate-500 dark:text-slate-400">
        Cancelada{airing.note ? ` · ${airing.note}` : ''}
      </span>
    );
  }
  if (compact) return null;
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
  density,
  aired,
  onOpen,
}: {
  airing: CalendarAiring;
  density: 'detalle' | 'compacta';
  aired?: AiringAiredSummary;
  onOpen: (id: string) => void;
}) {
  const color = calProgramColor(airing.program);
  const title = airing.program ? airing.program.title : 'Programa eliminado';
  const compact = density === 'compacta';
  return (
    <button
      type="button"
      onClick={() => onOpen(airing.id)}
      className={`group w-full overflow-hidden rounded-[2px] border-l-[3px] px-1.5 text-left leading-tight transition-colors hover:brightness-95 dark:hover:brightness-125 ${
        compact ? 'py-[2px]' : 'py-1'
      } ${airing.skipped ? 'cal-skipped opacity-70' : ''}`}
      style={{
        borderLeftColor: color,
        backgroundColor: calAlpha(color, compact ? 0.14 : 0.12),
      }}
      title={`${fmtTime(airing.startMin)}–${fmtTime(airing.endMin)} · ${title}${
        airing.episode ? ` · ${episodeLabel(airing.episode)}` : airing.skipped ? ' · Cancelada' : ' · Sin episodio'
      }${aired ? ` · Emitido (${aired.count} registro${aired.count === 1 ? '' : 's'} as-run)` : ''}`}
    >
      <span className="flex items-baseline gap-1.5">
        <span className="shrink-0 font-mono text-[10px] font-bold tabular-nums text-slate-700 dark:text-slate-200">
          {fmtTime(airing.startMin)}
        </span>
        <span
          className={`min-w-0 flex-1 truncate text-[11px] font-semibold text-slate-900 dark:text-slate-50 ${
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
      <span className="block pl-[34px]">
        <EpisodeLine airing={airing} compact={compact} />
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
  density,
  airedByAiring,
  onOpenAiring,
  onNewSpecial,
  onNewProgram,
  onClearFilters,
}: Props) {
  const visible = filterCalendarAirings(expansion.airings, search, category);
  const visByDate: Record<string, CalendarAiring[]> = {};
  for (const a of visible) (visByDate[a.date] = visByDate[a.date] || []).push(a);
  const dows = ['Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb', 'Dom'];
  const filtered = !!(search.trim() || category);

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
                className="min-h-[104px] bg-slate-100/70 p-1.5 dark:bg-[#0A0E14]"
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
          const hasMissing = active.some((a) => !a.episode);
          return (
            <section
              key={iso}
              className={`flex min-h-[104px] min-w-0 flex-col gap-1 p-1.5 ${
                weekend ? 'bg-slate-50/70 dark:bg-[#0C1118]' : 'bg-white dark:bg-[#0F141C]'
              } ${isToday ? 'ring-1 ring-inset ring-[#2F6FED]' : ''}`}
              aria-label={dayLong(iso)}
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
                  onClick={() => onNewSpecial(iso)}
                  className="rounded-sm border border-transparent p-0.5 text-slate-400 hover:border-slate-300 hover:text-slate-700 dark:hover:border-[#2B374C] dark:hover:text-slate-200"
                  title={`Añadir emisión especial el ${dayLong(iso)}`}
                  aria-label={`Añadir emisión especial el ${dayLong(iso)}`}
                >
                  <Plus className="h-3 w-3" />
                </button>
              </div>
              <div className={`flex min-w-0 flex-col ${density === 'compacta' ? 'gap-[2px]' : 'gap-1'}`}>
                {list.length > 0 ? (
                  list.map((a) => (
                    <AiringRow
                      key={a.id}
                      airing={a}
                      density={density}
                      aired={airedByAiring?.get(a.id)}
                      onOpen={onOpenAiring}
                    />
                  ))
                ) : (
                  <p className="px-1 text-[10px] italic text-slate-400 dark:text-slate-600">
                    {all.length && filtered ? 'Sin resultados con el filtro' : 'Sin emisiones'}
                  </p>
                )}
              </div>
              {hasMissing && density === 'detalle' && (
                <span className="mt-auto text-[9px] font-semibold uppercase tracking-wide text-amber-700 dark:text-amber-300">
                  {active.filter((a) => !a.episode).length} sin episodio
                </span>
              )}
            </section>
          );
        })}
      </div>
      {expansion.airings.length > 0 && visible.length === 0 && (
        <div className="flex flex-col items-center gap-2 border-t border-slate-300 p-4 text-center text-xs text-slate-500 dark:border-[#232D3E] dark:text-slate-400">
          <b className="text-slate-800 dark:text-slate-100">
            Sin resultados en {monthLabelTitle(ym)}
          </b>
          <p>Ninguna emisión coincide con la búsqueda o la categoría seleccionada.</p>
          <button type="button" onClick={onClearFilters} className={btnClear}>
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
          <button type="button" onClick={onNewProgram} className={btnClear}>
            + Crear programa
          </button>
        </div>
      )}
    </div>
  );
}

const btnClear =
  'rounded-[3px] border border-slate-300 dark:border-[#2B374C] bg-white dark:bg-[#161D29] px-2.5 py-1.5 text-[11px] font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-[#1E2736]';
