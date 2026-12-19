import { useMemo, useState } from 'react';
import { Trash2, X } from 'lucide-react';
import type { CalendarRule, CalendarStore } from '../types/playout';
import {
  CAL_DAY_LONG,
  CAL_DAY_ORDER,
  CAL_DAY_SHORT,
  calUid,
  dayShort,
  daysLabel,
  fmtDurMin,
  fmtRange,
  fmtTime,
  fmtTimePad,
  monthEndISO,
  monthLabelTitle,
  monthStartISO,
  sortCalendarDays as sortCalendarDaysHelper,
  toMin,
  validateCalendarRule,
} from '../utils/calendarEngine';
import {
  CAL_DANGER_BTN,
  CAL_GHOST_BTN,
  CAL_INPUT_CLS,
  CAL_LABEL_CLS,
  CAL_PRIMARY_BTN,
} from './calendarUi';

interface Props {
  calendar: CalendarStore;
  ym: string;
  todayIso: string;
  ruleId?: string;
  presetProgramId?: string;
  busy: boolean;
  onClose: () => void;
  onSave: (rule: CalendarRule) => Promise<boolean>;
  onDelete: (ruleId: string) => Promise<boolean>;
}

const PRESETS: Array<{ key: string; label: string; days: number[] }> = [
  { key: 'lv', label: 'Lun – Vie', days: [1, 2, 3, 4, 5] },
  { key: 'sd', label: 'Sáb y Dom', days: [6, 0] },
  { key: 'all', label: 'Todos', days: [1, 2, 3, 4, 5, 6, 0] },
  { key: 'none', label: 'Ninguno', days: [] },
];

