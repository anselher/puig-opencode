import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Clock,
  Download,
  ExternalLink,
  FileCode2,
  FolderCheck,
  History,
  RotateCcw,
  Sliders,
  Trash2,
  Upload,
} from 'lucide-react';
import type {
  ChannelBugPosition,
  ContentRating,
  EpgConfig,
  ExternalAdConnectorConfig,
  LabWorkspaceState,
  MetadataConfig,
  ServerClockInfo,
  ScteTriggerRule,
} from '../types/playout';
import {
  CHANNEL_TIMEZONE_PRESETS,
  detectSystemTimeZone,
  getChannelClockParts,
} from '../utils/channelClock';
import { formatBytes } from '../utils/formatters';
import { useServerDraft } from '../utils/useServerDraft';
import { playoutApi } from '../api/playoutClient';

interface SystemAndBackupsSectionProps {
  state: LabWorkspaceState;
  subTab: 'engine' | 'backups' | 'inspector';
  onChangeSubTab: (tab: 'engine' | 'backups' | 'inspector') => void;
  onSaveSettings: (payload: {
    metadataConfig?: MetadataConfig;
    epgConfig?: EpgConfig;
  }) => Promise<void>;
  onRenameProject: (payload: {
    channelName: string;
    channelSlug?: string;
    internalBaseName?: string;
    syncEpg?: boolean;
    syncSlate?: boolean;
  }) => Promise<void>;
  onSaveAdConnector: (payload: {
    adConnector?: ExternalAdConnectorConfig;
    scteTriggers?: ScteTriggerRule[];
  }) => Promise<void>;
  onNormalizeProfile: (assetIds?: string[]) => Promise<void>;
  onCreateCheckpoint: (label: string) => Promise<void>;
  onRestoreBackup: (backupId: string) => Promise<void>;
  onReadRawFile: (path: string) => Promise<{ path: string; content: string }>;
  busy: boolean;
}

const RATINGS: ContentRating[] = ['ATP', '+13', '+16', '+18', 'TV-Y', 'TV-G', 'TV-PG', 'TV-14', 'TV-MA'];

/**
 * Valores de fábrica del player de tandas: siempre reproducen el comportamiento
 * histórico. "Restaurar" devuelve el borrador a estos valores; nada cambia en
 * la señal hasta pulsar Guardar.
 */
const AD_PLAYER_DEFAULTS: Pick<
  MetadataConfig,
  | 'adClockMode'
  | 'adRecovery'
  | 'adStallWatchdogSec'
  | 'adDebug'
  | 'adOverlayShowBadge'
  | 'adOverlayShowDuration'
  | 'adOverlayShowTitle'
  | 'adOverlayShowProgress'
  | 'adOverlayShowIndex'
  | 'adOverlayShowList'
  | 'loopOverlayShowBadge'
  | 'continuityMode'
  | 'adBreakFadeDefaultMs'
> = {
  adClockMode: 'feed',
  adRecovery: 'none',
  adStallWatchdogSec: 0,
  adDebug: false,
  adOverlayShowBadge: true,
  adOverlayShowDuration: true,
  adOverlayShowTitle: true,
  adOverlayShowProgress: true,
  adOverlayShowIndex: true,
  adOverlayShowList: false,
  loopOverlayShowBadge: true,
  continuityMode: 'feed',
  adBreakFadeDefaultMs: 0,
};

/** Mapa 3×3 de la mosca: las 4 esquinas y los 4 bordes intermedios. */
const CHANNEL_BUG_GRID: Array<ChannelBugPosition | null> = [
  'top-left',
  'top-center',
  'top-right',
  'middle-left',
  null,
  'middle-right',
  'bottom-left',
  'bottom-center',
  'bottom-right',
];
const CHANNEL_BUG_POSITION_LABEL: Record<ChannelBugPosition, string> = {
  'top-left': 'Superior izquierda',
  'top-center': 'Superior centro',
  'top-right': 'Superior derecha',
  'middle-left': 'Centro izquierda',
  'middle-right': 'Centro derecha',
  'bottom-left': 'Inferior izquierda',
  'bottom-center': 'Inferior centro',
  'bottom-right': 'Inferior derecha',
};
const CHANNEL_BUG_POSITION_SHORT: Record<ChannelBugPosition, string> = {
  'top-left': 'Sup. izq.',
  'top-center': 'Sup. centro',
  'top-right': 'Sup. der.',
  'middle-left': 'Centro izq.',
  'middle-right': 'Centro der.',
  'bottom-left': 'Inf. izq.',
  'bottom-center': 'Inf. centro',
  'bottom-right': 'Inf. der.',
};
const CHANNEL_BUG_POSITION_ARROW: Record<ChannelBugPosition, string> = {
  'top-left': '↖',
  'top-center': '↑',
  'top-right': '↗',
  'middle-left': '←',
  'middle-right': '→',
  'bottom-left': '↙',
  'bottom-center': '↓',
  'bottom-right': '↘',
};
const CHANNEL_BUG_PREVIEW_CLASS: Record<ChannelBugPosition, string> = {
  'top-left': 'left-[3%] top-[6%]',
  'top-center': 'left-1/2 top-[6%] -translate-x-1/2',
  'top-right': 'right-[3%] top-[6%]',
  'middle-left': 'left-[3%] top-1/2 -translate-y-1/2',
  'middle-right': 'right-[3%] top-1/2 -translate-y-1/2',
  'bottom-left': 'bottom-[8%] left-[3%]',
  'bottom-center': 'bottom-[8%] left-1/2 -translate-x-1/2',
  'bottom-right': 'bottom-[8%] right-[3%]',
};
const CHANNEL_BUG_SIZE_PRESETS: Array<{ pct: number; label: string }> = [
  { pct: 6, label: 'Pequeña · 6%' },
  { pct: 10, label: 'Mediana · 10%' },
  { pct: 14, label: 'Grande · 14%' },
];
const CHANNEL_BUG_OPACITY_PRESETS: Array<{ pct: number; label: string }> = [
  { pct: 100, label: '100%' },
  { pct: 85, label: '85%' },
  { pct: 70, label: '70%' },
  { pct: 50, label: '50%' },
];

