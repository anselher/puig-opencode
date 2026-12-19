export type MediaKind =
  | 'program'
  | 'long_vod'
  | 'ad'
  | 'promo'
  | 'bumper'
  | 'slate';

export type ContentRating = 'ATP' | '+13' | '+16' | '+18' | 'TV-Y' | 'TV-G' | 'TV-PG' | 'TV-14' | 'TV-MA';

export type ThumbnailTheme =
  | 'studio_talk'
  | 'news_desk'
  | 'nature_4k'
  | 'music_live'
  | 'station_id'
  | 'ad_cafe'
  | 'ad_ebike'
  | 'ad_audio'
  | 'promo_cam'
  | 'slate';

export type FrameRateMode = 'CFR' | 'VFR';

export interface MediaAsset {
  id: string;
  slug: string;
  title: string;
  kind: MediaKind;
  category: string;
  tags: string[];
  rating: ContentRating;
  durationSec: number;
  fileName: string;
  filePath: string;
  mediaUrl?: string;
  videoCodec: string;
  audioCodec: string;
  resolution: string;
  fps: number;
  frameRateMode?: FrameRateMode;
  segmentDurationSec?: number;
  bitrateMbps?: number;
  thumbnailTheme?: ThumbnailTheme;
  ingestStatus?: 'READY' | 'NEW' | 'NEEDS_TAGS';
  hlsStatus?: 'none' | 'queued' | 'processing' | 'ready' | 'error';
  hlsProgressPct?: number;
  hlsPlaylistUrl?: string;
  hlsSegmentsCount?: number;
  hlsPresegmentedBy?: 'auto' | 'imported';
  hlsError?: string;
  masterBackupPath?: string;
  externalMediaUrl?: string;
  storageOrigin?: 'local' | 'remote_hls' | 'remote_file' | 'seed';
  mediaMissing?: boolean;
  status?: 'active' | 'archived' | 'purged';
  archivedAt?: string;
  archiveNote?: string;
  purgedAt?: string;
  ingestedAt: string;
  updatedAt: string;
}

export interface AssetReferenceGroupItem {
  id: string;
  title: string;
  detail?: string;
}

export interface AssetReferences {
  assetId: string;
  programs: AssetReferenceGroupItem[];
  gridSlots: AssetReferenceGroupItem[];
  avails: AssetReferenceGroupItem[];
  creatives: AssetReferenceGroupItem[];
  loop: boolean;
  autoFiller: boolean;
  activeSlate: boolean;
  scheduleOccurrences: number;
  asRunOccurrences: number;
}

export interface RemoteScanItem {
  title: string;
  folderName: string;
  manifestUrl: string;
  mediaType: 'hls' | 'file';
  durationSec?: number;
  segmentsCount?: number;
  segmentDurationSec?: number;
  alreadyInCatalog?: boolean;
}

export interface ServerLocalMediaItem {
  key: string;
  kind: 'file' | 'hls_folder';
  label: string;
  fileName: string;
  locationLabel: string;
  mediaUrl: string;
  hlsSlug?: string;
  sizeBytes: number;
  segmentsCount?: number;
  durationSec?: number;
  updatedAt: string;
  inUseByTitles: string[];
}

export interface VodLibraryItem {
  slug: string;
  title: string;
  manifestUrl: string;
  durationSec: number;
  segmentsCount: number;
  segmentDurationSec: number;
  metaCategory?: string;
  resolution?: string;
  fps?: number;
  alreadyInCatalog: boolean;
  inCatalogAs?: string;
  catalogStatus?: 'active' | 'archived' | 'purged';
}

export interface VodLibraryScanResult {
  root: string;
  baseUrl: string;
  items: VodLibraryItem[];
}

export interface VirtualSegment {
  id: string;
  label: string;
  inSec: number;
  outSec: number;
  kind: 'episode_part' | 'highlight' | 'cold_open' | 'epilogue';
  locked?: boolean;
  notes?: string;
}

export interface CueNode {
  id: string;
  atSec: number;
  type: 'ad_break' | 'slate_filler';
  podId?: string;
  durationSec: number;
  scte35EventId?: string;
  note?: string;
  /** Default state for future occurrences. undefined/true = active. */
  enabledByDefault?: boolean;
  /**
   * Fundido a negro (dip to black) alrededor de esta interrupción, en ms de
   * rampa: el clip anterior llega a negro antes del corte y el clip siguiente
   * recupera imagen desde negro después. La tanda/slate en sí no se funde.
   * 0/undefined = corte duro. Se emite una sola vez por grupo contiguo: dos
   * bloques pegados comparten una entrada y una salida, nunca un dip en medio.
   */
  fadeMs?: number;
  /**
   * Ancla el nodo a la frontera `boundaries[boundaryIndex]` de la partición del
   * clip. Cuando existe, `atSec` se deriva de la frontera: mover la frontera
   * mueve el nodo y el corte no se desincroniza. El índice 0 y el último (los
   * extremos del clip) no se usan como ancla.
   */
  boundaryIndex?: number;
}