export function CalendarRuleModal({
  calendar,
  ym,
  todayIso,
  ruleId,
  presetProgramId,
  busy,
  onClose,
  onSave,
  onDelete,
}: Props) {
  const existing = ruleId ? calendar.rules.find((r) => r.id === ruleId) : undefined;
  const editing = Boolean(existing);
  const defaultProgram =
    presetProgramId && calendar.programs.some((p) => p.id === presetProgramId)
      ? presetProgramId
      : calendar.programs[0]?.id ?? '';

  const [programId, setProgramId] = useState(existing?.programId ?? defaultProgram);
  const [days, setDays] = useState<number[]>(
    existing ? [...existing.days] : [1, 2, 3, 4, 5]
  );
  const [startMin, setStartMin] = useState(existing?.startMin ?? toMin('12:00'));
  const [durationMin, setDurationMin] = useState(existing?.durationMin ?? 60);
  const [from, setFrom] = useState(existing ? existing.from ?? '' : todayIso);
  const [to, setTo] = useState(existing?.to ?? '');
  const [note, setNote] = useState(existing?.note ?? '');
  const [error, setError] = useState<string | null>(null);

  const draft: CalendarRule = {
    id: existing?.id ?? 'draft-rule',
    programId,
    days,
    startMin: Number.isFinite(startMin) ? startMin : NaN,
    durationMin: Number.isFinite(durationMin) ? durationMin : NaN,
    from: from || null,
    to: to || null,
    note,
  };

  const rangeStart = monthStartISO(ym);
  const rangeEnd = monthEndISO(ym);
  const validation = useMemo(
    () => validateCalendarRule(calendar, draft, rangeStart, rangeEnd),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [calendar, programId, days, startMin, durationMin, from, to, rangeStart, rangeEnd]
  );

  const toggleDay = (dw: number) => {
    setDays((prev) => {
      const set = new Set(prev);
      if (set.has(dw)) set.delete(dw);
      else set.add(dw);
      return CAL_DAY_ORDER.filter((d) => set.has(d));
    });
  };

  const submit = async () => {
    const v = validateCalendarRule(calendar, draft, rangeStart, rangeEnd);
    if (!v.ok) {
      setError(v.error);
      return;
    }
    setError(null);
    const clean: CalendarRule = {
      id: existing?.id ?? calUid('calrule'),
      programId,
      days: CAL_DAY_ORDER.filter((d) => days.includes(d)),
      startMin: Math.round(startMin),
      durationMin: Math.round(durationMin),
      from: from || null,
      to: to || null,
      note: note.trim().slice(0, 140),
    };
    const ok = await onSave(clean);
    if (ok) onClose();
  };

  const handleDelete = async () => {
    if (!existing) return;
    const hasExceptions = calendar.exceptions.some(
      (x) => x.type !== 'special' && x.ruleId === existing.id
    );
    const msg = `¿Eliminar este horario?${
      hasExceptions ? ' También se borrarán las cancelaciones o episodios fijados en sus fechas.' : ''
    } Las emisiones de ese horario desaparecerán de la grilla.`;
    if (!window.confirm(msg)) return;
    const ok = await onDelete(existing.id);
    if (ok) onClose();
  };

  const endMin = Number.isFinite(startMin) && Number.isFinite(durationMin)
    ? Math.min(1440, startMin + durationMin)
    : NaN;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3">
      <div className="absolute inset-0 bg-black/50" onClick={busy ? undefined : onClose} aria-hidden="true" />
      <div
        className="relative z-10 flex max-h-[92vh] w-full max-w-xl flex-col overflow-hidden rounded-[4px] border border-slate-300 bg-white text-slate-900 shadow-2xl dark:border-[#232D3E] dark:bg-[#10151E] dark:text-slate-100"
        role="dialog"
        aria-label="Horario semanal"
      >
        <div className="flex shrink-0 items-start gap-3 border-b border-slate-300 px-4 py-3 dark:border-[#232D3E]">
          <div className="min-w-0">
            <p className="text-[10px] font-bold uppercase tracking-wider text-[#2F6FED] dark:text-[#6EA4FF]">
              {editing ? 'Editar horario' : 'Nuevo horario'}
            </p>
            <h2 className="font-display text-lg font-bold leading-tight">
              {editing ? 'Editar horario semanal' : 'Programar un horario'}
            </h2>
            <p className="text-[10.5px] uppercase tracking-wide text-slate-500 dark:text-slate-400">
              {calendar.programs.find((p) => p.id === programId)?.title || 'Elige un programa'} · se
              repite cada semana
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className="ml-auto rounded-[3px] p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-900 dark:hover:bg-[#1E2736] dark:hover:text-white"
            aria-label="Cerrar"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          {error && (
            <p className="mb-3 rounded-[3px] border border-red-300 bg-red-50 px-2.5 py-1.5 text-[11px] font-semibold text-red-700 dark:border-red-500/50 dark:bg-red-950/50 dark:text-red-200">
              {error}
            </p>
          )}

          <div className="mb-3">
            <label className={CAL_LABEL_CLS} htmlFor="cal-r-program">
              Programa
            </label>
            <select
              id="cal-r-program"
              className={CAL_INPUT_CLS}
              value={programId}
              onChange={(e) => setProgramId(e.target.value)}
            >
              {calendar.programs.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.title}
                </option>
              ))}
            </select>
          </div>

          <div className="mb-3">
            <span className={CAL_LABEL_CLS}>Días de emisión</span>
            <div className="flex flex-wrap gap-1">
              {CAL_DAY_ORDER.map((dw) => {
                const on = days.includes(dw);
                return (
                  <button
                    key={dw}
                    type="button"
                    onClick={() => toggleDay(dw)}
                    aria-pressed={on}
                    title={CAL_DAY_LONG[dw]}
                    aria-label={CAL_DAY_LONG[dw]}
                    className={`h-8 w-9 rounded-[3px] border text-[11px] font-bold transition-colors ${
                      on
                        ? 'border-slate-900 bg-slate-900 text-white dark:border-white dark:bg-white dark:text-slate-900'
                        : 'border-slate-300 bg-white text-slate-700 hover:border-slate-500 dark:border-[#2B374C] dark:bg-[#161D29] dark:text-slate-200'
                    }`}
                  >
                    {CAL_DAY_SHORT[dw]}
                  </button>
                );
              })}
            </div>
            <div className="mt-1.5 flex flex-wrap gap-1">
              {PRESETS.map((p) => (
                <button
                  key={p.key}
                  type="button"
                  onClick={() => setDays(sortCalendarDaysHelper(p.days))}
                  className="rounded-[2px] border border-slate-300 bg-white px-1.5 py-0.5 text-[10px] font-semibold text-slate-600 hover:border-slate-500 dark:border-[#2B374C] dark:bg-[#161D29] dark:text-slate-300"
                >
                  {p.label}
                </button>
              ))}
            </div>
          </div>

          <div className="mb-3 grid grid-cols-2 gap-3">
            <div>
              <label className={CAL_LABEL_CLS} htmlFor="cal-r-start">
                Hora de inicio
              </label>
              <input
                id="cal-r-start"
                type="time"
                step={300}
                value={Number.isFinite(startMin) ? fmtTimePad(startMin) : ''}
                onChange={(e) => {
                  const v = e.target.value;
                  setStartMin(/^\d{2}:\d{2}$/.test(v) ? toMin(v) : NaN);
                }}
                className={CAL_INPUT_CLS}
              />
            </div>
            <div>
              <label className={CAL_LABEL_CLS} htmlFor="cal-r-dur">
                Duración (minutos)
              </label>
              <input
                id="cal-r-dur"
                type="number"
                min={5}
                max={720}
                step={5}
                value={Number.isFinite(durationMin) ? durationMin : ''}
                onChange={(e) => {
                  const v = e.target.value;
                  setDurationMin(v === '' ? NaN : Number(v));
                }}
                className={CAL_INPUT_CLS}
              />
            </div>
          </div>
          <div className="mb-3 flex flex-wrap items-center gap-1">
            <span className="mr-1 text-[10px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
              Duración rápida
            </span>
            {[30, 45, 60, 90, 120].map((n) => (
              <button
                key={n}
                type="button"
                onClick={() => setDurationMin(n)}
                className="rounded-[2px] border border-slate-300 bg-white px-1.5 py-0.5 text-[10px] font-semibold text-slate-600 hover:border-slate-500 dark:border-[#2B374C] dark:bg-[#161D29] dark:text-slate-300"
              >
                {n} min
              </button>
            ))}
          </div>

          <div className="mb-1 grid grid-cols-2 gap-3">
            <div>
              <label className={CAL_LABEL_CLS} htmlFor="cal-r-from">
                Vigente desde <span className="normal-case font-medium">(opcional)</span>
              </label>
              <input
                id="cal-r-from"
                type="date"
                value={from}
                onChange={(e) => setFrom(e.target.value)}
                className={CAL_INPUT_CLS}
              />
            </div>
            <div>
              <label className={CAL_LABEL_CLS} htmlFor="cal-r-to">
                Vigente hasta <span className="normal-case font-medium">(opcional)</span>
              </label>
              <input
                id="cal-r-to"
                type="date"
                value={to}
                onChange={(e) => setTo(e.target.value)}
                className={CAL_INPUT_CLS}
              />
            </div>
          </div>
          <p className="mb-3 text-[10px] text-slate-500 dark:text-slate-400">
            Déjalas vacías para que el horario no tenga límite de fechas.
          </p>

          <div className="mb-3">
            <label className={CAL_LABEL_CLS} htmlFor="cal-r-note">
              Nota interna (opcional)
            </label>
            <input
              id="cal-r-note"
              type="text"
              value={note}
              maxLength={140}
              onChange={(e) => setNote(e.target.value)}
              placeholder="Ej.: solo durante la temporada decembrina"
              className={CAL_INPUT_CLS}
            />
          </div>

          <div
            className={`rounded-[3px] border px-2.5 py-2 text-[11px] leading-relaxed ${
              !validation.ok
                ? 'border-amber-400/70 bg-amber-50 text-amber-900 dark:bg-amber-950/30 dark:text-amber-200'
                : validation.conflicts.length > 0
                  ? 'border-orange-400/70 bg-orange-50 text-orange-900 dark:bg-orange-950/30 dark:text-orange-200'
                  : 'border-emerald-400/60 bg-emerald-50 text-emerald-900 dark:bg-emerald-950/30 dark:text-emerald-200'
            }`}
          >
            {!validation.ok ? (
              <>⚠ {validation.error}</>
            ) : (
              <>
                Se emite <b>{daysLabel(days)}</b> de <b>{fmtTime(startMin)}</b> a{' '}
                <b>{fmtTime(endMin)}</b> ({fmtDurMin(durationMin)}) ·{' '}
                <b>{validation.count}</b> {validation.count === 1 ? 'vez' : 'veces'} en{' '}
                {monthLabelTitle(ym)} ·{' '}
                {validation.conflicts.length ? (
                  <>
                    <b>{validation.conflicts.length}</b>{' '}
                    {validation.conflicts.length === 1 ? 'choque' : 'choques'}
                  </>
                ) : (
                  'sin choques'
                )}
              </>
            )}
          </div>
          {validation.ok && validation.conflicts.length > 0 && (
            <ul className="mt-1.5 flex flex-col gap-0.5 text-[10.5px] text-orange-800 dark:text-orange-200">
              {validation.conflicts.slice(0, 5).map((c, idx) => (
                <li key={`${c.date}-${c.other.id}-${idx}`}>
                  {dayShort(c.date)}: coincide con{' '}
                  <b>{c.other.program?.title ?? '¿?'}</b> ({fmtRange(c.other.startMin, c.other.endMin)}
                  {c.other.kind === 'special' ? ', especial' : ''})
                </li>
              ))}
              {validation.conflicts.length > 5 && (
                <li>… y {validation.conflicts.length - 5} choques más en el mes.</li>
              )}
            </ul>
          )}
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2 border-t border-slate-300 px-4 py-2.5 dark:border-[#232D3E]">
          {editing && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleDelete()}
              className={CAL_DANGER_BTN}
            >
              <Trash2 className="h-3 w-3" />
              Eliminar horario
            </button>
          )}
          <span className="flex-1" />
          <button type="button" disabled={busy} onClick={onClose} className={CAL_GHOST_BTN}>
            Cancelar
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void submit()}
            className={CAL_PRIMARY_BTN}
          >
            {editing ? 'Guardar cambios' : 'Agregar horario'}
          </button>
        </div>
      </div>
    </div>
  );
}
