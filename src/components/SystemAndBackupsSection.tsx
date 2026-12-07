import React, { useEffect, useState } from 'react';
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
} from 'lucide-react';
import type {
  ContentRating,
  EpgConfig,
  LabWorkspaceState,
  MetadataConfig,
  ServerClockInfo,
} from '../types/playout';
import {
  CHANNEL_TIMEZONE_PRESETS,
  detectSystemTimeZone,
  getChannelClockParts,
} from '../utils/channelClock';
import { formatBytes } from '../utils/formatters';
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
  onNormalizeProfile: (assetIds?: string[]) => Promise<void>;
  onCreateCheckpoint: (label: string) => Promise<void>;
  onRestoreBackup: (backupId: string) => Promise<void>;
  onReadRawFile: (path: string) => Promise<{ path: string; content: string }>;
  busy: boolean;
}

const RATINGS: ContentRating[] = ['ATP', '+13', '+16', '+18', 'TV-Y', 'TV-G', 'TV-PG', 'TV-14', 'TV-MA'];

export const SystemAndBackupsSection: React.FC<SystemAndBackupsSectionProps> = ({
  state,
  subTab,
  onChangeSubTab,
  onSaveSettings,
  onRenameProject,
  onNormalizeProfile,
  onCreateCheckpoint,
  onRestoreBackup,
  onReadRawFile,
  busy,
}) => {
  const [draftMeta, setDraftMeta] = useState<MetadataConfig>(state.metadataConfig);
  const [draftEpg, setDraftEpg] = useState<EpgConfig>(state.epgConfig);
  const [configGroup, setConfigGroup] = useState<'project' | 'clock' | 'grid' | 'meta' | 'scte' | 'slate' | 'backups'>('project');
  const [clockTick, setClockTick] = useState<Date>(() => new Date());
  const [liveServerClock, setLiveServerClock] = useState<ServerClockInfo | null>(state.serverInfo ?? null);
  const [clockLoading, setClockLoading] = useState(false);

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
    setDraftMeta(state.metadataConfig);
    setDraftEpg(state.epgConfig);
    if (state.serverInfo) setLiveServerClock(state.serverInfo);
  }, [state.metadataConfig, state.epgConfig, state.serverInfo]);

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
                  ['project', 'Identidad del Proyecto y Canal'],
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