export interface HiddenRange {
  id: string;
  label?: string;
  startSec: number;
  endSec: number;
}

export interface VodCueEntry {
  assetId: string;
  segments: VirtualSegment[];
  nodes: CueNode[];
  hiddenRanges?: HiddenRange[];
  /**
   * Fronteras de la partición del clip (N+1 valores). Cuando existe, es la
   * fuente de verdad de la capitulación y `segments` debe ser su derivación.
   */
  boundaries?: number[];
  /**
   * Fronteras aceptadas fuera de la rejilla de segmentos. Se hornean una vez
   * (re-encode del borde) y luego salen de caché; no se vuelven a pedir.
   */
  baked?: number[];
  updatedAt: string;
}

export type VodCueMap = Record<string, VodCueEntry>;

export interface ProgramSlotItem {
  id: string;
  itemType: 'asset' | 'virtual_segment' | 'ad_pod' | 'bumper' | 'slate';
  assetId?: string;
  segmentId?: string;
  podId?: string;
  title: string;
  durationSec: number;
  inSec?: number;
  outSec?: number;
  autoGenerated?: boolean;
  scteEmitCueOut?: boolean;
  scteEmitCueIn?: boolean;
  scteEventId?: string;
  /** Set when this explicit pod/slate block was created from a cue node on a segment boundary. */
  sourceNodeId?: string;
  /** Clip del que sale `sourceNodeId`; permite resolver la tanda actual del nodo. */
  sourceAssetId?: string;
  /**
   * Recorte no destructivo del programa sobre el resultado visible del clip o
   * segmento: segundos ocultos al principio y al final de la instancia. El
   * material sigue en el clip; ampliar el borde lo vuelve a mostrar.
   */
  instanceTrimStartSec?: number;
  instanceTrimEndSec?: number;
  /**
   * Fundido a negro (dip to black) antes y después de este bloque de
   * interrupción, en ms de rampa. El efecto se aplica a los clips/segmentos
   * vecinos (el anterior sale a negro, el siguiente entra desde negro), no al
   * contenido de la tanda o slate. Si dos bloques de interrupción quedan
   * pegados forman un solo grupo: una entrada y una salida, sin dip entre ellos.
   */
  fadeMs?: number;
  /** Per-appearance node on/off overrides. key = CueNode.id; false = disabled for this program occurrence. */
  nodeStates?: Record<string, boolean>;
  /** Per-appearance pod override for an internal clip node. key = CueNode.id; value = podId. */
  nodePodOverrides?: Record<string, string>;
  /** Per-appearance duration override (seconds) for a clip node tanda. key = CueNode.id. */
  nodeDurationOverrides?: Record<string, number>;
  /** Per-appearance fade-to-black override (ms; 0 = hard cut) for a clip node. key = CueNode.id. */
  nodeFadeOverrides?: Record<string, number>;
  /**
   * Explicit choice of tanda for an `ad_pod` block (including boundary blocks
   * linked to a cue node). Wins over the node's pod when present.
   */
  podOverrideId?: string;
  /** Duration override (seconds) for an explicit `ad_pod` block; capped to the pod's content. */
  instanceDurationSec?: number;
  /** Hidden for this program without deleting the block; it can be restored later. */
  hidden?: boolean;
}

export interface ProgramContainer {
  id: string;
  title: string;
  category: string;
  rating: ContentRating;
  targetMinutes: number;
  targetSec: number;
  items: ProgramSlotItem[];
  contentDurationSec: number;
  fillerDurationSec: number;
  overflowSec: number;
  resolutionMode: 'exact' | 'auto_slate_padded' | 'trimmed' | 'overflow_warning';
  /**
   * Continuity asset chosen to cover the free space at the end of the
   * container. Undefined = the system auto filler (metadataConfig).
   */
  fillerAssetId?: string;
  updatedAt: string;
}

// === Legacy commercial ad types (kept for /api/migration/ad-bundle & flat-file compatibility) ===
export interface AdCampaign {
  id: string;
  name: string;
  advertiser: string;
  priority: number;
  active: boolean;
  targetImpressions: number;
  deliveredImpressions: number;
  startDate: string;
  endDate: string;
}

export interface AdCreative {
  id: string;
  campaignId: string;
  assetId: string;
  title: string;
  durationSec: number;
  weight: number;
  scteUpid: string;
  active: boolean;
}

export interface AdPodItem {
  id: string;
  role: 'commercial' | 'promo' | 'bumper' | 'slate';
  creativeId?: string;
  assetId: string;
  title: string;
  durationSec: number;
  /** Punto de entrada dentro del medio (recorte por la izquierda). */
  inSec?: number;
  autoFiller?: boolean;
}

export interface AdPodScte35 {
  enabled: boolean;
  spliceEventId: number;
  upid: string;
  segmentationTypeId: string;
  preRollSec: number;
  autoReturn: boolean;
}

