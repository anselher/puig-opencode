import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CalendarClock,
  CalendarDays,
  Check,
  Clapperboard,
  FileCode2,
  Film,
  FolderPlus,
  History,
  Layers,
  Menu,
  MonitorPlay,
  Moon,
  Pencil,
  Radio,
  RefreshCw,
  Scissors,
  ShieldAlert,
  Sliders,
  Sun,
  Tv,
  X,
} from 'lucide-react';
import { playoutApi } from './api/playoutClient';
import type {
  AdAvailTemplate,
  CalendarStore,
  ContentRating,
  CueNode,
  EpgConfig,
  ExternalAdConnectorConfig,
  ExternalAdDecisionResult,
  GridSlot,
  HiddenRange,
  LabWorkspaceState,
  LoopConfig,
  MediaKind,
  MetadataConfig,
  ProgramContainer,
  ScteTriggerRule,
  ServerSystemStats,
  SlateInfo,
  VirtualSegment,
} from './types/playout';
import { detectSystemTimeZone, getChannelClockParts, isValidTimeZone } from './utils/channelClock';
import { CatalogSection } from './components/CatalogSection';
import { ProgramsAndAdsSection } from './components/ProgramsAndAdsSection';
import { GridAndAirSection } from './components/GridAndAirSection';
import { CalendarSection } from './components/CalendarSection';
import { SystemAndBackupsSection } from './components/SystemAndBackupsSection';
import SlateEditorSection from './components/SlateEditorSection';
import { StudioSection } from './studio/StudioSection';

type ScreenId =
  | 'studio'
  | 'ingest'
  | 'library'
  | 'marker'
  | 'pods'
  | 'programs'
  | 'campaigns'
  | 'grid'
  | 'calendar'
  | 'monitor'
  | 'contingency'
  | 'engine'
  | 'backups'
  | 'inspector'
  | 'slates';

// Semáforo para los indicadores de CPU/RAM del panel lateral.
function severityClass(pct: number | undefined): string {
  if (pct === undefined) return 'font-semibold text-slate-400 dark:text-slate-500';
  if (pct >= 85) return 'font-semibold text-red-600 dark:text-red-400';
  if (pct >= 70) return 'font-semibold text-amber-600 dark:text-amber-400';
  return 'font-semibold text-emerald-700 dark:text-emerald-400';
}

const SCREEN_TITLES: Record<ScreenId, string> = {
  studio: 'STUDIO — EDITOR DE VIDEO Y TANDAS',
  ingest: 'INGESTA Y CATÁLOGO DE CLIPS',
  library: 'VIDEOTECA INDEXADA (MEDIA LIBRARY)',
  marker: 'MARCADOR NO DESTRUCTIVO DE CLIP LARGO',
  pods: 'DISEÑO DE VENTANAS COMERCIALES (AVAILS)',
  programs: 'ARMADOR DE PROGRAMAS Y SCTE-35',
  campaigns: 'CONECTOR AD-SERVER Y TRIGGERS SCTE-35',
  grid: 'PARRILLA HORARIA DIARIA (TV GRID)',
  calendar: 'CALENDARIO DE PROGRAMACIÓN (MES / SEMANA / PROGRAMAS)',
  monitor: 'COLA DE PLAYOUT Y MONITOR HLS .M3U8',
  contingency: 'CONTINGENCIA, LOOP Y SLATE',
  engine: 'AJUSTES DEL ENGINE Y RELOJ MAESTRO',
  backups: 'CHECKPOINTS, RESPALDOS Y BITÁCORA AS-RUN',
  inspector: 'EXPLORADOR DE ARCHIVOS JSON (lab/)',
  slates: 'EDITOR DE SLATES (IMAGEN DE PLANTA)',
};

