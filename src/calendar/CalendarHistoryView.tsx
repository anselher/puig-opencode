import { useMemo } from 'react';
import { Check, History, RefreshCw } from 'lucide-react';
import type { AsRunHistoryEntry } from '../types/playout';
import type { CalendarAiring } from '../utils/calendarEngine';
import {
  calPad2,
  dayLong,
  episodeLabel,
  findAiringForEntry,
  fmtTime,
  monthLabelTitle,
} from '../utils/calendarEngine';
import { calNormText, CAL_GHOST_BTN, CAL_PRIMARY_BTN } from './calendarUi';

interface Props {
  entries: AsRunHistoryEntry[];
  total: number;
  truncated: boolean;
  loading: boolean;
  error: string | null;
  ym: string;
  search: string;
  category: string;
  /** Emisiones del mes visible para vincular cada registro con su emisión. */
  airings: CalendarAiring[];
  onOpenAiring: (id: string) => void;
  onRefresh: () => void;
  onClearFilters: () => void;
}

function fmtDurSec(totalSec: number): string {
  const s = Math.max(0, Math.round(totalSec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) return `${h} h ${calPad2(m)} min`;
  if (m > 0) return `${m} min ${calPad2(r)} s`;
  return `${r} s`;
}

const EVENT_STYLES: Record<string, { label: string; cls: string }> = {
  PROGRAM: {
    label: 'PROGRAMA',
    cls: 'border-emerald-500/40 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300',
  },
  AD_POD: {
    label: 'TANDA',
    cls: 'border-amber-500/40 bg-amber-500/15 text-amber-700 dark:text-amber-300',
  },
  AD_AVAIL: {
    label: 'TANDA',
    cls: 'border-amber-500/40 bg-amber-500/15 text-amber-700 dark:text-amber-300',
  },
  SLATE_FILL: {
    label: 'SLATE',
    cls: 'border-slate-400/50 bg-slate-500/15 text-slate-600 dark:text-slate-300',
  },
  SCTE35_CUE_OUT: {
    label: 'CUE-OUT',
    cls: 'border-orange-500/40 bg-orange-500/15 text-orange-700 dark:text-orange-300',
  },
  SCTE35_CUE_IN: {
    label: 'CUE-IN',
    cls: 'border-orange-500/40 bg-orange-500/15 text-orange-700 dark:text-orange-300',
  },
  LOOP_SWITCH: {
    label: 'LOOP',
    cls: 'border-red-500/40 bg-red-500/15 text-red-700 dark:text-red-300',
  },
  EXTERNAL_AD_SERVED: {
    label: 'AD EXT',
    cls: 'border-sky-500/40 bg-sky-500/15 text-sky-700 dark:text-sky-300',
  },
  EXTERNAL_AD_FALLBACK: {
    label: 'AD FALLBACK',
    cls: 'border-amber-500/40 bg-amber-500/15 text-amber-700 dark:text-amber-300',
  },
};

function eventMeta(type: string): { label: string; cls: string } {
  return (
    EVENT_STYLES[type] ?? {
      label: type.replace(/_/g, ' '),
      cls: 'border-slate-400/50 bg-slate-500/10 text-slate-600 dark:text-slate-300',
    }
  );
}

function statusMeta(status: string): { label: string; cls: string } {
  if (status === 'FALLBACK') {
    return {
      label: 'FALLBACK',
      cls: 'border-amber-500/50 bg-amber-500/15 text-amber-700 dark:text-amber-300',
    };
  }
  if (status === 'TRIMMED') {
    return {
      label: 'RECORTADO',
      cls: 'border-sky-500/50 bg-sky-500/15 text-sky-700 dark:text-sky-300',
    };
  }
  return {
    label: 'EMITIDO',
    cls: 'border-emerald-500/50 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300',
  };
}

export function CalendarHistoryView({
  entries,
  total,
  truncated,
  loading,
  error,
  ym,
  search,
  category,
  airings,
  onOpenAiring,
  onRefresh,
  onClearFilters,
}: Props) {
  const rows = useMemo(() => {
    const q = calNormText(search).trim();
    const out: Array<{ entry: AsRunHistoryEntry; match: CalendarAiring | null }> = [];
    for (const entry of entries) {
      const match = findAiringForEntry(entry, airings);
      if (category && (!match || match.program?.category !== category)) continue;
      if (q) {
        const hay = calNormText(
          [
            entry.title,
            entry.programTitle,
            entry.assetTitle || '',
            entry.eventType,
            entry.status,
            entry.clock,
            match?.program?.title ?? '',
            match ? episodeLabel(match.episode) : '',
            match?.note ?? '',
          ].join(' ')
        );
        if (!q.split(/\s+/).every((tok) => hay.includes(tok))) continue;
      }
      out.push({ entry, match });
    }
    return out;
  }, [entries, airings, search, category]);

  const grouped = useMemo(() => {
    const byDate = new Map<string, Array<{ entry: AsRunHistoryEntry; match: CalendarAiring | null }>>();
    for (const row of rows) {
      const list = byDate.get(row.entry.date);
      if (list) list.push(row);
      else byDate.set(row.entry.date, [row]);
    }
    return Array.from(byDate.entries())
      .sort((a, b) => (a[0] < b[0] ? 1 : a[0] > b[0] ? -1 : 0))
      .map(([date, list]) => ({
        date,
        list: [...list].sort((x, y) => {
          if (x.entry.secOfDay !== y.entry.secOfDay) return x.entry.secOfDay - y.entry.secOfDay;
          return x.entry.timestamp < y.entry.timestamp ? -1 : 1;
        }),
        totalSec: list.reduce((s, r) => s + r.entry.durationSec, 0),
      }));
  }, [rows]);

  const filtered = !!(search.trim() || category);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-slate-300 bg-slate-100 px-3 py-1.5 dark:border-[#232D3E] dark:bg-[#121822]">
        <span className="inline-flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wide text-slate-700 dark:text-slate-200">
          <History className="h-3.5 w-3.5" />
          Historial de emisión (as-run) · {monthLabelTitle(ym)}
        </span>
        <div className="flex items-center gap-2">
          <span className="text-[10px] text-slate-500 dark:text-slate-400">
            {loading
              ? 'Sincronizando…'
              : `${total} registro${total === 1 ? '' : 's'} en el mes${
                  truncated ? ` · se muestran los últimos ${entries.length}` : ''
                }`}
          </span>
          <button
            type="button"
            onClick={onRefresh}
            disabled={loading}
            className={`${CAL_GHOST_BTN} !py-1`}
            title="Recargar historial de emisión"
          >
            <RefreshCw className={`h-3 w-3 ${loading ? 'animate-spin' : ''}`} />
            Actualizar
          </button>
        </div>
      </div>

      {error && (
        <div className="m-3 rounded-[3px] border border-red-300 bg-red-50 px-3 py-2 text-[11px] font-semibold text-red-700 dark:border-red-500/50 dark:bg-red-950/50 dark:text-red-200">
          No se pudo cargar el historial: {error}
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-auto">
        {grouped.map((day) => (
          <section key={day.date} className="border-b border-slate-300 dark:border-[#232D3E]">
            <header className="sticky top-0 z-10 flex flex-wrap items-center justify-between gap-2 border-b border-slate-300 bg-[#DFE5EE] px-3 py-1 text-[11px] dark:border-[#232D3E] dark:bg-[#161D28]">
              <span className="font-bold text-slate-900 dark:text-slate-100">
                {dayLong(day.date)} de {day.date.slice(0, 4)}
              </span>
              <span className="font-mono text-[10px] tabular-nums text-slate-600 dark:text-slate-300">
                {day.list.length} registro{day.list.length === 1 ? '' : 's'} ·{' '}
                {fmtDurSec(day.totalSec)}
              </span>
            </header>
            <div className="divide-y divide-slate-100 dark:divide-[#1B2433]">
              {day.list.map(({ entry, match }) => {
                const ev = eventMeta(entry.eventType);
                const st = statusMeta(entry.status);
                return (
                  <div
                    key={entry.id}
                    className="flex flex-wrap items-center gap-x-2.5 gap-y-1 px-3 py-1.5 text-[11px] hover:bg-slate-50 dark:hover:bg-[#121822]"
                  >
                    <span className="w-[62px] shrink-0 font-mono font-bold tabular-nums text-slate-800 dark:text-slate-100">
                      {entry.clock.slice(0, 5)}
                      <span className="text-[9.5px] font-normal text-slate-400 dark:text-slate-500">
                        :{entry.clock.slice(6, 8)}
                      </span>
                    </span>
                    <span
                      className={`w-[86px] shrink-0 truncate rounded-[2px] border px-1 py-0.5 text-center text-[8.5px] font-bold uppercase tracking-wide ${ev.cls}`}
                      title={entry.eventType}
                    >
                      {ev.label}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-baseline gap-x-2">
                        <span className="truncate font-semibold text-slate-900 dark:text-slate-50">
                          {entry.title}
                        </span>
                        {entry.programTitle && entry.programTitle !== entry.title && (
                          <span className="truncate text-[10px] text-slate-500 dark:text-slate-400">
                            {entry.programTitle}
                          </span>
                        )}
                      </div>
                      {match && (
                        <button
                          type="button"
                          onClick={() => onOpenAiring(match.id)}
                          className="mt-0.5 inline-flex max-w-full items-center gap-1 rounded-[2px] border border-[#2F6FED]/40 bg-[#2F6FED]/10 px-1.5 py-0.5 text-left text-[9.5px] font-semibold text-[#2F6FED] hover:bg-[#2F6FED]/20 dark:text-[#7FB0FF]"
                          title="Ver la emisión en el calendario"
                        >
                          <Check className="h-2.5 w-2.5 shrink-0" />
                          <span className="truncate">
                            {match.program?.title ?? 'Calendario'}
                            {match.episode ? ` · ${episodeLabel(match.episode)}` : ''}
                            {match.kind === 'special' ? ' · Especial' : ''}
                            <span className="ml-1 font-normal opacity-80">
                              ({fmtTime(match.startMin)}–{fmtTime(match.endMin)})
                            </span>
                          </span>
                        </button>
                      )}
                    </div>
                    <span className="w-[86px] shrink-0 text-right font-mono tabular-nums text-slate-600 dark:text-slate-300">
                      {fmtDurSec(entry.durationSec)}
                    </span>
                    <span
                      className={`w-[84px] shrink-0 truncate rounded-[2px] border px-1 py-0.5 text-center text-[8.5px] font-bold uppercase tracking-wide ${st.cls}`}
                    >
                      {st.label}
                    </span>
                  </div>
                );
              })}
            </div>
          </section>
        ))}

        {loading && entries.length === 0 && (
          <p className="p-6 text-center text-xs text-slate-500 dark:text-slate-400">
            Cargando historial de emisión…
          </p>
        )}

        {!loading && !error && entries.length === 0 && (
          <div className="flex flex-col items-center gap-2 p-6 text-center text-xs text-slate-500 dark:text-slate-400">
            <History className="h-6 w-6 text-slate-400" />
            <b className="text-slate-800 dark:text-slate-100">
              Sin registros de emisión en {monthLabelTitle(ym)}
            </b>
            <p>
              El historial se alimenta del as-run de la plataforma (ítems que ya terminaron de
              emitirse en parrilla o en el loop de contingencia).
            </p>
          </div>
        )}

        {!loading && !error && entries.length > 0 && rows.length === 0 && (
          <div className="flex flex-col items-center gap-2 p-6 text-center text-xs text-slate-500 dark:text-slate-400">
            <b className="text-slate-800 dark:text-slate-100">Sin resultados con el filtro</b>
            <p>Ningún registro del mes coincide con la búsqueda o la categoría seleccionada.</p>
            <button type="button" className={CAL_PRIMARY_BTN} onClick={onClearFilters}>
              Limpiar filtros
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