export interface AdPod {
  id: string;
  name: string;
  targetDurationSec: number;
  items: AdPodItem[];
  actualContentSec: number;
  slatePaddingSec: number;
  overflowSec: number;
  fallbackAssetId: string;
  exactLock?: boolean;
  autoPadSlate?: boolean;
  scte35: AdPodScte35;
  /** Endpoint de decisión propio de esta ventana (módulo externo). */
  decisionUrl?: string;
  updatedAt: string;
}

export type AdCursorsMap = Record<
  string,
  {
    lastCreativeIndex: number;
    totalServes: number;
    updatedAt: string;
  }
>;

// === Decoupled Playout Ad Avail & External Ad Connector Types ===
export interface AdAvailSlotItem {
  id: string;
  role: 'promo' | 'bumper' | 'slate' | 'commercial';
  assetId: string;
  creativeId?: string;
  title: string;
  durationSec: number;
  /** Punto de entrada dentro del medio (recorte por la izquierda). */
  inSec?: number;
  autoFiller?: boolean;
}

export interface AdAvailTemplate {
  id: string;
  name: string;
  targetDurationSec: number;
  items: AdAvailSlotItem[];
  actualContentSec: number;
  slatePaddingSec: number;
  overflowSec: number;
  fallbackAssetId: string;
  exactLock?: boolean;
  autoPadSlate?: boolean;
  scte35: AdPodScte35;
  /** Endpoint de decisión propio de esta ventana. Si falta, usa el del conector. */
  decisionUrl?: string;
  updatedAt: string;
}

export type ExternalAdConnectorMode = 'ssai_passthrough' | 'external_api';

export interface ExternalAdConnectorConfig {
  enabled: boolean;
  mode: ExternalAdConnectorMode;
  endpointUrl: string;
  apiKeyHeader?: string;
  timeoutMs: number;
  fallbackPolicy: 'local_slate' | 'internal_promo';
  ssaiProviderName: string;
  lastTestedAt?: string | null;
  lastTestStatus?: 'OK' | 'FALLBACK' | 'ERROR' | 'UNCONFIGURED';
  lastTestMessage?: string;
  updatedAt: string;
}

export interface ExternalAdSpotResponse {
  spotId: string;
  title: string;
  mediaUrl: string;
  durationSec: number;
  inSec?: number;
  creativeUpid?: string;
  campaignId?: string;
  decisionId?: string;
  role?: string;
  /** 'hosted' = media propia; 'vast' = tag externo (Google Ads, etc.). */
  kind?: 'hosted' | 'vast';
  vastTagUrl?: string;
}

export interface ExternalAdDecisionResult {
  ok: boolean;
  latencyMs: number;
  usedFallback: boolean;
  availId: string;
  requestedDurationSec: number;
  returnedDurationSec: number;
  message: string;
  spots: ExternalAdSpotResponse[];
  scte35Preview: string[];
}

export interface ScteTriggerRule {
  id: string;
  name: string;
  triggerType: 'CUE-OUT' | 'CUE-IN' | 'PROGRAM-START' | 'MIDROLL';
  segmentationTypeId: string;
  upidPrefix: string;
  preRollMs: number;
  availDurationSec: number;
  autoReturn: boolean;
  tagFormat: 'EXT-X-DATERANGE' | 'EXT-X-CUE-OUT' | 'BOTH';
  enabled: boolean;
}

export interface AsRunRecord {
  id: string;
  timestamp: string;
  eventType:
    | 'PROGRAM'
    | 'AD_POD'
    | 'AD_AVAIL'
    | 'SCTE35_CUE_OUT'
    | 'SCTE35_CUE_IN'
    | 'SLATE_FILL'
    | 'LOOP_SWITCH'
    | 'EXTERNAL_AD_SERVED'
    | 'EXTERNAL_AD_FALLBACK';
  title: string;
  assetId?: string;
  assetTitle?: string;
  assetSlug?: string;
  programId?: string;
  programTitle?: string;
  startClock?: string;
  podId?: string;
  scteEventId?: string;
  durationSec: number;
  status: 'AIRED' | 'FALLBACK' | 'TRIMMED';
}

export interface LastDeliveryState {
  lastUpdatedAt: string;
  lastPodId: string | null;
  lastCreativeId: string | null;
  lastScteEventId: string | null;
  asRunLog: AsRunRecord[];
}

/** Fila del historial de emisión (as-run) ya normalizada a la fecha/hora del canal. */
export interface AsRunHistoryEntry {
  id: string;
  /** Fecha ISO (YYYY-MM-DD) en la zona horaria del canal. */
  date: string;
  /** Hora de inicio en el canal (HH:MM:SS). */
  clock: string;
  secOfDay: number;
  timestamp: string;
  eventType: AsRunRecord['eventType'];
  title: string;
  programTitle: string;
  programId: string | null;
  assetId: string | null;
  assetTitle: string | null;
  durationSec: number;
  status: AsRunRecord['status'];
  podId: string | null;
  scteEventId: string | null;
}