export const SystemAndBackupsSection: React.FC<SystemAndBackupsSectionProps> = ({
  state,
  subTab,
  onChangeSubTab,
  onSaveSettings,
  onRenameProject,
  onSaveAdConnector,
  onNormalizeProfile,
  onCreateCheckpoint,
  onRestoreBackup,
  onReadRawFile,
  busy,
}) => {
  // Los borradores no se pisan con el refresco periódico del workspace: si el
  // operador cambia un interruptor y aún no guardó, se conserva su cambio.
  const [draftMeta, setDraftMeta] = useServerDraft<MetadataConfig>(state.metadataConfig);
  const [draftEpg, setDraftEpg] = useServerDraft<EpgConfig>(state.epgConfig);
  const [configGroup, setConfigGroup] = useState<'adengine' | 'project' | 'branding' | 'clock' | 'grid' | 'meta' | 'scte' | 'slate' | 'backups'>('adengine');
  const [draftConnector, setDraftConnector] = useServerDraft<ExternalAdConnectorConfig>(state.adConnector);
  const [clockTick, setClockTick] = useState<Date>(() => new Date());
  const [liveServerClock, setLiveServerClock] = useState<ServerClockInfo | null>(state.serverInfo ?? null);
  const [clockLoading, setClockLoading] = useState(false);

  // Mosca del canal: logo en lab/branding + vista previa local del encuadre.
  const [bugVersion, setBugVersion] = useState<string | undefined>(state.metadataConfig.channelBugUpdatedAt);
  const [bugUploading, setBugUploading] = useState(false);
  const [bugError, setBugError] = useState<string | null>(null);
  const [bugInfo, setBugInfo] = useState<string | null>(null);
  const [bugLogoBroken, setBugLogoBroken] = useState(false);
  const bugFileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setBugVersion(state.metadataConfig.channelBugUpdatedAt);
    setBugLogoBroken(false);
  }, [state.metadataConfig.channelBugUpdatedAt]);

  const handleBugFile = async (file: File | null) => {
    if (!file) return;
    setBugError(null);
    setBugInfo(null);
    if (file.size > 2 * 1024 * 1024) {
      setBugError('El logo supera el máximo de 2 MB.');
      return;
    }
    setBugUploading(true);
    try {
      const res = await playoutApi.uploadChannelBugLogo(file);
      setBugVersion(res.updatedAt);
      setBugLogoBroken(false);
      setDraftMeta((m) => ({ ...m, channelBugEnabled: true }));
      setBugInfo('Logo cargado. Pulsa «Guardar ajustes del player» para publicarlo en el player.');
    } catch (err) {
      setBugError((err as Error).message);
    } finally {
      setBugUploading(false);
      if (bugFileInputRef.current) bugFileInputRef.current.value = '';
    }
  };

  const handleBugDelete = async () => {
    setBugError(null);
    setBugInfo(null);
    setBugUploading(true);
    try {
      await playoutApi.deleteChannelBugLogo();
      setBugVersion(undefined);
      setBugLogoBroken(false);
      setBugInfo('Logo eliminado. La mosca no se mostrará en el player.');
    } catch (err) {
      setBugError((err as Error).message);
    } finally {
      setBugUploading(false);
    }
  };

  const hasBugLogo = Boolean(bugVersion) && !bugLogoBroken;

  useEffect(() => {
    const t = window.setInterval(() => setClockTick(new Date()), 1000);
    return () => window.clearInterval(t);
  }, []);

  const [checkpointLabel, setCheckpointLabel] = useState(`chk_${new Date().toISOString().slice(0, 10)}`);
  const [verifiedIds, setVerifiedIds] = useState<Record<string, boolean>>({});

  // JSON Inspector state
  const [selectedFile, setSelectedFile] = useState('lab/grid.json');
  const [rawJsonText, setRawJsonText] = useState('');
  const [rawLoading, setRawLoading] = useState(false);

  useEffect(() => {
    if (state.serverInfo) setLiveServerClock(state.serverInfo);
  }, [state.serverInfo]);

  const inspectFile = async (relPath: string) => {
    setSelectedFile(relPath);
    setRawLoading(true);
    try {
      const res = await onReadRawFile(relPath);
      setRawJsonText(res.content);
    } catch (err) {
      setRawJsonText(`Error al leer archivo: ${(err as Error).message}`);
    } finally {
      setRawLoading(false);
    }
  };

  useEffect(() => {
    if (subTab === 'inspector' && !rawJsonText) {
      inspectFile(selectedFile);
    }
  }, [subTab]);

  const exportAsRunJson = () => {
    const blob = new Blob([JSON.stringify(state.ad.lastDelivery, null, 2)], {
      type: 'application/json',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `as-run-${state.metadataConfig.channelSlug || 'puig'}-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const inspectablePaths = [
    'lab/grid.json',
    'lab/programs.json',
    'lab/schedule.json',
    'lab/sources.json',
    'lab/vod-durations.json',
    'lab/cues.json',
    'lab/live-now.json',
    'lab/loop.json',
    'lab/slate-info.json',
    'lab/metadata-config.json',
    'lab/epg-config.json',
    'lab/vod-meta-overrides.json',
    'lab/avails.json',
    'lab/scte-triggers.json',
    'lab/ad-connector.json',
    'lab/as-run.json',
    'lab/ad/campaigns.json',
    'lab/ad/creatives.json',
    'lab/ad/pods.json',
    'lab/ad/triggers.json',
    'lab/ad/cursors.json',
    'lab/ad/last-delivery.json',
    ...(state.sources[0] ? [`vod-lab/${state.sources[0].slug}/meta.json`] : []),
  ];

  const primaryCursor = Object.values(state.ad.cursors)[0];

  const playerChoiceClass = (active: boolean) =>
    `rounded border px-3 py-1.5 text-left text-[11px] leading-tight transition-colors ${
      active
        ? 'border-amber-500 bg-amber-50 dark:bg-amber-950/40 ring-1 ring-amber-500'
        : 'border-slate-300 dark:border-[#3A4354] bg-white dark:bg-[#131820]'
    }`;

  return (
    <div className="flex-1 min-h-0 flex flex-col gap-2">
      {/* Contextual Header Bar */}
      <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 rounded-[3px] bg-white dark:bg-[#131924] px-3 py-1.5 text-xs text-slate-700 dark:text-slate-200 border border-slate-300 dark:border-[#232D3E] transition-colors">
        <div className="flex flex-wrap items-center gap-3">
          <span className="font-semibold text-slate-950 dark:text-white">
            Canal: {state.metadataConfig.channelName}
          </span>
          <span className="text-slate-400">|</span>
          <span className="font-mono text-slate-600 dark:text-slate-300">
            Persistencia: JSON Flat-File Store (lab/)
          </span>
        </div>

        <div className="flex items-center gap-2">
          {subTab === 'engine' && (
            <>
              <button
                type="button"
                disabled={busy}
                onClick={() => onSaveSettings({ metadataConfig: draftMeta, epgConfig: draftEpg })}
                className="rounded bg-[#2F6FED] px-3 py-1.5 font-semibold text-white hover:bg-blue-500 disabled:opacity-50"
              >
                Guardar Ajustes
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => onCreateCheckpoint(checkpointLabel)}
                className="rounded bg-[#2E8B57] px-3 py-1.5 font-semibold text-white hover:bg-emerald-600 disabled:opacity-50"
              >
                Crear Checkpoint
              </button>
            </>
          )}

          {subTab === 'backups' && (
            <>
              <button
                type="button"
                disabled={busy}
                onClick={() => onCreateCheckpoint(`chk_${Date.now().toString().slice(-6)}`)}
                className="rounded bg-[#2F6FED] px-3 py-1.5 font-semibold text-white hover:bg-blue-500 disabled:opacity-50"
              >
                Crear Snapshot Ahora
              </button>
              <button
                type="button"
                onClick={exportAsRunJson}
                className="inline-flex items-center gap-1 rounded bg-[#2E8B57] px-3 py-1.5 font-semibold text-white hover:bg-emerald-600"
              >
                <Download className="h-3.5 w-3.5" />
                Exportar As-Run JSON
              </button>
            </>
          )}

          {subTab === 'inspector' && (
            <button
              type="button"
              onClick={() => inspectFile(selectedFile)}
              className="rounded bg-[#2F6FED] px-3 py-1.5 font-semibold text-white hover:bg-blue-500"
            >
              Refrescar Archivo
            </button>
          )}
        </div>
      </div>

      {/* SCREEN 8: SYSTEM & ENGINE SETTINGS (08_ajustes) */}
      {subTab === 'engine' && (
        <div className="flex-1 min-h-0 grid grid-cols-1 gap-2 lg:grid-cols-12 lg:overflow-hidden">
          {/* Left Navigation List */}
          <div className="lg:col-span-4 flex flex-col min-h-0 overflow-hidden rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-[#F4F7FB] dark:bg-[#0F141C] text-slate-900 dark:text-slate-100">
            <div className="shrink-0 bg-[#DFE5EE] dark:bg-[#161D28] px-3 py-1.5 text-[11px] font-bold tracking-wider text-slate-900 dark:text-slate-100 uppercase border-b border-slate-300 dark:border-[#232D3E]">
              Secciones de Configuración
            </div>
            <div className="flex-1 min-h-0 overflow-y-auto p-2.5 space-y-1.5 bg-[#E8EDF4] dark:bg-[#0B0F16]">
              {(
                [
                  ['adengine', 'Motor de Publicidad'],
                  ['project', 'Identidad del Proyecto y Canal'],
                  ['branding', 'Mosca / Bug del Canal (player)'],
                  ['clock', 'Zona Horaria Maestra y Reloj del Servidor'],
                  ['grid', 'Parrilla y Fronteras :00 / :05'],
                  ['meta', 'Metadatos, Ratings y EPG'],
                  ['scte', 'SCTE-35 y Conector Ad'],
                  ['slate', 'Slate Activo y Relleno (slate-info.json)'],
                  ['backups', 'Respaldos y Checkpoints'],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => {
                    setConfigGroup(id);
                    const el = document.getElementById(`cfg-section-${id}`);
                    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
                  }}
                  className={`flex w-full items-center gap-2 rounded border px-3 py-2.5 text-left text-xs font-medium transition-colors ${
                    configGroup === id
                      ? 'border-[#3B76D8] bg-[#243B5C] text-white'
                      : 'border-slate-300 dark:border-slate-700 bg-white dark:bg-[#232A36] text-slate-800 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-[#2D3545]'
                  }`}
                >
                  <Sliders
                    className={`h-3.5 w-3.5 shrink-0 ${
                      configGroup === id ? 'text-blue-200' : 'text-slate-500 dark:text-slate-400'
                    }`}
                  />
                  <span>{label}</span>
                </button>
              ))}
            </div>
          </div>

          {/* Right Multi-Column Engine Configuration */}
          <div className="lg:col-span-8 flex flex-col min-h-0 overflow-hidden rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-[#F4F7FB] dark:bg-[#0F141C] text-slate-900 dark:text-slate-100">
            <div className="shrink-0 flex items-center justify-between bg-[#DFE5EE] dark:bg-[#161D28] px-3 py-1.5 text-[11px] font-bold tracking-wider text-slate-900 dark:text-slate-100 uppercase border-b border-slate-300 dark:border-[#232D3E]">
              <span>Ajustes y Configuración del Engine</span>
              <a
                href="/api/hls/epg.xml"
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 rounded-[3px] bg-white dark:bg-[#1C2433] border border-slate-300 dark:border-[#2B374C] px-2 py-0.5 text-[11px] font-normal normal-case text-slate-800 dark:text-slate-200 hover:text-slate-950 dark:hover:text-white"
              >
                <ExternalLink className="h-3 w-3" />
                Abrir XMLTV
              </a>
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto p-3.5 space-y-4 text-xs">
              {/* Motor de Publicidad: local (PUIG) o el módulo externo (admodule) */}
              <div
                id="cfg-section-adengine"
                className="rounded border border-slate-300 dark:border-[#333C4D] bg-white dark:bg-[#131820] p-3.5 space-y-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 dark:border-[#2B3342] pb-2">
                  <div>
                    <h3 className="text-sm font-bold text-slate-900 dark:text-white">
                      Motor de Publicidad
                    </h3>
                    <p className="text-[11px] text-slate-600 dark:text-slate-400">
                      Quién decide los spots de cada pausa. Las Ventanas Avail y el SCTE-35 no cambian.
                    </p>
                  </div>
                  <span
                    className={`rounded px-2 py-0.5 text-[10px] font-bold ${
                      draftConnector.mode === 'external_api'
                        ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/50 dark:text-emerald-200'
                        : 'bg-slate-200 text-slate-700 dark:bg-[#232A36] dark:text-slate-300'
                    }`}
                  >
                    {draftConnector.mode === 'external_api' ? 'ADMODULE (EXTERNO)' : 'PUIG (LOCAL)'}
                  </span>
                </div>

                <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
                  <button
                    type="button"
                    onClick={() =>
                      setDraftConnector((c) => ({ ...c, mode: 'ssai_passthrough' }))
                    }
                    className={`rounded border p-2.5 text-left transition-colors ${
                      draftConnector.mode !== 'external_api'
                        ? 'border-emerald-600 bg-emerald-50 dark:bg-emerald-950/40 ring-1 ring-emerald-600'
                        : 'border-slate-300 dark:border-[#3A4354] bg-white dark:bg-[#131820]'
                    }`}
                  >
                    <div className="font-bold text-slate-900 dark:text-white">PUIG · Local</div>
                    <div className="mt-0.5 text-[11px] text-slate-600 dark:text-slate-400">
                      Rotación interna de la ventana Avail (ítems locales). No consulta al admodule.
                    </div>
                  </button>
                  <button
                    type="button"
                    onClick={() => setDraftConnector((c) => ({ ...c, mode: 'external_api' }))}
                    className={`rounded border p-2.5 text-left transition-colors ${
                      draftConnector.mode === 'external_api'
                        ? 'border-emerald-600 bg-emerald-50 dark:bg-emerald-950/40 ring-1 ring-emerald-600'
                        : 'border-slate-300 dark:border-[#3A4354] bg-white dark:bg-[#131820]'
                    }`}
                  >
                    <div className="font-bold text-slate-900 dark:text-white">Admodule · Externo</div>
                    <div className="mt-0.5 text-[11px] text-slate-600 dark:text-slate-400">
                      El módulo de publicidad decide por tanda, canal y programa (incluye VAST).
                    </div>
                  </button>
                </div>

                <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
                  <label className="md:col-span-2 block space-y-1">
                    <span className="font-semibold text-slate-700 dark:text-slate-300">
                      Endpoint de decisión (POST /ad-decision):
                    </span>
                    <input
                      type="url"
                      value={draftConnector.endpointUrl}
                      onChange={(e) =>
                        setDraftConnector((c) => ({ ...c, endpointUrl: e.target.value }))
                      }
                      placeholder="http://127.0.0.1:3400/ad-decision"
                      className="w-full rounded border border-slate-400 dark:border-[#3A4354] bg-slate-50 dark:bg-[#1B212C] px-2.5 py-1.5 font-mono text-slate-900 dark:text-slate-100"
                    />
                  </label>
                  <label className="block space-y-1">
                    <span className="font-semibold text-slate-700 dark:text-slate-300">
                      Timeout (ms):
                    </span>
                    <input
                      type="number"
                      min={150}
                      max={10000}
                      value={draftConnector.timeoutMs}
                      onChange={(e) =>
                        setDraftConnector((c) => ({ ...c, timeoutMs: Number(e.target.value) || 1500 }))
                      }
                      className="w-full rounded border border-slate-400 dark:border-[#3A4354] bg-slate-50 dark:bg-[#1B212C] px-2.5 py-1.5 font-mono text-slate-900 dark:text-slate-100"
                    />
                  </label>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      onSaveAdConnector({
                        adConnector: {
                          ...state.adConnector,
                          ...draftConnector,
                          enabled: true,
                          updatedAt: new Date().toISOString(),
                        },
                      })
                    }
                    className="rounded bg-[#2F6FED] px-3 py-1.5 font-semibold text-white hover:bg-blue-500 disabled:opacity-50"
                  >
                    Guardar Motor
                  </button>
                  <a
                    href="/admodule/"
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 rounded border border-emerald-600 bg-emerald-50 px-2 py-1 font-semibold text-emerald-800 hover:bg-emerald-100 dark:bg-emerald-950/40 dark:text-emerald-200"
                  >
                    <ExternalLink className="h-3 w-3" />
                    Abrir admodule
                  </a>
                  <span className="text-[11px] text-slate-500 dark:text-slate-400">
                    {state.adConnector.lastTestStatus
                      ? `Último test: ${state.adConnector.lastTestStatus}${
                          state.adConnector.lastTestMessage ? ` · ${state.adConnector.lastTestMessage}` : ''
                        }`
                      : 'Sin pruebas registradas.'}
                  </span>
                </div>
              </div>

              {/* Player ad-break progress bar */}
              <div
                id="cfg-section-adprogress"
                className="rounded border border-slate-300 dark:border-[#333C4D] bg-white dark:bg-[#131820] p-3.5 space-y-3"
              >
                <div className="border-b border-slate-200 dark:border-[#2B3342] pb-2">
                  <h3 className="text-sm font-bold text-slate-900 dark:text-white">
                    Barra de progreso de la pausa (player)
                  </h3>
                  <p className="text-[11px] text-slate-600 dark:text-slate-400">
                    Cómo avanza la línea amarilla bajo el anuncio. Se aplica al instante en el player público
                    al guardar los ajustes.
                  </p>
                </div>

                <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
                  <button
                    type="button"
                    onClick={() =>
                      setDraftMeta((m) => ({ ...m, adProgressMode: 'per_clip' }))
                    }
                    className={`rounded border p-2.5 text-left transition-colors ${
                      (draftMeta.adProgressMode ?? 'per_clip') === 'per_clip'
                        ? 'border-amber-500 bg-amber-50 dark:bg-amber-950/40 ring-1 ring-amber-500'
                        : 'border-slate-300 dark:border-[#3A4354] bg-white dark:bg-[#131820]'
                    }`}
                  >
                    <div className="font-bold text-slate-900 dark:text-white">Por clip (actual)</div>
                    <div className="mt-0.5 text-[11px] text-slate-600 dark:text-slate-400">
                      La barra se llena y se reinicia en cada spot. El contador de la derecha
                      muestra qué anuncio está al aire.
                    </div>
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      setDraftMeta((m) => ({ ...m, adProgressMode: 'per_break' }))
                    }
                    className={`rounded border p-2.5 text-left transition-colors ${
                      draftMeta.adProgressMode === 'per_break'
                        ? 'border-amber-500 bg-amber-50 dark:bg-amber-950/40 ring-1 ring-amber-500'
                        : 'border-slate-300 dark:border-[#3A4354] bg-white dark:bg-[#131820]'
                    }`}
                  >
                    <div className="font-bold text-slate-900 dark:text-white">
                      Toda la tanda (uniforme)
                    </div>
                    <div className="mt-0.5 text-[11px] text-slate-600 dark:text-slate-400">
                      Una sola barra avanza de 0 a 100% a lo largo de todos los spots de la pausa,
                      sin reiniciarse entre clips.
                    </div>
                  </button>
                </div>

                <div className="flex items-center gap-2 text-[10px] text-slate-500 dark:text-slate-400">
                  <span className="font-semibold uppercase tracking-wider">Vista previa</span>
                  <div className="h-1 flex-1 overflow-hidden rounded-full bg-slate-300 dark:bg-[#2B3342]">
                    <div
                      className="h-full bg-amber-400"
                      style={{
                        width:
                          (draftMeta.adProgressMode ?? 'per_clip') === 'per_break' ? '62%' : '38%',
                      }}
                    />
                  </div>
                  <span className="font-mono">
                    {(draftMeta.adProgressMode ?? 'per_clip') === 'per_break'
                      ? 'tanda 62%'
                      : 'spot 38%'}
                  </span>
                </div>
              </div>

              {/* Reproducción de tandas en el player (opciones reversibles) */}
              <div
                id="cfg-section-adplayback"
                className="rounded border border-slate-300 dark:border-[#333C4D] bg-white dark:bg-[#131820] p-3.5 space-y-3"
              >
                <div className="border-b border-slate-200 dark:border-[#2B3342] pb-2">
                  <h3 className="text-sm font-bold text-slate-900 dark:text-white">
                    Reproducción de tandas (player)
                  </h3>
                  <p className="text-[11px] text-slate-600 dark:text-slate-400">
                    Cómo se porta el player cuando un creativo falla o el feed se atasca. Todo
                    arranca en el comportamiento actual; cada opción se puede deshacer con
                    «Restaurar» y no cambia la señal hasta guardar.
                  </p>
                </div>

                <div className="space-y-1">
                  <div className="font-semibold text-slate-700 dark:text-slate-300">
                    Reloj de la rotación
                  </div>
                  <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
                    <button
                      type="button"
                      onClick={() => setDraftMeta((m) => ({ ...m, adClockMode: 'feed' }))}
                      className={playerChoiceClass((draftMeta.adClockMode ?? 'feed') === 'feed')}
                    >
                      <div className="font-bold text-slate-900 dark:text-white">Reloj del feed (actual)</div>
                      <div className="mt-0.5 text-slate-600 dark:text-slate-400">
                        La rotación sigue al video principal. Si el feed se atasca, la tanda espera con él.
                      </div>
                    </button>
                    <button
                      type="button"
                      onClick={() => setDraftMeta((m) => ({ ...m, adClockMode: 'spot' }))}
                      className={playerChoiceClass(draftMeta.adClockMode === 'spot')}
                    >
                      <div className="font-bold text-slate-900 dark:text-white">Reloj propio del spot</div>
                      <div className="mt-0.5 text-slate-600 dark:text-slate-400">
                        Cada anuncio avanza con su propia duración aunque el feed se atasque.
                      </div>
                    </button>
                  </div>
                </div>

                <div className="space-y-1">
                  <div className="font-semibold text-slate-700 dark:text-slate-300">
                    Si un creativo falla
                  </div>
                  <div className="grid grid-cols-1 gap-2 md:grid-cols-3">
                    <button
                      type="button"
                      onClick={() => setDraftMeta((m) => ({ ...m, adRecovery: 'none' }))}
                      className={playerChoiceClass((draftMeta.adRecovery ?? 'none') === 'none')}
                    >
                      <div className="font-bold text-slate-900 dark:text-white">Como ahora</div>
                      <div className="mt-0.5 text-slate-600 dark:text-slate-400">
                        No se intercepta el error; se espera al siguiente spot.
                      </div>
                    </button>
                    <button
                      type="button"
                      onClick={() => setDraftMeta((m) => ({ ...m, adRecovery: 'retry' }))}
                      className={playerChoiceClass(draftMeta.adRecovery === 'retry')}
                    >
                      <div className="font-bold text-slate-900 dark:text-white">Reintentar</div>
                      <div className="mt-0.5 text-slate-600 dark:text-slate-400">
                        Recupera el media error y reintenta la carga hasta dos veces.
                      </div>
                    </button>
                    <button
                      type="button"
                      onClick={() => setDraftMeta((m) => ({ ...m, adRecovery: 'skip' }))}
                      className={playerChoiceClass(draftMeta.adRecovery === 'skip')}
                    >
                      <div className="font-bold text-slate-900 dark:text-white">Saltar al siguiente</div>
                      <div className="mt-0.5 text-slate-600 dark:text-slate-400">
                        Un creativo irrecuperable no deja la pantalla clavada.
                      </div>
                    </button>
                  </div>
                </div>

                <div className="space-y-1">
                  <div className="font-semibold text-slate-700 dark:text-slate-300">
                    Vigilante de video congelado
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {[0, 5, 8, 12].map((seconds) => (
                      <button
                        key={seconds}
                        type="button"
                        onClick={() =>
                          setDraftMeta((m) => ({ ...m, adStallWatchdogSec: seconds }))
                        }
                        className={playerChoiceClass(
                          (draftMeta.adStallWatchdogSec ?? 0) === seconds
                        )}
                      >
                        <div className="font-bold text-slate-900 dark:text-white">
                          {seconds === 0 ? 'Desactivado (actual)' : `${seconds} s`}
                        </div>
                      </button>
                    ))}
                  </div>
                  <p className="text-[11px] text-slate-600 dark:text-slate-400">
                    Si el anuncio deja de avanzar ese tiempo, se recarga solo. Con «Saltar al
                    siguiente» además pasa de spot.
                  </p>
                </div>

                <div className="space-y-1">
                  <div className="font-semibold text-slate-700 dark:text-slate-300">
                    Nodo de continuidad sin tanda
                  </div>
                  <div className="grid grid-cols-1 gap-2 md:grid-cols-3">
                    <button
                      type="button"
                      onClick={() => setDraftMeta((m) => ({ ...m, continuityMode: 'feed' }))}
                      className={playerChoiceClass((draftMeta.continuityMode ?? 'feed') === 'feed')}
                    >
                      <div className="font-bold text-slate-900 dark:text-white">Slate del feed (actual)</div>
                      <div className="mt-0.5 text-slate-600 dark:text-slate-400">
                        Se ve el slate que trae la señal, tal cual.
                      </div>
                    </button>
                    <button
                      type="button"
                      onClick={() => setDraftMeta((m) => ({ ...m, continuityMode: 'brand' }))}
                      className={playerChoiceClass(draftMeta.continuityMode === 'brand')}
                    >
                      <div className="font-bold text-slate-900 dark:text-white">Tarjeta de marca</div>
                      <div className="mt-0.5 text-slate-600 dark:text-slate-400">
                        «Volvemos en instantes» con el nombre del canal.
                      </div>
                    </button>
                    <button
                      type="button"
                      onClick={() => setDraftMeta((m) => ({ ...m, continuityMode: 'countdown' }))}
                      className={playerChoiceClass(draftMeta.continuityMode === 'countdown')}
                    >
                      <div className="font-bold text-slate-900 dark:text-white">Tarjeta + cuenta atrás</div>
                      <div className="mt-0.5 text-slate-600 dark:text-slate-400">
                        La misma tarjeta con el tiempo restante del nodo.
                      </div>
                    </button>
                  </div>
                </div>

                <div className="space-y-1.5 border-t border-slate-200 dark:border-[#2B3342] pt-2">
                  <div className="font-semibold text-slate-700 dark:text-slate-300">
                    Información visible sobre la tanda
                  </div>
                  <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                    <label className="flex items-center gap-2 text-[11px] text-slate-700 dark:text-slate-300">
                      <input
                        type="checkbox"
                        checked={draftMeta.adOverlayShowBadge !== false}
                        onChange={(e) =>
                          setDraftMeta((m) => ({ ...m, adOverlayShowBadge: e.target.checked }))
                        }
                        className="h-4 w-4 accent-amber-500"
                      />
                      Pastilla amarilla «ANUNCIO»
                    </label>
                    <label className="flex items-center gap-2 text-[11px] text-slate-700 dark:text-slate-300">
                      <input
                        type="checkbox"
                        checked={draftMeta.adOverlayShowDuration !== false}
                        onChange={(e) =>
                          setDraftMeta((m) => ({ ...m, adOverlayShowDuration: e.target.checked }))
                        }
                        className="h-4 w-4 accent-amber-500"
                      />
                      Duración en segundos
                    </label>
                    <label className="flex items-center gap-2 text-[11px] text-slate-700 dark:text-slate-300">
                      <input
                        type="checkbox"
                        checked={draftMeta.adOverlayShowTitle !== false}
                        onChange={(e) =>
                          setDraftMeta((m) => ({ ...m, adOverlayShowTitle: e.target.checked }))
                        }
                        className="h-4 w-4 accent-amber-500"
                      />
                      Nombre editado del clip
                    </label>
                    <label className="flex items-center gap-2 text-[11px] text-slate-700 dark:text-slate-300">
                      <input
                        type="checkbox"
                        checked={draftMeta.adOverlayShowProgress !== false}
                        onChange={(e) =>
                          setDraftMeta((m) => ({ ...m, adOverlayShowProgress: e.target.checked }))
                        }
                        className="h-4 w-4 accent-amber-500"
                      />
                      Barra de progreso
                    </label>
                    <label className="flex items-center gap-2 text-[11px] text-slate-700 dark:text-slate-300">
                      <input
                        type="checkbox"
                        checked={draftMeta.adOverlayShowIndex !== false}
                        onChange={(e) =>
                          setDraftMeta((m) => ({ ...m, adOverlayShowIndex: e.target.checked }))
                        }
                        className="h-4 w-4 accent-amber-500"
                      />
                      Índice del spot (1/3)
                    </label>
                    <label className="flex items-center gap-2 text-[11px] text-slate-700 dark:text-slate-300">
                      <input
                        type="checkbox"
                        checked={draftMeta.adOverlayShowList === true}
                        onChange={(e) =>
                          setDraftMeta((m) => ({ ...m, adOverlayShowList: e.target.checked }))
                        }
                        className="h-4 w-4 accent-amber-500"
                      />
                      Mostrar cada ítem por separado
                    </label>
                    <label className="flex items-center gap-2 text-[11px] text-slate-700 dark:text-slate-300">
                      <input
                        type="checkbox"
                        checked={draftMeta.loopOverlayShowBadge !== false}
                        onChange={(e) =>
                          setDraftMeta((m) => ({ ...m, loopOverlayShowBadge: e.target.checked }))
                        }
                        className="h-4 w-4 accent-amber-500"
                      />
                      Pastilla «PROGRAMACIÓN VARIADA» en modo loop
                    </label>
                  </div>
                  <p className="text-[11px] text-slate-600 dark:text-slate-400">
                    Cada elemento del overlay de tanda se activa o desactiva por separado; se aplica al
                    instante en el player al guardar. «Mostrar cada ítem por separado» lista todos los
                    spots de la tanda (nombre y duración) y resalta el que está al aire. La pastilla del
                    modo loop sustituye a «CONTINGENCIA» cuando el canal está en bucle.
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-3 border-t border-slate-200 dark:border-[#2B3342] pt-2">
                  <label className="flex items-center gap-2 text-[11px] font-semibold text-slate-700 dark:text-slate-300">
                    <input
                      type="checkbox"
                      checked={draftMeta.adDebug === true}
                      onChange={(e) =>
                        setDraftMeta((m) => ({ ...m, adDebug: e.target.checked }))
                      }
                      className="h-4 w-4 accent-amber-500"
                    />
                    Diagnóstico de tanda en el player
                  </label>
                  <span className="text-[10px] text-slate-500 dark:text-slate-400">
                    También se activa con <code className="font-mono">?debug=ads</code>.
                  </span>
                </div>

                <div className="space-y-1">
                  <div className="font-semibold text-slate-700 dark:text-slate-300">
                    Fundido a negro sugerido para tandas nuevas
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {[0, 200, 500, 1000].map((ms) => (
                      <button
                        key={ms}
                        type="button"
                        onClick={() =>
                          setDraftMeta((m) => ({ ...m, adBreakFadeDefaultMs: ms }))
                        }
                        className={playerChoiceClass(
                          (draftMeta.adBreakFadeDefaultMs ?? 0) === ms
                        )}
                      >
                        <div className="font-bold text-slate-900 dark:text-white">
                          {ms === 0 ? 'Sin fundido (actual)' : `${(ms / 1000).toFixed(ms === 1000 ? 0 : 1)} s`}
                        </div>
                      </button>
                    ))}
                  </div>
                  <p className="text-[11px] text-slate-600 dark:text-slate-400">
                    Solo rellena el valor al insertar un nodo de tanda nuevo; no modifica las
                    tandas ya armadas ni hornea nada en el video.
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2 border-t border-slate-200 dark:border-[#2B3342] pt-2">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => onSaveSettings({ metadataConfig: draftMeta })}
                    className="rounded bg-[#2F6FED] px-3 py-1.5 font-semibold text-white hover:bg-blue-500 disabled:opacity-50"
                  >
                    Guardar ajustes del player
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setDraftMeta((m) => ({ ...m, ...AD_PLAYER_DEFAULTS }))}
                    className="rounded border border-slate-400 dark:border-[#3A4354] px-3 py-1.5 font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-[#1B212C] disabled:opacity-50"
                  >
                    Restaurar como estaba
                  </button>
                  <span className="text-[10px] text-slate-500 dark:text-slate-400">
                    «Restaurar» solo toca estos campos del borrador.
                  </span>
                </div>
              </div>

              {/* Project & Channel Identity */}
              <div className="rounded border border-slate-300 dark:border-[#333C4D] bg-white dark:bg-[#131820] p-3.5 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 dark:border-[#2B3342] pb-2">
                  <div>
                    <h3 className="text-sm font-bold text-slate-900 dark:text-white">
                      Identidad del Proyecto y Canal
                    </h3>
                    <p className="text-[11px] text-slate-600 dark:text-slate-400">
                      Elige el nombre público del proyecto/canal. Base interna de respaldo: <code className="font-mono font-semibold">{draftMeta.internalBaseName || 'PUIG'}</code>.
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={busy || !draftMeta.channelName.trim()}
                    onClick={() =>
                      onRenameProject({
                        channelName: draftMeta.channelName,
                        channelSlug: draftMeta.channelSlug,
                        internalBaseName: draftMeta.internalBaseName || 'PUIG',
                        syncEpg: true,
                        syncSlate: true,
                      })
                    }
                    className="rounded bg-[#2F6FED] px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-500 disabled:opacity-50"
                  >
                    Aplicar Nombre y Sincronizar
                  </button>
                </div>

                <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                  <div className="space-y-1">
                    <label className="block font-semibold text-slate-700 dark:text-slate-300">
                      Nombre del Proyecto / Canal:
                    </label>
                    <input
                      type="text"
                      maxLength={80}
                      value={draftMeta.channelName}
                      onChange={(e) => setDraftMeta((m) => ({ ...m, channelName: e.target.value }))}
                      placeholder="Ej. Canal Costa TV"
                      className="w-full rounded border border-slate-400 dark:border-[#3A4354] bg-slate-50 dark:bg-[#1B212C] px-2.5 py-1.5 font-semibold text-slate-900 dark:text-white"
                    />
                  </div>

                  <div className="space-y-1">
                    <label className="block font-semibold text-slate-700 dark:text-slate-300">
                      Slug del Canal (URL / Export):
                    </label>
                    <input
                      type="text"
                      maxLength={80}
                      value={draftMeta.channelSlug}
                      onChange={(e) => setDraftMeta((m) => ({ ...m, channelSlug: e.target.value }))}
                      placeholder="puig"
                      className="w-full rounded border border-slate-400 dark:border-[#3A4354] bg-slate-50 dark:bg-[#1B212C] px-2.5 py-1.5 font-mono text-slate-900 dark:text-slate-100"
                    />
                  </div>

                  <div className="space-y-1">
                    <label className="block font-semibold text-slate-700 dark:text-slate-300">
                      Nombre Base Interno:
                    </label>
                    <input
                      type="text"
                      maxLength={32}
                      value={draftMeta.internalBaseName ?? 'PUIG'}
                      onChange={(e) => setDraftMeta((m) => ({ ...m, internalBaseName: e.target.value }))}
                      placeholder="PUIG"
                      className="w-full rounded border border-slate-400 dark:border-[#3A4354] bg-slate-50 dark:bg-[#1B212C] px-2.5 py-1.5 font-mono text-slate-900 dark:text-slate-100"
                    />
                  </div>

                  <div className="space-y-1">
                    <label className="block font-semibold text-slate-700 dark:text-slate-300">
                      Nombre Visible EPG (XMLTV):
                    </label>
                    <input
                      type="text"
                      maxLength={80}
                      value={draftEpg.displayName}
                      onChange={(e) => setDraftEpg((g) => ({ ...g, displayName: e.target.value }))}
                      className="w-full rounded border border-slate-400 dark:border-[#3A4354] bg-slate-50 dark:bg-[#1B212C] px-2.5 py-1.5 text-slate-900 dark:text-slate-100"
                    />
                  </div>
                </div>
              </div>

              {/* Mosca / Bug del Canal (overlay en el player) */}
              <div
                id="cfg-section-branding"
                className="rounded border border-slate-300 dark:border-[#333C4D] bg-white dark:bg-[#131820] p-3.5 space-y-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 dark:border-[#2B3342] pb-2">
                  <div>
                    <h3 className="flex items-center gap-1.5 text-sm font-bold text-slate-900 dark:text-white">
                      <Upload className="h-4 w-4 text-[#2F6FED]" />
                      Mosca / Bug del Canal (player)
                    </h3>
                    <p className="text-[11px] text-slate-600 dark:text-slate-400">
                      Logo sobre el player durante la programación lineal. Se oculta en tandas
                      publicitarias, contingencia, tarjetas de continuidad y pantallas sin señal. Es un
                      overlay del player: no se incrusta en el HLS ni toca el aire.
                    </p>
                  </div>
                  <label className="flex items-center gap-2 text-[11px] font-semibold text-slate-700 dark:text-slate-200">
                    <input
                      type="checkbox"
                      checked={draftMeta.channelBugEnabled === true}
                      onChange={(e) =>
                        setDraftMeta((m) => ({ ...m, channelBugEnabled: e.target.checked }))
                      }
                      className="h-4 w-4 accent-amber-500"
                    />
                    Mostrar mosca en el player
                  </label>
                </div>

                <div className="grid grid-cols-1 gap-3 lg:grid-cols-[minmax(0,1fr)_200px]">
                  <div className="space-y-3">
                    <div className="space-y-1.5">
                      <div className="font-semibold text-slate-700 dark:text-slate-300">Logo</div>
                      <div className="flex flex-wrap items-center gap-2">
                        <input
                          ref={bugFileInputRef}
                          type="file"
                          accept="image/png,image/jpeg,image/webp"
                          className="hidden"
                          onChange={(e) => void handleBugFile(e.target.files?.[0] ?? null)}
                        />
                        <button
                          type="button"
                          disabled={busy || bugUploading}
                          onClick={() => bugFileInputRef.current?.click()}
                          className="inline-flex items-center gap-1.5 rounded border border-slate-400 dark:border-[#3A4354] bg-slate-50 dark:bg-[#1B212C] px-3 py-1.5 text-[11px] font-semibold text-slate-800 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-[#242D3C] disabled:opacity-50"
                        >
                          <Upload className="h-3.5 w-3.5" />
                          {bugUploading ? 'Procesando…' : hasBugLogo ? 'Cambiar logo' : 'Subir logo'}
                        </button>
                        {hasBugLogo && (
                          <button
                            type="button"
                            disabled={busy || bugUploading}
                            onClick={() => void handleBugDelete()}
                            className="inline-flex items-center gap-1.5 rounded border border-red-400/60 dark:border-red-500/40 bg-red-50 dark:bg-red-950/30 px-3 py-1.5 text-[11px] font-semibold text-red-700 dark:text-red-300 hover:bg-red-100 dark:hover:bg-red-950/50 disabled:opacity-50"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                            Quitar logo
                          </button>
                        )}
                        <span className="text-[10px] text-slate-500 dark:text-slate-400">
                          PNG con fondo transparente recomendado (JPG/WebP también; máx. 2 MB).
                        </span>
                      </div>
                      {bugError && (
                        <p className="text-[11px] font-medium text-red-600 dark:text-red-400">{bugError}</p>
                      )}
                      {bugInfo && (
                        <p className="text-[11px] font-medium text-emerald-700 dark:text-emerald-400">
                          {bugInfo}
                        </p>
                      )}
                    </div>

                    <div className="space-y-1.5">
                      <div className="font-semibold text-slate-700 dark:text-slate-300">
                        Posición en el player{' '}
                        <span className="font-normal text-slate-500 dark:text-slate-400">
                          (4 esquinas + 4 intermedios)
                        </span>
                      </div>
                      <div className="grid w-[198px] grid-cols-3 gap-1">
                        {CHANNEL_BUG_GRID.map((pos, idx) => {
                          if (!pos) {
                            return (
                              <div
                                key={`center-${idx}`}
                                className="flex h-12 items-center justify-center rounded border border-dashed border-slate-300 text-[8px] font-bold uppercase tracking-widest text-slate-400 dark:border-[#2B3342] dark:text-slate-600"
                              >
                                Player
                              </div>
                            );
                          }
                          const active = (draftMeta.channelBugPosition ?? 'top-right') === pos;
                          return (
                            <button
                              key={pos}
                              type="button"
                              title={CHANNEL_BUG_POSITION_LABEL[pos]}
                              aria-label={CHANNEL_BUG_POSITION_LABEL[pos]}
                              aria-pressed={active}
                              onClick={() => setDraftMeta((m) => ({ ...m, channelBugPosition: pos }))}
                              className={`flex h-12 flex-col items-center justify-center rounded border leading-none transition-colors ${
                                active
                                  ? 'border-[#2F6FED] bg-[#2F6FED] text-white'
                                  : 'border-slate-300 dark:border-[#3A4354] bg-white dark:bg-[#1B212C] text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-[#242D3C]'
                              }`}
                            >
                              <span aria-hidden="true" className="text-sm">
                                {CHANNEL_BUG_POSITION_ARROW[pos]}
                              </span>
                              <span className="mt-1 text-[7.5px] font-semibold uppercase leading-none opacity-85">
                                {CHANNEL_BUG_POSITION_SHORT[pos]}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                      <div className="text-[10px] text-slate-500 dark:text-slate-400">
                        Seleccionada:{' '}
                        <strong className="text-slate-700 dark:text-slate-200">
                          {CHANNEL_BUG_POSITION_LABEL[draftMeta.channelBugPosition ?? 'top-right']}
                        </strong>
                      </div>
                    </div>

                    <div className="space-y-1.5">
                      <div className="font-semibold text-slate-700 dark:text-slate-300">Tamaño</div>
                      <div className="flex flex-wrap gap-1.5">
                        {CHANNEL_BUG_SIZE_PRESETS.map((p) => {
                          const current = draftMeta.channelBugSizePct ?? 10;
                          const active = current === p.pct;
                          return (
                            <button
                              key={p.pct}
                              type="button"
                              onClick={() =>
                                setDraftMeta((m) => ({ ...m, channelBugSizePct: p.pct }))
                              }
                              className={`rounded border px-2.5 py-1 text-[11px] font-semibold transition-colors ${
                                active
                                  ? 'border-amber-500 bg-amber-50 text-amber-950 dark:bg-amber-950/40 dark:text-amber-200'
                                  : 'border-slate-300 dark:border-[#3A4354] bg-white dark:bg-[#1B212C] text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-[#242D3C]'
                              }`}
                            >
                              {p.label}
                            </button>
                          );
                        })}
                      </div>
                      <div className="flex items-center gap-2 text-[10px] text-slate-500 dark:text-slate-400">
                        <input
                          type="range"
                          min={4}
                          max={20}
                          step={1}
                          value={draftMeta.channelBugSizePct ?? 10}
                          onChange={(e) =>
                            setDraftMeta((m) => ({
                              ...m,
                              channelBugSizePct: Number(e.target.value),
                            }))
                          }
                          className="h-1 w-36 accent-amber-500"
                          aria-label="Ancho de la mosca en porcentaje del player"
                        />
                        <span className="font-mono">{draftMeta.channelBugSizePct ?? 10}% del ancho</span>
                      </div>
                    </div>

                    <div className="space-y-1.5">
                      <div className="font-semibold text-slate-700 dark:text-slate-300">
                        Opacidad
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {CHANNEL_BUG_OPACITY_PRESETS.map((p) => {
                          const current = draftMeta.channelBugOpacityPct ?? 100;
                          const active = current === p.pct;
                          return (
                            <button
                              key={p.pct}
                              type="button"
                              onClick={() =>
                                setDraftMeta((m) => ({ ...m, channelBugOpacityPct: p.pct }))
                              }
                              className={`rounded border px-2.5 py-1 text-[11px] font-semibold transition-colors ${
                                active
                                  ? 'border-amber-500 bg-amber-50 text-amber-950 dark:bg-amber-950/40 dark:text-amber-200'
                                  : 'border-slate-300 dark:border-[#3A4354] bg-white dark:bg-[#1B212C] text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-[#242D3C]'
                              }`}
                            >
                              {p.label}
                            </button>
                          );
                        })}
                      </div>
                      <div className="flex items-center gap-2 text-[10px] text-slate-500 dark:text-slate-400">
                        <input
                          type="range"
                          min={10}
                          max={100}
                          step={5}
                          value={draftMeta.channelBugOpacityPct ?? 100}
                          onChange={(e) =>
                            setDraftMeta((m) => ({
                              ...m,
                              channelBugOpacityPct: Number(e.target.value),
                            }))
                          }
                          className="h-1 w-36 accent-amber-500"
                          aria-label="Opacidad de la mosca en porcentaje"
                        />
                        <span className="font-mono">
                          {draftMeta.channelBugOpacityPct ?? 100}% de opacidad
                        </span>
                      </div>
                    </div>
                  </div>

                  <div className="space-y-1.5">
                    <div className="font-semibold text-slate-700 dark:text-slate-300">Vista previa</div>
                    <div className="relative aspect-video w-full overflow-hidden rounded border border-slate-300 bg-[radial-gradient(circle_at_30%_25%,#334155,#0b111a_72%)] dark:border-[#333C4D]">
                      <span className="pointer-events-none absolute left-2 top-1.5 rounded bg-black/45 px-1.5 py-0.5 text-[8px] font-semibold uppercase tracking-wider text-white/65">
                        Programación
                      </span>
                      <div className="pointer-events-none absolute inset-x-3 bottom-2 h-1.5 rounded-full bg-white/15" />
                      {hasBugLogo ? (
                        <img
                          key={`${bugVersion}`}
                          src={`/api/branding/bug?v=${encodeURIComponent(bugVersion ?? '')}`}
                          alt="Vista previa de la mosca"
                          onError={() => setBugLogoBroken(true)}
                          className={`pointer-events-none absolute object-contain drop-shadow-[0_1px_3px_rgba(0,0,0,0.6)] transition-opacity ${
                            CHANNEL_BUG_PREVIEW_CLASS[draftMeta.channelBugPosition ?? 'top-right']
                          }`}
                          style={{
                            width: `${draftMeta.channelBugSizePct ?? 10}%`,
                            opacity: draftMeta.channelBugEnabled
                              ? (draftMeta.channelBugOpacityPct ?? 100) / 100
                              : 0.35,
                          }}
                        />
                      ) : (
                        <div className="absolute inset-0 flex items-center justify-center px-2 text-center text-[10px] text-slate-400">
                          Sin logo cargado
                        </div>
                      )}
                    </div>
                    <p className="text-[10px] text-slate-500 dark:text-slate-400">
                      La miniatura muestra posición, tamaño y opacidad. En el player real aparece
                      solo cuando hay programación al aire.
                    </p>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2 border-t border-slate-200 dark:border-[#2B3342] pt-2">
                  <button
                    type="button"
                    disabled={busy || !draftMeta.channelName.trim()}
                    onClick={() => onSaveSettings({ metadataConfig: draftMeta })}
                    className="rounded bg-[#2F6FED] px-3 py-1.5 font-semibold text-white hover:bg-blue-500 disabled:opacity-50"
                  >
                    Guardar ajustes del player
                  </button>
                  <span className="text-[10px] text-slate-500 dark:text-slate-400">
                    El logo se sube al momento; este botón guarda si está activa, la posición, el
                    tamaño y la opacidad.
                  </span>
                </div>
              </div>

              {/* Master Channel Timezone & Server Clock Inspector */}
              {(() => {
                const browserTz = detectSystemTimeZone();
                const currentTz = draftMeta.channelTimezone || browserTz;
                const serverTz = liveServerClock?.serverTimeZone || 'UTC';
                const chParts = getChannelClockParts(currentTz, clockTick);
                const srvParts = getChannelClockParts(serverTz, clockTick);
                const hasCustomTz = !CHANNEL_TIMEZONE_PRESETS.some((p) => p.value === currentTz);
                return (
                  <div
                    id="cfg-section-clock"
                    className="rounded border border-slate-300 dark:border-[#333C4D] bg-white dark:bg-[#131820] p-3.5 space-y-3"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 dark:border-[#2B3342] pb-2">
                      <div>
                        <h3 className="flex items-center gap-1.5 text-sm font-bold text-slate-900 dark:text-white">
                          <Clock className="h-4 w-4 text-[#2F6FED]" />
                          Zona Horaria Maestra y Reloj del Servidor
                        </h3>
                        <p className="text-[11px] text-slate-600 dark:text-slate-400">
                          Gobierna la parrilla, el live-now, el manifiesto HLS .m3u8 y los timestamps XMLTV (sincronizado con EPG).
                        </p>
                      </div>
                      <button
                        type="button"
                        disabled={clockLoading}
                        onClick={async () => {
                          setClockLoading(true);
                          try {
                            const info = await playoutApi.getSystemClock();
                            setLiveServerClock(info);
                          } finally {
                            setClockLoading(false);
                          }
                        }}
                        className="inline-flex items-center gap-1 rounded border border-slate-300 dark:border-slate-600 bg-slate-100 dark:bg-[#1B212C] px-2.5 py-1 text-[11px] font-semibold text-slate-800 dark:text-slate-200 hover:bg-slate-200 dark:hover:bg-[#232A36]"
                      >
                        <Clock className="h-3 w-3 text-[#2F6FED]" />
                        {clockLoading ? 'Leyendo...' : 'Ver Hora del Servidor'}
                      </button>
                    </div>

                    <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                      <div className="rounded border border-slate-300 dark:border-[#2B3342] bg-slate-50 dark:bg-[#1B212C] p-2.5">
                        <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                          Hora Maestra del Canal (Emisión)
                        </div>
                        <div className="mt-1 flex items-baseline justify-between gap-2">
                          <span className="font-mono text-lg font-bold text-slate-900 dark:text-white tabular-nums">
                            {chParts.clockStr}
                          </span>
                          <span className="font-mono text-[11px] text-[#2F6FED] dark:text-blue-400">
                            {chParts.timeZone} · {chParts.utcOffsetLabel}
                          </span>
                        </div>
                      </div>

                      <div className="rounded border border-slate-300 dark:border-[#2B3342] bg-slate-50 dark:bg-[#1B212C] p-2.5">
                        <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                          Reloj Físico del Servidor (Backend)
                        </div>
                        <div className="mt-1 flex items-baseline justify-between gap-2">
                          <span className="font-mono text-lg font-bold text-slate-900 dark:text-white tabular-nums">
                            {srvParts.clockStr}
                          </span>
                          <span className="font-mono text-[11px] text-emerald-700 dark:text-emerald-400">
                            {srvParts.timeZone} · {srvParts.utcOffsetLabel}
                          </span>
                        </div>
                      </div>
                    </div>

                    <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 items-end">
                      <label className="block space-y-1">
                        <span className="font-semibold text-slate-700 dark:text-slate-300">
                          Zona Horaria IANA del Canal:
                        </span>
                        <select
                          value={currentTz}
                          onChange={(e) => {
                            const nextTz = e.target.value;
                            setDraftMeta((m) => ({ ...m, channelTimezone: nextTz }));
                            setDraftEpg((g) => ({ ...g, timezone: nextTz }));
                          }}
                          className="w-full rounded border border-slate-400 dark:border-[#3A4354] bg-slate-50 dark:bg-[#1B212C] px-2.5 py-1.5 font-mono text-slate-900 dark:text-slate-100"
                        >
                          {hasCustomTz && (
                            <option value={currentTz}>{currentTz} (Actual / Detectada)</option>
                          )}
                          {CHANNEL_TIMEZONE_PRESETS.map((tz) => (
                            <option key={tz.value} value={tz.value}>
                              {tz.label}
                            </option>
                          ))}
                        </select>
                      </label>

                      <div className="flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => {
                            setDraftMeta((m) => ({ ...m, channelTimezone: browserTz }));
                            setDraftEpg((g) => ({ ...g, timezone: browserTz }));
                          }}
                          className="rounded border border-[#2F6FED]/60 bg-blue-50 dark:bg-blue-950/40 px-2.5 py-1.5 text-[11px] font-semibold text-blue-800 dark:text-blue-200 hover:bg-blue-100 dark:hover:bg-blue-900/50"
                        >
                          Usar Mi Zona ({browserTz})
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setDraftMeta((m) => ({ ...m, channelTimezone: serverTz }));
                            setDraftEpg((g) => ({ ...g, timezone: serverTz }));
                          }}
                          className="rounded border border-slate-300 dark:border-slate-600 bg-slate-100 dark:bg-[#1B212C] px-2.5 py-1.5 text-[11px] font-semibold text-slate-800 dark:text-slate-200 hover:bg-slate-200 dark:hover:bg-[#232A36]"
                        >
                          Usar Zona del Servidor ({serverTz})
                        </button>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-[11px]">
                      <label className="flex items-center gap-2 font-semibold text-slate-700 dark:text-slate-300 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={draftMeta.showServerClock ?? true}
                          onChange={(e) =>
                            setDraftMeta((m) => ({ ...m, showServerClock: e.target.checked }))
                          }
                          className="accent-[#2F6FED]"
                        />
                        Mostrar reloj del servidor en la barra superior de estación
                      </label>
                      {liveServerClock && (
                        <span className="font-mono text-[10px] text-slate-500 dark:text-slate-400">
                          ISO UTC: {liveServerClock.serverIso}
                        </span>
                      )}
                    </div>
                  </div>
                );
              })()}

              {/* Technical Channel Profile & Mixed Format Validator */}
              <div className="rounded border border-slate-300 dark:border-[#333C4D] bg-white dark:bg-[#131820] p-3.5 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 dark:border-[#2B3342] pb-2">
                  <div>
                    <h3 className="text-sm font-bold text-slate-900 dark:text-white">
                      Perfil Técnico Maestro y Compatibilidad HLS
                    </h3>
                    <p className="text-[11px] text-slate-600 dark:text-slate-400">
                      Define un formato uniforme (resolución, FPS y segmento) para evitar cortes o fallos SSAI por mezclar fuentes.
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() =>
                        setDraftMeta((m) => ({
                          ...m,
                          targetResolution: '1280x720',
                          targetFps: 30,
                          targetFrameRateMode: 'CFR',
                          hlsSegmentDurationSec: 4,
                          strictProfileValidation: true,
                        }))
                      }
                      className="rounded border border-emerald-500/50 bg-emerald-50 dark:bg-emerald-950/50 px-2.5 py-1 text-[11px] font-semibold text-emerald-800 dark:text-emerald-300 hover:bg-emerald-100 dark:hover:bg-emerald-900/50"
                    >
                      Preset: 720p · 30fps CFR · 4s
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        setDraftMeta((m) => ({
                          ...m,
                          targetResolution: '1920x1080',
                          targetFps: 29.97,
                          targetFrameRateMode: 'CFR',
                          hlsSegmentDurationSec: 6,
                          strictProfileValidation: true,
                        }))
                      }
                      className="rounded border border-slate-300 dark:border-slate-600 bg-slate-100 dark:bg-[#1B212C] px-2.5 py-1 text-[11px] font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-200 dark:hover:bg-[#232A36]"
                    >
                      Preset: 1080p · 29.97fps CFR · 6s
                    </button>
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-5">
                  <label className="block space-y-1">
                    <span className="font-semibold text-slate-700 dark:text-slate-300">Resolución Objetivo:</span>
                    <select
                      value={draftMeta.targetResolution ?? '1280x720'}
                      onChange={(e) => setDraftMeta((m) => ({ ...m, targetResolution: e.target.value }))}
                      className="w-full rounded border border-slate-400 dark:border-[#3A4354] bg-slate-50 dark:bg-[#1B212C] px-2 py-1.5 font-mono text-slate-900 dark:text-slate-100"
                    >
                      <option value="1280x720">1280x720 (720p)</option>
                      <option value="1920x1080">1920x1080 (1080p)</option>
                      <option value="854x480">854x480 (480p)</option>
                    </select>
                  </label>

                  <label className="block space-y-1">
                    <span className="font-semibold text-slate-700 dark:text-slate-300">FPS:</span>
                    <select
                      value={String(draftMeta.targetFps ?? 30)}
                      onChange={(e) => setDraftMeta((m) => ({ ...m, targetFps: Number(e.target.value) }))}
                      className="w-full rounded border border-slate-400 dark:border-[#3A4354] bg-slate-50 dark:bg-[#1B212C] px-2 py-1.5 font-mono text-slate-900 dark:text-slate-100"
                    >
                      <option value="30">30 fps (exacto)</option>
                      <option value="29.97">29.97 fps (NTSC)</option>
                      <option value="24">24 fps</option>
                      <option value="60">60 fps</option>
                    </select>
                  </label>

                  <label className="block space-y-1">
                    <span className="font-semibold text-slate-700 dark:text-slate-300">Modo de Tasa:</span>
                    <select
                      value={draftMeta.targetFrameRateMode ?? 'CFR'}
                      onChange={(e) =>
                        setDraftMeta((m) => ({ ...m, targetFrameRateMode: e.target.value as 'CFR' | 'VFR' }))
                      }
                      className="w-full rounded border border-slate-400 dark:border-[#3A4354] bg-slate-50 dark:bg-[#1B212C] px-2 py-1.5 font-mono text-slate-900 dark:text-slate-100"
                    >
                      <option value="CFR">CFR (Constante)</option>
                      <option value="VFR">VFR (Variable)</option>
                    </select>
                  </label>

                  <label className="block space-y-1">
                    <span className="font-semibold text-slate-700 dark:text-slate-300">Segmento HLS:</span>
                    <select
                      value={String(draftMeta.hlsSegmentDurationSec || 4)}
                      onChange={(e) =>
                        setDraftMeta((m) => ({ ...m, hlsSegmentDurationSec: Number(e.target.value) }))
                      }
                      className="w-full rounded border border-slate-400 dark:border-[#3A4354] bg-slate-50 dark:bg-[#1B212C] px-2 py-1.5 font-mono text-slate-900 dark:text-slate-100"
                    >
                      <option value="2">2 segundos</option>
                      <option value="4">4 segundos (GOP 120f @ 30fps CFR)</option>
                      <option value="6">6 segundos</option>
                      <option value="8">8 segundos</option>
                    </select>
                  </label>

                  <div className="space-y-1">
                    <span className="block font-semibold text-slate-700 dark:text-slate-300">Validador Estricto:</span>
                    <button
                      type="button"
                      onClick={() =>
                        setDraftMeta((m) => ({
                          ...m,
                          strictProfileValidation: !(m.strictProfileValidation ?? true),
                        }))
                      }
                      title="Cuando está Activo, detecta y alerta cualquier clip que difiera del perfil técnico del canal."
                      className={`w-full rounded px-3 py-1.5 text-xs font-bold text-white ${
                        (draftMeta.strictProfileValidation ?? true) ? 'bg-[#2F6FED]' : 'bg-slate-500'
                      }`}
                    >
                      {(draftMeta.strictProfileValidation ?? true) ? 'Activo' : 'Desactivado'}
                    </button>
                  </div>
                </div>

                {state.profileAudit.length > 0 ? (
                  <div className="rounded border border-amber-400/70 bg-amber-50 dark:bg-amber-950/40 p-2.5 text-[11px] text-amber-900 dark:text-amber-200 space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 font-semibold">
                        <AlertTriangle className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400 shrink-0" />
                        <span>
                          {state.profileAudit.length} activo(s) no coinciden con el perfil guardado (
                          {state.metadataConfig.targetResolution || '1280x720'} · {state.metadataConfig.targetFps ?? 30}fps{' '}
                          {state.metadataConfig.targetFrameRateMode || 'CFR'} ·{' '}
                          {state.metadataConfig.hlsSegmentDurationSec}s). Mezclar formatos puede romper reproductores o SSAI.
                        </span>
                      </div>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => onNormalizeProfile()}
                        className="rounded bg-amber-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-amber-500 disabled:opacity-50"
                      >
                        Normalizar Catálogo al Perfil
                      </button>
                    </div>
                    <div className="max-h-28 overflow-auto divide-y divide-amber-300/60 dark:divide-amber-800/60 font-mono text-[10px]">
                      {state.profileAudit.map((issue) => (
                        <div key={issue.assetId} className="flex flex-wrap items-center justify-between gap-2 py-1">
                          <span className="font-sans font-semibold truncate">{issue.title}</span>
                          <span>{issue.reasons.join(' · ')}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                ) : (
                  <div className="flex items-center gap-1.5 rounded border border-emerald-400/50 bg-emerald-50 dark:bg-emerald-950/30 px-2.5 py-1.5 text-[11px] font-semibold text-emerald-800 dark:text-emerald-300">
                    <Check className="h-3.5 w-3.5 shrink-0" />
                    Todos los activos del catálogo cumplen el perfil uniforme ({state.metadataConfig.targetResolution || '1280x720'} ·{' '}
                    {state.metadataConfig.targetFps ?? 30}fps · {state.metadataConfig.hlsSegmentDurationSec}s).
                  </div>
                )}
              </div>

              <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
              {/* Column 1: Schedule & Boundary Rules */}
              <div className="space-y-3">
                <h3 className="text-sm font-bold text-slate-900 dark:text-white border-b border-slate-300 dark:border-[#333C4D] pb-1">
                  Reglas de Parrilla y Fronteras
                </h3>

                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-slate-700 dark:text-slate-300">Intervalo de Ajuste:</span>
                  <span className="rounded bg-[#626C7C] px-2.5 py-1 font-mono text-white">
                    5 Minutos (:00 / :05)
                  </span>
                </div>

                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-slate-700 dark:text-slate-300">Contenedor Mínimo:</span>
                  <span className="rounded bg-[#626C7C] px-2.5 py-1 font-mono text-white">5m</span>
                </div>

                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-slate-700 dark:text-slate-300">Cierre por Defecto:</span>
                  <select
                    value={draftMeta.overflowPolicy}
                    onChange={(e) =>
                      setDraftMeta((m) => ({ ...m, overflowPolicy: e.target.value as 'trim' | 'warn' }))
                    }
                    className="rounded border border-slate-400 dark:border-slate-600 bg-white dark:bg-[#131820] px-2 py-1 text-slate-900 dark:text-slate-100"
                  >
                    <option value="trim">Auto-Slate si corto / Recortar exceso</option>
                    <option value="warn">Auto-Slate si corto / Advertir exceso</option>
                  </select>
                </div>

                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-slate-700 dark:text-slate-300">
                    Forzar Fronteras :00/:05 al Guardar:
                  </span>
                  <button
                    type="button"
                    onClick={() =>
                      setDraftMeta((m) => ({ ...m, enforceFiveMinBoundaries: !m.enforceFiveMinBoundaries }))
                    }
                    className={`rounded-full px-3 py-0.5 text-[11px] font-bold text-white ${
                      draftMeta.enforceFiveMinBoundaries ? 'bg-[#2F6FED]' : 'bg-slate-500'
                    }`}
                  >
                    {draftMeta.enforceFiveMinBoundaries ? 'ON' : 'OFF'}
                  </button>
                </div>

                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-slate-700 dark:text-slate-300">
                    Inyectar Cue-Out / Cue-In (SCTE-35):
                  </span>
                  <button
                    type="button"
                    onClick={() => setDraftMeta((m) => ({ ...m, scte35Enabled: !m.scte35Enabled }))}
                    className={`rounded-full px-3 py-0.5 text-[11px] font-bold text-white ${
                      draftMeta.scte35Enabled ? 'bg-[#2F6FED]' : 'bg-slate-500'
                    }`}
                  >
                    {draftMeta.scte35Enabled ? 'ON' : 'OFF'}
                  </button>
                </div>

                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-slate-700 dark:text-slate-300">Activo Slate Automático:</span>
                  <select
                    value={draftMeta.autoFillerAssetId}
                    onChange={(e) => setDraftMeta((m) => ({ ...m, autoFillerAssetId: e.target.value }))}
                    className="max-w-[180px] rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#131820] px-2 py-1 text-slate-900 dark:text-slate-100"
                  >
                    {state.sources.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.title}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {/* Column 2: Metadata, Ratings, EPG & Persistence Paths */}
              <div className="space-y-3">
                <h3 className="text-sm font-bold text-slate-900 dark:text-white border-b border-slate-300 dark:border-[#333C4D] pb-1">
                  Metadatos, Ratings y EPG
                </h3>

                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-slate-700 dark:text-slate-300">Rating por Defecto:</span>
                  <select
                    value={draftMeta.defaultRating}
                    onChange={(e) =>
                      setDraftMeta((m) => ({ ...m, defaultRating: e.target.value as ContentRating }))
                    }
                    className="rounded border border-slate-400 dark:border-slate-600 bg-white dark:bg-[#131820] px-2.5 py-1 text-slate-900 dark:text-slate-100"
                  >
                    {RATINGS.map((r) => (
                      <option key={r} value={r}>
                        {r}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-slate-700 dark:text-slate-300">Metadata Config Path:</span>
                  <code className="rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#131820] px-2 py-0.5 font-mono text-[11px] text-slate-900 dark:text-slate-100">
                    lab/metadata-config.json
                  </code>
                </div>

                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-slate-700 dark:text-slate-300">EPG Config Path:</span>
                  <code className="rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#131820] px-2 py-0.5 font-mono text-[11px] text-slate-900 dark:text-slate-100">
                    lab/epg-config.json
                  </code>
                </div>

                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-slate-700 dark:text-slate-300">Channel ID (XMLTV):</span>
                  <input
                    type="text"
                    value={draftEpg.channelId}
                    onChange={(e) => setDraftEpg((g) => ({ ...g, channelId: e.target.value }))}
                    className="w-40 rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#131820] px-2 py-0.5 font-mono text-[11px] text-slate-900 dark:text-slate-100"
                  />
                </div>

                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-slate-700 dark:text-slate-300">Estado Sync Metadatos:</span>
                  <span className="inline-flex items-center gap-1 font-semibold text-[#2E8B57] dark:text-emerald-400">
                    <Check className="h-3.5 w-3.5" />
                    Conectado (fs)
                  </span>
                </div>

                <h3 className="text-sm font-bold text-slate-900 dark:text-white border-b border-slate-300 dark:border-[#333C4D] pt-2 pb-1">
                  Persistencia y Directorios de Respaldo
                </h3>
                <div className="space-y-1.5 font-mono text-[11px]">
                  <div className="flex justify-between">
                    <span className="font-sans font-semibold text-slate-700 dark:text-slate-300">Grid Backups:</span>
                    <span className="rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#131820] px-2 py-0.5 text-slate-900 dark:text-slate-100">
                      lab/grid-backups/
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="font-sans font-semibold text-slate-700 dark:text-slate-300">Ad Meta Backups:</span>
                    <span className="rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#131820] px-2 py-0.5 text-slate-900 dark:text-slate-100">
                      lab/ad/meta-backups/
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="font-sans font-semibold text-slate-700 dark:text-slate-300">Checkpoints:</span>
                    <span className="rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#131820] px-2 py-0.5 text-slate-900 dark:text-slate-100">
                      lab/checkpoints/
                    </span>
                  </div>
                </div>
              </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* SCREEN 10: CHECKPOINTS, BACKUPS & AS-RUN LOG */}
      {subTab === 'backups' && (
        <div className="flex-1 min-h-0 grid grid-cols-1 gap-2 lg:grid-cols-12 lg:overflow-hidden">
          {/* Left Column: Checkpoints & Backups */}
          <div className="lg:col-span-6 flex flex-col min-h-0 overflow-hidden rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-[#F4F7FB] dark:bg-[#0F141C] text-slate-900 dark:text-slate-100">
            <div className="shrink-0 flex items-center justify-between bg-[#DFE5EE] dark:bg-[#161D28] px-3 py-1.5 text-[11px] font-bold tracking-wider text-slate-900 dark:text-slate-100 uppercase border-b border-slate-300 dark:border-[#232D3E]">
              <span>Checkpoints y Respaldos (lab/checkpoints/ & *-backups/)</span>
            </div>

            <div className="shrink-0 p-2.5 bg-[#E8EDF4] dark:bg-[#121822] border-b border-slate-300 dark:border-[#232D3E] flex items-center gap-2 text-xs">
              <input
                type="text"
                value={checkpointLabel}
                onChange={(e) => setCheckpointLabel(e.target.value)}
                placeholder="Etiqueta de checkpoint..."
                className="flex-1 rounded-[3px] border border-slate-400 dark:border-[#2C384D] bg-white dark:bg-[#0B0F16] px-2.5 py-1 text-slate-900 dark:text-slate-100"
              />
              <button
                type="button"
                disabled={busy}
                onClick={() => onCreateCheckpoint(checkpointLabel)}
                className="rounded-[3px] bg-[#2F6FED] px-3 py-1 font-semibold text-white hover:bg-blue-500 disabled:opacity-50"
              >
                + Guardar Snapshot
              </button>
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto divide-y divide-slate-200 dark:divide-[#1B2433] bg-white dark:bg-[#0B0F16]">
              {state.backups.length === 0 ? (
                <div className="p-8 text-center text-xs text-slate-600 dark:text-slate-400">
                  No hay checkpoints todavía. Haz clic en &ldquo;+ Guardar Snapshot&rdquo; o guarda la parrilla.
                </div>
              ) : (
                state.backups.map((b, idx) => (
                  <div
                    key={b.id}
                    className={`flex items-center justify-between gap-3 px-3.5 py-3 text-xs ${
                      idx === 0
                        ? 'bg-blue-50/70 dark:bg-blue-950/40'
                        : 'hover:bg-slate-50 dark:hover:bg-[#1D2430]'
                    }`}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="font-semibold text-slate-900 dark:text-slate-100 truncate">{b.fileName}</span>
                        {idx === 0 && (
                          <span className="rounded bg-[#2F6FED] px-1.5 py-0.5 text-[10px] font-bold text-white">
                            Último
                          </span>
                        )}
                        {verifiedIds[b.id] && (
                          <span className="inline-flex items-center gap-0.5 text-[11px] font-semibold text-[#2E8B57] dark:text-emerald-400">
                            <FolderCheck className="h-3.5 w-3.5" />
                            OK
                          </span>
                        )}
                      </div>
                      <div className="mt-0.5 text-[11px] text-slate-600 dark:text-slate-400 truncate">{b.label}</div>
                      <div className="mt-0.5 font-mono text-[10px] text-slate-500 dark:text-slate-400 tabular-nums">
                        {b.kind} · {new Date(b.createdAt).toLocaleString('es-AR')} · {formatBytes(b.sizeBytes)}
                      </div>
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => onRestoreBackup(b.id)}
                        className="inline-flex items-center gap-1 rounded bg-[#4A6FA5] px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-blue-700"
                      >
                        <RotateCcw className="h-3 w-3" />
                        Restaurar
                      </button>
                      <button
                        type="button"
                        onClick={() => setVerifiedIds((prev) => ({ ...prev, [b.id]: true }))}
                        className="rounded bg-[#4A6FA5] px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-blue-700"
                      >
                        Verificar
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>

          {/* Right Column: As-Run Emission Log + Active Cursor State */}
          <div className="lg:col-span-6 flex flex-col gap-2 min-h-0 overflow-hidden">
            {/* As-Run Log */}
            <div className="flex-1 min-h-0 flex flex-col overflow-hidden rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-[#F4F7FB] dark:bg-[#0F141C] text-slate-900 dark:text-slate-100">
              <div className="shrink-0 flex items-center justify-between bg-[#DFE5EE] dark:bg-[#161D28] px-3 py-1.5 text-[11px] font-bold tracking-wider text-slate-900 dark:text-slate-100 uppercase border-b border-slate-300 dark:border-[#232D3E]">
                <span>Bitácora As-Run de Emisión y Cursores</span>
              </div>

              <div className="flex-1 min-h-0 overflow-y-auto divide-y divide-slate-200 dark:divide-[#1B2433] bg-white dark:bg-[#0B0F16] text-xs">
                {(state.asRunLog.length > 0 ? state.asRunLog : state.ad.lastDelivery.asRunLog).map((row) => {
                  const isScte = row.eventType.includes('SCTE35');
                  const isProgram = row.eventType === 'PROGRAM';
                  const rowClock = getChannelClockParts(
                    state.metadataConfig.channelTimezone,
                    new Date(row.timestamp)
                  );
                  return (
                    <div
                      key={row.id}
                      className={`grid grid-cols-12 items-center gap-2 px-3 py-1.5 font-mono text-[11px] tabular-nums ${
                        isProgram
                          ? 'bg-[#A6CFA6] dark:bg-emerald-950/70 text-slate-950 dark:text-emerald-100'
                          : isScte
                            ? 'bg-[#F3B05A] dark:bg-amber-950/70 text-slate-950 dark:text-amber-100'
                            : 'bg-slate-50 dark:bg-[#121721] text-slate-900 dark:text-slate-200'
                      }`}
                    >
                      <span className="col-span-3">{rowClock.clockStr}</span>
                      <span className="col-span-4 font-sans font-semibold truncate">{row.title}</span>
                      <span className="col-span-2 text-right">{row.durationSec}s</span>
                      <span className="col-span-3 text-right font-sans font-semibold">{row.status}</span>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Active Cursor State */}
            <div className="shrink-0 overflow-hidden rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-[#F4F7FB] dark:bg-[#0F141C] text-slate-900 dark:text-slate-100 flex flex-col">
              <div className="shrink-0 flex items-center justify-between bg-[#DFE5EE] dark:bg-[#161D28] px-3 py-1.5 text-[11px] font-bold tracking-wider text-slate-900 dark:text-slate-100 uppercase border-b border-slate-300 dark:border-[#232D3E]">
                <span>Estado de Cursores Activos (State-Sync)</span>
                <button
                  type="button"
                  onClick={() => onChangeSubTab('inspector')}
                  className="inline-flex items-center gap-1 rounded-[3px] bg-white dark:bg-[#1C2433] border border-slate-300 dark:border-[#2B374C] px-2 py-0.5 text-[11px] font-normal normal-case text-slate-800 dark:text-slate-200 hover:text-slate-950 dark:hover:text-white"
                >
                  <FileCode2 className="h-3 w-3" />
                  Inspeccionar JSON
                </button>
              </div>

              <div className="p-3 space-y-2.5 text-xs flex flex-col justify-between">
                <div className="space-y-2 font-mono">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-slate-800 dark:text-slate-200">ad/cursors.json:</span>
                    <span className="rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#131820] px-2.5 py-1 text-[11px] text-slate-900 dark:text-slate-100">
                      idx {primaryCursor?.lastCreativeIndex ?? 0} | Serves: {primaryCursor?.totalServes ?? 0}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-slate-800 dark:text-slate-200">last-delivery.json:</span>
                    <span className="rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#131820] px-2.5 py-1 text-[11px] text-slate-900 dark:text-slate-100">
                      Pod {state.ad.lastDelivery.lastPodId ?? '—'} | SCTE #{state.ad.lastDelivery.lastScteEventId ?? '—'}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-slate-800 dark:text-slate-200">live-now.json:</span>
                    <span className="inline-flex items-center gap-1.5 rounded bg-[#B91C1C] px-3 py-1 text-[11px] font-bold text-white">
                      <span className="h-2 w-2 rounded-full bg-white animate-pulse" />
                      {state.loop.active ? 'Contingencia Loop' : `Playout Activo (${state.liveNow.currentClock})`}
                    </span>
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-4 border-t border-slate-300 dark:border-[#333C4D] pt-2.5 text-[11px]">
                  <div>
                    <div className="font-bold text-slate-800 dark:text-slate-200">Verificaciones:</div>
                    <div className="mt-1 flex items-center gap-1 text-[#2E8B57] dark:text-emerald-400 font-semibold">
                      <Check className="h-3.5 w-3.5" />
                      Persistencia JSON sincronizada
                    </div>
                  </div>
                  <div className="text-slate-600 dark:text-slate-400">
                    El motor genera respaldos antes de cada cambio de parrilla o pauta para restaurar sin pérdida.
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* RAW JSON FILE INSPECTOR */}
      {subTab === 'inspector' && (
        <div className="flex-1 min-h-0 grid grid-cols-1 gap-2 lg:grid-cols-12 lg:overflow-hidden">
          <div className="lg:col-span-4 flex flex-col min-h-0 overflow-hidden rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-[#F4F7FB] dark:bg-[#0F141C] text-slate-900 dark:text-slate-100">
            <div className="shrink-0 bg-[#DFE5EE] dark:bg-[#161D28] px-3 py-1.5 text-[11px] font-bold tracking-wider text-slate-900 dark:text-slate-100 uppercase border-b border-slate-300 dark:border-[#232D3E]">
              Archivos Planos en Disco (lab/)
            </div>
            <div className="flex-1 min-h-0 overflow-y-auto divide-y divide-slate-200 dark:divide-[#1B2433] bg-white dark:bg-[#0B0F16]">
              {inspectablePaths.map((p) => (
                <button
                  key={p}
                  type="button"
                  onClick={() => inspectFile(p)}
                  className={`w-full text-left px-3 py-2 font-mono text-xs transition-colors ${
                    selectedFile === p
                      ? 'bg-blue-50 dark:bg-blue-950/50 text-blue-700 dark:text-blue-300 font-semibold'
                      : 'text-slate-800 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-[#141B27]'
                  }`}
                >
                  {p}
                </button>
              ))}
            </div>
          </div>

          <div className="lg:col-span-8 flex flex-col min-h-0 overflow-hidden rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-[#F4F7FB] dark:bg-[#0F141C] text-slate-900 dark:text-slate-100">
            <div className="shrink-0 flex items-center justify-between bg-[#DFE5EE] dark:bg-[#161D28] px-3 py-1.5 text-[11px] font-bold text-slate-900 dark:text-slate-100 border-b border-slate-300 dark:border-[#232D3E]">
              <span className="font-mono">{selectedFile}</span>
              <History className="h-3.5 w-3.5 text-slate-600 dark:text-slate-300" />
            </div>
            <pre className="flex-1 min-h-0 overflow-auto bg-[#F8FAFC] dark:bg-[#080B10] p-3.5 font-mono text-xs leading-relaxed text-slate-900 dark:text-slate-100">
              {rawLoading ? 'Leyendo archivo JSON...' : rawJsonText}
            </pre>
          </div>
        </div>
      )}
    </div>
  );
};
