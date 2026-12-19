import { useEffect, useState } from 'react';
import { AlertTriangle, History, Pencil, Star, Trash2, X } from 'lucide-react';
import type { CalendarException, CalendarStore } from '../types/playout';
import type { AiringAiredSummary, CalendarAiring } from '../utils/calendarEngine';
import {
  CAL_DAY_LONG,
  calProgramColor,
  dayAiringsLabel,
  dayLong,
  daysLabel,
  episodeLabel,
  episodeSourceLabel,
  findRuleException,
  fmtDurMin,
  fmtRange,
  fmtTime,
  monthLabel,
} from '../utils/calendarEngine';
import { calAlpha, CAL_DANGER_BTN, CAL_GHOST_BTN, CAL_INPUT_CLS, CAL_PRIMARY_BTN } from './calendarUi';

interface Props {
  calendar: CalendarStore;
  airing: CalendarAiring;
  dayAirings: CalendarAiring[];
  aired?: AiringAiredSummary | null;
  busy: boolean;
  onClose: () => void;
  /** null = volver a asignación automática (solo reglas). */
  onApplyEpisode: (episodeId: string | null) => Promise<void>;
  onSkip: () => Promise<void>;
  onRestore: () => Promise<void>;
  onEditProgram: (programId: string) => void;
  onEditRule: (ruleId: string) => void;
  onEditSpecial: (exceptionId: string) => void;
  onDeleteSpecial: (exceptionId: string) => void;
}

