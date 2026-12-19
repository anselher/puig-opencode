import { useMemo, useState } from 'react';
import { Trash2, X } from 'lucide-react';
import type { CalendarException, CalendarStore } from '../types/playout';
import {
  calUid,
  dayShort,
  episodeLabel,
  expandCalendar,
  fmtDurMin,
  fmtRange,
  fmtTime,
  fmtTimePad,
  isValidISO,
  toMin,
  validateCalendarSpecial,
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
  exception?: CalendarException;
  presetType?: 'special' | 'skip' | 'episode';
  presetDate?: string;
  presetRuleId?: string;
  presetProgramId?: string;
  busy: boolean;
  onClose: () => void;
  onSave: (exception: CalendarException) => Promise<boolean>;
  onDelete: (exceptionId: string) => Promise<boolean>;
}

type ExceptionType = 'special' | 'skip' | 'episode';

export function CalendarExceptionModal({
  calendar,
  exception: existing,
  presetType,
  presetDate,
  presetRuleId,
  presetProgramId,
  busy,
  onClose,
  onSave,
  onDelete,
}: Props) {
  const editing = Boolean(existing);
  const [type, setType] = useState<ExceptionType>(
    existing ? existing.type : presetType ?? 'special'
  );
  const [error, setError] = useState<string | null>(null);

  const defaultDate =
    presetDate ||
    existing?.date ||
    (calendar.rules[0]?.from ?? '') ||
    '';

  const [date, setDate] = useState(existing?.date ?? defaultDate);
  const [note, setNote] = useState(existing?.note ?? '');

  // Campos de emisión especial
  const defaultProgram =
    presetProgramId && calendar.programs.some((p) => p.id === presetProgramId)
      ? presetProgramId
      : calendar.programs.find((p) => p.category === 'Especiales')?.id ??
        calendar.programs[0]?.id ??
        '';
  const [programId, setProgramId] = useState(
    existing?.type === 'special' ? existing.programId : defaultProgram
  );
  const [specialEpisodeId, setSpecialEpisodeId] = useState(
    existing?.type === 'special' ? existing.episodeId ?? '' : ''
  );
  const [startMin, setStartMin] = useState(
    existing?.type === 'special' ? existing.startMin : toMin('21:00')
  );
  const [durationMin, setDurationMin] = useState(
    existing?.type === 'special' ? existing.durationMin : 60
  );

  // Campos de excepción sobre un horario
  const [ruleId, setRuleId] = useState(
    existing && existing.type !== 'special' ? existing.ruleId : presetRuleId ?? ''
  );
  const [ruleEpisodeId, setRuleEpisodeId] = useState(
    existing?.type === 'episode' ? existing.episodeId : ''
  );

  const specialProgram = calendar.programs.find((p) => p.id === programId);
  const specialEps = specialProgram?.episodes ?? [];

  const dayRange = useMemo(
    () => (isValidISO(date) ? expandCalendar(calendar, date, date) : null),
    [calendar, date]
  );
  const dayRuleAirings = (dayRange?.byDate[date] ?? [])
    .filter((a) => a.kind === 'rule')
    .sort((x, y) => x.startMin - y.startMin);

  const activeRuleId = dayRuleAirings.some((a) => a.ruleId === ruleId)
    ? ruleId
    : dayRuleAirings[0]?.ruleId ?? '';
  const activeAiring = dayRuleAirings.find((a) => a.ruleId === activeRuleId) ?? null;
  const activeRule = calendar.rules.find((r) => r.id === activeRuleId) ?? null;
  const activeRuleProgram = activeRule
    ? calendar.programs.find((p) => p.id === activeRule.programId) ?? null
    : null;
  const activeRuleEps = activeRuleProgram?.episodes ?? [];

  const draftSpecial = {
    id: existing?.type === 'special' ? existing.id : 'draft-special',
    type: 'special' as const,
    date,
    programId,
    episodeId: specialEpisodeId || null,
    startMin: Number.isFinite(startMin) ? startMin : NaN,
    durationMin: Number.isFinite(durationMin) ? durationMin : NaN,
    note,
  };
  const specialValidation = useMemo(
    () =>
      type === 'special'
        ? validateCalendarSpecial(calendar, draftSpecial, existing?.type === 'special')
        : { ok: false, error: '', conflicts: [] },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [calendar, type, date, programId, specialEpisodeId, startMin, durationMin, existing]
  );

  const changeType = (next: ExceptionType) => {
    setType(next);
    setError(null);
  };

  const submit = async () => {
    if (!isValidISO(date)) {
      setError('Elige una fecha.');
      return;
    }
    if (type === 'special') {
      if (!specialValidation.ok) {
        setError(specialValidation.error);
        return;
      }
      setError(null);
      const special: CalendarException = {
        id: existing?.id ?? calUid('calexc'),
        type: 'special',
        date,
        programId,
        episodeId: specialEpisodeId || null,
        startMin: Math.round(startMin),
        durationMin: Math.round(durationMin),
        note: note.trim().slice(0, 140),
      };
      const ok = await onSave(special);
      if (ok) onClose();
      return;
    }
    if (!activeAiring || !activeRule) {
      setError('Ese día no tiene una emisión de horario fijo que modificar. Elige otra fecha.');
      return;
    }
    if (type === 'episode') {
      if (!activeRuleEps.length) {
        setError(
          `«${activeRuleProgram?.title ?? 'El programa'}» no tiene episodios cargados. Agrégalos primero desde Programas.`
        );
        return;
      }
      if (!ruleEpisodeId || !activeRuleEps.some((e) => e.id === ruleEpisodeId)) {
        setError('Elige el episodio que quieres fijar.');
        return;
      }
    }
    setError(null);
    const base = {
      id: existing && existing.type !== 'special' ? existing.id : calUid('calexc'),
      date,
      ruleId: activeRule.id,
      note: note.trim().slice(0, 140),
    };
    const payload: CalendarException =
      type === 'skip'
        ? { ...base, type: 'skip' }
        : { ...base, type: 'episode', episodeId: ruleEpisodeId };
    const ok = await onSave(payload);
    if (ok) onClose();
  };

  const handleDelete = async () => {
    if (!existing) return;
    if (!window.confirm('¿Eliminar esta excepción? La emisión vuelve a su regla normal.')) return;
    const ok = await onDelete(existing.id);
    if (ok) onClose();
  };

  const titles: Record<ExceptionType, string> = {
    special: existing?.type === 'special' ? 'Editar emisión especial' : 'Emisión especial',
    skip: 'Cancelar una emisión',
    episode: 'Fijar un episodio',
  };
  const kicker: Record<ExceptionType, string> = {
    special: 'Excepción de una sola fecha',
    skip: 'Excepción de una sola fecha',
    episode: 'Excepción de una sola fecha',
  };

  const endMin =
    Number.isFinite(startMin) && Number.isFinite(durationMin)
      ? Math.min(1440, startMin + durationMin)
      : NaN;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3">
      <div className="absolute inset-0 bg-black/50" onClick={busy ? undefined : onClose} aria-hidden="true" />
      <div
        className="relative z-10 flex max-h-[92vh] w-full max-w-xl flex-col overflow-hidden rounded-[4px] border border-slate-300 bg-white text-slate-900 shadow-2xl dark:border-[#232D3E] dark:bg-[#10151E] dark:text-slate-100"
        role="dialog"
        aria-label="Excepción del calendario"
      >
        <div className="flex shrink-0 items-start gap-3 border-b border-slate-300 px-4 py-3 dark:border-[#232D3E]">
          <div className="min-w-0">
            <p className="text-[10px] font-bold uppercase tracking-wider text-[#2F6FED] dark:text-[#6EA4FF]">
              {kicker[type]}
            </p>
            <h2 className="font-display text-lg font-bold leading-tight">{titles[type]}</h2>
            <p className="text-[10.5px] uppercase tracking-wide text-slate-500 dark:text-slate-400">
              No modifica el horario semanal: solo afecta a la fecha elegida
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
          {!existing && (
            <div className="mb-3 grid grid-cols-3 gap-1 rounded-[3px] border border-slate-300 bg-slate-100 p-1 dark:border-[#2B374C] dark:bg-[#0C1118]">
              {(['special', 'skip', 'episode'] as ExceptionType[]).map((t) => (
                <button
                  key={t}
                  type="button"
                  onClick={() => changeType(t)}
                  className={`rounded-[2px] px-2 py-1 text-[10.5px] font-semibold ${
                    type === t
                      ? 'bg-white text-slate-900 shadow-sm dark:bg-[#1E2736] dark:text-white'
                      : 'text-slate-600 hover:text-slate-900 dark:text-slate-300'
                  }`}
                >
                  {t === 'special'
                    ? 'Emisión especial'
                    : t === 'skip'
                      ? 'Cancelar emisión'
                      : 'Fijar episodio'}
                </button>
              ))}
            </div>
          )}

          {error && (
            <p className="mb-3 rounded-[3px] border border-red-300 bg-red-50 px-2.5 py-1.5 text-[11px] font-semibold text-red-700 dark:border-red-500/50 dark:bg-red-950/50 dark:text-red-200">
              {error}
            </p>
          )}

          {type === 'special' ? (
            <>
              <div className="mb-3 grid grid-cols-2 gap-3">
                <div>
                  <label className={CAL_LABEL_CLS} htmlFor="cal-x-date">
                    Fecha
                  </label>
                  <input
                    id="cal-x-date"
                    type="date"
                    value={date}
                    onChange={(e) => setDate(e.target.value)}
                    className={CAL_INPUT_CLS}
                  />
                </div>
                <div>
                  <label className={CAL_LABEL_CLS} htmlFor="cal-x-program">
                    Programa
                  </label>
                  <select
                    id="cal-x-program"
                    value={programId}
                    onChange={(e) => {
                      setProgramId(e.target.value);
                      setSpecialEpisodeId('');
                    }}
                    className={CAL_INPUT_CLS}
                  >
                    {calendar.programs.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.title}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              <div className="mb-3 grid grid-cols-3 gap-3">
                <div>
                  <label className={CAL_LABEL_CLS} htmlFor="cal-x-start">
                    Hora de inicio
                  </label>
                  <input
                    id="cal-x-start"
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
                  <label className={CAL_LABEL_CLS} htmlFor="cal-x-dur">
                    Duración (min)
                  </label>
                  <input
                    id="cal-x-dur"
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
                <div>
                  <label className={CAL_LABEL_CLS} htmlFor="cal-x-ep">
                    Episodio
                  </label>
                  <select
                    id="cal-x-ep"
                    value={specialEpisodeId}
                    onChange={(e) => setSpecialEpisodeId(e.target.value)}
                    className={CAL_INPUT_CLS}
                  >
                    <option value="">Sin episodio (relleno)</option>
                    {specialEps.map((e) => (
                      <option key={e.id} value={e.id}>
                        {e.season ? `${e.season} · ` : ''}
                        {episodeLabel(e)}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              <div className="mb-3">
                <label className={CAL_LABEL_CLS} htmlFor="cal-x-note">
                  Nombre o nota de la emisión (opcional)
                </label>
                <input
                  id="cal-x-note"
                  type="text"
                  value={note}
                  maxLength={140}
                  onChange={(e) => setNote(e.target.value)}
                  placeholder="Ej.: Concierto de la ciudad"
                  className={CAL_INPUT_CLS}
                />
              </div>

              <div
                className={`rounded-[3px] border px-2.5 py-2 text-[11px] leading-relaxed ${
                  !specialValidation.ok
                    ? 'border-amber-400/70 bg-amber-50 text-amber-900 dark:bg-amber-950/30 dark:text-amber-200'
                    : specialValidation.conflicts.length > 0
                      ? 'border-orange-400/70 bg-orange-50 text-orange-900 dark:bg-orange-950/30 dark:text-orange-200'
                      : 'border-emerald-400/60 bg-emerald-50 text-emerald-900 dark:bg-emerald-950/30 dark:text-emerald-200'
                }`}
              >
                {!specialValidation.ok ? (
                  <>⚠ {specialValidation.error}</>
                ) : (
                  <>
                    {existing?.type === 'special' ? 'Se actualizará' : 'Se agregará'}{' '}
                    <b>{specialProgram?.title}</b> el <b>{dayShort(date)}</b> de{' '}
                    <b>{fmtTime(startMin)}</b> a <b>{fmtTime(endMin)}</b> ({fmtDurMin(durationMin)}) ·{' '}
                    {specialValidation.conflicts.length ? (
                      <>
                        <b>{specialValidation.conflicts.length}</b>{' '}
                        {specialValidation.conflicts.length === 1 ? 'choque' : 'choques'} de horario
                      </>
                    ) : (
                      'sin choques'
                    )}
                  </>
                )}
              </div>
              {specialValidation.ok && specialValidation.conflicts.length > 0 && (
                <ul className="mt-1.5 flex flex-col gap-0.5 text-[10.5px] text-orange-800 dark:text-orange-200">
                  {specialValidation.conflicts.map((c, idx) => (
                    <li key={`${c.other.id}-${idx}`}>
                      {dayShort(c.date)}: coincide con <b>{c.other.program?.title ?? '¿?'}</b> (
                      {fmtRange(c.other.startMin, c.other.endMin)}
                      {c.other.kind === 'special' ? ', especial' : ''})
                    </li>
                  ))}
                </ul>
              )}
            </>
          ) : (
            <>
              <div className="mb-3 grid grid-cols-2 gap-3">
                <div>
                  <label className={CAL_LABEL_CLS} htmlFor="cal-x-date">
                    Fecha de la emisión
                  </label>
                  <input
                    id="cal-x-date"
                    type="date"
                    value={date}
                    onChange={(e) => {
                      setDate(e.target.value);
                      setRuleEpisodeId('');
                    }}
                    className={CAL_INPUT_CLS}
                  />
                </div>
                <div>
                  <label className={CAL_LABEL_CLS} htmlFor="cal-x-airing">
                    Emisión a modificar
                  </label>
                  {dayRuleAirings.length > 0 ? (
                    <select
                      id="cal-x-airing"
                      value={activeRuleId}
                      onChange={(e) => {
                        setRuleId(e.target.value);
                        setRuleEpisodeId('');
                      }}
                      className={CAL_INPUT_CLS}
                    >
                      {dayRuleAirings.map((a) => (
                        <option key={a.id} value={a.ruleId ?? ''}>
                          {fmtTime(a.startMin)} · {a.program?.title ?? '¿?'}
                          {a.skipped ? ' (ya cancelada)' : ''}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <select id="cal-x-airing" disabled className={CAL_INPUT_CLS}>
                      <option value="">No hay emisiones de horarios fijos ese día</option>
                    </select>
                  )}
                </div>
              </div>

              {type === 'episode' && (
                <div className="mb-3">
                  <label className={CAL_LABEL_CLS} htmlFor="cal-x-rule-ep">
                    Episodio a fijar
                  </label>
                  {activeRuleEps.length > 0 ? (
                    <>
                      <select
                        id="cal-x-rule-ep"
                        value={ruleEpisodeId}
                        onChange={(e) => setRuleEpisodeId(e.target.value)}
                        className={CAL_INPUT_CLS}
                      >
                        <option value="">Elige un episodio…</option>
                        {activeRuleEps.map((e) => (
                          <option key={e.id} value={e.id}>
                            {e.season ? `${e.season} · ` : ''}
                            {episodeLabel(e)}
                          </option>
                        ))}
                      </select>
                      <p className="mt-1 text-[10px] text-slate-500 dark:text-slate-400">
                        Solo cambia esta fecha. El resto de las emisiones sigue su secuencia normal.
                      </p>
                    </>
                  ) : (
                    <p className="rounded-[3px] border border-dashed border-slate-300 px-2.5 py-2 text-[10.5px] text-slate-500 dark:border-[#2B374C] dark:text-slate-400">
                      El programa de esa emisión no tiene episodios cargados. Agrégalos desde la vista
                      Programas para poder fijar uno.
                    </p>
                  )}
                </div>
              )}

              <div className="mb-3">
                <label className={CAL_LABEL_CLS} htmlFor="cal-x-note">
                  Nota (opcional)
                </label>
                <input
                  id="cal-x-note"
                  type="text"
                  value={note}
                  maxLength={140}
                  onChange={(e) => setNote(e.target.value)}
                  placeholder={
                    type === 'skip'
                      ? 'Ej.: transmisión de cadena nacional'
                      : 'Ej.: se adelanta el final de temporada'
                  }
                  className={CAL_INPUT_CLS}
                />
              </div>

              {activeAiring ? (
                type === 'skip' ? (
                  <div className="rounded-[3px] border border-orange-400/60 bg-orange-50 px-2.5 py-2 text-[11px] leading-relaxed text-orange-900 dark:bg-orange-950/30 dark:text-orange-200">
                    {activeAiring.skipped ? 'Ya está cancelada' : 'Se cancelará'}{' '}
                    <b>{activeAiring.program?.title}</b> el <b>{dayShort(activeAiring.date)}</b> de{' '}
                    {fmtRange(activeAiring.startMin, activeAiring.endMin)}. No consumirá episodio.
                  </div>
                ) : (
                  <div className="rounded-[3px] border border-slate-300 bg-slate-50 px-2.5 py-2 text-[11px] leading-relaxed text-slate-700 dark:border-[#232D3E] dark:bg-[#0C1118] dark:text-slate-300">
                    {ruleEpisodeId ? (
                      <>
                        Se fijará{' '}
                        <b>
                          {episodeLabel(activeRuleEps.find((e) => e.id === ruleEpisodeId) ?? null)}
                        </b>{' '}
                        en <b>{activeAiring.program?.title}</b> del{' '}
                        <b>{dayShort(activeAiring.date)}</b> (
                        {fmtRange(activeAiring.startMin, activeAiring.endMin)}).
                        {activeAiring.skipped ? ' Se reactivará la emisión.' : ''}
                      </>
                    ) : (
                      'Elige el episodio que quieres fijar para esa fecha.'
                    )}
                  </div>
                )
              ) : (
                <p className="rounded-[3px] border border-dashed border-slate-300 px-2.5 py-2 text-[10.5px] text-slate-500 dark:border-[#2B374C] dark:text-slate-400">
                  Ese día no tiene emisiones de horarios fijos. Prueba con otra fecha o crea una
                  emisión especial.
                </p>
              )}
            </>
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
              Eliminar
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
            {editing ? 'Guardar cambios' : 'Guardar excepción'}
          </button>
        </div>
      </div>
    </div>
  );
}
