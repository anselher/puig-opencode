import { Clock, Pencil, Plus } from 'lucide-react';
import type { CalendarProgram, CalendarRule, CalendarStore } from '../types/playout';
import type { CalendarAiring, CalendarMonthExpansion } from '../utils/calendarEngine';
import {
  CAL_DAY_ORDER,
  calProgramColor,
  daysLabel,
  episodeLabel,
  filterCalendarAirings,
  fmtTime,
  monthLabel,
  toMin,
} from '../utils/calendarEngine';
import { calAlpha, CAL_GHOST_BTN, CAL_PRIMARY_BTN, calNormText } from './calendarUi';

interface Props {
  calendar: CalendarStore;
  expansion: CalendarMonthExpansion;
  ym: string;
  todayIso: string;
  search: string;
  category: string;
  onEditProgram: (programId: string) => void;
  onNewProgram: () => void;
  onNewRule: (programId?: string) => void;
  onEditRule: (ruleId: string) => void;
  onClearFilters: () => void;
}

function SchedPill({
  rule,
  onClick,
}: {
  rule: CalendarRule;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="inline-flex items-baseline gap-1.5 rounded-[3px] border border-slate-300 bg-slate-50 px-1.5 py-0.5 text-left hover:border-[#2F6FED] dark:border-[#2B374C] dark:bg-[#121822]"
      title="Editar horario"
    >
      <b className="font-mono text-[11.5px] font-bold tabular-nums text-slate-900 dark:text-slate-100">
        {fmtTime(rule.startMin)}–{fmtTime(Math.min(1440, rule.startMin + rule.durationMin))}
      </b>
      <small className="text-[9.5px] uppercase tracking-wide text-slate-500 dark:text-slate-400">
        {daysLabel(rule.days)}
      </small>
    </button>
  );
}

function ProgramCard({
  program,
  rules,
  mine,
  ym,
  onEditProgram,
  onNewRule,
  onEditRule,
}: {
  program: CalendarProgram;
  rules: CalendarRule[];
  mine: CalendarAiring[];
  ym: string;
  onEditProgram: (id: string) => void;
  onNewRule: (programId?: string) => void;
  onEditRule: (ruleId: string) => void;
}) {
  const color = calProgramColor(program);
  const active = mine.filter((a) => !a.skipped);
  const missing = active.filter((a) => !a.episode).length;
  const overrides = active.filter((a) => a.isOverride).length;
  const skipped = mine.filter((a) => a.skipped).length;
  const eps = program.episodes;
  const preview = eps.slice(0, 5);

  return (
    <article
      className="relative flex min-w-0 flex-col overflow-hidden rounded-[3px] border border-slate-300 bg-white pl-2 dark:border-[#232D3E] dark:bg-[#0F141C]"
      style={{ boxShadow: `inset 4px 0 0 ${color}` }}
    >
      <div className="flex flex-col gap-1.5 p-2.5 pl-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span
            className="rounded-[2px] px-1.5 py-0.5 text-[9.5px] font-bold uppercase tracking-wide"
            style={{ backgroundColor: calAlpha(color, 0.18), color }}
          >
            {program.category || 'Sin categoría'}
          </span>
          <span className="ml-auto font-mono text-[10px] uppercase tracking-wide text-slate-500 dark:text-slate-400">
            {eps.length} {eps.length === 1 ? 'episodio' : 'episodios'}
          </span>
        </div>
        <h3 className="font-display text-sm font-bold leading-tight text-slate-900 dark:text-slate-50">
          {program.title}
        </h3>
        {program.description && (
          <p className="line-clamp-2 text-[11px] leading-snug text-slate-600 dark:text-slate-300">
            {program.description}
          </p>
        )}
        <div className="flex flex-wrap gap-1">
          {rules.length > 0 ? (
            rules.map((r) => (
              <SchedPill key={r.id} rule={r} onClick={() => onEditRule(r.id)} />
            ))
          ) : mine.length > 0 ? (
            <span className="rounded-[3px] border border-dashed border-slate-300 px-1.5 py-0.5 text-[10px] text-slate-500 dark:border-[#2B374C] dark:text-slate-400">
              Solo emisiones especiales
            </span>
          ) : (
            <span className="rounded-[3px] border border-dashed border-amber-400/70 px-1.5 py-0.5 text-[10px] font-semibold text-amber-700 dark:border-amber-500/40 dark:text-amber-300">
              Sin horario semanal · no se emite
            </span>
          )}
        </div>
        <div className="flex flex-wrap gap-1">
          {preview.length > 0 ? (
            <>
              {preview.map((e) => (
                <span
                  key={e.id}
                  className="rounded-[2px] border border-slate-200 bg-slate-50 px-1.5 py-0.5 font-mono text-[9.5px] text-slate-600 dark:border-[#232D3E] dark:bg-[#121822] dark:text-slate-300"
                  title={episodeLabel(e)}
                >
                  {e.number || '•'}
                </span>
              ))}
              {eps.length > preview.length && (
                <span className="rounded-[2px] border border-slate-200 px-1.5 py-0.5 font-mono text-[9.5px] text-slate-500 dark:border-[#232D3E] dark:text-slate-400">
                  +{eps.length - preview.length}
                </span>
              )}
            </>
          ) : (
            <span className="text-[10px] italic text-amber-700 dark:text-amber-300">
              Aún no tiene episodios
            </span>
          )}
        </div>
        <div className="mt-1 flex flex-wrap gap-x-2 gap-y-0.5 border-t border-dashed border-slate-200 pt-1.5 text-[10px] text-slate-500 dark:border-[#232D3E] dark:text-slate-400">
          {mine.length === 0 ? (
            <span>Sin emisiones en {monthLabel(ym)}</span>
          ) : (
            <>
              <span>
                Este mes: <b className="text-slate-800 dark:text-slate-100">{active.length}</b>{' '}
                {active.length === 1 ? 'emisión' : 'emisiones'}
              </span>
              <span className={missing ? 'font-semibold text-amber-700 dark:text-amber-300' : ''}>
                <b>{missing}</b> sin episodio
              </span>
              {overrides > 0 && (
                <span>
                  <b>{overrides}</b> fijada{overrides === 1 ? '' : 's'}
                </span>
              )}
              {skipped > 0 && (
                <span>
                  <b>{skipped}</b> cancelada{skipped === 1 ? '' : 's'}
                </span>
              )}
            </>
          )}
        </div>
        <div className="mt-1 flex flex-wrap gap-1.5">
          <button type="button" className={CAL_GHOST_BTN} onClick={() => onEditProgram(program.id)}>
            <Pencil className="h-3 w-3" />
            Episodios
          </button>
          <button type="button" className={CAL_PRIMARY_BTN} onClick={() => onNewRule(program.id)}>
            <Plus className="h-3 w-3" />
            Horario
          </button>
        </div>
      </div>
    </article>
  );
}