export interface AsRunHistoryResult {
  from: string | null;
  to: string | null;
  total: number;
  truncated: boolean;
  entries: AsRunHistoryEntry[];
}

/** Resumen de la importación de la parrilla existente al calendario. */
export interface CalendarImportSummary {
  /** Fechas cuyos bloques se importaron como emisiones especiales. */
  dates: string[];
  /** Cantidad de bloques importados. */
  airings: number;
  /** Fechas con parrilla que se omitieron (ya gestionadas o con reglas). */
  skippedDates: string[];
  createdPrograms: number;
}

export interface CalendarImportResult {
  state: LabWorkspaceState;
  summary: CalendarImportSummary;
}

export interface GridSlot {
  id: string;
  startTime: string; // HH:MM
  endTime: string; // HH:MM
  startMin: number; // 0..1439
  endMin: number; // 1..1440
  durationMin: number;
  programId: string;
  programTitle: string;
  category: string;
  rating: ContentRating;
  notes?: string;
  /** Vínculo con la emisión del calendario que originó este bloque. */
  calendar?: GridSlotCalendarMeta;
}

/** Referencia de una emisión del calendario dentro de la parrilla diaria. */
export interface GridSlotCalendarMeta {
  /** Id del programa de calendario (no del ProgramContainer). */
  programId: string;
  episodeId: string | null;
  episodeLabel: string;
  ruleId: string | null;
  exceptionId: string | null;
  kind: 'rule' | 'special';
  /** true cuando la emisión se cubrió con relleno porque no había episodio. */
  filledWithoutEpisode?: boolean;
}

export interface GridValidationIssue {
  id: string;
  severity: 'error' | 'warning';
  code: 'BOUNDARY_NOT_5M' | 'GAP' | 'OVERLAP' | 'MISSING_PROGRAM' | 'DAY_INCOMPLETE';
  slotId?: string;
  atTime: string;
  message: string;
}

export interface PlayoutQueueItem {
  index: number;
  id: string;
  gridSlotId: string;
  programId: string;
  programTitle: string;
  itemType: 'program_clip' | 'virtual_segment' | 'ad_creative' | 'promo' | 'bumper' | 'slate_filler';
  title: string;
  assetId: string;
  slug: string;
  filePath: string;
  externalMediaUrl?: string;
  inSec: number;
  outSec: number;
  durationSec: number;
  startClock: string; // HH:MM:SS
  endClock: string; // HH:MM:SS
  startSecOfDay: number;
  endSecOfDay: number;
  rating: ContentRating;
  scte35?: {
    signal: 'CUE-OUT' | 'CUE-IN' | 'NONE';
    eventId?: string;
    upid?: string;
    availSec?: number;
    /**
     * Pool/ventana al que pertenece la pausa. Es el `podId` del programa o el
     * `availId`; el player lo usa para pedir anuncios del pool correcto.
     */
    poolId?: string;
  };
  trimmed?: boolean;
  assetArchived?: boolean;
  /**
   * Bloque de interrupción que originó este ítem (nodo del clip o ítem del
   * programa). Solo lo llevan los bloques que cortan contenido; sirve para
   * agrupar interrupciones contiguas y calcular un único dip por grupo.
   */
  blockId?: string;
  /** Fundido a negro configurado para ese bloque, en ms totales. */
  fadeMs?: number;
}

export type AdPodRole = 'commercial' | 'promo' | 'bumper' | 'slate';

/**
 * Tipo de ítem de cola que produce un rol de tanda. Es la única traducción
 * entre ambos mundos: `commercial` es un spot pagado y `slate` es relleno de
 * continuidad sin contenido; el resto se emite con su propio tipo.
 */
export function podRoleToQueueType(role: AdPodRole): PlayoutQueueItem['itemType'] {
  if (role === 'commercial') return 'ad_creative';
  if (role === 'slate') return 'slate_filler';
  return role;
}

/**
 * Tipos que forman parte de una pausa publicitaria. El bloque es el tramo
 * CONTIGUO de estos tipos entre el CUE-OUT y el CUE-IN; cualquier otro tipo lo
 * cierra. Debe ser la misma lista en el compilador, en el motor HLS y en la
 * línea de tiempo: si una implementación no reconoce un ítem, la pausa se
 * corta justo ahí (pasó con `promo`: el player dejaba de emitir spots al
 * entrar el trailer y el resto del corte quedaba en slate).
 */
export const AD_BREAK_ITEM_TYPES: ReadonlyArray<PlayoutQueueItem['itemType']> = [
  'ad_creative',
  'promo',
  'bumper',
  'slate_filler',
];

export function isAdBreakItemType(
  itemType: PlayoutQueueItem['itemType'] | string | null | undefined
): boolean {
  return itemType ? AD_BREAK_ITEM_TYPES.includes(itemType as PlayoutQueueItem['itemType']) : false;
}

