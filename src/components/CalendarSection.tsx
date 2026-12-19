import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  Download,
  Plus,
  Search,
  X,
} from 'lucide-react';
import type {
  AsRunHistoryEntry,
  CalendarException,
  CalendarProgram,
  CalendarRule,
  CalendarStore,
  LabWorkspaceState,
} from '../types/playout';
import { getChannelClockParts } from '../utils/channelClock';
import { playoutApi } from '../api/playoutClient';
import {
  addDays,
  buildAiredSummaryMap,
  CAL_MONTHS,
  CAL_MONTHS_SHORT,
  calUid,
  computeCalendarMonth,
  computeCalendarWeek,
  emptyCalendar,
  findRuleException,
  monthAdd,
  monthEndISO,
  monthLabel,
  monthLabelTitle,
  monthOf,
  monthStartISO,
  weekRange,
  type AiringAiredSummary,
  type CalendarAiring,
} from '../utils/calendarEngine';
import { mergeCategoryCatalog } from '../utils/categories';
import {
  CAL_GHOST_BTN,
  CAL_INPUT_CLS,
  CAL_LABEL_CLS,
  CAL_PANEL_CLS,
  CAL_PRIMARY_BTN,
} from '../calendar/calendarUi';
import { CalendarMonthView } from '../calendar/CalendarMonthView';
import { CalendarWeekView } from '../calendar/CalendarWeekView';
import { CalendarProgramsView } from '../calendar/CalendarProgramsView';
import { CalendarHistoryView } from '../calendar/CalendarHistoryView';
import { CalendarAiringDrawer } from '../calendar/CalendarAiringDrawer';
import { CalendarProgramModal } from '../calendar/CalendarProgramModal';
import { CalendarRuleModal } from '../calendar/CalendarRuleModal';
import { CalendarExceptionModal } from '../calendar/CalendarExceptionModal';

interface CalendarSectionProps {
  state: LabWorkspaceState;
  onSaveCalendar: (calendar: CalendarStore) => Promise<boolean>;
  onImportCalendar: (options?: { daysBack?: number }) => Promise<boolean>;
  busy: boolean;
}

type CalendarView = 'mes' | 'semana' | 'programas' | 'historial';

type ModalState =
  | { kind: 'program'; programId?: string }
  | { kind: 'rule'; ruleId?: string; presetProgramId?: string }
  | {
      kind: 'exception';
      exceptionId?: string;
      presetType?: 'special' | 'skip' | 'episode';
      presetDate?: string;
      presetRuleId?: string;
      presetProgramId?: string;
    }
  | { kind: 'sequence' }
  | { kind: 'import' }
  | null;

function weekTitleText(startISO: string, endISO: string): string {
  const da = Number(startISO.slice(8, 10));
  const db = Number(endISO.slice(8, 10));
  const ma = Number(startISO.slice(5, 7));
  const mb = Number(endISO.slice(5, 7));
  const ya = startISO.slice(0, 4);
  const yb = endISO.slice(0, 4);
  if (ya === yb && ma === mb) return `${da} – ${db} de ${CAL_MONTHS[ma - 1]} ${ya}`;
  if (ya === yb) {
    return `${da} ${CAL_MONTHS_SHORT[ma - 1]} – ${db} ${CAL_MONTHS_SHORT[mb - 1]} ${ya}`;
  }
  return `${da} ${CAL_MONTHS_SHORT[ma - 1]} ${ya} – ${db} ${CAL_MONTHS_SHORT[mb - 1]} ${yb}`;
}