export function CalendarProgramsView({
  calendar,
  expansion,
  ym,
  search,
  category,
  onEditProgram,
  onNewProgram,
  onNewRule,
  onEditRule,
  onClearFilters,
}: Props) {
  if (calendar.programs.length === 0) {
    return (
      <div className="flex flex-col items-center gap-2 p-8 text-center text-xs text-slate-500 dark:text-slate-400">
        <Clock className="h-6 w-6 text-slate-400" />
        <b className="text-sm text-slate-800 dark:text-slate-100">Tu calendario está vacío</b>
        <p className="max-w-md">
          Crea tu primer programa con sus episodios (desde clips de la videoteca, segmentos de un clip
          o contenedores ya armados) y luego asígnale un horario semanal. La grilla mensual y la
          parrilla diaria se arman solas.
        </p>
        <button type="button" className={CAL_PRIMARY_BTN} onClick={onNewProgram}>
          <Plus className="h-3.5 w-3.5" />
          Crear el primer programa
        </button>
      </div>
    );
  }

  const q = calNormText(search).trim();
  const cat = category || '';
  const list = calendar.programs.filter((p) => {
    if (cat && p.category !== cat) return false;
    if (!q) return true;
    const hay = calNormText(
      [p.title, p.category, p.description || '', ...p.episodes.map((e) => `${e.number} ${e.title} ${e.synopsis || ''}`)].join(' ')
    );
    return q.split(/\s+/).every((tok) => hay.includes(tok));
  });

  if (list.length === 0) {
    return (
      <div className="flex flex-col items-center gap-2 p-6 text-center text-xs text-slate-500 dark:text-slate-400">
        <b className="text-slate-800 dark:text-slate-100">Sin resultados</b>
        <p>Ningún programa coincide con la búsqueda o la categoría seleccionada.</p>
        <button type="button" className={CAL_GHOST_BTN} onClick={onClearFilters}>
          Limpiar filtros
        </button>
      </div>
    );
  }

  return (
    <div className="grid grid-cols-[repeat(auto-fill,minmax(270px,1fr))] gap-2 p-2">
      {list.map((p) => (
        <ProgramCard
          key={p.id}
          program={p}
          rules={calendar.rules.filter((r) => r.programId === p.id)}
          mine={filterCalendarAirings(
            expansion.airings.filter((a) => a.programId === p.id),
            '',
            ''
          )}
          ym={ym}
          onEditProgram={onEditProgram}
          onNewRule={onNewRule}
          onEditRule={onEditRule}
        />
      ))}
    </div>
  );
}

/** Ordena días de la semana como Lun..Dom (para editores). */
export function sortCalendarDays(days: number[]): number[] {
  const set = new Set(days);
  return CAL_DAY_ORDER.filter((d) => set.has(d));
}

export function ruleStartFromHHMM(value: string): number {
  return toMin(value);
}