export interface CompiledSchedule {
  compiledAt: string;
  channelName: string;
  totalDurationSec: number;
  itemCount: number;
  validGrid: boolean;
  issues: GridValidationIssue[];
  queue: PlayoutQueueItem[];
  /** Dips a negro derivados de los bloques de interrupción. */
  transitions?: PlayoutTransition[];
  /** Grupos contiguos de interrupción detectados en la cola (diagnóstico). */
  interruptClusters?: InterruptCluster[];
}

/** Un grupo contiguo de bloques de interrupción: una entrada y una salida. */
export interface InterruptCluster {
  startSecOfDay: number;
  endSecOfDay: number;
  /** Duración del dip en ms, tomada del bloque que la configure más larga. */
  fadeMs: number;
  blockIds: string[];
}

/**
 * Rampa de fundido que el player aplica sobre el video. `atSecOfDay` es el
 * instante del corte: las rampas de salida y entrada se centran en él.
 */
export interface PlayoutTransition {
  atSecOfDay: number;
  fadeMs: number;
  dir: 'to_black' | 'from_black';
  blockIds: string[];
}

export interface LoopItem {
  id: string;
  assetId: string;
  title: string;
  durationSec: number;
  order: number;
}

export interface LoopConfig {
  active: boolean;
  activatedAt: string | null;
  reason: string;
  items: LoopItem[];
}

export interface SlateInfo {
  activeSlateId: string;
  title: string;
  message: string;
  subtitle: string;
  accentHex: string;
  audioMode: 'ambient_loop' | 'silence' | 'tone_1khz';
  updatedAt: string;
}

export interface LiveNowState {
  channel: string;
  mode: 'linear' | 'contingency_loop' | 'slate';
  hlsUrl: string;
  currentClock: string;
  currentItem: PlayoutQueueItem | null;
  nextItem: PlayoutQueueItem | null;
  elapsedSec: number;
  remainingSec: number;
  scte35Active: boolean;
  activeScteEventId: string | null;
  updatedAt: string;
}

/** Programa al aire tal como lo consume el player público. */
export interface OnAirProgram {
  id: string;
  title: string;
  category: string;
  rating: ContentRating;
  startClock: string;
  endClock: string;
  startSecOfDay: number;
  endSecOfDay: number;
  /** ISO de inicio/fin para que el player interpole sin depender del reloj del cliente. */
  startsAtIso: string;
  endsAtIso: string;
  elapsedSec: number;
  remainingSec: number;
}

/** Pausa vigente o la próxima, delimitada por CUE-OUT / CUE-IN. */
export interface OnAirBreak {
  active: boolean;
  startsInSec: number | null;
  durationSec: number | null;
  elapsedSec: number | null;
  remainingSec: number | null;
  startsAtIso: string | null;
  endsAtIso: string | null;
  eventId: string | null;
  poolId: string | null;
  upid: string | null;
}

/** Spot decidido para la pausa. En Fase 1 siempre vacío salvo caché externa. */
export interface OnAirAdSpot {
  spotId: string;
  title: string;
  mediaUrl: string;
  durationSec: number;
  /** Punto de entrada dentro del clip (recorte por la izquierda). */
  inSec?: number;
  creativeUpid?: string;
  campaignId?: string;
  decisionId?: string;
  role?: string;
  /** 'hosted' = media propia; 'vast' = tag externo que el player resuelve. */
  kind?: 'hosted' | 'vast';
  vastTagUrl?: string;
}

/**
 * Estado que sirve `GET /api/onair`. Se calcula desde el estado ya compilado,
 * sin escribir archivos ni construir manifiestos HLS.
 */
export interface OnAirState {
  channel: string;
  mode: 'linear' | 'break' | 'contingency_loop' | 'off_air';
  hlsUrl: string;
  nowIso: string;
  clock: string;
  program: OnAirProgram | null;
  nextProgram: { title: string; startClock: string; startSecOfDay: number } | null;
  break: OnAirBreak;
  ads: OnAirAdSpot[];
  /**
   * Cómo avanza la barra amarilla de la pausa en el player:
   * `per_clip` reinicia en cada anuncio (comportamiento histórico) y
   * `per_break` la extiende uniforme a toda la tanda.
   */
  adProgressMode?: 'per_clip' | 'per_break';
  /**
   * Rampas de fundido a negro cercanas al instante de la consulta. El player
   * las usa para dibujar el velo con su propio reloj de video, sin depender de
   * `break.active` ni del instante exacto del sondeo.
   */
  transitions?: OnAirTransition[];
  /**
   * Nodo de continuidad al aire (relleno de parrilla, sin tanda). Sirve para
   * que el player pueda sustituir el slate negro del feed por una tarjeta de
   * marca cuando el operador lo pide en los ajustes.
   */
  continuity?: OnAirContinuity | null;
  /** Cómo avanza la rotación de spots. `feed` = reloj del video (histórico). */
  adClockMode?: AdClockMode;
  /** Qué hacer cuando hls.js reporta un error fatal en un creativo. */
  adRecovery?: AdRecoveryMode;
  /** Segundos sin avance del video antes de recargar el spot. 0 = desactivado. */
  adStallWatchdogSec?: number;
  /** Muestra el panel de diagnóstico de la tanda (también con `?debug=ads`). */
  adDebug?: boolean;
  /** Elementos informativos visibles en el overlay de la tanda. */
  adOverlayShowBadge?: boolean;
  adOverlayShowDuration?: boolean;
  adOverlayShowTitle?: boolean;
  adOverlayShowProgress?: boolean;
  /** Índice del spot al aire (p. ej. 1/3). */
  adOverlayShowIndex?: boolean;
  /** Lista todos los ítems de la tanda, con el que está al aire resaltado. */
  adOverlayShowList?: boolean;
  /** Pastilla «PROGRAMACIÓN VARIADA» del player en modo loop (contingencia). */
  loopOverlayShowBadge?: boolean;
  /** Qué se muestra en un nodo de continuidad: feed, tarjeta de marca o cuenta atrás. */
  continuityMode?: ContinuityMode;
  /** Mosca del canal (overlay del player). No se dibuja en tandas ni contingencia. */
  channelBug?: OnAirChannelBug | null;
  updatedAt: string;
}