function fmtDMY(iso: string): string {
  return `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
}

export function CalendarAiringDrawer({
  calendar,
  airing,
  dayAirings,
  aired,
  busy,
  onClose,
  onApplyEpisode,
  onSkip,
  onRestore,
  onEditProgram,
  onEditRule,
  onEditSpecial,
  onDeleteSpecial,
}: Props) {
  const prog = airing.program;
  const color = calProgramColor(prog);
  const eps = prog?.episodes ?? [];
  const rule = airing.ruleId ? calendar.rules.find((r) => r.id === airing.ruleId) ?? null : null;
  const special =
    airing.kind === 'special' && airing.exceptionId
      ? (calendar.exceptions.find(
          (x) => x.id === airing.exceptionId && x.type === 'special'
        ) as Extract<CalendarException, { type: 'special' }> | undefined) ?? null
      : null;

  const [sel, setSel] = useState<string>(() => {
    if (airing.skipped) return '';
    if (airing.kind === 'rule') return airing.isOverride ? airing.episode?.id ?? 'auto' : 'auto';
    return airing.episode?.id ?? 'none';
  });
  useEffect(() => {
    if (airing.skipped) setSel('');
    else if (airing.kind === 'rule') setSel(airing.isOverride ? airing.episode?.id ?? 'auto' : 'auto');
    else setSel(airing.episode?.id ?? 'none');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [airing.id, airing.skipped, airing.isOverride, airing.episode?.id]);

  const others = airing.hasClash
    ? dayAirings.filter(
        (x) =>
          x.id !== airing.id && !x.skipped && x.startMin < airing.endMin && airing.startMin < x.endMin
      )
    : [];

  const when = `${dayLong(airing.date)} de ${airing.date.slice(0, 4)} · ${fmtRange(
    airing.startMin,
    airing.endMin
  )}`;

  const epSub = airing.skipped
    ? 'Cancelada'
    : airing.kind === 'grid'
      ? 'Añadida en la parrilla diaria'
      : airing.kind === 'special'
        ? 'Emisión especial'
        : airing.autoIndex != null && !airing.isOverride
          ? `Turno ${airing.autoIndex + 1} de la secuencia`
          : airing.isOverride
            ? 'Elegido con una excepción'
            : 'Sin episodio en la secuencia';

  const canApply =
    airing.kind === 'rule'
      ? sel !== (airing.isOverride ? airing.episode?.id ?? 'auto' : 'auto')
      : sel !== (airing.episode?.id ?? 'none');

  const apply = async () => {
    if (sel === 'auto') await onApplyEpisode(null);
    else if (sel === 'none') await onApplyEpisode(null);
    else await onApplyEpisode(sel);
  };

  return (
    <div className="fixed inset-0 z-40 flex justify-end">
      <div className="absolute inset-0 bg-black/40" onClick={onClose} aria-hidden="true" />
      <aside
        className="relative z-10 flex h-full w-[400px] max-w-[94vw] flex-col border-l border-slate-300 bg-white text-slate-900 shadow-2xl dark:border-[#232D3E] dark:bg-[#10151E] dark:text-slate-100"
        role="dialog"
        aria-label="Detalle de la emisión"
      >
        <div className="h-2 shrink-0" style={{ backgroundColor: color }} />
        <div className="shrink-0 border-b border-slate-300 px-4 py-3 dark:border-[#232D3E]">
          <div className="mb-1 flex items-center gap-2">
            <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              {airing.kind === 'special'
                ? 'Emisión especial'
                : airing.kind === 'grid'
                  ? 'Parrilla diaria'
                  : 'Emisión de regla semanal'}
            </span>
            <button
              type="button"
              onClick={onClose}
              className="ml-auto rounded-[3px] p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-900 dark:hover:bg-[#1E2736] dark:hover:text-white"
              aria-label="Cerrar"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
          <p className="font-mono text-[11px] text-slate-600 dark:text-slate-300">{when}</p>
          <h2 className="mt-0.5 font-display text-lg font-bold leading-tight">
            {prog ? prog.title : 'Programa eliminado'}
          </h2>
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
            <span
              className="rounded-[2px] px-1.5 py-0.5 text-[9.5px] font-bold uppercase tracking-wide"
              style={{ backgroundColor: calAlpha(color, 0.18), color }}
            >
              {prog?.category || 'Sin categoría'}
            </span>
            <span className="font-mono text-[10px] font-semibold text-slate-500 dark:text-slate-400">
              {fmtDurMin(airing.durationMin)}
            </span>
            {airing.kind === 'special' && (
              <span className="inline-flex items-center gap-0.5 rounded-[2px] border border-amber-400/60 bg-amber-100/60 px-1.5 py-0.5 text-[9.5px] font-bold uppercase tracking-wide text-amber-800 dark:bg-amber-900/30 dark:text-amber-200">
                <Star className="h-2.5 w-2.5" /> Especial
              </span>
            )}
            {airing.kind === 'grid' && (
              <span className="rounded-[2px] border border-slate-300 bg-slate-100 px-1.5 py-0.5 text-[9.5px] font-bold uppercase tracking-wide text-slate-600 dark:border-slate-600 dark:bg-slate-800/60 dark:text-slate-300">
                Parrilla diaria
              </span>
            )}
            {airing.isOverride && (
              <span className="rounded-[2px] border border-slate-300 px-1.5 py-0.5 text-[9.5px] font-bold uppercase tracking-wide text-slate-600 dark:border-slate-600 dark:text-slate-300">
                Episodio fijado
              </span>
            )}
            {airing.skipped && (
              <span className="rounded-[2px] border border-red-400/60 bg-red-100/60 px-1.5 py-0.5 text-[9.5px] font-bold uppercase tracking-wide text-red-700 dark:bg-red-900/30 dark:text-red-200">
                Cancelada
              </span>
            )}
            {airing.hasClash && (
              <span className="rounded-[2px] border border-orange-400/60 bg-orange-100/60 px-1.5 py-0.5 text-[9.5px] font-bold uppercase tracking-wide text-orange-800 dark:bg-orange-900/30 dark:text-orange-200">
                ⚠ Choque de horario
              </span>
            )}
          </div>
        </div>

        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4">
          {airing.hasClash && (
            <div className="flex items-start gap-2 rounded-[3px] border border-orange-400/60 bg-orange-50 px-2.5 py-2 text-[11px] text-orange-900 dark:bg-orange-950/30 dark:text-orange-200">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <div>
                <b className="block">Choque de horario</b>
                Se cruza con:{' '}
                {others.map((x) => `${x.program?.title ?? '¿?'} (${fmtRange(x.startMin, x.endMin)})`).join(', ') ||
                  'otra emisión'}
                .
              </div>
            </div>
          )}

          {/* Episodio */}
          <section className="rounded-[3px] border border-slate-300 p-2.5 dark:border-[#232D3E]">
            <h3 className="mb-2 flex items-baseline gap-2 text-[10px] font-bold uppercase tracking-wider text-slate-700 dark:text-slate-200">
              {airing.kind === 'grid' ? 'Origen' : 'Episodio'}
              <small className="ml-auto text-[9.5px] font-medium normal-case tracking-normal text-slate-500 dark:text-slate-400">
                {epSub}
              </small>
            </h3>

            {airing.kind === 'grid' ? (
              <div className="rounded-[3px] border border-slate-300 bg-slate-50 px-2.5 py-2 text-[11px] leading-relaxed text-slate-700 dark:border-[#2B374C] dark:bg-[#161D29] dark:text-slate-200">
                <b className="block">Bloque de la parrilla diaria</b>
                Se añadió directamente en STUDIO → Programación (parrilla diaria), no mediante
                una regla o emisión especial del calendario. Se emite tal como está guardado en
                la parrilla.
                {airing.note ? (
                  <span className="mt-1 block text-slate-500 dark:text-slate-400">
                    Nota: {airing.note}
                  </span>
                ) : null}
              </div>
            ) : airing.skipped ? (
              <div className="rounded-[3px] border border-orange-400/50 bg-orange-50 px-2.5 py-2 text-[11px] text-orange-900 dark:bg-orange-950/30 dark:text-orange-200">
                <b className="block">Emisión cancelada</b>
                {airing.note ? `${airing.note}. ` : ''}No se emite y no consume ningún episodio de la
                secuencia.
              </div>
            ) : airing.episode ? (
              <div
                className="rounded-[3px] border-l-[3px] px-2.5 py-2"
                style={{ borderLeftColor: color, backgroundColor: calAlpha(color, 0.12) }}
              >
                {airing.episode.number && (
                  <span className="block text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-300">
                    {airing.episode.season ? `${airing.episode.season} · ` : ''}
                    {airing.episode.number}
                  </span>
                )}
                {airing.episode.title && (
                  <span className="block text-xs font-semibold">{airing.episode.title}</span>
                )}
                <span className="block text-[11px] text-slate-600 dark:text-slate-300">
                  {airing.episode.synopsis || 'Sin sinopsis.'}
                </span>
                <span className="mt-1 block font-mono text-[10px] text-slate-500 dark:text-slate-400">
                  {episodeSourceLabel(airing.episode.source)}
                </span>
              </div>
            ) : (
              <div className="rounded-[3px] border border-amber-400/60 bg-amber-50 px-2.5 py-2 text-[11px] text-amber-900 dark:bg-amber-950/30 dark:text-amber-200">
                <b className="block">Sin episodio · se emite relleno de continuidad</b>
                {eps.length === 0
                  ? 'Este programa todavía no tiene episodios cargados.'
                  : airing.kind === 'special'
                    ? 'Elige el episodio que quieres emitir en esta fecha.'
                    : `La secuencia ya consumió los ${eps.length} episodios disponibles. Agrega más episodios o fija uno manualmente para esta fecha.`}
              </div>
            )}

            {!airing.skipped && airing.kind === 'rule' && eps.length > 0 && (
              <div className="mt-2.5">
                <label className="mb-1 block text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  Asignación de episodio
                </label>
                <select className={CAL_INPUT_CLS} value={sel} onChange={(e) => setSel(e.target.value)}>
                  <option value="auto">
                    Automático · {airing.autoEpisode ? episodeLabel(airing.autoEpisode) : 'sin episodio'}
                  </option>
                  {eps.map((e) => (
                    <option key={e.id} value={e.id}>
                      {e.season ? `${e.season} · ` : ''}
                      {episodeLabel(e)}
                    </option>
                  ))}
                </select>
                <p className="mt-1 text-[10px] text-slate-500 dark:text-slate-400">
                  «Automático» sigue el orden de la lista de episodios. Si eliges uno, solo cambia esta
                  fecha.
                </p>
                <button
                  type="button"
                  disabled={busy || !canApply}
                  onClick={() => void apply()}
                  className={`mt-2 ${CAL_PRIMARY_BTN}`}
                >
                  Aplicar episodio
                </button>
              </div>
            )}

            {!airing.skipped && airing.kind === 'special' && eps.length > 0 && (
              <div className="mt-2.5">
                <label className="mb-1 block text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  Episodio de esta emisión especial
                </label>
                <select className={CAL_INPUT_CLS} value={sel} onChange={(e) => setSel(e.target.value)}>
                  <option value="none">Sin episodio (relleno)</option>
                  {eps.map((e) => (
                    <option key={e.id} value={e.id}>
                      {e.season ? `${e.season} · ` : ''}
                      {episodeLabel(e)}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  disabled={busy || !canApply}
                  onClick={() => void apply()}
                  className={`mt-2 ${CAL_PRIMARY_BTN}`}
                >
                  Aplicar episodio
                </button>
              </div>
            )}

            {prog && airing.kind !== 'grid' && calendar.programs.some((p) => p.id === prog.id) && (
              <button
                type="button"
                disabled={busy}
                onClick={() => onEditProgram(prog.id)}
                className={`mt-2 inline-flex items-center gap-1 ${eps.length === 0 ? CAL_PRIMARY_BTN : CAL_GHOST_BTN}`}
                title="Abre el programa para editar el título de cada episodio o agregar episodios"
              >
                <Pencil className="h-3 w-3" />
                {eps.length === 0 ? 'Agregar episodios al programa' : 'Editar títulos de episodios'}
              </button>
            )}

            {airing.skipped && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void onRestore()}
                className={`mt-2.5 ${CAL_PRIMARY_BTN}`}
              >
                Reactivar esta emisión
              </button>
            )}
          </section>

          {/* Origen de la emisión */}
          {rule && (
            <section className="rounded-[3px] border border-slate-300 p-2.5 dark:border-[#232D3E]">
              <h3 className="mb-2 text-[10px] font-bold uppercase tracking-wider text-slate-700 dark:text-slate-200">
                Horario <small className="ml-1 font-medium normal-case tracking-normal text-slate-500 dark:text-slate-400">Regla semanal</small>
              </h3>
              <p className="text-[11.5px] leading-relaxed">
                <b>{daysLabel(rule.days)}</b> · {fmtRange(rule.startMin, rule.startMin + rule.durationMin)}{' '}
                <span className="text-slate-500 dark:text-slate-400">({fmtDurMin(rule.durationMin)})</span>
              </p>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                Vigencia: {!rule.from && !rule.to
                  ? 'Sin límite de fechas'
                  : `${rule.from ? `Desde el ${fmtDMY(rule.from)}` : 'Desde el inicio'}, ${
                      rule.to ? `hasta el ${fmtDMY(rule.to)}` : 'sin fecha de fin'
                    }`}
              </p>
              {rule.note && (
                <p className="text-[11px] text-slate-500 dark:text-slate-400">Nota: {rule.note}</p>
              )}
              <button
                type="button"
                disabled={busy}
                onClick={() => onEditRule(rule.id)}
                className={`mt-2 ${CAL_GHOST_BTN}`}
              >
                <Pencil className="h-3 w-3" />
                Editar horario
              </button>
              <p className="mt-1.5 text-[10px] text-slate-500 dark:text-slate-400">
                Editar el horario cambia todas las fechas de esta regla.
              </p>
            </section>
          )}

          {special && (
            <section className="rounded-[3px] border border-slate-300 p-2.5 dark:border-[#232D3E]">
              <h3 className="mb-2 text-[10px] font-bold uppercase tracking-wider text-slate-700 dark:text-slate-200">
                Emisión especial{' '}
                <small className="ml-1 font-medium normal-case tracking-normal text-slate-500 dark:text-slate-400">
                  Excepción de una sola fecha
                </small>
              </h3>
              <p className="text-[11.5px] text-slate-700 dark:text-slate-300">
                {special.note || 'Sin nota.'}
              </p>
              <div className="mt-2 flex flex-wrap gap-1.5">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => onEditSpecial(special.id)}
                  className={CAL_GHOST_BTN}
                >
                  <Pencil className="h-3 w-3" />
                  Editar emisión especial
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => onDeleteSpecial(special.id)}
                  className={CAL_DANGER_BTN}
                >
                  <Trash2 className="h-3 w-3" />
                  Eliminar
                </button>
              </div>
            </section>
          )}

          {/* Historial de emisión (as-run) */}
          <section className="rounded-[3px] border border-slate-300 p-2.5 dark:border-[#232D3E]">
            <h3 className="mb-2 flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-wider text-slate-700 dark:text-slate-200">
              <History className="h-3 w-3" />
              Historial de emisión
              <small className="ml-auto font-mono text-[9.5px] font-medium normal-case tracking-normal text-slate-500 dark:text-slate-400">
                as-run de la plataforma
              </small>
            </h3>
            {aired && aired.count > 0 ? (
              <>
                <p className="inline-flex items-center gap-1.5 rounded-[2px] border border-emerald-500/50 bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wide text-emerald-700 dark:text-emerald-300">
                  Emitido · {aired.count} registro{aired.count === 1 ? '' : 's'} ·{' '}
                  {aired.firstClock.slice(0, 5)}–{aired.lastClock.slice(0, 5)}
                </p>
                <div className="mt-2 max-h-44 divide-y divide-slate-100 overflow-y-auto rounded-[2px] border border-slate-200 dark:divide-[#1B2433] dark:border-[#232D3E]">
                  {aired.entries.map((e) => (
                    <div
                      key={e.id}
                      className="flex items-center gap-2 px-2 py-1 text-[10.5px]"
                    >
                      <span className="w-12 shrink-0 font-mono font-semibold tabular-nums text-slate-600 dark:text-slate-300">
                        {e.clock.slice(0, 5)}
                      </span>
                      <span className="min-w-0 flex-1 truncate text-slate-800 dark:text-slate-100">
                        {e.title}
                      </span>
                      <span className="shrink-0 font-mono text-[9.5px] tabular-nums text-slate-500 dark:text-slate-400">
                        {Math.round(e.durationSec)}s
                      </span>
                      <span
                        className={`shrink-0 rounded-[2px] border px-1 text-[8px] font-bold uppercase ${
                          e.status === 'AIRED'
                            ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                            : 'border-amber-500/40 bg-amber-500/15 text-amber-700 dark:text-amber-300'
                        }`}
                      >
                        {e.status}
                      </span>
                    </div>
                  ))}
                </div>
              </>
            ) : (
              <p className="text-[11px] italic text-slate-500 dark:text-slate-400">
                Sin registros de as-run para esta ventana horaria. Si la emisión es futura, aparecerá
                aquí en cuanto termine de emitirse.
              </p>
            )}
          </section>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2 border-t border-slate-300 px-4 py-2.5 dark:border-[#232D3E]">
          {airing.kind === 'rule' && !airing.skipped && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void onSkip()}
              className={CAL_DANGER_BTN}
            >
              Cancelar esta emisión
            </button>
          )}
          <span className="flex-1" />
          <button type="button" onClick={onClose} className={CAL_GHOST_BTN}>
            Cerrar
          </button>
        </div>
      </aside>
    </div>
  );
}