export default function App() {
  const [workspace, setWorkspace] = useState<LabWorkspaceState | null>(null);
  const [sysStats, setSysStats] = useState<ServerSystemStats | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [toastMsg, setToastMsg] = useState<string | null>(null);

  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    try {
      const saved =
        window.localStorage.getItem('puig-playout-theme') ??
        window.localStorage.getItem('margarita-theme');
      if (saved === 'light' || saved === 'dark') return saved;
    } catch {
      // ignore storage access issues
    }
    return 'dark';
  });

  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
    try {
      window.localStorage.setItem('puig-playout-theme', theme);
    } catch {
      // ignore storage access issues
    }
  }, [theme]);

  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [activeScreen, setActiveScreen] = useState<ScreenId>('ingest');
  const [nowTick, setNowTick] = useState<Date>(() => new Date());
  const [editingProjectName, setEditingProjectName] = useState(false);
  const [projectNameDraft, setProjectNameDraft] = useState('');

  useEffect(() => {
    const channelTitle = workspace?.metadataConfig.channelName?.trim() || 'PUIG';
    document.title = `${channelTitle} — Playout Lab`;
  }, [workspace?.metadataConfig.channelName]);

  useEffect(() => {
    const t = window.setInterval(() => setNowTick(new Date()), 1000);
    return () => window.clearInterval(t);
  }, []);

  // Estado de CPU/RAM del servidor en el panel lateral. Cada 3 s es suficiente
  // para ver picos de encode sin castigar la máquina con peticiones extra.
  useEffect(() => {
    let cancelled = false;
    const pull = () => {
      playoutApi
        .getSystemStats()
        .then((stats) => {
          if (!cancelled) setSysStats(stats);
        })
        .catch(() => {
          // el indicador simplemente se queda con el último valor
        });
    };
    pull();
    const t = window.setInterval(pull, 3000);
    return () => {
      cancelled = true;
      window.clearInterval(t);
    };
  }, []);

  const notify = (msg: string) => {
    setToastMsg(msg);
    window.setTimeout(() => setToastMsg(null), 3200);
  };

  const loadWorkspace = useCallback(async () => {
    try {
      setErrorMsg(null);
      const data = await playoutApi.getWorkspace();
      const browserTz = detectSystemTimeZone();
      let tzInitialized = false;
      try {
        tzInitialized = window.localStorage.getItem('puig-tz-initialized') === '1';
      } catch {
        // ignore storage access issues
      }

      if (
        !tzInitialized &&
        isValidTimeZone(browserTz) &&
        (!data.metadataConfig.channelTimezone ||
          data.metadataConfig.channelTimezone === 'UTC' ||
          data.metadataConfig.channelTimezone === 'Etc/UTC') &&
        browserTz !== data.metadataConfig.channelTimezone
      ) {
        try {
          const synced = await playoutApi.saveEngineSettings({
            metadataConfig: {
              ...data.metadataConfig,
              channelTimezone: browserTz,
            },
            epgConfig: {
              ...data.epgConfig,
              timezone: browserTz,
            },
          });
          setWorkspace(synced);
          try {
            window.localStorage.setItem('puig-tz-initialized', '1');
          } catch {
            // ignore
          }
          return;
        } catch {
          // keep original workspace if auto-sync fails
        }
      }
      setWorkspace(data);
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadWorkspace();
  }, [loadWorkspace]);

  // Refresco periódico del workspace en todas las secciones y pestañas: un
  // cambio guardado en STUDIO (o en Marcador/Programas/parrilla) debe verse en
  // el resto sin recargar. Los editores conservan sus borradores sin guardar.
  useEffect(() => {
    if (busy) return;
    const tick = () => {
      if (document.visibilityState === 'hidden') return;
      void loadWorkspace();
    };
    const t = window.setInterval(tick, 5000);
    const onVisible = () => {
      if (document.visibilityState === 'visible') tick();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearInterval(t);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [busy, loadWorkspace]);

  const hasActivePreseg =
    workspace?.sources.some((s) => s.hlsStatus === 'queued' || s.hlsStatus === 'processing') ?? false;

  useEffect(() => {
    if (!hasActivePreseg) return;
    const timer = window.setInterval(() => {
      void playoutApi
        .getWorkspace()
        .then((fresh) => setWorkspace(fresh))
        .catch(() => {});
    }, 2500);
    return () => window.clearInterval(timer);
  }, [hasActivePreseg]);

  const runAction = async (
    fn: () => Promise<LabWorkspaceState>,
    successMessage: string,
    options: { silent?: boolean } = {}
  ): Promise<void> => {
    if (!options.silent) {
      setBusy(true);
      setErrorMsg(null);
    }
    try {
      const updated = await fn();
      setWorkspace(updated);
      if (!options.silent) notify(successMessage);
    } catch (err) {
      if (options.silent) throw err;
      setErrorMsg((err as Error).message);
    } finally {
      if (!options.silent) setBusy(false);
    }
  };

  const handleIngest = (formData: FormData) =>
    runAction(
      () => playoutApi.ingestMedia(formData),
      'Medio ingestado; pre-segmentación HLS en segundo plano iniciada.'
    );

  const handleIngestHlsPackage = (
    payload: Parameters<typeof playoutApi.ingestHlsPackageFiles>[0]
  ) =>
    runAction(
      () => playoutApi.ingestHlsPackageFiles(payload),
      'Paquete HLS pre-segmentado (.m3u8 + .ts) importado al catálogo.'
    );

  const handleRelinkAssetMedia = (
    payload: Parameters<typeof playoutApi.relinkAssetMedia>[0]
  ) =>
    runAction(
      () => playoutApi.relinkAssetMedia(payload),
      'Media re-vinculada al activo sin perder nodos, recortes ni programación.'
    );

  const handleDeleteAsset = (assetId: string) =>
    runAction(
      () => playoutApi.deleteMediaAsset(assetId),
      'Clip archivado; su registro histórico se conserva.'
    );

  const handleArchiveAsset = (assetId: string, note?: string) =>
    runAction(
      () => playoutApi.archiveMediaAsset(assetId, note),
      'Clip archivado. Ya no se programa; su registro se conserva.'
    );

  const handleRestoreAsset = (assetId: string) =>
    runAction(
      () => playoutApi.restoreMediaAsset(assetId),
      'Clip restaurado al catálogo activo.'
    );

  const handlePurgeAsset = (assetId: string) =>
    runAction(
      () => playoutApi.purgeMediaAsset(assetId),
      'Archivos eliminados definitivamente; se conserva la ficha histórica.'
    );

  const handleGetAssetReferences = (assetId: string) => playoutApi.getAssetReferences(assetId);

  const handleForgetAsset = (assetId: string) =>
    runAction(
      () => playoutApi.forgetMediaAsset(assetId),
      'Ficha borrada del catálogo. No queda registro de ese clip.'
    );

  const handleScanVodLibrary = () => playoutApi.scanVodLibrary();

  const handleImportVodLibrary = (
    payload: Parameters<typeof playoutApi.importVodLibrary>[0]
  ) =>
    runAction(
      () => playoutApi.importVodLibrary(payload),
      'Videoteca importada: clips enlazados desde el servidor sin copiar archivos.'
    );

  const handleIngestRemoteMedia = (
    payload: Parameters<typeof playoutApi.ingestRemoteMedia>[0]
  ) =>
    runAction(
      () => playoutApi.ingestRemoteMedia(payload),
      'Medio remoto enlazado al catálogo sin duplicar almacenamiento local.'
    );

  const handleScanRemoteFolder = async (folderUrl: string) => {
    setErrorMsg(null);
    const result = await playoutApi.scanRemoteFolder(folderUrl, true);
    const refreshed = await playoutApi.getWorkspace();
    setWorkspace(refreshed);
    return result;
  };

  const handlePresegmentMedia = (assetIds?: string[]) =>
    runAction(
      () => playoutApi.presegmentMedia(assetIds, true),
      'Pre-segmentación HLS en cola; al finalizar el master pasa a media-masters/.'
    );

  const handleRenameAsset = async (payload: {
    assetId: string;
    title: string;
    slug: string;
    kind?: MediaKind;
    category: string;
    tags: string[];
    rating: ContentRating;
    durationSec?: number;
    resolution?: string;
    fps?: number;
    frameRateMode?: 'CFR' | 'VFR';
    segmentDurationSec?: number;
  }): Promise<boolean> => {
    setBusy(true);
    setErrorMsg(null);
    try {
      const updated = await playoutApi.renameAsset(payload);
      setWorkspace(updated);
      notify('Activo actualizado y vínculos sincronizados sin roturas.');
      return true;
    } catch (err) {
      setErrorMsg((err as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const handleNormalizeProfile = (assetIds?: string[]) =>
    runAction(
      () => playoutApi.normalizeProfile(assetIds),
      'Perfil normalizado y pre-segmentación HLS del catálogo en curso.'
    );

  const handleSaveCues = (
    assetId: string,
    segments: VirtualSegment[],
    nodes: CueNode[],
    hiddenRanges: HiddenRange[] = [],
    boundaries?: number[]
  ) =>
    runAction(
      () => playoutApi.saveCues(assetId, segments, nodes, hiddenRanges, boundaries),
      'Nodos, segmentos y tramos ocultos guardados en lab/cues.json.'
    );

  const handleSaveProgram = async (
    program: ProgramContainer,
    options: { silent?: boolean } = {}
  ): Promise<void> => {
    await runAction(
      () => playoutApi.saveProgram(program),
      'Contenedor de programa guardado y cola recompilada.',
      options
    );
  };

  const handleDeleteProgram = async (programId: string): Promise<boolean> => {
    setBusy(true);
    setErrorMsg(null);
    try {
      const updated = await playoutApi.deleteProgram(programId);
      setWorkspace(updated);
      notify('Programa eliminado de la lista.');
      return true;
    } catch (err) {
      setErrorMsg((err as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const handleSaveAvail = (avail: AdAvailTemplate) =>
    runAction(
      () => playoutApi.saveAvail(avail),
      'Ventana comercial (Avail) guardada en lab/avails.json.'
    );

  const handleSaveAdConnector = (payload: {
    adConnector?: ExternalAdConnectorConfig;
    scteTriggers?: ScteTriggerRule[];
  }) =>
    runAction(
      () => playoutApi.saveAdConnector(payload),
      'Conector Ad-Server externo y triggers SCTE-35 guardados.'
    );

  const handleTestAdDecision = async (payload: {
    availId?: string;
    connector?: Partial<ExternalAdConnectorConfig>;
  }): Promise<ExternalAdDecisionResult> => {
    const res = await playoutApi.testAdDecision(payload);
    notify(
      res.usedFallback
        ? `Fallback local activo (${res.spots.length} spots · ${res.latencyMs}ms).`
        : `Ad-Server respondió ${res.spots.length} spots en ${res.latencyMs}ms.`
    );
    return res;
  };

  const handleDownloadAdBundle = async () => {
    try {
      const bundle = await playoutApi.getMigrationAdBundle();
      const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `puig-ad-migration-bundle-${Date.now()}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      notify('Bundle de migración publicitaria descargado.');
    } catch (err) {
      setErrorMsg((err as Error).message);
    }
  };

  const handleServeAdTest = (podId: string) =>
    runAction(
      () => playoutApi.serveAdTest(podId),
      'Rotación simulada: actualizados as-run.json y last-delivery.json.'
    );

  const handleSaveGrid = (
    slots: GridSlot[],
    backupLabel?: string,
    options?: {
      date?: string;
      gridSettings?: {
        enforceFiveMinBoundaries?: boolean;
        preventOverlaps?: boolean;
        autoFillGapsWithSlate?: boolean;
      };
    }
  ) =>
    runAction(
      () => playoutApi.saveGrid(slots, backupLabel, options),
      options?.date
        ? `Parrilla del ${options.date} guardada con respaldo y cola lineal compilada.`
        : 'Parrilla guardada con respaldo y cola lineal compilada.'
    );

  const handleCompile = () =>
    runAction(
      () => playoutApi.compileSchedule(),
      'Compilación completa: schedule.json, live-now.json y .m3u8 actualizados.'
    );

  /**
   * Guarda el calendario completo. Devuelve true si el servidor lo aceptó, para
   * que los formularios del calendario sepan si pueden cerrarse.
   */
  const handleSaveCalendar = async (calendar: CalendarStore): Promise<boolean> => {
    setBusy(true);
    setErrorMsg(null);
    try {
      const updated = await playoutApi.saveCalendar(calendar);
      setWorkspace(updated);
      notify('Calendario guardado: parrilla diaria materializada y cola recompilada.');
      return true;
    } catch (err) {
      setErrorMsg((err as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  };

  /**
   * Importa al calendario las parrillas diarias que ya existían en la
   * plataforma (días pasados recientes, hoy y futuras) como emisiones
   * importadas, para que el mes muestre también lo ya programado/emitido.
   */
  const handleImportCalendar = async (options?: { daysBack?: number }): Promise<boolean> => {
    setBusy(true);
    setErrorMsg(null);
    try {
      const result = await playoutApi.importCalendarFromPlatform(options);
      setWorkspace(result.state);
      const s = result.summary;
      notify(
        s.airings > 0
          ? `Parrilla existente importada al calendario: ${s.dates.length} ${s.dates.length === 1 ? 'fecha' : 'fechas'}, ${s.airings} bloques.`
          : 'No había parrillas nuevas para importar al calendario.'
      );
      return true;
    } catch (err) {
      setErrorMsg((err as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const handleSaveContingency = async (payload: {
    loop?: LoopConfig;
    slateInfo?: SlateInfo;
  }): Promise<LabWorkspaceState | undefined> => {
    setBusy(true);
    setErrorMsg(null);
    try {
      const updated = await playoutApi.saveContingency(payload);
      setWorkspace(updated);
      notify('Estado de contingencia / slate actualizado.');
      return updated;
    } catch (err) {
      setErrorMsg((err as Error).message);
      return undefined;
    } finally {
      setBusy(false);
    }
  };

  const handleSaveSettings = (payload: {
    metadataConfig?: MetadataConfig;
    epgConfig?: EpgConfig;
  }) => {
    if (payload.metadataConfig?.channelTimezone) {
      try {
        window.localStorage.setItem('puig-tz-initialized', '1');
      } catch {
        // ignore
      }
    }
    return runAction(
      () => playoutApi.saveEngineSettings(payload),
      'Ajustes del engine guardados y cola recalculada.'
    );
  };

  const handleRenameProject = async (payload: {
    channelName: string;
    channelSlug?: string;
    internalBaseName?: string;
    syncEpg?: boolean;
    syncSlate?: boolean;
  }) => {
    await runAction(
      () => playoutApi.renameProject(payload),
      `Nombre del proyecto actualizado a "${payload.channelName.trim()}".`
    );
    setEditingProjectName(false);
  };

  const handleCreateCheckpoint = (label: string) =>
    runAction(
      () => playoutApi.createCheckpoint(label),
      'Checkpoint completo creado en lab/checkpoints/.'
    );

  const handleRestoreBackup = (backupId: string) =>
    runAction(
      () => playoutApi.restoreBackup(backupId),
      'Respaldo restaurado y cola recompilada.'
    );

  const navGroups: Array<{
    groupLabel: string;
    items: Array<{ id: ScreenId; label: string; icon: typeof Film }>;
  }> = [
    {
      groupLabel: '0. STUDIO',
      items: [{ id: 'studio', label: 'STUDIO — Editor de video', icon: Clapperboard }],
    },
    {
      groupLabel: '1. Catálogo y Medios',
      items: [
        { id: 'ingest', label: 'Ingesta y Metadatos', icon: FolderPlus },
        { id: 'library', label: 'Videoteca Indexada', icon: Film },
        { id: 'marker', label: 'Marcador Clip Largo', icon: Scissors },
      ],
    },
    {
      groupLabel: '2. Programas y Publicidad',
      items: [
        { id: 'pods', label: 'Ventanas Avail', icon: Tv },
        { id: 'programs', label: 'Programa y SCTE-35', icon: Layers },
        { id: 'campaigns', label: 'Conector Ad y Triggers', icon: Radio },
      ],
    },
    {
      groupLabel: '3. Parrilla y Aire',
      items: [
        { id: 'calendar', label: 'Calendario', icon: CalendarDays },
        { id: 'grid', label: 'Parrilla Horaria', icon: CalendarClock },
        { id: 'monitor', label: 'Monitor .m3u8 y Cola', icon: Tv },
        { id: 'contingency', label: 'Contingencia / Loop', icon: ShieldAlert },
      ],
    },
    {
      groupLabel: '4. Imagen de Planta',
      items: [{ id: 'slates', label: 'Editor de Slates', icon: MonitorPlay }],
    },
    {
      groupLabel: '5. Sistema y Respaldos',
      items: [
        { id: 'engine', label: 'Ajustes del Engine', icon: Sliders },
        { id: 'backups', label: 'Checkpoints y As-Run', icon: History },
        { id: 'inspector', label: 'Explorador JSON (lab/)', icon: FileCode2 },
      ],
    },
  ];

  const isStudio = activeScreen === 'studio';
  const isCatalog = activeScreen === 'ingest' || activeScreen === 'library' || activeScreen === 'marker';
  const isPrograms = activeScreen === 'pods' || activeScreen === 'programs' || activeScreen === 'campaigns';
  const isAir = activeScreen === 'grid' || activeScreen === 'monitor' || activeScreen === 'contingency';
  const isCalendar = activeScreen === 'calendar';
  const isSystem = activeScreen === 'engine' || activeScreen === 'backups' || activeScreen === 'inspector';

  return (
    <div className="min-h-screen lg:h-dvh lg:overflow-hidden bg-[#CFD6E2] dark:bg-[#090C11] text-slate-900 dark:text-slate-100 flex flex-col transition-colors">
      {/* Top Broadcast Master Control Console Bar */}
      <header className="shrink-0 border-b border-slate-300 dark:border-[#232D3E] bg-[#E8EDF4] dark:bg-[#10151E] transition-colors">
        <div className="flex items-center justify-between gap-2.5 px-3 py-1.5">
          <div className="flex items-center gap-2.5 min-w-0">
            <button
              type="button"
              onClick={() => setSidebarOpen((v) => !v)}
              className="rounded-[3px] border border-slate-300 dark:border-[#253042] bg-white dark:bg-[#161D29] p-1 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-[#1E2736]"
              title="Mostrar / ocultar rack lateral de 4 secciones"
            >
              <Menu className="h-4 w-4" />
            </button>
            <div className="flex items-center gap-2 min-w-0">
              <span className="hidden sm:inline-block h-2 w-2 rounded-full bg-emerald-500 shrink-0" />
              <span className="font-display text-xs sm:text-sm font-bold tracking-wider text-slate-900 dark:text-slate-100 truncate">
                {SCREEN_TITLES[activeScreen]}
              </span>
            </div>
          </div>

          {(() => {
            const chTz = workspace?.metadataConfig.channelTimezone || detectSystemTimeZone();
            const chClock = getChannelClockParts(chTz, nowTick);
            const srvTz = workspace?.serverInfo?.serverTimeZone;
            const srvClock = srvTz ? getChannelClockParts(srvTz, nowTick) : null;
            return (
              <div className="hidden md:flex items-center gap-1.5 shrink-0">
                <div
                  className="flex items-center gap-2 rounded-[3px] border border-slate-400/70 dark:border-[#263244] bg-slate-900 dark:bg-[#06080C] px-2.5 py-0.5 shadow-inner"
                  title={`Hora Maestra del Canal (${chClock.timeZone} · ${chClock.utcOffsetLabel})`}
                >
                  <span className="font-mono text-sm font-bold tracking-wider text-emerald-400 tabular-nums">
                    {chClock.clockStr}
                  </span>
                  <span className="text-[10px] font-mono font-semibold text-sky-400">
                    {chClock.timeZone.split('/').pop()?.replace(/_/g, ' ')}
                  </span>
                </div>
                {workspace?.metadataConfig.showServerClock && srvClock && (
                  <div
                    className="hidden 2xl:flex items-center gap-1 rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-white dark:bg-[#0B0F16] px-2 py-0.5 text-[10px] font-mono text-slate-600 dark:text-slate-400 tabular-nums"
                    title={`Reloj físico del servidor (${srvClock.timeZone} · ${srvClock.utcOffsetLabel})`}
                  >
                    <span>SRV</span>
                    <span className="font-semibold text-slate-800 dark:text-slate-200">{srvClock.clockStr}</span>
                  </div>
                )}
              </div>
            );
          })()}

          <div className="flex items-center gap-1.5 shrink-0">
            <div className="hidden xl:flex items-center gap-0.5 rounded-[3px] bg-slate-200/80 dark:bg-[#0B0F16] p-0.5 border border-slate-300 dark:border-[#232D3E]">
              <button
                type="button"
                onClick={() => setActiveScreen('studio')}
                className={`rounded-[2px] px-2.5 py-1 text-[11px] font-semibold whitespace-nowrap transition-colors ${
                  isStudio
                    ? 'bg-[#2F6FED] text-white'
                    : 'text-slate-700 dark:text-slate-300 hover:bg-white/70 dark:hover:bg-[#171F2C] hover:text-slate-950 dark:hover:text-white'
                }`}
              >
                STUDIO
              </button>
              <button
                type="button"
                onClick={() => setActiveScreen('ingest')}
                className={`rounded-[2px] px-2.5 py-1 text-[11px] font-semibold whitespace-nowrap transition-colors ${
                  isCatalog
                    ? 'bg-[#2F6FED] text-white'
                    : 'text-slate-700 dark:text-slate-300 hover:bg-white/70 dark:hover:bg-[#171F2C] hover:text-slate-950 dark:hover:text-white'
                }`}
              >
                Catálogo y Medios
              </button>
              <button
                type="button"
                onClick={() => setActiveScreen('programs')}
                className={`rounded-[2px] px-2.5 py-1 text-[11px] font-semibold whitespace-nowrap transition-colors ${
                  isPrograms
                    ? 'bg-[#2F6FED] text-white'
                    : 'text-slate-700 dark:text-slate-300 hover:bg-white/70 dark:hover:bg-[#171F2C] hover:text-slate-950 dark:hover:text-white'
                }`}
              >
                Programas y Ads
              </button>
              <button
                type="button"
                onClick={() => setActiveScreen('monitor')}
                className={`rounded-[2px] px-2.5 py-1 text-[11px] font-semibold whitespace-nowrap transition-colors ${
                  isAir
                    ? 'bg-[#2F6FED] text-white'
                    : 'text-slate-700 dark:text-slate-300 hover:bg-white/70 dark:hover:bg-[#171F2C] hover:text-slate-950 dark:hover:text-white'
                }`}
              >
                Parrilla y Aire
              </button>
              <button
                type="button"
                onClick={() => setActiveScreen('engine')}
                className={`rounded-[2px] px-2.5 py-1 text-[11px] font-semibold whitespace-nowrap transition-colors ${
                  isSystem
                    ? 'bg-[#2F6FED] text-white'
                    : 'text-slate-700 dark:text-slate-300 hover:bg-white/70 dark:hover:bg-[#171F2C] hover:text-slate-950 dark:hover:text-white'
                }`}
              >
                Sistema y Respaldos
              </button>
            </div>

            <button
              type="button"
              onClick={() => setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'))}
              aria-label={theme === 'dark' ? 'Cambiar a modo claro' : 'Cambiar a modo oscuro'}
              title={theme === 'dark' ? 'Cambiar a modo claro' : 'Cambiar a modo oscuro'}
              className="inline-flex items-center gap-1.5 rounded-[3px] border border-slate-300 dark:border-[#263244] bg-white dark:bg-[#161D29] px-2.5 py-1 text-[11px] font-semibold text-slate-800 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-[#1F293A] whitespace-nowrap shrink-0 transition-colors"
            >
              {theme === 'dark' ? (
                <>
                  <Sun className="h-3.5 w-3.5 text-amber-400 shrink-0" />
                  <span className="hidden sm:inline">Modo Claro</span>
                </>
              ) : (
                <>
                  <Moon className="h-3.5 w-3.5 text-slate-700 shrink-0" />
                  <span className="hidden sm:inline">Modo Oscuro</span>
                </>
              )}
            </button>

            {(isPrograms || isAir) && (
              <button
                type="button"
                disabled={busy || loading}
                onClick={handleCompile}
                className="inline-flex items-center gap-1.5 rounded-[3px] border border-amber-600/80 bg-amber-500 px-2.5 py-1 text-[11px] font-bold uppercase tracking-wide text-slate-950 hover:bg-amber-400 disabled:opacity-50 whitespace-nowrap shrink-0"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${busy ? 'animate-spin' : ''}`} />
                Compilar Cola
              </button>
            )}
          </div>
        </div>
      </header>

      {/* Workstation Body: Collapsible Rack Drawer + Viewport-Locked Main Stage */}
      <div className="flex flex-1 min-h-0 overflow-hidden">
        {sidebarOpen && (
          <aside className="w-56 shrink-0 border-r border-slate-300 dark:border-[#232D3E] bg-[#E8EDF4] dark:bg-[#0D1118] flex flex-col justify-between min-h-0 overflow-hidden transition-colors">
            <div className="p-2.5 pb-1 shrink-0">
              <div className="rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-white dark:bg-[#131924] px-2.5 py-2 text-xs">
                {editingProjectName ? (
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      const trimmed = projectNameDraft.trim();
                      if (!trimmed || busy) return;
                      handleRenameProject({
                        channelName: trimmed,
                        syncEpg: true,
                        syncSlate: true,
                      });
                    }}
                    className="space-y-1.5"
                  >
                    <label className="block text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                      Nombre del Proyecto / Canal
                    </label>
                    <input
                      type="text"
                      autoFocus
                      maxLength={80}
                      value={projectNameDraft}
                      onChange={(e) => setProjectNameDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Escape') setEditingProjectName(false);
                      }}
                      placeholder="Ej. Mi Canal TV"
                      className="w-full rounded-[3px] border border-slate-400 dark:border-[#2C384D] bg-slate-50 dark:bg-[#090C11] px-2 py-1 text-xs font-semibold text-slate-900 dark:text-white focus:border-[#2F6FED] focus:outline-none"
                    />
                    <div className="flex items-center justify-end gap-1">
                      <button
                        type="button"
                        onClick={() => setEditingProjectName(false)}
                        className="inline-flex items-center gap-1 rounded-[3px] border border-slate-300 dark:border-[#2C384D] px-2 py-0.5 text-[11px] text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-[#1C2433]"
                      >
                        <X className="h-3 w-3" />
                        Cancelar
                      </button>
                      <button
                        type="submit"
                        disabled={busy || !projectNameDraft.trim()}
                        className="inline-flex items-center gap-1 rounded-[3px] bg-[#2F6FED] px-2 py-0.5 text-[11px] font-semibold text-white hover:bg-blue-500 disabled:opacity-50"
                      >
                        <Check className="h-3 w-3" />
                        Guardar
                      </button>
                    </div>
                  </form>
                ) : (
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div
                        className="font-display text-xs font-bold uppercase tracking-wide text-slate-900 dark:text-white truncate"
                        title={workspace?.metadataConfig.channelName || 'PUIG'}
                      >
                        {workspace?.metadataConfig.channelName || 'PUIG'}
                      </div>
                      <div className="mt-0.5 font-mono text-[10px] text-slate-600 dark:text-slate-400 truncate">
                        {workspace?.metadataConfig.internalBaseName || 'PUIG'} · FAST Linear
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={!workspace}
                      onClick={() => {
                        setProjectNameDraft(workspace?.metadataConfig.channelName || 'PUIG');
                        setEditingProjectName(true);
                      }}
                      title="Cambiar nombre del proyecto / canal"
                      aria-label="Cambiar nombre del proyecto"
                      className="rounded-[3px] p-1 text-slate-500 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-[#1E2736] hover:text-slate-900 dark:hover:text-white shrink-0"
                    >
                      <Pencil className="h-3 w-3" />
                    </button>
                  </div>
                )}
              </div>
            </div>

            <nav className="flex-1 min-h-0 overflow-y-auto px-2.5 py-1.5 space-y-3">
              {navGroups.map((group) => (
                <div key={group.groupLabel} className="space-y-0.5">
                  <div className="px-2 pb-0.5 text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                    {group.groupLabel}
                  </div>
                  {group.items.map((item) => {
                    const Icon = item.icon;
                    const active = activeScreen === item.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => setActiveScreen(item.id)}
                        className={`flex w-full items-center gap-2 rounded-[3px] px-2 py-1.5 text-left text-[11px] transition-colors ${
                          active
                            ? 'bg-[#2F6FED] font-semibold text-white'
                            : 'text-slate-700 dark:text-slate-300 hover:bg-slate-200/80 dark:hover:bg-[#171F2C] hover:text-slate-950 dark:hover:text-white'
                        }`}
                      >
                        <Icon className="h-3.5 w-3.5 shrink-0" />
                        <span className="truncate">{item.label}</span>
                      </button>
                    );
                  })}
                </div>
              ))}
            </nav>

            {workspace && (
              <div className="shrink-0 p-2.5 pt-1">
                <div className="rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-white dark:bg-[#131924] p-2 text-[10px] space-y-1 font-mono text-slate-600 dark:text-slate-400 tabular-nums">
                  <div className="flex justify-between">
                    <span>MEDIOS</span>
                    <span className="font-semibold text-slate-900 dark:text-slate-200">{workspace.sources.length}</span>
                  </div>
                  <div className="flex justify-between">
                    <span>PROGRAMAS</span>
                    <span className="font-semibold text-slate-900 dark:text-slate-200">{workspace.programs.length}</span>
                  </div>
                  <div className="flex justify-between">
                    <span>COLA LINEAL</span>
                    <span className="font-semibold text-slate-900 dark:text-slate-200">{workspace.schedule.itemCount} ítems</span>
                  </div>
                  <div className="flex justify-between">
                    <span>FRONTERAS</span>
                    <span
                      className={
                        workspace.gridIssues.some((i) => i.severity === 'error')
                          ? 'font-semibold text-red-600 dark:text-red-400'
                          : 'font-semibold text-emerald-700 dark:text-emerald-400'
                      }
                    >
                      {workspace.gridIssues.some((i) => i.severity === 'error') ? 'REVISAR' : ':00/:05 OK'}
                    </span>
                  </div>
                  <div className="flex justify-between border-t border-slate-200 dark:border-[#232D3E] pt-1 mt-1">
                    <span>PERFIL</span>
                    <span
                      className={
                        workspace.profileAudit.length > 0
                          ? 'text-amber-600 dark:text-amber-400 font-semibold'
                          : 'text-emerald-700 dark:text-emerald-400 font-semibold'
                      }
                      title={
                        workspace.profileAudit.length > 0
                          ? `${workspace.profileAudit.length} activo(s) fuera de perfil`
                          : 'Todos los activos coinciden con el perfil'
                      }
                    >
                      {workspace.metadataConfig.targetResolution === '1920x1080' ? '1080p' : '720p'}·
                      {workspace.metadataConfig.targetFps ?? 30} {workspace.metadataConfig.targetFrameRateMode ?? 'CFR'}·
                      {workspace.metadataConfig.hlsSegmentDurationSec}s
                      {workspace.profileAudit.length > 0 ? ` (${workspace.profileAudit.length}!)` : ''}
                    </span>
                  </div>
                  <div className="flex justify-between border-t border-slate-200 dark:border-[#232D3E] pt-1 mt-1">
                    <span>CPU</span>
                    <span
                      className={severityClass(sysStats?.cpuLoadPct)}
                      title={
                        sysStats
                          ? `Carga media (1 min): ${sysStats.loadAvg1} · ${sysStats.cpuCores} núcleos`
                          : 'Midiendo…'
                      }
                    >
                      {sysStats ? `${sysStats.cpuLoadPct}% · ${sysStats.cpuCores} núcleos` : '—'}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span>RAM</span>
                    <span
                      className={severityClass(sysStats?.ramUsedPct)}
                      title={
                        sysStats
                          ? `${sysStats.ramUsedMb} MB de ${sysStats.ramTotalMb} MB en uso`
                          : 'Midiendo…'
                      }
                    >
                      {sysStats
                        ? `${sysStats.ramUsedPct}% · ${(sysStats.ramUsedMb / 1024).toFixed(1)}/${(
                            sysStats.ramTotalMb / 1024
                          ).toFixed(0)} GB`
                        : '—'}
                    </span>
                  </div>
                </div>
              </div>
            )}
          </aside>
        )}

        <main className="flex-1 min-w-0 min-h-0 flex flex-col overflow-y-auto lg:overflow-hidden p-2 gap-2">
          {errorMsg && (
            <div className="shrink-0 flex items-center gap-2 rounded-[3px] border border-red-300 dark:border-red-500/50 bg-red-50 dark:bg-red-950/60 px-3 py-1.5 text-xs text-red-800 dark:text-red-200">
              <AlertTriangle className="h-4 w-4 text-red-600 dark:text-red-400 shrink-0" />
              <span>{errorMsg}</span>
            </div>
          )}

          {toastMsg && (
            <div className="shrink-0 flex items-center gap-2 rounded-[3px] border border-emerald-300 dark:border-emerald-500/50 bg-emerald-50 dark:bg-emerald-950/60 px-3 py-1.5 text-xs text-emerald-900 dark:text-emerald-200">
              <Check className="h-4 w-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
              <span>{toastMsg}</span>
            </div>
          )}

          {loading || !workspace ? (
            <div className="flex-1 min-h-0 flex flex-col gap-2">
              <div className="h-10 w-full animate-pulse rounded-[3px] bg-slate-300 dark:bg-[#161D29]" />
              <div className="flex-1 w-full animate-pulse rounded-[3px] bg-slate-300 dark:bg-[#161D29]" />
            </div>
          ) : (
            <div className="flex-1 min-h-0 flex flex-col">
              {isStudio && (
                <StudioSection
                  state={workspace}
                  onSaveProgram={handleSaveProgram}
                  onSaveCues={handleSaveCues}
                  onCompile={handleCompile}
                  busy={busy}
                />
              )}

              {isCatalog && (
                <CatalogSection
                  state={workspace}
                  subTab={activeScreen as 'ingest' | 'library' | 'marker'}
                  onChangeSubTab={(tab) => setActiveScreen(tab)}
                  onGoNextStep={() => setActiveScreen('pods')}
                  onIngest={handleIngest}
                  onIngestHlsPackage={handleIngestHlsPackage}
                  onRelinkAssetMedia={handleRelinkAssetMedia}
                  onDeleteAsset={handleDeleteAsset}
                  onArchiveAsset={handleArchiveAsset}
                  onRestoreAsset={handleRestoreAsset}
                  onPurgeAsset={handlePurgeAsset}
                  onGetAssetReferences={handleGetAssetReferences}
                  onForgetAsset={handleForgetAsset}
                  onScanVodLibrary={handleScanVodLibrary}
                  onImportVodLibrary={handleImportVodLibrary}
                  onIngestRemoteMedia={handleIngestRemoteMedia}
                  onScanRemoteFolder={handleScanRemoteFolder}
                  onPresegmentMedia={handlePresegmentMedia}
                  onRenameAsset={handleRenameAsset}
                  onNormalizeProfile={handleNormalizeProfile}
                  onSaveCues={handleSaveCues}
                  busy={busy}
                />
              )}

              {isPrograms && (
                <ProgramsAndAdsSection
                  state={workspace}
                  subTab={activeScreen as 'pods' | 'programs' | 'campaigns'}
                  onChangeSubTab={(tab) => setActiveScreen(tab)}
                  onGoNextStep={() => setActiveScreen('grid')}
                  onSaveProgram={handleSaveProgram}
                  onDeleteProgram={handleDeleteProgram}
                  onSaveCues={handleSaveCues}
                  onCompile={handleCompile}
                  onSaveAvail={handleSaveAvail}
                  onSaveAdConnector={handleSaveAdConnector}
                  onTestAdDecision={handleTestAdDecision}
                  onDownloadAdBundle={handleDownloadAdBundle}
                  onServeAdTest={handleServeAdTest}
                  busy={busy}
                />
              )}

              {isCalendar && (
                <CalendarSection
                  state={workspace}
                  onSaveCalendar={handleSaveCalendar}
                  onImportCalendar={handleImportCalendar}
                  busy={busy}
                />
              )}

              {isAir && (
                <GridAndAirSection
                  state={workspace}
                  subTab={activeScreen as 'grid' | 'monitor' | 'contingency'}
                  onChangeSubTab={(tab) => setActiveScreen(tab)}
                  onSaveGrid={handleSaveGrid}
                  onCompile={handleCompile}
                  onSaveContingency={handleSaveContingency}
                  onSaveSettings={handleSaveSettings}
                  busy={busy}
                />
              )}

              {isSystem && (
                <SystemAndBackupsSection
                  state={workspace}
                  subTab={activeScreen as 'engine' | 'backups' | 'inspector'}
                  onChangeSubTab={(tab) => setActiveScreen(tab)}
                  onSaveSettings={handleSaveSettings}
                  onRenameProject={handleRenameProject}
                  onSaveAdConnector={handleSaveAdConnector}
                  onNormalizeProfile={handleNormalizeProfile}
                  onCreateCheckpoint={handleCreateCheckpoint}
                  onRestoreBackup={handleRestoreBackup}
                  onReadRawFile={(p) => playoutApi.readRawFile(p)}
                  busy={busy}
                />
              )}

              {activeScreen === 'slates' && <SlateEditorSection onNotify={notify} />}
            </div>
          )}
        </main>
      </div>
    </div>
  );
}