/** Posiciones posibles de la mosca: 4 esquinas + 4 bordes intermedios. */
export type ChannelBugPosition =
  | 'top-left'
  | 'top-center'
  | 'top-right'
  | 'middle-left'
  | 'middle-right'
  | 'bottom-left'
  | 'bottom-center'
  | 'bottom-right';

/** Mosca del canal tal como la consume el player. */
export interface OnAirChannelBug {
  enabled: boolean;
  /** URL relativa al API del player, con versión; null si no hay logo cargado. */
  imageUrl: string | null;
  position: ChannelBugPosition;
  sizePct: number;
  /** Opacidad de la mosca en % (10–100). */
  opacityPct: number;
}

export type AdClockMode = 'feed' | 'spot';
export type AdRecoveryMode = 'none' | 'retry' | 'skip';
export type ContinuityMode = 'feed' | 'brand' | 'countdown';

/** Nodo de continuidad (slate de relleno) que está al aire en este instante. */
export interface OnAirContinuity {
  active: boolean;
  title: string;
  startsAtIso: string;
  endsAtIso: string;
  remainingSec: number;
}

/** Fundido a negro visto por el player, con instantes absolutos. */
export interface OnAirTransition {
  /** Instante del corte (negro completo en `to_black`, inicio de la subida en `from_black`). */
  atIso: string;
  fadeMs: number;
  dir: 'to_black' | 'from_black';
  blockIds?: string[];
}

/** Entrada de la EPG en JSON (misma fuente que epg.xml). */
export interface EpgJsonEntry {
  programId: string;
  dateIso: string;
  title: string;
  category: string;
  rating: ContentRating;
  startClock: string;
  endClock: string;
  startSecOfDay: number;
  endSecOfDay: number;
  startsAtIso: string;
  endsAtIso: string;
}

export interface EpgJson {
  channelId: string;
  displayName: string;
  language: string;
  timezone: string;
  updatedAt: string;
  programs: EpgJsonEntry[];
}

export interface MetadataConfig {
  channelName: string;
  channelSlug: string;
  internalBaseName?: string;
  channelTimezone?: string;
  showServerClock?: boolean;
  /** Barra de progreso de la pausa en el player: por clip o toda la tanda. */
  adProgressMode?: 'per_clip' | 'per_break';
  /** Reloj que avanza la rotación de spots. `feed` = histórico. */
  adClockMode?: AdClockMode;
  /** Recuperación ante errores del creativo. `none` = histórico. */
  adRecovery?: AdRecoveryMode;
  /** Watchdog de video congelado, en segundos. `0` = desactivado. */
  adStallWatchdogSec?: number;
  /** Diagnóstico visible de la tanda en el player. */
  adDebug?: boolean;
  /** Mostrar/ocultar cada elemento del overlay de tanda en el player. */
  adOverlayShowBadge?: boolean;
  adOverlayShowDuration?: boolean;
  adOverlayShowTitle?: boolean;
  adOverlayShowProgress?: boolean;
  /** Muestra el índice del spot al aire (p. ej. 1/3). */
  adOverlayShowIndex?: boolean;
  /** Muestra la tanda ítem por ítem, con el spot al aire resaltado. */
  adOverlayShowList?: boolean;
  /** Muestra la pastilla «PROGRAMACIÓN VARIADA» del modo loop (contingencia). */
  loopOverlayShowBadge?: boolean;
  /** Qué mostrar en un nodo de continuidad sin tanda. */
  continuityMode?: ContinuityMode;
  /** Mosca / bug del canal dibujada sobre el player durante la programación. */
  channelBugEnabled?: boolean;
  /** Esquina o borde intermedio donde se ancla la mosca (8 posiciones). */
  channelBugPosition?: ChannelBugPosition;
  /** Ancho de la mosca como % del ancho del player (4–20). */
  channelBugSizePct?: number;
  /** Opacidad de la mosca en % (10–100). 100 = completamente opaca. */
  channelBugOpacityPct?: number;
  /** Marca de la última carga/borrado del logo (versión para la vista previa). */
  channelBugUpdatedAt?: string;
  /** Fundido a negro sugerido para tandas nuevas, en ms. `0` = sin fundido. */
  adBreakFadeDefaultMs?: number;
  enforceFiveMinBoundaries: boolean;
  preventOverlaps?: boolean;
  autoFillGapsWithSlate?: boolean;
  overflowPolicy: 'trim' | 'warn';
  defaultRating: ContentRating;
  autoFillerAssetId: string;
  hlsSegmentDurationSec: number;
  hlsWindowSegments: number;
  targetResolution?: string;
  targetFps?: number;
  targetFrameRateMode?: FrameRateMode;
  strictProfileValidation?: boolean;
  scte35Enabled: boolean;
  scte35DefaultPreRollSec: number;
  remoteMediaLibraryUrl?: string;
  updatedAt: string;
}

