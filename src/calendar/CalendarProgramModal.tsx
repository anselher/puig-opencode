import { useMemo, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Clock,
  FileText,
  Layers,
  Plus,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import type {
  CalendarEpisode,
  CalendarEpisodeSource,
  CalendarProgram,
  CalendarStore,
  LabWorkspaceState,
  MediaAsset,
  ProgramContainer,
  VirtualSegment,
} from '../types/playout';
import {
  CAL_PALETTE,
  calCategoryColor,
  calPad2,
  calUid,
} from '../utils/calendarEngine';
import { episodeContentDurationSec } from '../utils/calendarEngine';
import {
  mergeCategoryCatalog,
  normalizeCategoryName,
  PLATFORM_DEFAULT_CATEGORIES,
} from '../utils/categories';
import {
  calAlpha,
  CAL_DANGER_BTN,
  CAL_GHOST_BTN,
  CAL_INPUT_CLS,
  CAL_LABEL_CLS,
  CAL_PRIMARY_BTN,
  calNormText,
} from './calendarUi';
import { CategorySelect } from '../components/CategorySelect';

interface Props {
  state: LabWorkspaceState;
  calendar: CalendarStore;
  programId?: string;
  busy: boolean;
  onClose: () => void;
  onSave: (program: CalendarProgram) => Promise<boolean>;
  onDelete: (programId: string) => Promise<boolean>;
}

function deepCloneEpisodes(list: CalendarEpisode[]): CalendarEpisode[] {
  return list.map((e) => ({ ...e, source: { ...e.source } }));
}

function fmtSecs(sec: number | null): string {
  if (sec == null) return '—';
  const s = Math.round(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) return `${h}:${calPad2(m)}:${calPad2(r)}`;
  return `${m}:${calPad2(r)}`;
}

function nextEpisodeNumber(eps: CalendarEpisode[]): string {
  const last = eps[eps.length - 1];
  const m = last && /^(.*?)(\d+)\s*$/.exec(last.number || '');
  if (m) return m[1] + String(Number(m[2]) + 1).padStart(m[2].length, '0');
  return 'E' + calPad2(eps.length + 1);
}

function defaultCategory(calendar: CalendarStore): string {
  const used = new Set(calendar.programs.map((p) => p.category));
  const free = PLATFORM_DEFAULT_CATEGORIES.find((c) => !used.has(c.name));
  return free ? free.name : PLATFORM_DEFAULT_CATEGORIES[0].name;
}

export function CalendarProgramModal({
  state,
  calendar,
  programId,
  busy,
  onClose,
  onSave,
  onDelete,
}: Props) {
  const existing = programId ? calendar.programs.find((p) => p.id === programId) : undefined;
  const editing = Boolean(existing);

  const [title, setTitle] = useState(existing?.title ?? '');
  const [category, setCategory] = useState(existing?.category ?? defaultCategory(calendar));
  const [color, setColor] = useState(existing?.color ?? calCategoryColor(defaultCategory(calendar)));
  const [description, setDescription] = useState(existing?.description ?? '');
  const [episodes, setEpisodes] = useState<CalendarEpisode[]>(() =>
    existing ? deepCloneEpisodes(existing.episodes) : []
  );
  const [error, setError] = useState<string | null>(null);
  const [addMode, setAddMode] = useState<null | 'segments' | 'clips'>(null);
  const [segAssetId, setSegAssetId] = useState('');
  const [clipSearch, setClipSearch] = useState('');
  const [clipChecked, setClipChecked] = useState<Record<string, boolean>>({});

  const activeSources = useMemo(
    () => state.sources.filter((a) => (a.status ?? 'active') === 'active'),
    [state.sources]
  );
  const contentAssets = useMemo(
    () =>
      activeSources
        .filter((a) => a.kind === 'program' || a.kind === 'long_vod')
        .sort((a, b) => a.title.localeCompare(b.title, 'es')),
    [activeSources]
  );
  const segmentAssets = useMemo(
    () =>
      contentAssets.filter((a) => (state.cues[a.id]?.segments?.length ?? 0) > 0),
    [contentAssets, state.cues]
  );
  const plainPrograms = useMemo(
    () =>
      state.programs
        .filter((p) => !p.id.startsWith('prog-cal-'))
        .sort((a, b) => a.title.localeCompare(b.title, 'es')),
    [state.programs]
  );
  const categories = useMemo(
    () =>
      mergeCategoryCatalog(state.categories ?? [], [
        ...calendar.programs.map((p) => p.category),
        ...state.programs.map((p) => p.category),
      ]),
    [state.categories, calendar.programs, state.programs]
  );

  const segmentsFor = (assetId: string): VirtualSegment[] =>
    state.cues[assetId]?.segments ?? [];

  /** Nombre del contenido de origen (clip, segmento o contenedor) para un episodio. */
  const sourceTitleForEpisode = (ep: CalendarEpisode): string => {
    const src = ep.source;
    if (src.kind === 'program') {
      return plainPrograms.find((p) => p.id === src.programId)?.title ?? '';
    }
    const asset =
      activeSources.find((a) => a.id === src.assetId) ??
      state.sources.find((a) => a.id === src.assetId);
    if (src.kind === 'segment') {
      const seg = segmentsFor(src.assetId).find((s) => s.id === src.segmentId);
      return seg?.label?.trim() || asset?.title || '';
    }
    return asset?.title || '';
  };

  const blankTitleCount = episodes.filter((e) => !(e.title || '').trim()).length;

  const fillTitlesFromSources = () => {
    setEpisodes((prev) =>
      prev.map((ep) => {
        if ((ep.title || '').trim()) return ep;
        const title = sourceTitleForEpisode(ep).trim().slice(0, 120);
        return title ? { ...ep, title } : ep;
      })
    );
    setError(null);
  };

  const defaultSource = (): CalendarEpisodeSource | null => {
    if (contentAssets.length > 0) return { kind: 'asset', assetId: contentAssets[0].id };
    if (plainPrograms.length > 0) return { kind: 'program', programId: plainPrograms[0].id };
    return null;
  };

  const updateEp = (index: number, patch: Partial<CalendarEpisode>) => {
    setEpisodes((prev) => prev.map((e, i) => (i === index ? { ...e, ...patch } : e)));
  };

  const patchSource = (index: number, source: CalendarEpisodeSource) => {
    updateEp(index, { source });
  };

  const changeSourceKind = (index: number, kind: CalendarEpisodeSource['kind']) => {
    const ep = episodes[index];
    const prev = ep.source;
    const prevAssetId = prev.kind === 'asset' || prev.kind === 'segment' ? prev.assetId : undefined;
    if (kind === 'asset') {
      const assetId =
        (prevAssetId && activeSources.some((a) => a.id === prevAssetId)
          ? prevAssetId
          : contentAssets[0]?.id) ?? '';
      patchSource(index, { kind: 'asset', assetId });
    } else if (kind === 'segment') {
      let assetId = '';
      if (prevAssetId && segmentsFor(prevAssetId).length > 0) assetId = prevAssetId;
      else if (segmentsFor(prevAssetId ?? '')[0] && prevAssetId) assetId = prevAssetId;
      else assetId = segmentAssets[0]?.id ?? '';
      const segs = segmentsFor(assetId);
      const segId = prev.kind === 'segment' ? prev.segmentId : segs[0]?.id ?? '';
      patchSource(index, {
        kind: 'segment',
        assetId,
        segmentId: segs.some((s) => s.id === segId) ? segId : segs[0]?.id ?? '',
      });
    } else {
      patchSource(index, { kind: 'program', programId: plainPrograms[0]?.id ?? '' });
    }
  };

  const addEmptyEpisode = () => {
    const source = defaultSource();
    if (!source) {
      setError('No hay clips en la videoteca ni contenedores de programa para asociar al episodio.');
      return;
    }
    setError(null);
    setEpisodes((prev) => [
      ...prev,
      {
        id: calUid('calep'),
        season: undefined,
        number: nextEpisodeNumber(prev),
        title: '',
        synopsis: '',
        source,
      },
    ]);
  };

  const openSegmentsPicker = () => {
    if (segmentAssets.length === 0) {
      setError('Ningún clip tiene segmentos (particiones/capítulos). Créalos en el Marcador Clip Largo.');
      return;
    }
    setError(null);
    setAddMode('segments');
    setSegAssetId((prev) =>
      prev && segmentAssets.some((a) => a.id === prev) ? prev : segmentAssets[0].id
    );
  };

  const importSegments = () => {
    const asset = segmentAssets.find((a) => a.id === segAssetId);
    const segs = asset ? segmentsFor(asset.id) : [];
    if (!asset || segs.length === 0) {
      setError('Elige un clip con segmentos.');
      return;
    }
    setEpisodes((prev) => {
      const next = [...prev];
      for (const seg of segs) {
        const label = (seg.label || '').trim();
        next.push({
          id: calUid('calep'),
          season: undefined,
          number: nextEpisodeNumber(next),
          title: label || `Parte ${next.length + 1}`,
          synopsis: '',
          source: { kind: 'segment', assetId: asset.id, segmentId: seg.id },
        });
      }
      return next;
    });
    setAddMode(null);
  };

  const openClipsPicker = () => {
    if (contentAssets.length === 0) {
      setError('No hay clips de programa o VOD en la videoteca.');
      return;
    }
    setError(null);
    setAddMode('clips');
    setClipChecked({});
  };

  const importSelectedClips = () => {
    const chosen = contentAssets.filter((a) => clipChecked[a.id]);
    if (chosen.length === 0) {
      setError('Marca al menos un clip.');
      return;
    }
    setEpisodes((prev) => {
      const next = [...prev];
      for (const asset of chosen) {
        next.push({
          id: calUid('calep'),
          season: undefined,
          number: nextEpisodeNumber(next),
          title: asset.title,
          synopsis: '',
          source: { kind: 'asset', assetId: asset.id },
        });
      }
      return next;
    });
    setAddMode(null);
    setClipChecked({});
  };

  const moveEp = (index: number, delta: number) => {
    setEpisodes((prev) => {
      const j = index + delta;
      if (j < 0 || j >= prev.length) return prev;
      const copy = [...prev];
      [copy[index], copy[j]] = [copy[j], copy[index]];
      return copy;
    });
  };

  const removeEp = (index: number) => {
    setEpisodes((prev) => prev.filter((_, i) => i !== index));
  };

  const validate = (): string | null => {
    if (!title.trim()) return 'Escribe un título para el programa.';
    for (let i = 0; i < episodes.length; i++) {
      const ep = episodes[i];
      const src = ep.source;
      const label = `${ep.number || `#${i + 1}`}${ep.title ? ` · ${ep.title}` : ''}`;
      if (src.kind === 'asset') {
        if (!src.assetId || !activeSources.some((a) => a.id === src.assetId)) {
          return `Episodio ${label}: elige un clip de la videoteca.`;
        }
        if (src.inSec != null && src.outSec != null && src.outSec <= src.inSec) {
          return `Episodio ${label}: el recorte «Hasta» debe ser mayor que «Desde».`;
        }
      } else if (src.kind === 'segment') {
        const segs = segmentsFor(src.assetId);
        if (!src.assetId || !segs.some((s) => s.id === src.segmentId)) {
          return `Episodio ${label}: elige el clip y su segmento.`;
        }
      } else {
        if (
          !src.programId ||
          !plainPrograms.some((p) => p.id === src.programId)
        ) {
          return `Episodio ${label}: elige un contenedor de programa existente.`;
        }
      }
    }
    return null;
  };

  const submit = async () => {
    const err = validate();
    if (err) {
      setError(err);
      return;
    }
    const effectiveCategory = normalizeCategoryName(category);
    if (!effectiveCategory) {
      setError('Elige una categoría o agrega una nueva.');
      return;
    }
    const knownCategory = categories.find(
      (c) => c.toLowerCase() === effectiveCategory.toLowerCase()
    );
    const finalCategory = knownCategory ?? effectiveCategory;
    setError(null);
    const clean: CalendarProgram = {
      id: existing?.id ?? calUid('calprg'),
      title: title.trim().slice(0, 90),
      category: finalCategory.slice(0, 60),
      color:
        CAL_PALETTE.includes(color) || /^#[0-9a-fA-F]{6}$/.test(color)
          ? color
          : CAL_PALETTE[0],
      description: description.trim().slice(0, 280),
      episodes: episodes.map((e) => ({
        id: e.id || calUid('calep'),
        season: e.season?.trim() ? e.season.trim().slice(0, 12) : undefined,
        number: (e.number || '').trim().slice(0, 24),
        title: (e.title || '').trim().slice(0, 120),
        synopsis: (e.synopsis || '').trim().slice(0, 400),
        source: e.source,
      })),
      updatedAt: new Date().toISOString(),
    };
    const ok = await onSave(clean);
    if (ok) onClose();
  };

  const handleDelete = async () => {
    if (!existing) return;
    const ruleCount = calendar.rules.filter((r) => r.programId === existing.id).length;
    const extra = ruleCount
      ? ` También se borrarán ${ruleCount === 1 ? 'su horario' : `sus ${ruleCount} horarios`} y las excepciones asociadas.`
      : ' También se borrarán sus emisiones especiales.';
    if (!window.confirm(`¿Eliminar el programa «${existing.title}»?${extra}`)) return;
    const ok = await onDelete(existing.id);
    if (ok) onClose();
  };

  const filteredContentAssets = contentAssets.filter((a) => {
    const q = calNormText(clipSearch).trim();
    if (!q) return true;
    return calNormText(`${a.title} ${a.slug} ${a.category}`).includes(q);
  });

  const selectedCount = Object.values(clipChecked).filter(Boolean).length;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3">
      <div className="absolute inset-0 bg-black/50" onClick={busy ? undefined : onClose} aria-hidden="true" />
      <div
        className="relative z-10 flex max-h-[92vh] w-full max-w-3xl flex-col overflow-hidden rounded-[4px] border border-slate-300 bg-white text-slate-900 shadow-2xl dark:border-[#232D3E] dark:bg-[#10151E] dark:text-slate-100"
        role="dialog"
        aria-label="Programa del calendario"
      >
        <div className="flex shrink-0 items-start gap-3 border-b border-slate-300 px-4 py-3 dark:border-[#232D3E]">
          <div className="min-w-0">
            <p className="text-[10px] font-bold uppercase tracking-wider text-[#2F6FED] dark:text-[#6EA4FF]">
              {editing ? 'Editar programa' : 'Nuevo programa'}
            </p>
            <h2 className="font-display text-lg font-bold leading-tight">
              {editing ? title || 'Programa' : 'Crear programa'}
            </h2>
            <p className="text-[10.5px] uppercase tracking-wide text-slate-500 dark:text-slate-400">
              {episodes.length} {episodes.length === 1 ? 'episodio cargado' : 'episodios cargados'}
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
            <label className={CAL_LABEL_CLS} htmlFor="cal-p-title">
              Título del programa
            </label>
            <input
              id="cal-p-title"
              type="text"
              value={title}
              maxLength={90}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="Ej.: Cocina de casa"
              className={CAL_INPUT_CLS}
              autoFocus
            />
          </div>

          <div className="mb-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className={CAL_LABEL_CLS} htmlFor="cal-p-cat">
                Categoría
              </label>
              <CategorySelect
                id="cal-p-cat"
                value={category}
                options={categories}
                onChange={(next) => {
                  if (calCategoryColor(category) === color) setColor(calCategoryColor(next));
                  setCategory(next);
                }}
                className={CAL_INPUT_CLS}
                inputClassName={CAL_INPUT_CLS}
              />
            </div>
            <div>
              <span className={CAL_LABEL_CLS}>Color en la grilla</span>
              <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                {CAL_PALETTE.map((c) => (
                  <button
                    key={c}
                    type="button"
                    onClick={() => setColor(c)}
                    className={`h-5 w-5 rounded-[2px] border-2 ${
                      calNormText(c) === calNormText(color)
                        ? 'border-slate-900 dark:border-white'
                        : 'border-transparent'
                    }`}
                    style={{ backgroundColor: c }}
                    title={c}
                    aria-label={`Color ${c}`}
                    aria-pressed={calNormText(c) === calNormText(color)}
                  />
                ))}
              </div>
            </div>
          </div>

          <div className="mb-4">
            <label className={CAL_LABEL_CLS} htmlFor="cal-p-desc">
              Descripción breve (opcional)
            </label>
            <textarea
              id="cal-p-desc"
              value={description}
              maxLength={280}
              rows={2}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="De qué trata el programa…"
              className={`${CAL_INPUT_CLS} resize-y`}
            />
          </div>

          {/* Episodios */}
          <div className="mb-2 flex flex-wrap items-center gap-2">
            <div className="flex items-baseline gap-1.5">
              <span className={CAL_LABEL_CLS}>Episodios</span>
              <span className="rounded-[2px] bg-slate-100 px-1.5 font-mono text-[10px] font-bold text-slate-600 dark:bg-[#1A2230] dark:text-slate-300">
                {episodes.length}
              </span>
            </div>
            <div className="ml-auto flex flex-wrap gap-1.5">
              <button
                type="button"
                className={CAL_GHOST_BTN}
                onClick={fillTitlesFromSources}
                disabled={busy || blankTitleCount === 0}
                title="Rellena los títulos vacíos con el nombre del clip, segmento o contenedor de origen"
              >
                <FileText className="h-3 w-3" />
                Títulos desde clips{blankTitleCount > 0 ? ` (${blankTitleCount})` : ''}
              </button>
              <button type="button" className={CAL_GHOST_BTN} onClick={addEmptyEpisode} disabled={busy}>
                <Plus className="h-3 w-3" />
                Episodio
              </button>
              <button
                type="button"
                className={CAL_GHOST_BTN}
                onClick={openSegmentsPicker}
                disabled={busy}
                title="Crear un episodio por cada segmento (partición/capítulo) de un clip"
              >
                <Layers className="h-3 w-3" />
                Desde segmentos…
              </button>
              <button
                type="button"
                className={CAL_GHOST_BTN}
                onClick={openClipsPicker}
                disabled={busy}
                title="Crear un episodio por cada clip de la videoteca que elijas"
              >
                <Clock className="h-3 w-3" />
                Desde clips…
              </button>
            </div>
          </div>
          <p className="mb-2 text-[10.5px] leading-relaxed text-slate-500 dark:text-slate-400">
            Cada emisión toma el siguiente episodio de esta lista, en orden. Las emisiones canceladas no
            avanzan la secuencia y las especiales no la consumen. Para saltar o fijar un episodio en una
            fecha concreta, usa el panel de la emisión en la grilla. Un episodio puede ser un clip
            completo, un segmento del Marcador Clip Largo o un contenedor de «Programa y SCTE-35».
          </p>
          <p className="mb-2 text-[10.5px] leading-relaxed text-slate-500 dark:text-slate-400">
            Los capítulos se editan en el campo <b>Título del episodio</b> de cada fila (junto a su
            código E01, E02…). Si queda vacío se muestra solo el código; el nombre del clip de la
            videoteca se ve en <b>Clip del episodio</b> y puedes copiarlo a todos los títulos vacíos con
            <b> Títulos desde clips</b> antes de guardar.
          </p>

          {/* Selector de segmentos */}
          {addMode === 'segments' && (
            <div className="mb-3 rounded-[3px] border border-[#2F6FED]/50 bg-blue-50/60 p-2.5 dark:bg-blue-950/20">
              <div className="mb-1.5 flex items-center justify-between">
                <b className="text-[11px]">Importar episodios desde segmentos de un clip</b>
                <button
                  type="button"
                  onClick={() => setAddMode(null)}
                  className="text-[10px] font-semibold text-slate-500 hover:text-slate-800 dark:hover:text-slate-200"
                >
                  Cancelar
                </button>
              </div>
              <select
                className={CAL_INPUT_CLS}
                value={segAssetId}
                onChange={(e) => setSegAssetId(e.target.value)}
              >
                {segmentAssets.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.title} ({segmentsFor(a.id).length} segmentos)
                  </option>
                ))}
              </select>
              <div className="mt-1.5 max-h-32 overflow-y-auto rounded-[2px] border border-slate-300 bg-white dark:border-[#232D3E] dark:bg-[#0F141C]">
                {segmentsFor(segAssetId).map((s, idx) => (
                  <div
                    key={s.id}
                    className="flex items-center gap-2 border-b border-slate-100 px-2 py-1 text-[10.5px] last:border-b-0 dark:border-[#1A2230]"
                  >
                    <span className="font-mono text-slate-400">{idx + 1}</span>
                    <span className="min-w-0 flex-1 truncate">{s.label || `Parte ${idx + 1}`}</span>
                    <span className="font-mono text-slate-500">
                      {fmtSecs(s.inSec)}–{fmtSecs(s.outSec)}
                    </span>
                  </div>
                ))}
              </div>
              <button
                type="button"
                className={`mt-2 ${CAL_PRIMARY_BTN}`}
                disabled={busy}
                onClick={importSegments}
              >
                Agregar {segmentsFor(segAssetId).length} episodios desde segmentos
              </button>
            </div>
          )}

          {/* Selector de clips */}
          {addMode === 'clips' && (
            <div className="mb-3 rounded-[3px] border border-[#2F6FED]/50 bg-blue-50/60 p-2.5 dark:bg-blue-950/20">
              <div className="mb-1.5 flex items-center justify-between gap-2">
                <b className="text-[11px]">Importar episodios desde clips de la videoteca</b>
                <button
                  type="button"
                  onClick={() => setAddMode(null)}
                  className="text-[10px] font-semibold text-slate-500 hover:text-slate-800 dark:hover:text-slate-200"
                >
                  Cancelar
                </button>
              </div>
              <div className="relative mb-1.5">
                <Search className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-slate-400" />
                <input
                  type="search"
                  value={clipSearch}
                  onChange={(e) => setClipSearch(e.target.value)}
                  placeholder="Filtrar clips por título, slug o categoría…"
                  className={`${CAL_INPUT_CLS} pl-7`}
                />
              </div>
              <div className="max-h-44 overflow-y-auto rounded-[2px] border border-slate-300 bg-white dark:border-[#232D3E] dark:bg-[#0F141C]">
                {filteredContentAssets.slice(0, 120).map((a) => (
                  <label
                    key={a.id}
                    className="flex cursor-pointer items-center gap-2 border-b border-slate-100 px-2 py-1 text-[10.5px] last:border-b-0 hover:bg-slate-50 dark:border-[#1A2230] dark:hover:bg-[#161D29]"
                  >
                    <input
                      type="checkbox"
                      checked={Boolean(clipChecked[a.id])}
                      onChange={(e) =>
                        setClipChecked((prev) => ({ ...prev, [a.id]: e.target.checked }))
                      }
                    />
                    <span className="min-w-0 flex-1 truncate">{a.title}</span>
                    <span className="font-mono text-slate-500">{fmtSecs(a.durationSec)}</span>
                  </label>
                ))}
                {filteredContentAssets.length === 0 && (
                  <p className="p-2 text-[10.5px] text-slate-500">Sin clips que coincidan.</p>
                )}
              </div>
              <button
                type="button"
                className={`mt-2 ${CAL_PRIMARY_BTN}`}
                disabled={busy || selectedCount === 0}
                onClick={importSelectedClips}
              >
                Agregar {selectedCount || ''} clip{selectedCount === 1 ? '' : 's'} como episodios
              </button>
            </div>
          )}

          {episodes.length === 0 ? (
            <p className="rounded-[3px] border border-dashed border-slate-300 px-3 py-4 text-center text-[11px] text-slate-500 dark:border-[#2B374C] dark:text-slate-400">
              Todavía no hay episodios. Si guardas el programa sin episodios, sus emisiones quedarán
              como «Sin episodio» y se emitirá relleno de continuidad hasta que agregues alguno.
            </p>
          ) : (
            <div className="flex flex-col gap-1.5">
              {episodes.map((ep, i) => {
                const src = ep.source;
                const durSec = episodeContentDurationSec(ep, state.sources, state.cues, state.programs);
                const segs = src.kind === 'segment' ? segmentsFor(src.assetId) : [];
                const asset = src.kind === 'asset' || src.kind === 'segment'
                  ? activeSources.find((a) => a.id === src.assetId)
                  : undefined;
                return (
                  <div
                    key={ep.id}
                    className="rounded-[3px] border border-slate-300 bg-slate-50/60 p-2 dark:border-[#232D3E] dark:bg-[#0C1118]"
                  >
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="w-5 shrink-0 text-right font-mono text-[10px] text-slate-400">
                        {i + 1}
                      </span>
                      <input
                        type="text"
                        value={ep.season ?? ''}
                        maxLength={12}
                        onChange={(e) =>
                          updateEp(i, {
                            season: e.target.value ? e.target.value : undefined,
                          })
                        }
                        placeholder="T1"
                        title="Temporada (opcional)"
                        aria-label={`Temporada del episodio ${i + 1}`}
                        className={`${CAL_INPUT_CLS} w-14 font-mono`}
                      />
                      <input
                        type="text"
                        value={ep.number}
                        maxLength={24}
                        onChange={(e) => updateEp(i, { number: e.target.value })}
                        placeholder={`E${calPad2(i + 1)}`}
                        title="Código del episodio"
                        aria-label={`Código del episodio ${i + 1}`}
                        className={`${CAL_INPUT_CLS} w-24 font-mono`}
                      />
                      <input
                        type="text"
                        value={ep.title}
                        maxLength={120}
                        onChange={(e) => updateEp(i, { title: e.target.value })}
                        placeholder={
                          sourceTitleForEpisode(ep)
                            ? `Vacío (clip: ${sourceTitleForEpisode(ep).slice(0, 42)})`
                            : 'Título del episodio'
                        }
                        title="Título del episodio (editable). Si se deja vacío se muestra solo el código."
                        aria-label={`Título del episodio ${i + 1}`}
                        className={`${CAL_INPUT_CLS} min-w-[140px] flex-1`}
                      />
                      <div className="flex shrink-0 items-center gap-0.5">
                        <button
                          type="button"
                          onClick={() => moveEp(i, -1)}
                          disabled={i === 0}
                          className="rounded-[3px] border border-slate-300 p-1 text-slate-600 hover:bg-slate-100 disabled:opacity-30 dark:border-[#2B374C] dark:text-slate-300 dark:hover:bg-[#1E2736]"
                          title="Subir episodio"
                          aria-label={`Subir episodio ${i + 1}`}
                        >
                          <ArrowUp className="h-3 w-3" />
                        </button>
                        <button
                          type="button"
                          onClick={() => moveEp(i, 1)}
                          disabled={i === episodes.length - 1}
                          className="rounded-[3px] border border-slate-300 p-1 text-slate-600 hover:bg-slate-100 disabled:opacity-30 dark:border-[#2B374C] dark:text-slate-300 dark:hover:bg-[#1E2736]"
                          title="Bajar episodio"
                          aria-label={`Bajar episodio ${i + 1}`}
                        >
                          <ArrowDown className="h-3 w-3" />
                        </button>
                        <button
                          type="button"
                          onClick={() => removeEp(i)}
                          className="rounded-[3px] border border-slate-300 p-1 text-red-600 hover:bg-red-50 dark:border-[#2B374C] dark:text-red-300 dark:hover:bg-red-950/40"
                          title="Eliminar episodio"
                          aria-label={`Eliminar episodio ${i + 1}`}
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      </div>
                    </div>

                    <div className="mt-1.5 flex flex-wrap items-start gap-1.5 pl-6">
                      <select
                        value={src.kind}
                        onChange={(e) =>
                          changeSourceKind(i, e.target.value as CalendarEpisodeSource['kind'])
                        }
                        aria-label={`Origen del episodio ${i + 1}`}
                        className={`${CAL_INPUT_CLS} w-[150px]`}
                      >
                        <option value="asset">Clip completo</option>
                        <option value="segment">Segmento de clip</option>
                        <option value="program">Contenedor de programa</option>
                      </select>

                      {src.kind === 'asset' && (
                        <>
                          <select
                            value={src.assetId}
                            onChange={(e) =>
                              patchSource(i, {
                                kind: 'asset',
                                assetId: e.target.value,
                              })
                            }
                            aria-label={`Clip del episodio ${i + 1}`}
                            className={`${CAL_INPUT_CLS} min-w-[180px] flex-1`}
                          >
                            {!activeSources.some((a) => a.id === src.assetId) && (
                              <option value={src.assetId}>Clip no encontrado ({src.assetId})</option>
                            )}
                            {contentAssets.map((a) => (
                              <option key={a.id} value={a.id}>
                                {a.title}
                              </option>
                            ))}
                          </select>
                          <div className="flex items-center gap-1">
                            <input
                              type="number"
                              min={0}
                              step={1}
                              value={src.inSec ?? ''}
                              onChange={(e) => {
                                const raw = e.target.value;
                                const next =
                                  raw === '' ? undefined : Math.max(0, Number(raw) || 0);
                                patchSource(i, {
                                  kind: 'asset',
                                  assetId: src.assetId,
                                  inSec: next,
                                  outSec: src.outSec,
                                });
                              }}
                              placeholder="Desde s"
                              title="Segundo de inicio dentro del clip (opcional)"
                              aria-label={`Desde segundo del episodio ${i + 1}`}
                              className={`${CAL_INPUT_CLS} w-[74px] font-mono`}
                            />
                            <input
                              type="number"
                              min={0}
                              step={1}
                              value={src.outSec ?? ''}
                              onChange={(e) => {
                                const raw = e.target.value;
                                const next =
                                  raw === '' ? undefined : Math.max(0, Number(raw) || 0);
                                patchSource(i, {
                                  kind: 'asset',
                                  assetId: src.assetId,
                                  inSec: src.inSec,
                                  outSec: next,
                                });
                              }}
                              placeholder="Hasta s"
                              title="Segundo de fin dentro del clip (opcional)"
                              aria-label={`Hasta segundo del episodio ${i + 1}`}
                              className={`${CAL_INPUT_CLS} w-[74px] font-mono`}
                            />
                          </div>
                        </>
                      )}

                      {src.kind === 'segment' && (
                        <>
                          <select
                            value={src.assetId}
                            onChange={(e) => {
                              const nextAssetId = e.target.value;
                              const nextSegs = segmentsFor(nextAssetId);
                              patchSource(i, {
                                kind: 'segment',
                                assetId: nextAssetId,
                                segmentId: nextSegs[0]?.id ?? '',
                              });
                            }}
                            aria-label={`Clip del segmento ${i + 1}`}
                            className={`${CAL_INPUT_CLS} min-w-[150px]`}
                          >
                            {!segmentAssets.some((a) => a.id === src.assetId) && (
                              <option value={src.assetId}>
                                {asset?.title ?? `Clip no encontrado (${src.assetId})`}
                              </option>
                            )}
                            {segmentAssets.map((a) => (
                              <option key={a.id} value={a.id}>
                                {a.title}
                              </option>
                            ))}
                          </select>
                          <select
                            value={src.segmentId}
                            onChange={(e) =>
                              patchSource(i, {
                                kind: 'segment',
                                assetId: src.assetId,
                                segmentId: e.target.value,
                              })
                            }
                            aria-label={`Segmento del episodio ${i + 1}`}
                            className={`${CAL_INPUT_CLS} min-w-[160px] flex-1`}
                          >
                            {!segs.some((s) => s.id === src.segmentId) && (
                              <option value={src.segmentId}>Segmento no encontrado</option>
                            )}
                            {segs.map((s, idx) => (
                              <option key={s.id} value={s.id}>
                                {s.label || `Parte ${idx + 1}`} · {fmtSecs(s.inSec)}–{fmtSecs(s.outSec)}
                              </option>
                            ))}
                          </select>
                        </>
                      )}

                      {src.kind === 'program' && (
                        <select
                          value={src.programId}
                          onChange={(e) =>
                            patchSource(i, { kind: 'program', programId: e.target.value })
                          }
                          aria-label={`Contenedor del episodio ${i + 1}`}
                          className={`${CAL_INPUT_CLS} min-w-[200px] flex-1`}
                        >
                          {!plainPrograms.some((p) => p.id === src.programId) && (
                            <option value={src.programId}>
                              Programa no encontrado ({src.programId || '—'})
                            </option>
                          )}
                          {plainPrograms.map((p) => (
                            <option key={p.id} value={p.id}>
                              {p.title} ({p.targetMinutes} min)
                            </option>
                          ))}
                        </select>
                      )}

                      <span
                        className="ml-auto shrink-0 self-center rounded-[2px] px-1.5 py-0.5 font-mono text-[10px] font-semibold tabular-nums"
                        style={{
                          backgroundColor: calAlpha('#2b6e95', 0.12),
                          color: '#2b6e95',
                        }}
                        title="Duración del contenido del episodio"
                      >
                        {fmtSecs(durSec)}
                      </span>
                    </div>

                    <div className="mt-1.5 pl-6">
                      <input
                        type="text"
                        value={ep.synopsis ?? ''}
                        maxLength={400}
                        onChange={(e) => updateEp(i, { synopsis: e.target.value })}
                        placeholder="Sinopsis (opcional)"
                        aria-label={`Sinopsis del episodio ${i + 1}`}
                        className={CAL_INPUT_CLS}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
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
              Eliminar programa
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
            {editing ? 'Guardar cambios' : 'Crear programa'}
          </button>
        </div>
      </div>
    </div>
  );
}