function fmtStamp(iso: string | undefined, tz?: string): string {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleString('es-VE', {
      timeZone: tz,
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
  } catch {
    return iso.replace('T', ' ').slice(0, 16);
  }
}

function fmtHistoryDuration(totalSec: number): string {
  const s = Math.max(0, Math.round(totalSec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return `${h} h ${String(m).padStart(2, '0')} min`;
  return `${m} min`;
}

export function CalendarSection({ state, onSaveCalendar, onImportCalendar, busy }: CalendarSectionProps) {
  // Fallback defensivo: si el navegador tiene el bundle nuevo antes de que el
  // servidor exponga `calendar`, la sección se muestra vacía en vez de romper.
  const cal = state.calendar ?? emptyCalendar();
  const tz = state.metadataConfig.channelTimezone;
  const clockNow = getChannelClockParts(tz, new Date());
  const todayIso = clockNow.dateIso;
  const nowMin = clockNow.minOfDay;

  const [view, setView] = useState<CalendarView>('mes');
  const [ym, setYm] = useState<string>(() => monthOf(todayIso));
  const [weekDate, setWeekDate] = useState<string>(todayIso);
  const [search, setSearch] = useState('');
  const [category, setCategory] = useState('');
  const [openAiringId, setOpenAiringId] = useState<string | null>(null);
  const [modal, setModal] = useState<ModalState>(null);
  const [sequenceDraft, setSequenceDraft] = useState<string>(cal.sequenceStart ?? todayIso);
  const [seqError, setSeqError] = useState<string | null>(null);
  const [importDaysBack, setImportDaysBack] = useState<number>(30);
  const [pendingRuleProgramId, setPendingRuleProgramId] = useState<string | null>(null);

  // Contexto de la parrilla diaria: el calendario muestra también los bloques
  // añadidos/editados directamente en STUDIO → Programación (lab/grids/).
  const gridCtx = useMemo(
    () => ({
      calendar: cal,
      programs: state.programs,
      gridsByDate: state.gridsByDate ?? {},
    }),
    [cal, state.programs, state.gridsByDate]
  );
  const monthData = useMemo(() => computeCalendarMonth(cal, ym, gridCtx), [cal, ym, gridCtx]);
  const weekData = useMemo(
    () => computeCalendarWeek(cal, weekDate, gridCtx),
    [cal, weekDate, gridCtx]
  );
  const activeData = view === 'semana' ? weekData : monthData;
  const stats = activeData.stats;

  const categories = useMemo(
    () =>
      mergeCategoryCatalog(state.categories ?? [], [
        ...cal.programs.map((p) => p.category),
        ...state.programs.map((p) => p.category),
      ]),
    [state.categories, cal.programs, state.programs]
  );

  // Historial de emisión (as-run) de la plataforma para el rango visible: se
  // refresca al cambiar de fecha/vista y cuando entra un registro nuevo.
  const [history, setHistory] = useState<AsRunHistoryEntry[]>([]);
  const [historyTotal, setHistoryTotal] = useState(0);
  const [historyTruncated, setHistoryTruncated] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [historyNonce, setHistoryNonce] = useState(0);

  const historyRange = useMemo(() => {
    if (view === 'semana') {
      const w = weekRange(weekDate);
      return { from: w.start, to: w.end };
    }
    return { from: monthStartISO(ym), to: monthEndISO(ym) };
  }, [view, ym, weekDate]);

  const latestAsRunId = state.asRunLog[0]?.id ?? '';
  const scheduleStamp = state.schedule?.compiledAt ?? '';
  useEffect(() => {
    let cancelled = false;
    setHistoryLoading(true);
    playoutApi
      .getAsRunHistory({ from: historyRange.from, to: historyRange.to, limit: 6000 })
      .then((res) => {
        if (cancelled) return;
        setHistory(res.entries);
        setHistoryTotal(res.total);
        setHistoryTruncated(res.truncated);
        setHistoryError(null);
      })
      .catch((err) => {
        if (cancelled) return;
        setHistoryError((err as Error).message || 'No se pudo cargar el historial.');
      })
      .finally(() => {
        if (!cancelled) setHistoryLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [historyRange.from, historyRange.to, latestAsRunId, scheduleStamp, historyNonce]);

  const airedByAiring = useMemo(() => {
    const merged = new Map<string, AiringAiredSummary>();
    for (const [id, summary] of buildAiredSummaryMap(monthData.airings, history)) {
      merged.set(id, summary);
    }
    for (const [id, summary] of buildAiredSummaryMap(weekData.airings, history)) {
      if (!merged.has(id)) merged.set(id, summary);
    }
    return merged;
  }, [history, monthData, weekData]);

  const historyDays = useMemo(() => new Set(history.map((e) => e.date)).size, [history]);
  const historyDurSec = useMemo(
    () => Math.round(history.reduce((sum, e) => sum + e.durationSec, 0)),
    [history]
  );

  const airing: CalendarAiring | null = openAiringId
    ? monthData.airingById.get(openAiringId) ?? weekData.airingById.get(openAiringId) ?? null
    : null;
  const dayAirings = airing
    ? monthData.byDate[airing.date] ?? weekData.byDate[airing.date] ?? []
    : [];

  /* ---- Persistencia (cada acción envía el calendario completo) ----------- */

  const commit = (next: CalendarStore): Promise<boolean> =>
    onSaveCalendar({ ...next, updatedAt: new Date().toISOString() });

  const handleSaveProgram = async (program: CalendarProgram): Promise<boolean> => {
    const exists = cal.programs.some((p) => p.id === program.id);
    const nextPrograms = exists
      ? cal.programs.map((p) => (p.id === program.id ? program : p))
      : [...cal.programs, program];
    const ok = await commit({ ...cal, programs: nextPrograms });
    if (ok && !exists) {
      // Un programa recién creado todavía no tiene emisiones: al cerrar su
      // ficha se abre el horario para que quede programado en el acto.
      setPendingRuleProgramId(program.id);
    }
    return ok;
  };

  useEffect(() => {
    if (!pendingRuleProgramId) return;
    if (!cal.programs.some((p) => p.id === pendingRuleProgramId)) return;
    const id = pendingRuleProgramId;
    setPendingRuleProgramId(null);
    setModal({ kind: 'rule', presetProgramId: id });
  }, [pendingRuleProgramId, cal.programs]);

  // Programas guardados que todavía no tienen horario ni emisiones: no se
  // pintan en la grilla; se avisa con acceso directo a crearles horario.
  const unprogrammedPrograms = useMemo(() => {
    const used = new Set<string>();
    for (const r of cal.rules) used.add(r.programId);
    for (const x of cal.exceptions) {
      if (x.type === 'special') used.add(x.programId);
    }
    return cal.programs.filter((p) => !used.has(p.id));
  }, [cal.programs, cal.rules, cal.exceptions]);

  const handleDeleteProgram = (programId: string): Promise<boolean> => {
    const ruleIds = new Set(
      cal.rules.filter((r) => r.programId === programId).map((r) => r.id)
    );
    const next: CalendarStore = {
      ...cal,
      programs: cal.programs.filter((p) => p.id !== programId),
      rules: cal.rules.filter((r) => r.programId !== programId),
      exceptions: cal.exceptions.filter((x) => {
        if (x.type === 'special') return x.programId !== programId;
        return !ruleIds.has(x.ruleId);
      }),
    };
    return commit(next);
  };

  const handleSaveRule = (rule: CalendarRule): Promise<boolean> => {
    const prev = cal.rules.find((r) => r.id === rule.id);
    const targetProgram = cal.programs.find((p) => p.id === rule.programId);
    let exceptions = cal.exceptions;
    if (prev && prev.programId !== rule.programId) {
      // Si el horario cambia de programa, los episodios fijados de ese programa
      // que ya no existen dejan de ser válidos.
      exceptions = exceptions.filter(
        (x) =>
          !(
            x.type === 'episode' &&
            x.ruleId === rule.id &&
            !targetProgram?.episodes.some((e) => e.id === x.episodeId)
          )
      );
    }
    const rules = cal.rules.some((r) => r.id === rule.id)
      ? cal.rules.map((r) => (r.id === rule.id ? rule : r))
      : [...cal.rules, rule];
    return commit({ ...cal, rules, exceptions });
  };

  const handleDeleteRule = (ruleId: string): Promise<boolean> =>
    commit({
      ...cal,
      rules: cal.rules.filter((r) => r.id !== ruleId),
      exceptions: cal.exceptions.filter(
        (x) => x.type === 'special' || x.ruleId !== ruleId
      ),
    });

  const handleSaveException = (ex: CalendarException): Promise<boolean> => {
    if (ex.type === 'special') {
      const exceptions = cal.exceptions.some((x) => x.id === ex.id)
        ? cal.exceptions.map((x) => (x.id === ex.id ? ex : x))
        : [...cal.exceptions, ex];
      return commit({ ...cal, exceptions });
    }
    // Una sola excepción por horario+fecha: la nueva reemplaza a la anterior.
    const rest = cal.exceptions.filter(
      (x) =>
        x.id === ex.id ||
        !(x.type !== 'special' && x.ruleId === ex.ruleId && x.date === ex.date)
    );
    const exceptions = rest.some((x) => x.id === ex.id)
      ? rest.map((x) => (x.id === ex.id ? ex : x))
      : [...rest, ex];
    return commit({ ...cal, exceptions });
  };

  const handleDeleteException = (id: string): Promise<boolean> =>
    commit({ ...cal, exceptions: cal.exceptions.filter((x) => x.id !== id) });

  const applyEpisode = async (
    current: CalendarAiring,
    episodeId: string | null
  ): Promise<void> => {
    if (current.kind === 'rule' && current.ruleId) {
      const existing = findRuleException(cal, current.ruleId, current.date);
      if (episodeId === null) {
        // Volver al automático: quitar la excepción de esa fecha.
        if (existing) {
          await handleDeleteException(existing.id);
        }
        return;
      }
      await handleSaveException({
        id: existing?.id ?? calUid('calexc'),
        type: 'episode',
        ruleId: current.ruleId,
        date: current.date,
        episodeId,
        note: existing?.note ?? '',
      });
      return;
    }
    if (current.kind === 'special' && current.exceptionId) {
      const ex = cal.exceptions.find((x) => x.id === current.exceptionId);
      if (!ex || ex.type !== 'special') return;
      await handleSaveException({ ...ex, episodeId });
    }
  };

  const skipAiring = async (current: CalendarAiring): Promise<void> => {
    if (current.kind !== 'rule' || !current.ruleId) return;
    const existing = findRuleException(cal, current.ruleId, current.date);
    await handleSaveException({
      id: existing?.id ?? calUid('calexc'),
      type: 'skip',
      ruleId: current.ruleId,
      date: current.date,
      note: existing?.note ?? '',
    });
  };

  const restoreAiring = async (current: CalendarAiring): Promise<void> => {
    if (current.kind !== 'rule' || !current.ruleId) return;
    const existing = findRuleException(cal, current.ruleId, current.date);
    if (existing) await handleDeleteException(existing.id);
  };

  const saveSequence = async (): Promise<void> => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(sequenceDraft)) {
      setSeqError('Elige una fecha válida.');
      return;
    }
    setSeqError(null);
    const ok = await commit({ ...cal, sequenceStart: sequenceDraft });
    if (ok) setModal(null);
  };

  /* ---- Navegación --------------------------------------------------------- */

  const closeDrawer = () => setOpenAiringId(null);

  const prevMonth = () => {
    setYm((m) => monthAdd(m, -1));
    setOpenAiringId(null);
  };
  const nextMonth = () => {
    setYm((m) => monthAdd(m, 1));
    setOpenAiringId(null);
  };
  const prevWeek = () => {
    const next = addDays(weekDate, -7);
    setWeekDate(next);
    setYm(monthOf(next));
    setOpenAiringId(null);
  };
  const nextWeek = () => {
    const next = addDays(weekDate, 7);
    setWeekDate(next);
    setYm(monthOf(next));
    setOpenAiringId(null);
  };
  const goToday = () => {
    setYm(monthOf(todayIso));
    setWeekDate(todayIso);
    setOpenAiringId(null);
  };
  const switchView = (next: CalendarView) => {
    setOpenAiringId(null);
    if (next === 'semana') {
      setWeekDate(monthOf(todayIso) === ym ? todayIso : monthStartISO(ym));
    } else if (next === 'mes' && view === 'semana') {
      setYm(monthOf(weekDate));
    }
    setView(next);
  };
  const clearFilters = () => {
    setSearch('');
    setCategory('');
  };

  const defaultExceptionDate = () => {
    if (view === 'mes') return monthOf(todayIso) === ym ? todayIso : monthStartISO(ym);
    if (view === 'semana') return weekDate || todayIso;
    return todayIso;
  };

  const openNewException = (opts?: { date?: string; type?: 'special' | 'skip' | 'episode' }) =>
    setModal({
      kind: 'exception',
      presetType: opts?.type ?? 'special',
      presetDate: opts?.date ?? defaultExceptionDate(),
    });

  const hasPrograms = cal.programs.length > 0;
  const hasRules = cal.rules.length > 0;

  const filteredNote = !!(search.trim() || category);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      {/* Barra de acciones principal */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-[3px] border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-700 transition-colors dark:border-[#232D3E] dark:bg-[#131924] dark:text-slate-200">
        <div className="flex flex-wrap items-center gap-2.5">
          <CalendarDays className="h-4 w-4 text-[#2F6FED]" />
          <span className="font-semibold text-slate-950 dark:text-white">
            Calendario de programación
          </span>
          <span className="text-slate-400">|</span>
          <div className="inline-flex items-center gap-0.5 rounded-[3px] border border-slate-300 bg-slate-100 p-0.5 dark:border-[#2B374C] dark:bg-[#0C1118]">
            {(['mes', 'semana', 'programas', 'historial'] as CalendarView[]).map((v) => (
              <button
                key={v}
                type="button"
                onClick={() => switchView(v)}
                className={`rounded-[2px] px-2.5 py-1 text-[11px] font-semibold capitalize ${
                  view === v
                    ? 'bg-white text-slate-900 shadow-sm dark:bg-[#1E2736] dark:text-white'
                    : 'text-slate-600 hover:text-slate-900 dark:text-slate-300 dark:hover:text-white'
                }`}
                role="tab"
                aria-selected={view === v}
              >
                {v}
              </button>
            ))}
          </div>
          <span className="hidden text-[10.5px] text-slate-500 xl:inline dark:text-slate-400">
            Reglas semanales + episodios + excepciones → parrilla diaria
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => {
              setSequenceDraft(cal.sequenceStart ?? todayIso);
              setSeqError(null);
              setModal({ kind: 'sequence' });
            }}
            className={CAL_GHOST_BTN}
            title="Fecha desde la que se cuenta la secuencia de episodios"
          >
            Secuencia: {cal.sequenceStart ?? 'auto'}
          </button>
          <button
            type="button"
            onClick={() => setModal({ kind: 'import' })}
            className={CAL_GHOST_BTN}
            disabled={busy}
            title="Traer al calendario las parrillas diarias que ya existían en la plataforma"
          >
            <Download className="h-3 w-3" />
            Importar parrilla
          </button>
          <button
            type="button"
            onClick={() => setModal({ kind: 'program' })}
            className={CAL_PRIMARY_BTN}
            disabled={busy}
          >
            <Plus className="h-3 w-3" />
            Programa
          </button>
          <button
            type="button"
            onClick={() => setModal({ kind: 'rule' })}
            className={CAL_GHOST_BTN}
            disabled={busy || !hasPrograms}
            title={hasPrograms ? 'Programar un horario semanal recurrente' : 'Crea primero un programa'}
          >
            <Plus className="h-3 w-3" />
            Horario
          </button>
          <button
            type="button"
            onClick={() => openNewException()}
            className={CAL_GHOST_BTN}
            disabled={busy || !hasPrograms}
            title={hasPrograms ? 'Cancelar una emisión, fijar un episodio o añadir una especial' : 'Crea primero un programa'}
          >
            <Plus className="h-3 w-3" />
            Excepción
          </button>
        </div>
      </div>

      {/* Toolbar de navegación y filtros */}
      <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1.5 rounded-[3px] border border-slate-300 bg-[#F4F7FB] px-3 py-1.5 text-xs dark:border-[#232D3E] dark:bg-[#0F141C]">
        {(view === 'mes' || view === 'historial') && (
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={prevMonth}
              className="rounded-[3px] border border-slate-300 bg-white p-1 text-slate-600 hover:bg-slate-100 dark:border-[#2B374C] dark:bg-[#161D29] dark:text-slate-200 dark:hover:bg-[#1E2736]"
              aria-label="Mes anterior"
              title="Mes anterior"
            >
              <ChevronLeft className="h-3.5 w-3.5" />
            </button>
            <div className="flex items-baseline gap-1.5 px-1">
              <h1 className="font-display text-base font-bold leading-none text-slate-900 dark:text-slate-50">
                {view === 'historial' ? 'Historial' : monthLabelTitle(ym).split(' ')[0]}
              </h1>
              <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                {view === 'historial' ? monthLabelTitle(ym) : ym.slice(0, 4)}
              </span>
            </div>
            <button
              type="button"
              onClick={nextMonth}
              className="rounded-[3px] border border-slate-300 bg-white p-1 text-slate-600 hover:bg-slate-100 dark:border-[#2B374C] dark:bg-[#161D29] dark:text-slate-200 dark:hover:bg-[#1E2736]"
              aria-label="Mes siguiente"
              title="Mes siguiente"
            >
              <ChevronRight className="h-3.5 w-3.5" />
            </button>
            <button type="button" onClick={goToday} className={CAL_GHOST_BTN} title="Ir al mes actual">
              Hoy
            </button>
          </div>
        )}

        {view === 'semana' && (
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={prevWeek}
              className="rounded-[3px] border border-slate-300 bg-white p-1 text-slate-600 hover:bg-slate-100 dark:border-[#2B374C] dark:bg-[#161D29] dark:text-slate-200 dark:hover:bg-[#1E2736]"
              aria-label="Semana anterior"
              title="Semana anterior"
            >
              <ChevronLeft className="h-3.5 w-3.5" />
            </button>
            <div className="flex flex-col px-1 leading-tight">
              <b className="font-display text-[13px] text-slate-900 dark:text-slate-50">
                {weekTitleText(weekRange(weekDate).start, weekRange(weekDate).end)}
              </b>
              <span className="text-[9.5px] uppercase tracking-wide text-slate-500 dark:text-slate-400">
                Semana de lunes a domingo
              </span>
            </div>
            <button
              type="button"
              onClick={nextWeek}
              className="rounded-[3px] border border-slate-300 bg-white p-1 text-slate-600 hover:bg-slate-100 dark:border-[#2B374C] dark:bg-[#161D29] dark:text-slate-200 dark:hover:bg-[#1E2736]"
              aria-label="Semana siguiente"
              title="Semana siguiente"
            >
              <ChevronRight className="h-3.5 w-3.5" />
            </button>
            <button type="button" onClick={goToday} className={CAL_GHOST_BTN} title="Ir a la semana actual">
              Hoy
            </button>
          </div>
        )}

        {view === 'programas' && (
          <div className="flex items-baseline gap-2">
            <h1 className="font-display text-base font-bold leading-none text-slate-900 dark:text-slate-50">
              Programas
            </h1>
            <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
              {cal.programs.length} en el canal
            </span>
          </div>
        )}

        {/* Resumen */}
        <ul className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-slate-600 dark:text-slate-300">
          {view === 'programas' ? (
            <li>
              <b className="text-slate-900 dark:text-slate-100">{monthData.stats.active}</b> emisiones
              en {monthLabel(ym)}
            </li>
          ) : view === 'historial' ? (
            <>
              <li>
                <b className="text-slate-900 dark:text-slate-100">
                  {historyLoading && historyTotal === 0 ? '…' : historyTotal}
                </b>{' '}
                registros{historyTruncated ? ` (mostrando ${history.length})` : ''}
              </li>
              <li>
                <b className="text-slate-900 dark:text-slate-100">{historyDays}</b>{' '}
                {historyDays === 1 ? 'día' : 'días'} con emisión
              </li>
              <li>
                <b className="text-slate-900 dark:text-slate-100">
                  {fmtHistoryDuration(historyDurSec)}
                </b>{' '}
                en el aire
              </li>
            </>
          ) : (
            <>
              <li>
                <b className="text-slate-900 dark:text-slate-100">{stats.active}</b> emisiones
              </li>
              <li>
                <b className="text-slate-900 dark:text-slate-100">{stats.programs}</b> programas
              </li>
              <li className={stats.clashes ? 'font-semibold text-orange-700 dark:text-orange-300' : ''}>
                <b>{stats.clashes}</b> {stats.clashes === 1 ? 'choque' : 'choques'}
              </li>
              <li className={stats.missing ? 'font-semibold text-amber-700 dark:text-amber-300' : ''}>
                <b>{stats.missing}</b> sin episodio
              </li>
              {stats.skipped > 0 && (
                <li>
                  <b>{stats.skipped}</b> {stats.skipped === 1 ? 'cancelada' : 'canceladas'}
                </li>
              )}
            </>
          )}
          {filteredNote && (
            <li className="text-[10.5px] italic text-slate-500 dark:text-slate-400">
              Filtro activo
            </li>
          )}
        </ul>

        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-slate-400" />
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Buscar programa o episodio"
              aria-label="Buscar programa o episodio"
              className={`${CAL_INPUT_CLS} w-44 pl-7`}
            />
          </div>
          <select
            value={category}
            onChange={(e) => setCategory(e.target.value)}
            aria-label="Filtrar por categoría"
            className={`${CAL_INPUT_CLS} w-40`}
          >
            <option value="">Todas las categorías</option>
            {categories.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
          {view === 'programas' && (
            <button
              type="button"
              onClick={() => setModal({ kind: 'program' })}
              className={CAL_PRIMARY_BTN}
              disabled={busy}
            >
              <Plus className="h-3 w-3" />
              Nuevo programa
            </button>
          )}
        </div>
      </div>

      {/* Aviso de sincronización / choques */}
      {stats.clashes > 0 && view !== 'historial' && (
        <div className="flex shrink-0 items-center gap-2 rounded-[3px] border border-orange-400/60 bg-orange-50 px-3 py-1.5 text-[11px] text-orange-900 dark:bg-orange-950/30 dark:text-orange-200">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          <span>
            Hay <b>{stats.clashes}</b> {stats.clashes === 1 ? 'choque' : 'choques'} de horario en{' '}
            {stats.clashDays} {stats.clashDays === 1 ? 'día' : 'días'} de esta vista. Al materializar,
            dos bloques superpuestos se emiten en paralelo: ajústalos antes de dejarlo al aire.
          </span>
        </div>
      )}

      {/* Programas guardados todavía sin horario ni emisiones */}
      {unprogrammedPrograms.length > 0 && view !== 'programas' && (
        <div className="flex shrink-0 flex-wrap items-center gap-2 rounded-[3px] border border-amber-400/60 bg-amber-50 px-3 py-1.5 text-[11px] text-amber-900 dark:bg-amber-950/30 dark:text-amber-200">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          <span>
            <b>{unprogrammedPrograms.length}</b>{' '}
            {unprogrammedPrograms.length === 1
              ? 'programa guardado aún no tiene horario ni emisiones (no aparece en la grilla)'
              : 'programas guardados aún no tienen horario ni emisiones (no aparecen en la grilla)'}
            :
          </span>
          {unprogrammedPrograms.slice(0, 5).map((p) => (
            <button
              key={p.id}
              type="button"
              disabled={busy}
              onClick={() => setModal({ kind: 'rule', presetProgramId: p.id })}
              className="rounded-[2px] border border-amber-500/60 bg-white/80 px-1.5 py-0.5 text-[10.5px] font-semibold text-amber-900 hover:bg-white dark:bg-[#161D29]/80 dark:text-amber-100 dark:hover:bg-[#1E2736]"
              title="Crear un horario semanal para este programa"
            >
              {p.title} · + Horario
            </button>
          ))}
          {unprogrammedPrograms.length > 5 && (
            <span>+{unprogrammedPrograms.length - 5} más</span>
          )}
        </div>
      )}

      {/* Vista principal */}
      {view === 'mes' && (
        <div className={`flex min-h-0 flex-1 flex-col overflow-hidden ${CAL_PANEL_CLS}`}>
          <CalendarMonthView
            expansion={monthData}
            ym={ym}
            todayIso={todayIso}
            search={search}
            category={category}
            airedByAiring={airedByAiring}
            onOpenAiring={setOpenAiringId}
            onNewSpecial={(date) => openNewException({ date, type: 'special' })}
            onNewProgram={() => setModal({ kind: 'program' })}
            onClearFilters={clearFilters}
          />
        </div>
      )}

      {view === 'semana' && (
        <div className={`flex min-h-0 flex-1 flex-col overflow-hidden ${CAL_PANEL_CLS}`}>
          <CalendarWeekView
            expansion={weekData}
            search={search}
            category={category}
            todayIso={todayIso}
            nowMin={nowMin}
            airedByAiring={airedByAiring}
            onOpenAiring={setOpenAiringId}
            onNewProgram={() => setModal({ kind: 'program' })}
            onClearFilters={clearFilters}
          />
        </div>
      )}

      {view === 'programas' && (
        <div className={`min-h-0 flex-1 overflow-auto ${CAL_PANEL_CLS}`}>
          <CalendarProgramsView
            calendar={cal}
            expansion={monthData}
            ym={ym}
            todayIso={todayIso}
            search={search}
            category={category}
            onEditProgram={(programId) => setModal({ kind: 'program', programId })}
            onNewProgram={() => setModal({ kind: 'program' })}
            onNewRule={(presetProgramId) => setModal({ kind: 'rule', presetProgramId })}
            onEditRule={(ruleId) => setModal({ kind: 'rule', ruleId })}
            onClearFilters={clearFilters}
          />
        </div>
      )}

      {view === 'historial' && (
        <div className={`flex min-h-0 flex-1 flex-col overflow-hidden ${CAL_PANEL_CLS}`}>
          <CalendarHistoryView
            entries={history}
            total={historyTotal}
            truncated={historyTruncated}
            loading={historyLoading}
            error={historyError}
            ym={ym}
            search={search}
            category={category}
            airings={monthData.airings}
            onOpenAiring={setOpenAiringId}
            onRefresh={() => setHistoryNonce((n) => n + 1)}
            onClearFilters={clearFilters}
          />
        </div>
      )}

      {/* Estado de la materialización */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-[3px] border border-slate-300 bg-white px-3 py-1 text-[10.5px] text-slate-500 dark:border-[#232D3E] dark:bg-[#10151E] dark:text-slate-400">
        <span>
          {hasRules || cal.exceptions.some((x) => x.type === 'special') ? (
            <>
              Parrilla diaria materializada hasta{' '}
              <b className="font-mono text-slate-700 dark:text-slate-200">
                {cal.materializedThrough ?? '—'}
              </b>{' '}
              · {cal.managedDates?.length ?? 0} fechas gestionadas por el calendario
            </>
          ) : (
            'Sin horarios todavía: el calendario no escribe parrilla hasta que guardes el primer horario.'
          )}
          {cal.updatedAt && (
            <>
              {' '}
              · actualizado <span className="font-mono">{fmtStamp(cal.updatedAt, tz)}</span>
            </>
          )}
        </span>
        <span className="font-mono">
          {state.metadataConfig.channelName} · {state.metadataConfig.channelTimezone}
        </span>
      </div>

      {/* Drawer de emisión */}
      {airing && !modal && (
        <CalendarAiringDrawer
          key={`${airing.id}:${airing.episode?.id ?? ''}:${airing.isOverride ? 1 : 0}:${airing.skipped ? 1 : 0}`}
          calendar={cal}
          airing={airing}
          dayAirings={dayAirings}
          aired={airedByAiring.get(airing.id) ?? null}
          busy={busy}
          onClose={closeDrawer}
          onApplyEpisode={(episodeId) => applyEpisode(airing, episodeId)}
          onSkip={() => skipAiring(airing)}
          onRestore={() => restoreAiring(airing)}
          onEditProgram={(programId) => {
            closeDrawer();
            setModal({ kind: 'program', programId });
          }}
          onEditRule={(ruleId) => setModal({ kind: 'rule', ruleId })}
          onEditSpecial={(exceptionId) => setModal({ kind: 'exception', exceptionId })}
          onDeleteSpecial={(exceptionId) => {
            if (window.confirm('¿Eliminar esta emisión especial? Esta acción no se puede deshacer.')) {
              void handleDeleteException(exceptionId).then((ok) => {
                if (ok) closeDrawer();
              });
            }
          }}
        />
      )}

      {/* Modales */}
      {modal?.kind === 'program' && (
        <CalendarProgramModal
          key={`program:${modal.programId ?? 'new'}`}
          state={state}
          calendar={cal}
          programId={modal.programId}
          busy={busy}
          onClose={() => setModal(null)}
          onSave={handleSaveProgram}
          onDelete={handleDeleteProgram}
        />
      )}

      {modal?.kind === 'rule' && (
        <CalendarRuleModal
          key={`rule:${modal.ruleId ?? 'new'}`}
          calendar={cal}
          ym={ym}
          todayIso={todayIso}
          ruleId={modal.ruleId}
          presetProgramId={modal.presetProgramId}
          busy={busy}
          onClose={() => setModal(null)}
          onSave={handleSaveRule}
          onDelete={handleDeleteRule}
        />
      )}

      {modal?.kind === 'exception' && (
        <CalendarExceptionModal
          key={`exc:${modal.exceptionId ?? 'new'}:${modal.presetType ?? ''}:${modal.presetDate ?? ''}`}
          calendar={cal}
          exception={
            modal.exceptionId ? cal.exceptions.find((x) => x.id === modal.exceptionId) : undefined
          }
          presetType={modal.presetType}
          presetDate={modal.presetDate}
          presetRuleId={modal.presetRuleId}
          presetProgramId={modal.presetProgramId}
          busy={busy}
          onClose={() => setModal(null)}
          onSave={handleSaveException}
          onDelete={handleDeleteException}
        />
      )}

      {modal?.kind === 'sequence' && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-3">
          <div
            className="absolute inset-0 bg-black/50"
            onClick={busy ? undefined : () => setModal(null)}
            aria-hidden="true"
          />
          <div
            className="relative z-10 flex w-full max-w-sm flex-col overflow-hidden rounded-[4px] border border-slate-300 bg-white text-slate-900 shadow-2xl dark:border-[#232D3E] dark:bg-[#10151E] dark:text-slate-100"
            role="dialog"
            aria-label="Inicio de la secuencia de episodios"
          >
            <div className="flex items-start gap-3 border-b border-slate-300 px-4 py-3 dark:border-[#232D3E]">
              <div>
                <p className="text-[10px] font-bold uppercase tracking-wider text-[#2F6FED] dark:text-[#6EA4FF]">
                  Configuración del calendario
                </p>
                <h2 className="font-display text-base font-bold leading-tight">
                  Inicio de la secuencia de episodios
                </h2>
              </div>
              <button
                type="button"
                onClick={() => setModal(null)}
                disabled={busy}
                className="ml-auto rounded-[3px] p-1 text-slate-500 hover:bg-slate-100 dark:hover:bg-[#1E2736]"
                aria-label="Cerrar"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="p-4">
              {seqError && (
                <p className="mb-2 rounded-[3px] border border-red-300 bg-red-50 px-2 py-1 text-[11px] font-semibold text-red-700 dark:border-red-500/50 dark:bg-red-950/50 dark:text-red-200">
                  {seqError}
                </p>
              )}
              <label className={CAL_LABEL_CLS} htmlFor="cal-seq-date">
                Contar los turnos desde
              </label>
              <input
                id="cal-seq-date"
                type="date"
                value={sequenceDraft}
                onChange={(e) => setSequenceDraft(e.target.value)}
                className={CAL_INPUT_CLS}
              />
              <p className="mt-2 text-[10.5px] leading-relaxed text-slate-500 dark:text-slate-400">
                Cada programa consume sus episodios en orden desde esta fecha. Si la cambias, se
                reasigna qué episodio toca en cada emisión futura. Por defecto es el día en que se
                crea el calendario.
              </p>
              <div className="mt-3 flex justify-end gap-2">
                <button type="button" className={CAL_GHOST_BTN} disabled={busy} onClick={() => setModal(null)}>
                  Cancelar
                </button>
                <button
                  type="button"
                  className={CAL_PRIMARY_BTN}
                  disabled={busy}
                  onClick={() => void saveSequence()}
                >
                  Guardar
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {modal?.kind === 'import' && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-3">
          <div
            className="absolute inset-0 bg-black/50"
            onClick={busy ? undefined : () => setModal(null)}
            aria-hidden="true"
          />
          <div
            className="relative z-10 flex w-full max-w-md flex-col overflow-hidden rounded-[4px] border border-slate-300 bg-white text-slate-900 shadow-2xl dark:border-[#232D3E] dark:bg-[#10151E] dark:text-slate-100"
            role="dialog"
            aria-label="Importar parrilla al calendario"
          >
            <div className="flex items-start gap-3 border-b border-slate-300 px-4 py-3 dark:border-[#232D3E]">
              <div>
                <p className="text-[10px] font-bold uppercase tracking-wider text-[#2F6FED] dark:text-[#6EA4FF]">
                  Sincronizar con la plataforma
                </p>
                <h2 className="font-display text-base font-bold leading-tight">
                  Importar parrilla existente al calendario
                </h2>
              </div>
              <button
                type="button"
                onClick={() => setModal(null)}
                disabled={busy}
                className="ml-auto rounded-[3px] p-1 text-slate-500 hover:bg-slate-100 dark:hover:bg-[#1E2736]"
                aria-label="Cerrar"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="p-4">
              <label className={CAL_LABEL_CLS} htmlFor="cal-import-days">
                Antigüedad máxima
              </label>
              <select
                id="cal-import-days"
                value={importDaysBack}
                onChange={(e) => setImportDaysBack(Number(e.target.value))}
                className={CAL_INPUT_CLS}
              >
                <option value={7}>Últimos 7 días</option>
                <option value={30}>Últimos 30 días</option>
                <option value={90}>Últimos 90 días</option>
              </select>
              <p className="mt-2 text-[10.5px] leading-relaxed text-slate-500 dark:text-slate-400">
                Trae al calendario las parrillas diarias ya guardadas (de los últimos días, hoy y
                futuras materializadas) como emisiones importadas, con los mismos bloques y horarios.
                Cada contenedor de «Programa y SCTE-35» se convierte en un programa del calendario con
                un episodio. Las fechas que el calendario ya gestiona o que tienen reglas activas se
                omiten. Las parrillas reemplazadas quedan respaldadas en{' '}
                <span className="font-mono">lab/grid-backups/</span>.
              </p>
              <div className="mt-3 flex justify-end gap-2">
                <button
                  type="button"
                  className={CAL_GHOST_BTN}
                  disabled={busy}
                  onClick={() => setModal(null)}
                >
                  Cancelar
                </button>
                <button
                  type="button"
                  className={CAL_PRIMARY_BTN}
                  disabled={busy}
                  onClick={() =>
                    void (async () => {
                      const ok = await onImportCalendar({ daysBack: importDaysBack });
                      if (ok) setModal(null);
                    })()
                  }
                >
                  <Download className="h-3 w-3" />
                  Importar
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