export interface ServerClockInfo {
  serverTimeZone: string;
  serverIso: string;
  serverClock: string;
  serverUtcOffset: string;
  channelTimeZone: string;
  channelClock: string;
  channelUtcOffset: string;
}

export interface ServerSystemStats {
  cpuLoadPct: number;
  cpuCores: number;
  loadAvg1: number;
  ramUsedPct: number;
  ramUsedMb: number;
  ramTotalMb: number;
  uptimeSec: number;
  /** Actividad real de ffmpeg; no confundir con reintentos de red del HLS. */
  encoder?: {
    active: number;
    queued: number;
    inFlight: number;
    at: number;
  };
}

export interface TechnicalProfileIssue {
  assetId: string;
  title: string;
  kind: MediaKind;
  actualResolution: string;
  actualFps: number;
  actualFrameRateMode?: FrameRateMode;
  actualSegmentSec?: number;
  reasons: string[];
  usedInPrograms: boolean;
  usedInPods: boolean;
  usedInLoop: boolean;
}

export interface EpgConfig {
  channelId: string;
  displayName: string;
  language: string;
  timezone: string;
  lookaheadHours: number;
  includeRatings: boolean;
  epgOutputUrl: string;
  updatedAt: string;
}

export type VodMetaOverridesMap = Record<
  string,
  {
    overrideTitle?: string;
    overrideRating?: ContentRating;
    customTags?: string[];
    notes?: string;
  }
>;

export interface BackupEntry {
  id: string;
  fileName: string;
  kind: 'grid-backup' | 'ad-meta-backup' | 'checkpoint';
  label: string;
  createdAt: string;
  sizeBytes: number;
  verified?: boolean;
}

export interface LabWorkspaceState {
  sources: MediaAsset[];
  vodDurations: Record<string, number>;
  cues: VodCueMap;
  programs: ProgramContainer[];
  grid: GridSlot[];
  activeGridDate: string;
  scheduledDates: string[];
  gridsByDate: Record<string, GridSlot[]>;
  /** Calendario de programación (programas con episodios, reglas y excepciones). */
  calendar: CalendarStore;
  /** Catálogo único de categorías (calendario + videoteca + programas). */
  categories: string[];
  gridIssues: GridValidationIssue[];
  schedule: CompiledSchedule;
  loop: LoopConfig;
  liveNow: LiveNowState;
  slateInfo: SlateInfo;
  metadataConfig: MetadataConfig;
  epgConfig: EpgConfig;
  vodMetaOverrides: VodMetaOverridesMap;
  avails: AdAvailTemplate[];
  scteTriggers: ScteTriggerRule[];
  adConnector: ExternalAdConnectorConfig;
  asRunLog: AsRunRecord[];
  serverInfo: ServerClockInfo;
  ad: {
    campaigns: AdCampaign[];
    creatives: AdCreative[];
    pods: AdPod[];
    triggers: ScteTriggerRule[];
    cursors: AdCursorsMap;
    lastDelivery: LastDeliveryState;
  };
  backups: BackupEntry[];
  hlsManifestPreview: string;
  profileAudit: TechnicalProfileIssue[];
}

// === Editor de Slates (material de planta: vod/planta/cont) ===
export interface PlantaSlateElement {
  id: string;
  kind: 'text' | 'countdown';
  /** Texto fijo, o prefijo de la cuenta atrás (p. ej. "vuelve en "). */
  text: string;
  /** Sufijo de la cuenta atrás (p. ej. "s"). */
  suffix?: string;
  font: string;
  sizePx: number;
  color: string;
  /** Punto de anclaje horizontal del elemento, en % del lienzo. */
  xPct: number;
  /** Punto de anclaje vertical del elemento, en % del lienzo. */
  yPct: number;
  /** Alineación del texto respecto al punto de anclaje. */
  align?: 'left' | 'center' | 'right';
  /** Cronómetro: cifra desde la que cuenta hacia 0 (por defecto, la duración). */
  fromSec?: number;
}

export type PlantaSlateBackground =
  | { kind: 'color'; color: string }
  | { kind: 'template'; templateId: string }
  | { kind: 'image'; fileName: string }
  | { kind: 'video'; fileName: string };

export interface PlantaSlateDraft {
  name: string;
  durationSec: number;
  background: PlantaSlateBackground;
  elements: PlantaSlateElement[];
  /** Calidad del render (se hace una sola vez; más lento = mejor compresión). */
  renderPreset?: 'rapido' | 'equilibrado' | 'calidad' | 'maxima';
}

export interface PlantaSlateSummary {
  slug: string;
  name: string;
  durationSec: number;
  segmentCount: number;
  playlistUrl: string;
  updatedAt: string;
}

/** Un clip tal como está posicionado en la tanda (editor o módulo). */
export interface AdPoolSyncItem {
  id: string;
  title: string;
  durationSec: number;
  /** Punto de entrada del clip (recorte por la izquierda) en segundos. */
  inSec?: number;
}

/** Comparación del orden del editor con el pool del módulo de publicidad. */
export interface AdPoolSyncEntry {
  id: string;
  name: string;
  /** El pool existe en el módulo. */
  found: boolean;
  mode: 'ordered' | 'rotation' | null;
  /** Mismo orden, mismo número de clips y sin huecos en ambos lados. */
  synced: boolean;
  expected: AdPoolSyncItem[];
  module: AdPoolSyncItem[];
  /** Clips del editor que el módulo aún no tiene (falta importar el bundle). */
  missingInModule: string[];
  /** Clips que el módulo conserva y ya no están en el editor. */
  extraInModule: string[];
  syncedAt: string | null;
}

export interface AdPoolSyncStatus {
  reachable: boolean;
  reason?: string;
  at: string;
  pools: AdPoolSyncEntry[];
}

// === CALENDARIO DE PROGRAMACIÓN (parrilla mensual/semanal) ===

/**
 * De dónde sale el contenido de un episodio del calendario:
 * - `program`: un ProgramContainer ya armado en «Programa y SCTE-35».
 * - `asset`: un clip completo de la videoteca (con recorte opcional).
 * - `segment`: un segmento virtual (partición/capítulo) de un clip.
 * Al emitirse, assets y segmentos se materializan como ProgramContainer
 * propios del episodio; los `program` se reutilizan tal cual.
 */
export type CalendarEpisodeSource =
  | { kind: 'program'; programId: string }
  | { kind: 'asset'; assetId: string; inSec?: number; outSec?: number }
  | { kind: 'segment'; assetId: string; segmentId: string };

export interface CalendarEpisode {
  id: string;
  /** Temporada opcional (p. ej. "T1"). Agrupa y numera en el editor. */
  season?: string;
  /** Código visible del episodio (p. ej. "E01", "Cap. 3"). */
  number: string;
  title: string;
  synopsis?: string;
  source: CalendarEpisodeSource;
}

export interface CalendarProgram {
  id: string;
  title: string;
  category: string;
  color: string;
  description: string;
  episodes: CalendarEpisode[];
  updatedAt?: string;
}

/** Regla semanal recurrente (equivalente a «horario»). */
export interface CalendarRule {
  id: string;
  programId: string;
  /** Días de la semana 0=Dom … 6=Sáb. */
  days: number[];
  startMin: number;
  durationMin: number;
  /** Vigencia opcional en ISO (YYYY-MM-DD). */
  from: string | null;
  to: string | null;
  note: string;
}

interface CalendarExceptionBase {
  id: string;
  date: string;
  note: string;
}
export interface CalendarExceptionSkip extends CalendarExceptionBase {
  type: 'skip';
  ruleId: string;
}
export interface CalendarExceptionEpisode extends CalendarExceptionBase {
  type: 'episode';
  ruleId: string;
  episodeId: string;
}
export interface CalendarExceptionSpecial extends CalendarExceptionBase {
  type: 'special';
  programId: string;
  episodeId: string | null;
  startMin: number;
  durationMin: number;
}
export type CalendarException =
  | CalendarExceptionSkip
  | CalendarExceptionEpisode
  | CalendarExceptionSpecial;

export interface CalendarStore {
  version: 1;
  /**
   * Fecha ISO desde la que se cuentan los turnos de la secuencia de episodios.
   * Cambiarla reasigna qué episodio toca en cada emisión futura.
   */
  sequenceStart: string | null;
  programs: CalendarProgram[];
  rules: CalendarRule[];
  exceptions: CalendarException[];
  /** Fechas cuya parrilla diaria fue escrita por el calendario (limpieza segura). */
  managedDates?: string[];
  /** Última fecha (ISO) hasta la que hay parrilla materializada. */
  materializedThrough?: string | null;
  updatedAt: string;
}
