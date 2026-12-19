import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  ArrowLeftToLine,
  ArrowRightToLine,
  Bookmark,
  Brackets,
  Check,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  Cloud,
  Edit3,
  EyeOff,
  Focus,
  FolderPlus,
  Globe,
  GripVertical,
  Link2,
  Lock,
  Magnet,
  MoveHorizontal,
  Pause,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Scissors,
  Search,
  SkipBack,
  SkipForward,
  Trash2,
  Tv,
  Upload,
  X,
} from 'lucide-react';
import Hls from 'hls.js';
import type {
  AssetReferences,
  ContentRating,
  CueNode,
  FrameRateMode,
  HiddenRange,
  LabWorkspaceState,
  MediaAsset,
  MediaKind,
  RemoteScanItem,
  ServerLocalMediaItem,
  VirtualSegment,
  VodLibraryItem,
  VodLibraryScanResult,
} from '../types/playout';
import { playoutApi } from '../api/playoutClient';
import {
  computeEditedClipStats,
  formatDuration,
  formatSecCompact,
  formatTimecode,
  formatTimecodeMs,
  mediaKindLabel,
  mergeHiddenRanges,
  roundSec,
} from '../utils/formatters';
import { findSegmentOverlaps, insertSegmentWithoutOverlap } from '../utils/segments';
import { BroadcastThumbnail } from './BroadcastThumbnail';
import {
  alignBoundariesToGrid,
  boundariesFromSegments,
  isOnGrid,
  moveBoundary,
  normalizeBoundaries,
  normalizeGrid,
  resizePartition,
  roundMs,
  segmentsFromBoundaries,
  snapToGrid,
  syncAnchoredNodes,
} from '../utils/partition';
import { FADE_OPTIONS_MS, normalizeFadeMs } from '../utils/transitions';
import { isAdBreakNode, normalizeCueNode } from '../utils/cueNodes';
import { mergeCategoryCatalog } from '../utils/categories';
import { CategorySelect } from './CategorySelect';

function isM3u8Src(url?: string | null): boolean {
  if (!url) return false;
  return url.split(/[?#]/)[0].trim().toLowerCase().endsWith('.m3u8');
}

/**
 * Fuente reproducible en el navegador para un asset. El motor de PUIG lee la
 * videoteca desde disco, pero el navegador no puede pedir el HLS de :9000
 * desde otro origen: se prefiere el proxy /api/vod-hls/<slug>/<archivo>, que
 * sirve el mismo material aunque el servidor :9000 esté apagado.
 */
function assetSrc(
  asset?: {
    mediaUrl?: string;
    hlsPlaylistUrl?: string;
    externalMediaUrl?: string;
    filePath?: string;
    slug?: string;
  } | null
): string {
  if (!asset) return '';
  const raw = asset.mediaUrl || asset.externalMediaUrl || asset.filePath || asset.hlsPlaylistUrl || '';
  if (raw && !raw.startsWith('/')) {
    try {
      const u = new URL(raw, window.location.href);
      // La carpeta real sale de la URL: un asset revinculado puede tener un
      // slug amigable distinto del nombre físico de la carpeta.
      if (u.port === '9000') {
        const parts = u.pathname.split('/').filter(Boolean);
        if (parts[0]) return `/api/vod-hls/${encodeURIComponent(parts[0])}/index.m3u8`;
      }
      return raw;
    } catch {
      return raw;
    }
  }
  const local = asset.hlsPlaylistUrl;
  if (local && local.startsWith('/')) return local;
  return raw;
}

const HlsSmartVideo: React.FC<{ src: string; className?: string }> = ({ src, className }) => {  const ref = useRef<HTMLVideoElement | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);

  useEffect(() => {
    setLoadErr(null);
    const vid = ref.current;
    if (!vid || !src) return;
    if (!isM3u8Src(src)) {
      vid.src = src;
      return;
    }
    if (Hls.isSupported()) {
      const hls = new Hls({ maxBufferLength: 20 });
      hls.loadSource(src);
      hls.attachMedia(vid);
      hls.on(Hls.Events.ERROR, (_evt, data) => {
        if (data.fatal) {
          setLoadErr('No se pudo cargar la lista HLS (.m3u8). Verifica la URL o permisos CORS del servidor.');
        }
      });
      return () => hls.destroy();
    }
    if (vid.canPlayType('application/vnd.apple.mpegurl')) {
      vid.src = src;
    }
  }, [src]);

  return (
    <div className="relative h-full w-full">
      <video
        ref={ref}
        controls
        playsInline
        preload="metadata"
        onError={() => setLoadErr('No se pudo reproducir el video en el navegador.')}
        className={className}
      />
      {loadErr && (
        <div className="pointer-events-none absolute inset-x-2 bottom-10 rounded bg-red-950/90 px-2.5 py-1 text-[10px] font-medium text-red-100 border border-red-500/60">
          {loadErr}
        </div>
      )}
    </div>
  );
};

// Vista previa silenciosa del slate de planta configurado, para el recuadro de
// corte publicitario del marcador (modo "Clip").
const BreakSlatePreview: React.FC<{ src: string }> = ({ src }) => {
  const ref = useRef<HTMLVideoElement | null>(null);
  useEffect(() => {
    const vid = ref.current;
    if (!vid || !src) return undefined;
    if (Hls.isSupported()) {
      const hls = new Hls({ maxBufferLength: 20 });
      hls.loadSource(src);
      hls.attachMedia(vid);
      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        vid.play().catch(() => {});
      });
      return () => hls.destroy();
    }
    if (vid.canPlayType('application/vnd.apple.mpegurl')) vid.src = src;
    return undefined;
  }, [src]);
  return (
    <video
      ref={ref}
      muted
      loop
      playsInline
      className="pointer-events-none absolute inset-0 h-full w-full object-cover opacity-60"
    />
  );
};

interface CatalogSectionProps {
  state: LabWorkspaceState;
  subTab: 'ingest' | 'library' | 'marker';
  onChangeSubTab: (tab: 'ingest' | 'library' | 'marker') => void;
  onGoNextStep: () => void;
  onIngest: (formData: FormData) => Promise<void>;
  onIngestHlsPackage: (
    payload: Parameters<typeof playoutApi.ingestHlsPackageFiles>[0]
  ) => Promise<void>;
  onRelinkAssetMedia: (
    payload: Parameters<typeof playoutApi.relinkAssetMedia>[0]
  ) => Promise<void>;
  onDeleteAsset: (assetId: string) => Promise<void>;
  onArchiveAsset: (assetId: string, note?: string) => Promise<void>;
  onRestoreAsset: (assetId: string) => Promise<void>;
  onPurgeAsset: (assetId: string) => Promise<void>;
  onForgetAsset: (assetId: string) => Promise<void>;
  onGetAssetReferences: (assetId: string) => Promise<AssetReferences>;
  onScanVodLibrary: () => Promise<VodLibraryScanResult>;
  onImportVodLibrary: (payload: {
    slugs: string[];
    kind: MediaKind;
    category: string;
    rating: ContentRating;
    tags?: string[];
  }) => Promise<void>;
  onIngestRemoteMedia: (
    payload: Parameters<typeof playoutApi.ingestRemoteMedia>[0]
  ) => Promise<void>;
  onScanRemoteFolder: (
    folderUrl: string
  ) => Promise<{ folderUrl: string; items: RemoteScanItem[] }>;
  onPresegmentMedia: (assetIds?: string[]) => Promise<void>;
  onRenameAsset: (payload: {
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
    frameRateMode?: FrameRateMode;
    segmentDurationSec?: number;
  }) => Promise<boolean>;
  onNormalizeProfile: (assetIds?: string[]) => Promise<void>;
  onSaveCues: (
    assetId: string,
    segments: VirtualSegment[],
    nodes: CueNode[],
    hiddenRanges?: HiddenRange[],
    boundaries?: number[]
  ) => Promise<void>;
  busy: boolean;
}

const RATINGS: ContentRating[] = ['TV-Y', 'TV-G', 'TV-PG', 'TV-14', 'TV-MA', 'ATP', '+13', '+16', '+18'];
const KINDS: MediaKind[] = ['long_vod', 'program', 'ad', 'promo', 'bumper', 'slate'];

export const CatalogSection: React.FC<CatalogSectionProps> = ({
  state,
  subTab,
  onChangeSubTab,
  onGoNextStep,
  onIngest,
  onIngestHlsPackage,
  onRelinkAssetMedia,
  onDeleteAsset,
  onArchiveAsset,
  onRestoreAsset,
  onPurgeAsset,
  onForgetAsset,
  onGetAssetReferences,
  onScanVodLibrary,
  onImportVodLibrary,
  onIngestRemoteMedia,
  onScanRemoteFolder,
  onPresegmentMedia,
  onRenameAsset,
  onNormalizeProfile,
  onSaveCues,
  busy,
}) => {
  // Shared selection
  const [selectedAssetId, setSelectedAssetId] = useState<string>(state.sources[0]?.id ?? '');
  const prevSourceCountRef = useRef<number>(state.sources.length);
  useEffect(() => {
    if (state.sources.length > prevSourceCountRef.current && state.sources[0]) {
      setSelectedAssetId(state.sources[0].id);
      setMarkerAssetId(state.sources[0].id);
    }
    prevSourceCountRef.current = state.sources.length;
  }, [state.sources]);

  const selectedAsset = useMemo(
    () => state.sources.find((a) => a.id === selectedAssetId) ?? state.sources[0],
    [state.sources, selectedAssetId]
  );

  const channelTargetRes = state.metadataConfig.targetResolution || '1280x720';
  const channelTargetFps = state.metadataConfig.targetFps || 30;
  const channelTargetRateMode: FrameRateMode = state.metadataConfig.targetFrameRateMode || 'CFR';
  const channelTargetSeg = state.metadataConfig.hlsSegmentDurationSec || 4;

  const profileIssueByAssetId = useMemo(() => {
    const map = new Map<string, (typeof state.profileAudit)[number]>();
    for (const issue of state.profileAudit) {
      map.set(issue.assetId, issue);
    }
    return map;
  }, [state.profileAudit]);

  // Ingest / Dropzone state
  const [dragOver, setDragOver] = useState(false);
  const [showIngestForm, setShowIngestForm] = useState(false);
  const [ingestMode, setIngestMode] = useState<
    'single' | 'hls_package' | 'remote_server' | 'vod_library'
  >('single');
  const [ingestTitle, setIngestTitle] = useState('');
  const [ingestSlug, setIngestSlug] = useState('');
  const [ingestKind, setIngestKind] = useState<MediaKind>('program');
  const [ingestCategory, setIngestCategory] = useState('Variedades y Cultura');
  const [ingestTags, setIngestTags] = useState('Cultura, Estreno');
  const [ingestRating, setIngestRating] = useState<ContentRating>('TV-PG');
  const [ingestDuration, setIngestDuration] = useState('');
  const [ingestResolution, setIngestResolution] = useState(channelTargetRes);
  const [ingestFps, setIngestFps] = useState(String(channelTargetFps));
  const [ingestFrameRateMode, setIngestFrameRateMode] = useState<FrameRateMode>(channelTargetRateMode);
  const [ingestSegmentSec, setIngestSegmentSec] = useState(String(channelTargetSeg));
  const [ingestFile, setIngestFile] = useState<File | null>(null);
  const [hlsPkgManifest, setHlsPkgManifest] = useState<File | null>(null);
  const [hlsPkgTsFiles, setHlsPkgTsFiles] = useState<File[]>([]);
  const [hlsPkgSummary, setHlsPkgSummary] = useState<string | null>(null);
  const [hlsPkgError, setHlsPkgError] = useState<string | null>(null);
  const [hlsUploadProgress, setHlsUploadProgress] = useState<string | null>(null);

  // External server / cloud media folder & URL ingest state
  const [remoteDirectUrl, setRemoteDirectUrl] = useState('');
  const [remoteFolderUrl, setRemoteFolderUrl] = useState(
    () => state.metadataConfig.remoteMediaLibraryUrl || ''
  );
  const [remoteScanning, setRemoteScanning] = useState(false);
  const [remoteScanError, setRemoteScanError] = useState<string | null>(null);
  const [remoteScanItems, setRemoteScanItems] = useState<RemoteScanItem[]>([]);

  useEffect(() => {
    if (state.metadataConfig.remoteMediaLibraryUrl && !remoteFolderUrl) {
      setRemoteFolderUrl(state.metadataConfig.remoteMediaLibraryUrl);
    }
  }, [state.metadataConfig.remoteMediaLibraryUrl]);

  // Re-link media state for selected asset (keeps same ID, cues, programs, grid)
  const [showRelinkPanel, setShowRelinkPanel] = useState(false);
  const [relinkMode, setRelinkMode] = useState<'single_file' | 'hls_package' | 'remote_url' | 'existing_asset'>('single_file');
  const [relinkFile, setRelinkFile] = useState<File | null>(null);
  const [relinkDurationHint, setRelinkDurationHint] = useState<number | undefined>(undefined);
  const [relinkHlsManifest, setRelinkHlsManifest] = useState<File | null>(null);
  const [relinkHlsTsFiles, setRelinkHlsTsFiles] = useState<File[]>([]);
  const [relinkHlsSummary, setRelinkHlsSummary] = useState<string | null>(null);
  const [relinkExternalUrl, setRelinkExternalUrl] = useState('');
  const [relinkSourceAssetId, setRelinkSourceAssetId] = useState('');
  const [relinkDeleteDonor, setRelinkDeleteDonor] = useState(true);
  const [relinkSourceOrigin, setRelinkSourceOrigin] = useState<'catalog_clip' | 'server_disk'>('catalog_clip');
  const [serverLocalFiles, setServerLocalFiles] = useState<ServerLocalMediaItem[]>([]);
  const [loadingServerFiles, setLoadingServerFiles] = useState(false);
  const [selectedServerKey, setSelectedServerKey] = useState('');
  const [relinkPulseHighlight, setRelinkPulseHighlight] = useState(false);
  const [relinkProgress, setRelinkProgress] = useState<string | null>(null);
  const [relinkError, setRelinkError] = useState<string | null>(null);
  const [confirmDeleteAssetId, setConfirmDeleteAssetId] = useState<string | null>(null);
  const [catalogView, setCatalogView] = useState<'active' | 'archived'>('active');
  const [assetActionConfirm, setAssetActionConfirm] = useState<{
    id: string;
    mode: 'archive' | 'purge' | 'forget';
  } | null>(null);
  const [assetRefs, setAssetRefs] = useState<AssetReferences | null>(null);
  const [assetRefsBusy, setAssetRefsBusy] = useState(false);
  const [vodLibrary, setVodLibrary] = useState<VodLibraryItem[]>([]);
  const [vodLibraryRoot, setVodLibraryRoot] = useState('');
  const [vodLibraryBusy, setVodLibraryBusy] = useState(false);
  const [vodLibraryError, setVodLibraryError] = useState<string | null>(null);
  const [vodLibrarySearch, setVodLibrarySearch] = useState('');
  const [vodLibrarySelected, setVodLibrarySelected] = useState<string[]>([]);
  const [vodLibraryOnlyMissing, setVodLibraryOnlyMissing] = useState(true);
  const [metaDraft, setMetaDraft] = useState<{
    assetId: string;
    title: string;
    slug: string;
    kind: MediaKind;
    category: string;
    tags: string[];
    rating: ContentRating;
    durationSec: string;
  } | null>(null);
  const [metaNewTag, setMetaNewTag] = useState('');
  const [metaSaving, setMetaSaving] = useState(false);
  const [metaError, setMetaError] = useState<string | null>(null);

  const relinkPanelRef = useRef<HTMLDivElement | null>(null);
  const relinkUrlInputRef = useRef<HTMLInputElement | null>(null);
  const relinkSingleFileInputRef = useRef<HTMLInputElement | null>(null);
  const relinkHlsDirInputRef = useRef<HTMLInputElement | null>(null);
  const relinkHlsFilesInputRef = useRef<HTMLInputElement | null>(null);
  const ingestHlsDirInputRef = useRef<HTMLInputElement | null>(null);
  const ingestHlsFilesInputRef = useRef<HTMLInputElement | null>(null);
  const ingestFormHlsDirInputRef = useRef<HTMLInputElement | null>(null);
  const ingestFormHlsFilesInputRef = useRef<HTMLInputElement | null>(null);
  const keepRelinkOpenRef = useRef(false);

  const donorCandidates = useMemo(() => {
    const valid = state.sources.filter(
      (a) =>
        a.id !== selectedAsset?.id &&
        !a.mediaMissing &&
        Boolean(a.mediaUrl || a.hlsPlaylistUrl || a.externalMediaUrl)
    );
    return valid.sort((a, b) => {
      const aUploaded = a.storageOrigin !== 'seed' ? 0 : 1;
      const bUploaded = b.storageOrigin !== 'seed' ? 0 : 1;
      return aUploaded - bUploaded;
    });
  }, [state.sources, selectedAsset?.id]);

  // Inspector edit state for selected clip
  const [editTitle, setEditTitle] = useState(selectedAsset?.title ?? '');
  const [editSlug, setEditSlug] = useState(selectedAsset?.slug ?? '');
  const [editKind, setEditKind] = useState<MediaKind>(selectedAsset?.kind ?? 'program');
  const [editCategory, setEditCategory] = useState(selectedAsset?.category ?? '');
  const [editTags, setEditTags] = useState<string[]>(selectedAsset?.tags ?? []);
  const [newTagInput, setNewTagInput] = useState('');
  const [editRating, setEditRating] = useState<ContentRating>(selectedAsset?.rating ?? 'ATP');
  const [editDuration, setEditDuration] = useState(String(selectedAsset?.durationSec ?? 60));
  const [previewPlaying, setPreviewPlaying] = useState(false);
  const [previewSec, setPreviewSec] = useState(0);

  useEffect(() => {
    if (!selectedAsset) return;
    setEditTitle(selectedAsset.title);
    setEditSlug(selectedAsset.slug);
    setEditKind(selectedAsset.kind);
    setEditCategory(selectedAsset.category);
    setEditTags(selectedAsset.tags);
    setEditRating(selectedAsset.rating);
    setEditDuration(String(selectedAsset.durationSec));
    setPreviewSec(0);
    setPreviewPlaying(false);
    setShowRelinkPanel(keepRelinkOpenRef.current || Boolean(selectedAsset.mediaMissing));
    keepRelinkOpenRef.current = false;
    setRelinkFile(null);
    setRelinkDurationHint(undefined);
    setRelinkHlsManifest(null);
    setRelinkHlsTsFiles([]);
    setRelinkHlsSummary(null);
    setRelinkExternalUrl(selectedAsset.externalMediaUrl || '');
    setRelinkSourceAssetId('');
    setRelinkDeleteDonor(true);
    setRelinkError(null);
    setRelinkProgress(null);
    setConfirmDeleteAssetId(null);
  }, [selectedAsset?.id]);

  const refreshServerLocalFiles = async () => {
    setLoadingServerFiles(true);
    try {
      const res = await playoutApi.listServerLocalFiles();
      setServerLocalFiles(res.items || []);
      if (res.items?.length) {
        setSelectedServerKey((prev) =>
          prev && res.items.some((i) => i.key === prev) ? prev : res.items[0].key
        );
      } else {
        setSelectedServerKey('');
      }
    } catch {
      // ignore background scan errors
    } finally {
      setLoadingServerFiles(false);
    }
  };

  useEffect(() => {
    if (showRelinkPanel || selectedAsset?.mediaMissing) {
      void refreshServerLocalFiles();
    }
  }, [showRelinkPanel, selectedAsset?.id, selectedAsset?.mediaMissing, state.sources.length]);

  useEffect(() => {
    if (relinkMode === 'existing_asset') {
      if (donorCandidates.length > 0 && !relinkSourceAssetId) {
        setRelinkSourceAssetId(donorCandidates[0].id);
      }
      if (donorCandidates.length === 0 && serverLocalFiles.length > 0) {
        setRelinkSourceOrigin('server_disk');
      } else if (donorCandidates.length > 0 && serverLocalFiles.length === 0) {
        setRelinkSourceOrigin('catalog_clip');
      }
    }
  }, [relinkMode, relinkSourceAssetId, donorCandidates, serverLocalFiles.length]);

  const openRelinkForAsset = (
    assetId: string,
    preferredMode?: 'single_file' | 'hls_package' | 'remote_url' | 'existing_asset',
    openFilePicker = false
  ) => {
    keepRelinkOpenRef.current = true;
    setSelectedAssetId(assetId);
    if (subTab !== 'ingest') onChangeSubTab('ingest');
    setShowRelinkPanel(true);
    if (preferredMode) setRelinkMode(preferredMode);
    setRelinkPulseHighlight(true);
    window.setTimeout(() => setRelinkPulseHighlight(false), 1600);
    window.setTimeout(() => {
      relinkPanelRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      if (preferredMode === 'remote_url') {
        relinkUrlInputRef.current?.focus();
      }
    }, 60);
    if (openFilePicker && (!preferredMode || preferredMode === 'single_file')) {
      relinkSingleFileInputRef.current?.click();
    }
  };

  // Videoteca filters
  const [search, setSearch] = useState('');
  const [kindFilter, setKindFilter] = useState<'all' | MediaKind>('all');
  const [categoryFilter, setCategoryFilter] = useState<string>('all');
  const [ratingFilter, setRatingFilter] = useState<'all' | ContentRating>('all');
  const [nodeFilter, setNodeFilter] = useState<'all' | 'has_nodes' | 'long_only'>('all');

  // Long clip marker state
  const longAssets = useMemo(
    () => state.sources.filter((a) => a.durationSec >= 120),
    [state.sources]
  );
  const [markerAssetId, setMarkerAssetId] = useState<string>(() => {
    try {
      const saved = window.sessionStorage.getItem('puig-marker-asset-id');
      if (saved && state.sources.some((a) => a.id === saved)) return saved;
    } catch {
      // ignore storage issues
    }
    return longAssets[0]?.id ?? state.sources[0]?.id ?? '';
  });
  useEffect(() => {
    if (!markerAssetId) return;
    try {
      window.sessionStorage.setItem('puig-marker-asset-id', markerAssetId);
    } catch {
      // ignore storage issues
    }
  }, [markerAssetId]);
  const markerAsset = useMemo(
    () => state.sources.find((a) => a.id === markerAssetId) ?? longAssets[0] ?? state.sources[0],
    [state.sources, longAssets, markerAssetId]
  );
  const markerAssetUsage = useMemo(
    () =>
      state.programs.reduce(
        (acc, program) =>
          acc + ((program.items ?? []).some((item) => item.assetId === markerAsset?.id) ? 1 : 0),
        0
      ),
    [state.programs, markerAsset?.id]
  );
  const [draftSegments, setDraftSegments] = useState<VirtualSegment[]>(
    () => state.cues[markerAsset?.id ?? '']?.segments ?? []
  );
  const [draftNodes, setDraftNodes] = useState<CueNode[]>(
    () => (state.cues[markerAsset?.id ?? '']?.nodes ?? []).map(normalizeCueNode)
  );
  const [draftHiddenRanges, setDraftHiddenRanges] = useState<HiddenRange[]>(
    () => state.cues[markerAsset?.id ?? '']?.hiddenRanges ?? []
  );
  const [selectedMarkerKind, setSelectedMarkerKind] = useState<'node' | 'segment' | 'hidden' | 'none'>(
    'none'
  );
  const [selectedNodeId, setSelectedNodeId] = useState<string>(
    state.cues[markerAsset?.id ?? '']?.nodes[0]?.id ?? ''
  );
  const [selectedSegId, setSelectedSegId] = useState<string>(
    state.cues[markerAsset?.id ?? '']?.segments[0]?.id ?? ''
  );
  const [selectedHiddenId, setSelectedHiddenId] = useState<string>(
    state.cues[markerAsset?.id ?? '']?.hiddenRanges?.[0]?.id ?? ''
  );
  const [nonDestructiveLock, setNonDestructiveLock] = useState(true);
  // Editor de fronteras inline en la línea de tiempo del marcador.
  const [draftBoundaries, setDraftBoundaries] = useState<number[] | null>(
    () => state.cues[markerAsset?.id ?? '']?.boundaries ?? null
  );
  const [selectedBoundaryIndex, setSelectedBoundaryIndex] = useState<number>(1);
  const [boundarySnap, setBoundarySnap] = useState<boolean>(true);
  const [boundaryInput, setBoundaryInput] = useState<string>('');
  const [partitionSaving, setPartitionSaving] = useState<boolean>(false);

  // Step 2 real-time player + interactive timeline drag/resize state
  const [playheadSec, setPlayheadSec] = useState<number>(0);
  const [markerPlaying, setMarkerPlaying] = useState<boolean>(false);
  const [markerPanelTab, setMarkerPanelTab] = useState<'list' | 'inspector' | 'clips'>('list');
  const [previewEditedMode, setPreviewEditedMode] = useState<boolean>(true);
  const [breakVisualMode, setBreakVisualMode] = useState<'slate' | 'black' | 'clip'>('slate');
  // Slate de planta configurado (para el modo "Clip" del recuadro de corte).
  const [tandaSlateSlug, setTandaSlateSlug] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    fetch('/api/planta/config')
      .then((r) => r.json())
      .then((c) => {
        if (!cancelled) setTandaSlateSlug(c?.tandaSlateSlug ?? null);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);
  const [markInSec, setMarkInSec] = useState<number | null>(null);
  // Imán: al arrastrar un tramo oculto cerca de la línea roja, su borde se pega
  // a la pausa (evita abrir el inspector y pulsar "Usar Pausa").
  const [magnetToPlayhead, setMagnetToPlayhead] = useState(true);
  const [timelineZoom, setTimelineZoom] = useState<1 | 2 | 5 | 10 | 25>(1);
  const [activeBreakState, setActiveBreakState] = useState<{
    node: CueNode;
    remainingSec: number;
  } | null>(null);
  const [dragOp, setDragOp] = useState<
    | null
    | { kind: 'playhead' }
    | {
        kind: 'hidden';
        id: string;
        mode: 'move' | 'left' | 'right';
        startX: number;
        origStart: number;
        origEnd: number;
      }
    | {
        kind: 'node';
        id: string;
        startX: number;
        origAt: number;
      }
    | {
        kind: 'boundary';
        index: number;
        startX: number;
        origSec: number;
      }
  >(null);

  const markerVideoRef = useRef<HTMLVideoElement | null>(null);
  const markerTimelineRef = useRef<HTMLDivElement | null>(null);
  const timelineScrollRef = useRef<HTMLDivElement | null>(null);
  const playheadRef = useRef<number>(0);
  const prevPlayheadRef = useRef<number>(0);
  const lastTriggeredNodeIdRef = useRef<string | null>(null);
  const draftHiddenRef = useRef<HiddenRange[]>(draftHiddenRanges);
  const draftNodesRef = useRef<CueNode[]>(draftNodes);
  const draftBoundariesRef = useRef<number[] | null>(draftBoundaries);
  const boundarySnapRef = useRef<boolean>(boundarySnap);
  const lastBoundarySeekRef = useRef<number>(0);
  const cutPreviewUntilRef = useRef<number | null>(null);
  const previewEditedRef = useRef<boolean>(previewEditedMode);
  const markerAssetRef = useRef<MediaAsset | undefined>(markerAsset);
  const dragOpRef = useRef<boolean>(false);
  const magnetToPlayheadRef = useRef<boolean>(magnetToPlayhead);
  const isMarkerDirtyRef = useRef<boolean>(false);
  const lastLoadedMarkerAssetIdRef = useRef<string>(markerAsset?.id ?? '');
  const lastSyncedCueStampRef = useRef<string>(
    markerAsset ? `${markerAsset.id}:${state.cues[markerAsset.id]?.updatedAt ?? 'none'}` : ''
  );
  const lastSentMarkerSignatureRef = useRef<string>('');

  draftHiddenRef.current = draftHiddenRanges;
  draftNodesRef.current = draftNodes;
  draftBoundariesRef.current = draftBoundaries;
  boundarySnapRef.current = boundarySnap;
  previewEditedRef.current = previewEditedMode;
  markerAssetRef.current = markerAsset;
  dragOpRef.current = Boolean(dragOp);
  magnetToPlayheadRef.current = magnetToPlayhead;

  useEffect(() => {
    if (!markerAsset) return;
    const entry = state.cues[markerAsset.id];
    const stamp = `${markerAsset.id}:${entry?.updatedAt ?? 'none'}`;
    const assetChanged = lastLoadedMarkerAssetIdRef.current !== markerAsset.id;

    if (assetChanged) {
      lastLoadedMarkerAssetIdRef.current = markerAsset.id;
      lastSyncedCueStampRef.current = stamp;
      lastSentMarkerSignatureRef.current = '';
      setDraftSegments(entry?.segments ?? []);
      setDraftNodes((entry?.nodes ?? []).map(normalizeCueNode));
      setDraftHiddenRanges(entry?.hiddenRanges ?? []);
      setDraftBoundaries(entry?.boundaries ?? null);
      setSelectedBoundaryIndex(1);
      setSelectedNodeId(entry?.nodes[0]?.id ?? '');
      setSelectedSegId(entry?.segments[0]?.id ?? '');
      setSelectedHiddenId(entry?.hiddenRanges?.[0]?.id ?? '');
      setSelectedMarkerKind('none');
      setMarkerPlaying(false);
      setActiveBreakState(null);
      setMarkInSec(null);
      setPlayheadSec(0);
      playheadRef.current = 0;
      prevPlayheadRef.current = 0;
      lastTriggeredNodeIdRef.current = null;
      return;
    }

    // Preserve active unsaved drafts and playhead during background HLS polling or unrelated saves
    if (stamp !== lastSyncedCueStampRef.current && !isMarkerDirtyRef.current && !dragOpRef.current) {
      lastSyncedCueStampRef.current = stamp;
      setDraftSegments(entry?.segments ?? []);
      setDraftNodes((entry?.nodes ?? []).map(normalizeCueNode));
      setDraftHiddenRanges(entry?.hiddenRanges ?? []);
      setDraftBoundaries(entry?.boundaries ?? null);
    }
  }, [markerAsset?.id, state.cues]);

  useEffect(() => {
    if (subTab !== 'marker') {
      setMarkerPlaying(false);
      setActiveBreakState(null);
    }
  }, [subTab]);

  const [markerVideoError, setMarkerVideoError] = useState<string | null>(null);
  const playPromiseRef = useRef<Promise<void> | null>(null);
  const desiredPlayRef = useRef<boolean>(false);
  const suppressNextPauseSyncRef = useRef<boolean>(false);

  const resolveVisiblePlayhead = (
    targetSec: number,
    dur: number,
    hiddenRanges: HiddenRange[],
    previewEdited: boolean
  ): number => {
    let t = roundSec(Math.max(0, Math.min(dur, targetSec)));
    if (!previewEdited || hiddenRanges.length === 0) return t;
    const sorted = [...hiddenRanges].sort((a, b) => a.startSec - b.startSec);
    for (const h of sorted) {
      if (t >= h.startSec && t < h.endSec) {
        t = roundSec(Math.min(dur, h.endSec));
      }
    }
    return t;
  };

  const safePlayVideo = (vid: HTMLVideoElement) => {
    desiredPlayRef.current = true;
    setMarkerVideoError(null);
    if (!vid.paused || playPromiseRef.current) return;
    const p = vid.play();
    if (p && typeof p.then === 'function') {
      playPromiseRef.current = p;
      p.then(() => {
        if (playPromiseRef.current === p) playPromiseRef.current = null;
        if (!desiredPlayRef.current && !vid.paused) {
          vid.pause();
        }
      }).catch((err) => {
        if (playPromiseRef.current === p) playPromiseRef.current = null;
        if (
          !desiredPlayRef.current ||
          (err instanceof DOMException && err.name === 'AbortError') ||
          (err && typeof err === 'object' && 'name' in err && (err as { name?: string }).name === 'AbortError')
        ) {
          return;
        }
        setMarkerVideoError(err instanceof Error ? err.message : 'No se pudo iniciar la reproducción.');
      });
    }
  };

  const safePauseVideo = (vid: HTMLVideoElement) => {
    desiredPlayRef.current = false;
    if (playPromiseRef.current) {
      // Wait for pending play() promise to resolve before pausing so the browser does not throw AbortError
      return;
    }
    if (!vid.paused) {
      vid.pause();
    }
  };

  useEffect(() => {
    setMarkerVideoError(null);
    playPromiseRef.current = null;
    desiredPlayRef.current = false;
    suppressNextPauseSyncRef.current = false;
  }, [markerAsset?.id, markerAsset?.mediaUrl]);

  // Attach direct MP4 or hls.js stream onto Step 2 preview player
  useEffect(() => {
    const vid = markerVideoRef.current;
    const url = assetSrc(markerAsset);
    if (subTab !== 'marker' || !vid || !url) return;

    if (!isM3u8Src(url)) {
      if (vid.getAttribute('src') !== url) {
        vid.src = url;
      }
      return;
    }

    if (Hls.isSupported()) {
      const hls = new Hls({ maxBufferLength: 25 });
      hls.loadSource(url);
      hls.attachMedia(vid);
      hls.on(Hls.Events.ERROR, (_evt, data) => {
        if (data.fatal) {
          setMarkerVideoError('Error cargando stream HLS pre-segmentado (.m3u8).');
        }
      });
      return () => {
        hls.destroy();
      };
    }

    if (vid.canPlayType('application/vnd.apple.mpegurl')) {
      vid.src = url;
    }
  }, [subTab, markerAsset?.id, markerAsset?.mediaUrl]);

  // Sync HTML5 <video> element playback with markerPlaying & activeBreakState
  useEffect(() => {
    const vid = markerVideoRef.current;
    if (!vid || !markerAsset?.mediaUrl) return;
    if (subTab === 'marker' && markerPlaying && !activeBreakState) {
      safePlayVideo(vid);
    } else {
      safePauseVideo(vid);
    }
  }, [subTab, markerPlaying, activeBreakState, markerAsset?.id, markerAsset?.mediaUrl]);

  const toggleMarkerPlay = () => {
    const next = !markerPlaying;
    const vid = markerVideoRef.current;
    const asset = markerAssetRef.current;

    if (next && !activeBreakState && asset) {
      const effectiveDur =
        vid && asset.mediaUrl && Number.isFinite(vid.duration) && vid.duration > 0
          ? Math.min(asset.durationSec, vid.duration)
          : asset.durationSec;

      let startSec =
        vid?.ended || (effectiveDur > 0 && playheadRef.current >= effectiveDur - 0.1)
          ? 0
          : playheadRef.current;

      startSec = resolveVisiblePlayhead(
        startSec,
        effectiveDur,
        draftHiddenRef.current,
        previewEditedRef.current
      );

      // If playhead was sitting in a trailing hidden section (e.g. "Ocultar Aquí → Final"),
      // jump back to the first visible frame instead of starting and immediately pausing at EOF.
      if (effectiveDur > 0 && startSec >= effectiveDur - 0.05) {
        const fromZero = resolveVisiblePlayhead(
          0,
          effectiveDur,
          draftHiddenRef.current,
          previewEditedRef.current
        );
        if (fromZero >= effectiveDur - 0.05) {
          setMarkerVideoError('Todo el clip está marcado como oculto con Ocultar: ACTIVO.');
          return;
        }
        startSec = fromZero;
      }

      playheadRef.current = startSec;
      prevPlayheadRef.current = startSec;
      setPlayheadSec(startSec);
      if (vid && asset.mediaUrl && Math.abs(vid.currentTime - startSec) > 0.04) {
        vid.currentTime = startSec;
      }

      setMarkerPlaying(true);
      if (vid && asset.mediaUrl) {
        safePlayVideo(vid);
      }
      return;
    }

    setMarkerPlaying(false);
    cutPreviewUntilRef.current = null;
    if (vid && asset?.mediaUrl) {
      safePauseVideo(vid);
    }
  };

  // Real-time playback & Ad Break / Slate countdown timer
  useEffect(() => {
    if (subTab !== 'marker' || !markerPlaying) return;

    if (activeBreakState) {
      const breakTimer = window.setInterval(() => {
        setActiveBreakState((prev) => {
          if (!prev) return null;
          const nextRem = Math.round((prev.remainingSec - 0.25) * 100) / 100;
          if (nextRem <= 0) return null;
          return { ...prev, remainingSec: nextRem };
        });
      }, 250);
      return () => window.clearInterval(breakTimer);
    }

    const playTimer = window.setInterval(() => {
      const asset = markerAssetRef.current;
      if (!asset) return;
      const dur = asset.durationSec;
      const vid = markerVideoRef.current;

      // Avoid reading stale timestamps or re-seeking while the browser is mid-seek across a hidden cut
      if (asset.mediaUrl && vid && vid.seeking) {
        return;
      }

      const effectiveDur =
        asset.mediaUrl && vid && Number.isFinite(vid.duration) && vid.duration > 0
          ? Math.min(dur, vid.duration)
          : dur;

      let nextSec = roundSec(
        asset.mediaUrl && vid
          ? vid.currentTime
          : Math.min(effectiveDur, playheadRef.current + 0.06)
      );

      if (previewEditedRef.current) {
        // Skip any hidden ranges automatically
        const sortedHidden = [...draftHiddenRef.current].sort((a, b) => a.startSec - b.startSec);
        let jumpedHidden = false;
        for (const h of sortedHidden) {
          if (nextSec >= h.startSec && nextSec < h.endSec) {
            nextSec = roundSec(Math.min(effectiveDur, h.endSec));
            jumpedHidden = true;
          }
        }
        if (jumpedHidden) {
          prevPlayheadRef.current = nextSec;
          if (vid && asset.mediaUrl && nextSec < effectiveDur - 0.05) {
            vid.currentTime = nextSec;
          }
        }

        // Check if playback crossed any Ad Break / Slate node
        const sortedNodes = [...draftNodesRef.current].sort((a, b) => a.atSec - b.atSec);
        const crossedNode =
          cutPreviewUntilRef.current === null
            ? sortedNodes.find(
                (n) =>
                  n.atSec > prevPlayheadRef.current &&
                  n.atSec <= nextSec &&
                  lastTriggeredNodeIdRef.current !== n.id
              )
            : undefined;
        if (crossedNode) {
          playheadRef.current = crossedNode.atSec;
          prevPlayheadRef.current = crossedNode.atSec;
          setPlayheadSec(crossedNode.atSec);
          if (vid && asset.mediaUrl) {
            suppressNextPauseSyncRef.current = true;
            vid.currentTime = crossedNode.atSec;
            safePauseVideo(vid);
          }
          lastTriggeredNodeIdRef.current = crossedNode.id;
          setSelectedMarkerKind('node');
          setSelectedNodeId(crossedNode.id);
          setActiveBreakState({ node: crossedNode, remainingSec: crossedNode.durationSec });
          return;
        }
      }

      if ((asset.mediaUrl && vid?.ended) || (effectiveDur > 0 && nextSec >= effectiveDur - 0.04)) {
        const finalSec = roundSec(effectiveDur);
        playheadRef.current = finalSec;
        prevPlayheadRef.current = finalSec;
        setPlayheadSec(finalSec);
        setMarkerPlaying(false);
        if (vid && asset.mediaUrl) {
          suppressNextPauseSyncRef.current = true;
          safePauseVideo(vid);
        }
        return;
      }

      if (cutPreviewUntilRef.current !== null && nextSec >= cutPreviewUntilRef.current) {
        cutPreviewUntilRef.current = null;
        playheadRef.current = nextSec;
        prevPlayheadRef.current = nextSec;
        setPlayheadSec(nextSec);
        setMarkerPlaying(false);
        if (vid && asset.mediaUrl) {
          suppressNextPauseSyncRef.current = true;
          safePauseVideo(vid);
        }
        return;
      }

      if (lastTriggeredNodeIdRef.current) {
        const lastNode = draftNodesRef.current.find((n) => n.id === lastTriggeredNodeIdRef.current);
        if (!lastNode || nextSec - lastNode.atSec > 1) {
          lastTriggeredNodeIdRef.current = null;
        }
      }

      prevPlayheadRef.current = nextSec;
      playheadRef.current = nextSec;
      setPlayheadSec(nextSec);
    }, 60);

    return () => window.clearInterval(playTimer);
  }, [subTab, markerPlaying, Boolean(activeBreakState)]);

  const seekMarker = (targetSec: number) => {
    const asset = markerAssetRef.current;
    if (!asset) return;
    cutPreviewUntilRef.current = null;
    const clamped = roundSec(Math.max(0, Math.min(asset.durationSec, targetSec)));
    playheadRef.current = clamped;
    prevPlayheadRef.current = clamped;
    lastTriggeredNodeIdRef.current = null;
    setActiveBreakState(null);
    setPlayheadSec(clamped);
    if (markerVideoRef.current && asset.mediaUrl) {
      markerVideoRef.current.currentTime = clamped;
    }
  };

  const stepMarkerFrames = (deltaFrames: number) => {
    const asset = markerAssetRef.current;
    if (!asset) return;
    const fps = asset.fps > 0 && Number.isFinite(asset.fps) ? asset.fps : 30;
    const frameDur = 1 / fps;
    if (markerPlaying) {
      setMarkerPlaying(false);
      if (markerVideoRef.current && asset.mediaUrl) {
        safePauseVideo(markerVideoRef.current);
      }
    }
    const baseSec =
      asset.mediaUrl && markerVideoRef.current
        ? markerVideoRef.current.currentTime
        : playheadRef.current;
    const target = roundSec(baseSec + deltaFrames * frameDur);
    seekMarker(target);
  };

  // --- Editor de fronteras inline: la misma línea de tiempo del marcador ---
  const applyPartition = (nextBounds: number[], labels?: VirtualSegment[]) => {
    const asset = markerAssetRef.current;
    if (!asset) return;
    const normalized = normalizeBoundaries(nextBounds, asset.durationSec);
    setDraftBoundaries(normalized);
    setDraftSegments((prev) => segmentsFromBoundaries(normalized, labels ?? prev));
    // Los nodos anclados a una frontera se mueven con ella: el corte y el
    // material insertado nunca se separan.
    setDraftNodes((prev) => syncAnchoredNodes(prev, normalized));
    setSelectedBoundaryIndex((index) => Math.max(1, Math.min(normalized.length - 2, index)));
  };

  const createPartition = () => {
    const asset = markerAssetRef.current;
    if (!asset) return;
    const duration = roundMs(asset.durationSec);
    const fromSegments = boundariesFromSegments(draftSegments, duration);
    const segmentOuts = [...draftSegments]
      .sort((a, b) => a.inSec - b.inSec)
      .map((segment) => segment.outSec)
      .filter((value) => value > 0.002 && value < duration - 0.002);
    const next = fromSegments ?? normalizeBoundaries([0, ...segmentOuts, duration], duration);
    setDraftBoundaries(next);
    setDraftSegments(segmentsFromBoundaries(next, draftSegments));
    setSelectedBoundaryIndex(1);
    setSelectedMarkerKind('none');
  };

  const commitBoundary = (index: number, rawValue: number, snapOverride?: boolean) => {
    const asset = markerAssetRef.current;
    const current = draftBoundariesRef.current;
    if (!asset || !current || index <= 0 || index >= current.length - 1) return;
    const next = moveBoundary(current, index, rawValue, {
      grid: asset.segmentDurationSec,
      snap: snapOverride ?? boundarySnapRef.current,
    });
    applyPartition(next);
    seekMarker(next[index]);
  };

  const changeDivisionCount = (count: number) => {
    const asset = markerAssetRef.current;
    const current = draftBoundariesRef.current;
    if (!asset || !current) return;
    applyPartition(resizePartition(current, count));
  };

  const alignAllBoundaries = () => {
    const asset = markerAssetRef.current;
    const current = draftBoundariesRef.current;
    if (!asset || !current) return;
    applyPartition(alignBoundariesToGrid(current, asset.segmentDurationSec));
  };

  const revertPartition = () => {
    if (!markerAsset) return;
    const saved = state.cues[markerAsset.id];
    setDraftBoundaries(saved?.boundaries ?? null);
    setDraftSegments(saved?.segments ?? []);
    setSelectedBoundaryIndex(1);
  };

  const savePartition = async () => {
    const asset = markerAssetRef.current;
    const bounds = draftBoundariesRef.current;
    if (!asset || !bounds) return;
    setPartitionSaving(true);
    try {
      lastSentMarkerSignatureRef.current = draftSignature;
      await onSaveCues(asset.id, draftSegments, draftNodes, draftHiddenRanges, bounds);
    } finally {
      setPartitionSaving(false);
    }
  };

  const previewCutAt = (value: number) => {
    const asset = markerAssetRef.current;
    if (!asset) return;
    const from = Math.max(0, value - 2.5);
    const until = Math.min(asset.durationSec, value + 2.5);
    seekMarker(from);
    cutPreviewUntilRef.current = until;
    setMarkerPlaying(true);
  };

  const commitBoundaryInput = () => {
    const current = draftBoundariesRef.current;
    if (!current) return;
    const parsed = Number(boundaryInput.replace(',', '.'));
    const currentValue = current[selectedBoundaryIndex] ?? 0;
    if (!Number.isFinite(parsed)) {
      setBoundaryInput(roundMs(currentValue).toFixed(3));
      return;
    }
    if (Math.abs(parsed - currentValue) < 0.0005) {
      setBoundaryInput(roundMs(currentValue).toFixed(3));
      return;
    }
    commitBoundary(selectedBoundaryIndex, parsed, false);
  };

  useEffect(() => {
    const value = draftBoundaries?.[selectedBoundaryIndex];
    setBoundaryInput(Number.isFinite(value) ? roundMs(value as number).toFixed(3) : '');
  }, [draftBoundaries, selectedBoundaryIndex]);

  // Keyboard shortcuts in Step 2: ArrowLeft/ArrowRight (±1 frame), Shift+Arrow (±1s), Space (Play/Pause)
  useEffect(() => {
    if (subTab !== 'marker') return;
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (e.code === 'ArrowLeft') {
        e.preventDefault();
        if (e.shiftKey) seekMarker(playheadRef.current - 1);
        else stepMarkerFrames(-1);
      } else if (e.code === 'ArrowRight') {
        e.preventDefault();
        if (e.shiftKey) seekMarker(playheadRef.current + 1);
        else stepMarkerFrames(1);
      } else if (e.code === 'Space') {
        e.preventDefault();
        toggleMarkerPlay();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [subTab, markerPlaying]);

  // Center timeline horizontal scroll around playhead when zoom changes
  useEffect(() => {
    const scroller = timelineScrollRef.current;
    const asset = markerAssetRef.current;
    if (!scroller || !asset || timelineZoom <= 1) return;
    const frac = Math.max(0, Math.min(1, playheadRef.current / Math.max(1, asset.durationSec)));
    const targetLeft = frac * scroller.scrollWidth - scroller.clientWidth / 2;
    scroller.scrollLeft = Math.max(0, targetLeft);
  }, [timelineZoom, markerAsset?.id]);

  // Pointer drag & resize across the Master Clip Timeline (sub-second frame precision)
  useEffect(() => {
    if (!dragOp) return;

    const handleMove = (e: PointerEvent) => {
      const el = markerTimelineRef.current;
      const asset = markerAssetRef.current;
      if (!el || !asset) return;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0) return;
      const dur = Math.max(1, asset.durationSec);

      if (dragOp.kind === 'playhead') {
        const frac = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
        seekMarker(roundSec(frac * dur));
        return;
      }

      const deltaSec = roundSec(((e.clientX - dragOp.startX) / rect.width) * dur);

      // Umbral del imán en segundos equivalente a ~8 px de la regla, acotado
      // para que a zoom alto no pegue demasiado lejos.
      const snapThresholdSec = Math.min(0.5, Math.max(0.02, (8 / rect.width) * dur));
      const snapEdge = (value: number): number => {
        if (!magnetToPlayheadRef.current) return value;
        const ph = playheadRef.current;
        return Math.abs(value - ph) <= snapThresholdSec ? roundSec(ph) : value;
      };

      if (dragOp.kind === 'hidden') {
        setDraftHiddenRanges((prev) =>
          prev.map((h) => {
            if (h.id !== dragOp.id) return h;
            if (dragOp.mode === 'move') {
              const span = Math.max(0.05, dragOp.origEnd - dragOp.origStart);
              let startSec = roundSec(Math.max(0, Math.min(dur - span, dragOp.origStart + deltaSec)));
              if (magnetToPlayheadRef.current) {
                const ph = playheadRef.current;
                if (Math.abs(startSec - ph) <= snapThresholdSec) {
                  startSec = roundSec(Math.max(0, Math.min(dur - span, ph)));
                } else if (Math.abs(startSec + span - ph) <= snapThresholdSec) {
                  startSec = roundSec(Math.max(0, Math.min(dur - span, ph - span)));
                }
              }
              return { ...h, startSec, endSec: roundSec(startSec + span) };
            }
            if (dragOp.mode === 'left') {
              const startSec = roundSec(
                Math.max(0, Math.min(dragOp.origEnd - 0.05, snapEdge(dragOp.origStart + deltaSec)))
              );
              return { ...h, startSec };
            }
            const endSec = roundSec(
              Math.max(dragOp.origStart + 0.05, Math.min(dur, snapEdge(dragOp.origEnd + deltaSec)))
            );
            return { ...h, endSec };
          })
        );
      } else if (dragOp.kind === 'node') {
        const atSec = roundSec(Math.max(0.05, Math.min(Math.max(0.1, dur - 0.05), dragOp.origAt + deltaSec)));
        setDraftNodes((prev) => prev.map((n) => (n.id === dragOp.id ? { ...n, atSec } : n)));
      } else if (dragOp.kind === 'boundary') {
        const current = draftBoundariesRef.current;
        if (!current) return;
        const next = moveBoundary(current, dragOp.index, dragOp.origSec + deltaSec, {
          grid: asset.segmentDurationSec,
          snap: boundarySnapRef.current,
        });
        const value = next[dragOp.index];
        if (value === current[dragOp.index]) return;
        setDraftBoundaries(next);
        setDraftSegments((prev) => segmentsFromBoundaries(next, prev));
        setDraftNodes((prev) => syncAnchoredNodes(prev, next));
        // El monitor sigue la frontera mientras se arrastra: se ve el frame exacto
        // donde cortará. Se limita la frecuencia para no saturar el HLS.
        const now = performance.now();
        if (now - lastBoundarySeekRef.current > 150) {
          lastBoundarySeekRef.current = now;
          seekMarker(value);
        }
      }
    };

    const handleUp = () => {
      if (dragOp.kind === 'hidden') {
        setDraftHiddenRanges((prev) => [...prev].sort((a, b) => a.startSec - b.startSec));
      } else if (dragOp.kind === 'node') {
        setDraftNodes((prev) => [...prev].sort((a, b) => a.atSec - b.atSec));
      } else if (dragOp.kind === 'boundary') {
        const current = draftBoundariesRef.current;
        if (current) {
          setSelectedBoundaryIndex(dragOp.index);
          seekMarker(current[dragOp.index]);
        }
      }
      setDragOp(null);
    };

    window.addEventListener('pointermove', handleMove);
    window.addEventListener('pointerup', handleUp);
    return () => {
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', handleUp);
    };
  }, [dragOp]);

  const categories = useMemo(
    () => Array.from(new Set(state.sources.map((s) => s.category))),
    [state.sources]
  );
  // Sugerencias sincronizadas con el catálogo único de la plataforma
  // (categorías base del calendario + persistidas + las usadas por los clips).
  const categoryOptions = useMemo(
    () => mergeCategoryCatalog(state.categories ?? [], state.sources.map((s) => s.category)),
    [state.categories, state.sources]
  );

  const filteredAssets = useMemo(() => {
    const q = search.trim().toLowerCase();
    return state.sources.filter((asset) => {
      const assetStatus = asset.status ?? 'active';
      if (catalogView === 'active' && assetStatus !== 'active') return false;
      if (catalogView === 'archived' && assetStatus === 'active') return false;
      if (kindFilter !== 'all' && asset.kind !== kindFilter) return false;
      if (categoryFilter !== 'all' && asset.category !== categoryFilter) return false;
      if (ratingFilter !== 'all' && asset.rating !== ratingFilter) return false;
      const nodeCount = state.cues[asset.id]?.nodes.length ?? 0;
      if (nodeFilter === 'has_nodes' && nodeCount === 0) return false;
      if (nodeFilter === 'long_only' && asset.durationSec < 300) return false;
      if (!q) return true;
      return (
        asset.title.toLowerCase().includes(q) ||
        asset.slug.toLowerCase().includes(q) ||
        asset.id.toLowerCase().includes(q) ||
        asset.category.toLowerCase().includes(q) ||
        asset.tags.some((t) => t.toLowerCase().includes(q))
      );
    });
  }, [state.sources, state.cues, search, kindFilter, categoryFilter, ratingFilter, nodeFilter, catalogView]);

  const activeAssetCount = useMemo(
    () => state.sources.filter((a) => (a.status ?? 'active') === 'active').length,
    [state.sources]
  );
  const archivedAssetCount = state.sources.length - activeAssetCount;

  useEffect(() => {
    const visible = state.sources.filter((a) =>
      catalogView === 'active' ? (a.status ?? 'active') === 'active' : (a.status ?? 'active') !== 'active'
    );
    if (visible.length === 0) return;
    if (!visible.some((a) => a.id === selectedAssetId)) {
      setSelectedAssetId(visible[0].id);
    }
  }, [catalogView, state.sources, selectedAssetId]);

  const openAssetAction = async (assetId: string, mode: 'archive' | 'purge' | 'forget') => {
    setAssetActionConfirm({ id: assetId, mode });
    setAssetRefs(null);
    setAssetRefsBusy(true);
    try {
      const refs = await onGetAssetReferences(assetId);
      setAssetRefs(refs);
    } catch {
      setAssetRefs(null);
    } finally {
      setAssetRefsBusy(false);
    }
  };

  const formatArchiveDate = (iso?: string) => {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleDateString('es-VE', { day: '2-digit', month: '2-digit', year: 'numeric' });
  };

  const handleFilePick = (file: File | null) => {
    if (!file) return;
    setIngestMode('single');
    setHlsPkgManifest(null);
    setHlsPkgTsFiles([]);
    setHlsPkgSummary(null);
    setHlsPkgError(null);
    setIngestFile(file);
    setShowIngestForm(true);
    setIngestTitle(file.name.replace(/\.[^.]+$/, '').replace(/[-_]+/g, ' '));
    const videoEl = document.createElement('video');
    videoEl.preload = 'metadata';
    const url = URL.createObjectURL(file);
    videoEl.onloadedmetadata = () => {
      if (Number.isFinite(videoEl.duration) && videoEl.duration > 0) {
        setIngestDuration(String(Math.round(videoEl.duration)));
      }
      URL.revokeObjectURL(url);
    };
    videoEl.onerror = () => URL.revokeObjectURL(url);
    videoEl.src = url;
  };

  const handleHlsPackageFilesPick = async (fileList: FileList | File[]) => {
    const files = Array.from(fileList);
    const manifestFile = files.find((f) => f.name.toLowerCase().endsWith('.m3u8'));
    const tsFiles = files
      .filter((f) => f.name.toLowerCase().endsWith('.ts'))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));

    if (!manifestFile || tsFiles.length === 0) {
      setHlsPkgError('Selecciona una carpeta o lote que contenga 1 archivo .m3u8 y sus segmentos .ts.');
      setShowIngestForm(true);
      setIngestMode('hls_package');
      return;
    }

    setHlsPkgError(null);
    const text = await manifestFile.text();
    let totalDur = 0;
    let targetDur = 4;
    let segCount = 0;
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line.startsWith('#EXT-X-TARGETDURATION:')) {
        const v = Number(line.slice('#EXT-X-TARGETDURATION:'.length));
        if (Number.isFinite(v) && v > 0) targetDur = Math.round(v);
      } else if (line.startsWith('#EXTINF:')) {
        const v = Number(line.slice('#EXTINF:'.length).split(',')[0]);
        if (Number.isFinite(v) && v > 0) {
          totalDur += v;
          segCount++;
        }
      }
    }

    const rel = (manifestFile as File & { webkitRelativePath?: string }).webkitRelativePath || '';
    const folderTitle = rel.includes('/')
      ? rel.split('/')[0]
      : manifestFile.name.replace(/\.m3u8$/i, '');

    setIngestMode('hls_package');
    setIngestFile(null);
    setHlsPkgManifest(manifestFile);
    setHlsPkgTsFiles(tsFiles);
    setShowIngestForm(true);
    setIngestTitle(folderTitle.replace(/[-_]+/g, ' ') || 'Paquete HLS');
    const approxDur = Math.max(1, Math.round(totalDur || tsFiles.length * targetDur));
    setIngestDuration(String(approxDur));
    setIngestSegmentSec(String([2, 4, 6, 8].includes(targetDur) ? targetDur : 4));
    setHlsPkgSummary(
      `${manifestFile.name} + ${tsFiles.length} segmentos .ts (${segCount || tsFiles.length} tramos · ~${approxDur}s · ${targetDur}s/pieza)`
    );
  };

  const handleRelinkSingleFilePick = (file: File | null) => {
    if (!file) return;
    setRelinkError(null);
    setRelinkFile(file);
    setRelinkDurationHint(undefined);
    const videoEl = document.createElement('video');
    videoEl.preload = 'metadata';
    const url = URL.createObjectURL(file);
    videoEl.onloadedmetadata = () => {
      if (Number.isFinite(videoEl.duration) && videoEl.duration > 0) {
        setRelinkDurationHint(Math.round(videoEl.duration));
      }
      URL.revokeObjectURL(url);
    };
    videoEl.onerror = () => URL.revokeObjectURL(url);
    videoEl.src = url;
  };

  const handleRelinkHlsFilesPick = async (fileList: FileList | File[]) => {
    const files = Array.from(fileList);
    const manifestFile = files.find((f) => f.name.toLowerCase().endsWith('.m3u8'));
    const tsFiles = files
      .filter((f) => f.name.toLowerCase().endsWith('.ts'))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    if (!manifestFile || tsFiles.length === 0) {
      setRelinkError('Selecciona una carpeta o lote que contenga 1 archivo .m3u8 y sus segmentos .ts.');
      return;
    }
    setRelinkError(null);
    const text = await manifestFile.text();
    let totalDur = 0;
    let targetDur = 4;
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line.startsWith('#EXT-X-TARGETDURATION:')) {
        const v = Number(line.slice('#EXT-X-TARGETDURATION:'.length));
        if (Number.isFinite(v) && v > 0) targetDur = Math.round(v);
      } else if (line.startsWith('#EXTINF:')) {
        const v = Number(line.slice('#EXTINF:'.length).split(',')[0]);
        if (Number.isFinite(v) && v > 0) totalDur += v;
      }
    }
    const approxDur = Math.max(1, Math.round(totalDur || tsFiles.length * targetDur));
    setRelinkHlsManifest(manifestFile);
    setRelinkHlsTsFiles(tsFiles);
    setRelinkDurationHint(approxDur);
    setRelinkHlsSummary(`${manifestFile.name} + ${tsFiles.length} segmentos .ts (~${approxDur}s)`);
  };

  const submitRelink = async () => {
    if (!selectedAsset) return;
    setRelinkError(null);
    try {
      if (relinkMode === 'existing_asset') {
        const useServerDisk =
          relinkSourceOrigin === 'server_disk' || (donorCandidates.length === 0 && serverLocalFiles.length > 0);
        if (useServerDisk) {
          const pickedServer =
            serverLocalFiles.find((i) => i.key === selectedServerKey) ?? serverLocalFiles[0];
          if (!pickedServer) {
            setRelinkError('No hay archivos físicos ni carpetas HLS guardadas en este servidor.');
            return;
          }
          await onRelinkAssetMedia({
            assetId: selectedAsset.id,
            mode: 'server_file',
            serverFileName: pickedServer.kind === 'file' ? pickedServer.fileName : undefined,
            serverHlsSlug: pickedServer.kind === 'hls_folder' ? pickedServer.hlsSlug : undefined,
          });
        } else {
          const chosenId = relinkSourceAssetId || donorCandidates[0]?.id || '';
          if (!chosenId) {
            setRelinkError('No hay otro clip con media válida en el catálogo para transferir.');
            return;
          }
          await onRelinkAssetMedia({
            assetId: selectedAsset.id,
            mode: 'existing_asset',
            sourceAssetId: chosenId,
            deleteSourceAsset: relinkDeleteDonor,
          });
        }
      } else if (relinkMode === 'single_file') {
        if (!relinkFile) {
          setRelinkError('Elige un archivo de video (.mp4, .mov, .webm, .m4v, .ts).');
          return;
        }
        await onRelinkAssetMedia({
          assetId: selectedAsset.id,
          mode: 'single_file',
          file: relinkFile,
          durationSec: relinkDurationHint,
          onProgress: (done, total, name) =>
            setRelinkProgress(`Subiendo parte ${done}/${total}: ${name}`),
        });
      } else if (relinkMode === 'hls_package') {
        if (!relinkHlsManifest || relinkHlsTsFiles.length === 0) {
          setRelinkError('Selecciona el paquete .m3u8 + .ts para re-vincular.');
          return;
        }
        await onRelinkAssetMedia({
          assetId: selectedAsset.id,
          mode: 'hls_package',
          manifestFile: relinkHlsManifest,
          tsFiles: relinkHlsTsFiles,
          durationSec: relinkDurationHint,
          onProgress: (done, total, name) =>
            setRelinkProgress(`Subiendo ${done}/${total}: ${name}`),
        });
      } else {
        const cleanUrl = relinkExternalUrl.trim();
        if (!cleanUrl) {
          setRelinkError('Ingresa la URL HTTP/HTTPS de tu archivo o lista .m3u8.');
          return;
        }
        await onRelinkAssetMedia({
          assetId: selectedAsset.id,
          mode: 'remote_url',
          externalUrl: cleanUrl,
        });
      }
      setShowRelinkPanel(false);
      setRelinkFile(null);
      setRelinkHlsManifest(null);
      setRelinkHlsTsFiles([]);
      setRelinkHlsSummary(null);
      setRelinkSourceAssetId('');
    } catch (err) {
      setRelinkError((err as Error).message);
    } finally {
      setRelinkProgress(null);
    }
  };

  const handleScanFolder = async () => {
    const clean = remoteFolderUrl.trim();
    if (!clean) {
      setRemoteScanError('Ingresa la URL HTTP/HTTPS de tu carpeta en servidor o nube.');
      return;
    }
    setRemoteScanning(true);
    setRemoteScanError(null);
    try {
      const res = await onScanRemoteFolder(clean);
      setRemoteScanItems(res.items);
      if (res.items.length === 0) {
        setRemoteScanError(
          'La carpeta respondió sin subcarpetas con .m3u8 ni archivos de video listados. Verifica que tu servidor tenga autoindex HTTP/JSON activado o pega la URL directa al .m3u8.'
        );
      }
    } catch (err) {
      setRemoteScanError((err as Error).message);
    } finally {
      setRemoteScanning(false);
    }
  };

  const importRemoteScannedItem = async (item: RemoteScanItem) => {
    setRemoteScanError(null);
    await onIngestRemoteMedia({
      title: ingestTitle.trim() || item.title,
      kind: ingestKind,
      category: ingestCategory,
      tags: ingestTags,
      rating: ingestRating,
      externalUrl: item.manifestUrl,
      durationSec: item.durationSec,
      resolution: ingestResolution,
      fps: Number(ingestFps) || undefined,
      frameRateMode: ingestFrameRateMode,
      segmentDurationSec: item.segmentDurationSec || (Number(ingestSegmentSec) || 4),
    });
    setRemoteScanItems((prev) =>
      prev.map((x) => (x.manifestUrl === item.manifestUrl ? { ...x, alreadyInCatalog: true } : x))
    );
  };

  const scanVodLibrary = async () => {
    setVodLibraryError(null);
    setVodLibraryBusy(true);
    try {
      const res = await onScanVodLibrary();
      setVodLibrary(res.items);
      setVodLibraryRoot(res.root);
      setVodLibrarySelected([]);
    } catch (err) {
      setVodLibraryError((err as Error).message);
    } finally {
      setVodLibraryBusy(false);
    }
  };

  const importVodSelection = async () => {
    const slugs = vodLibrarySelected;
    if (slugs.length === 0) {
      setVodLibraryError('Selecciona al menos un clip de la videoteca.');
      return;
    }
    setVodLibraryError(null);
    await onImportVodLibrary({
      slugs,
      kind: ingestKind,
      category: ingestCategory,
      rating: ingestRating,
      tags: ingestTags
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean),
    });
    setVodLibrary((prev) =>
      prev.map((item) =>
        slugs.includes(item.slug)
          ? {
              ...item,
              alreadyInCatalog: true,
              catalogStatus: 'active' as const,
              inCatalogAs: item.title,
            }
          : item
      )
    );
    setVodLibrarySelected([]);
  };

  const vodLibraryVisible = useMemo(() => {
    const q = vodLibrarySearch.trim().toLowerCase();
    return vodLibrary.filter((item) => {
      if (vodLibraryOnlyMissing && item.alreadyInCatalog) return false;
      if (!q) return true;
      return (
        item.title.toLowerCase().includes(q) ||
        item.slug.toLowerCase().includes(q) ||
        (item.metaCategory ?? '').toLowerCase().includes(q)
      );
    });
  }, [vodLibrary, vodLibrarySearch, vodLibraryOnlyMissing]);

  const submitIngest = async (e: React.FormEvent) => {
    e.preventDefault();
    if (ingestMode === 'vod_library') {
      await importVodSelection();
      return;
    }
    if (ingestMode === 'remote_server') {
      const cleanUrl = remoteDirectUrl.trim();
      if (!cleanUrl) {
        setRemoteScanError('Pega la URL directa al archivo o playlist .m3u8, o usa el escáner de carpeta inferior.');
        return;
      }
      setRemoteScanError(null);
      const fallbackTitle =
        ingestTitle.trim() ||
        cleanUrl
          .split(/[?#]/)[0]
          .split('/')
          .filter(Boolean)
          .slice(-2, -1)[0]
          ?.replace(/[-_]+/g, ' ') ||
        'Video Remoto';
      await onIngestRemoteMedia({
        title: fallbackTitle,
        slug: ingestSlug.trim() || undefined,
        kind: ingestKind,
        category: ingestCategory,
        tags: ingestTags,
        rating: ingestRating,
        externalUrl: cleanUrl,
        durationSec: Number(ingestDuration) > 0 ? Number(ingestDuration) : undefined,
        resolution: ingestResolution,
        fps: Number(ingestFps) || undefined,
        frameRateMode: ingestFrameRateMode,
        segmentDurationSec: Number(ingestSegmentSec) || 4,
      });
      setRemoteDirectUrl('');
      setIngestTitle('');
      setIngestSlug('');
      setShowIngestForm(false);
      return;
    }

    if (ingestMode === 'hls_package') {
      if (!hlsPkgManifest || hlsPkgTsFiles.length === 0) {
        setHlsPkgError('Selecciona la carpeta o archivos .m3u8 + .ts antes de registrar.');
        return;
      }
      setHlsPkgError(null);
      try {
        await onIngestHlsPackage({
          title: ingestTitle,
          slug: ingestSlug.trim() || undefined,
          kind: ingestKind,
          category: ingestCategory,
          tags: ingestTags,
          rating: ingestRating,
          durationSec: Number(ingestDuration) || undefined,
          resolution: ingestResolution,
          fps: Number(ingestFps) || undefined,
          frameRateMode: ingestFrameRateMode,
          segmentDurationSec: Number(ingestSegmentSec) || 4,
          manifestFile: hlsPkgManifest,
          tsFiles: hlsPkgTsFiles,
          onProgress: (done, total, name) =>
            setHlsUploadProgress(`Subiendo ${done}/${total}: ${name}`),
        });
      } finally {
        setHlsUploadProgress(null);
      }
      setIngestTitle('');
      setIngestSlug('');
      setHlsPkgManifest(null);
      setHlsPkgTsFiles([]);
      setHlsPkgSummary(null);
      setShowIngestForm(false);
      return;
    }

    const fd = new FormData();
    fd.append('title', ingestTitle);
    if (ingestSlug.trim()) fd.append('slug', ingestSlug.trim());
    fd.append('kind', ingestKind);
    fd.append('category', ingestCategory);
    fd.append('tags', ingestTags);
    fd.append('rating', ingestRating);
    fd.append('durationSec', ingestDuration);
    fd.append('resolution', ingestResolution);
    fd.append('fps', ingestFps);
    fd.append('frameRateMode', ingestFrameRateMode);
    fd.append('segmentDurationSec', ingestSegmentSec);
    if (ingestFile) fd.append('file', ingestFile);
    await onIngest(fd);
    setIngestTitle('');
    setIngestSlug('');
    setIngestFile(null);
    setShowIngestForm(false);
  };

  const saveInspectorMeta = async () => {
    if (!selectedAsset) return;
    await onRenameAsset({
      assetId: selectedAsset.id,
      title: editTitle,
      slug: editSlug,
      kind: editKind,
      category: editCategory,
      tags: editTags,
      rating: editRating,
      durationSec: Number(editDuration) > 0 ? Number(editDuration) : selectedAsset.durationSec,
    });
  };

  const openMetaEditor = (asset: MediaAsset) => {
    setSelectedAssetId(asset.id);
    setMetaDraft({
      assetId: asset.id,
      title: asset.title,
      slug: asset.slug,
      kind: asset.kind,
      category: asset.category,
      tags: [...asset.tags],
      rating: asset.rating,
      durationSec: String(asset.durationSec),
    });
    setMetaNewTag('');
    setMetaError(null);
  };

  const addMetaTag = () => {
    const value = metaNewTag.trim();
    if (!value) return;
    setMetaDraft((prev) =>
      prev ? { ...prev, tags: Array.from(new Set([...prev.tags, value])) } : prev
    );
    setMetaNewTag('');
  };

  const saveMetaDraft = async () => {
    if (!metaDraft) return;
    if (!metaDraft.title.trim()) {
      setMetaError('El título del clip es obligatorio.');
      return;
    }
    if (!metaDraft.slug.trim()) {
      setMetaError('El ID / slug es obligatorio.');
      return;
    }
    setMetaSaving(true);
    setMetaError(null);
    const ok = await onRenameAsset({
      assetId: metaDraft.assetId,
      title: metaDraft.title.trim(),
      slug: metaDraft.slug.trim(),
      kind: metaDraft.kind,
      category: metaDraft.category,
      tags: metaDraft.tags,
      rating: metaDraft.rating,
      durationSec: Number(metaDraft.durationSec) > 0 ? Number(metaDraft.durationSec) : undefined,
    });
    setMetaSaving(false);
    if (ok) {
      setMetaDraft(null);
      setMetaNewTag('');
    } else {
      setMetaError('No se pudo guardar. Revisa el ID / slug (puede estar duplicado) e intenta de nuevo.');
    }
  };

  useEffect(() => {
    if (!metaDraft) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMetaDraft(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [metaDraft]);

  const selectedNode = useMemo(
    () => draftNodes.find((n) => n.id === selectedNodeId) ?? draftNodes[0],
    [draftNodes, selectedNodeId]
  );

  const selectedSeg = useMemo(
    () => draftSegments.find((s) => s.id === selectedSegId) ?? draftSegments[0],
    [draftSegments, selectedSegId]
  );

  const selectedHidden = useMemo(
    () => draftHiddenRanges.find((h) => h.id === selectedHiddenId) ?? draftHiddenRanges[0],
    [draftHiddenRanges, selectedHiddenId]
  );

  const hiddenStats = useMemo(
    () =>
      computeEditedClipStats(markerAsset?.durationSec ?? 0, {
        assetId: markerAsset?.id ?? '',
        segments: draftSegments,
        nodes: draftNodes,
        hiddenRanges: draftHiddenRanges,
        updatedAt: '',
      }),
    [draftHiddenRanges, draftSegments, draftNodes, markerAsset?.durationSec]
  );

  const isMarkerDirty = useMemo(() => {
    if (!markerAsset) return false;
    const saved = state.cues[markerAsset.id];
    const savedSegs = saved?.segments ?? [];
    const savedNodes = saved?.nodes ?? [];
    const savedHidden = saved?.hiddenRanges ?? [];
    const savedBounds = saved?.boundaries ?? null;
    return (
      JSON.stringify(draftSegments) !== JSON.stringify(savedSegs) ||
      JSON.stringify(draftNodes) !== JSON.stringify(savedNodes) ||
      JSON.stringify(draftHiddenRanges) !== JSON.stringify(savedHidden) ||
      JSON.stringify(draftBoundaries) !== JSON.stringify(savedBounds)
    );
  }, [markerAsset?.id, state.cues, draftSegments, draftNodes, draftHiddenRanges, draftBoundaries]);

  const draftSignature = useMemo(
    () =>
      JSON.stringify({
        assetId: markerAsset?.id ?? '',
        segments: draftSegments,
        nodes: draftNodes,
        hiddenRanges: draftHiddenRanges,
        boundaries: draftBoundaries,
      }),
    [markerAsset?.id, draftSegments, draftNodes, draftHiddenRanges, draftBoundaries]
  );

  // While switching assets, the drafts still belong to the previous clip for one render.
  // Do not stamp them with the new asset id (that would save clip A's cuts into clip B).
  const markerAssetJustChanged = lastLoadedMarkerAssetIdRef.current !== (markerAsset?.id ?? '');
  const hasUnsavedMarkerChanges =
    !markerAssetJustChanged && isMarkerDirty && draftSignature !== lastSentMarkerSignatureRef.current;
  if (!markerAssetJustChanged) {
    isMarkerDirtyRef.current = hasUnsavedMarkerChanges;
  }

  const addQuickNode = (atOverrideSec?: number, nodeType: CueNode['type'] = 'ad_break') => {
    if (!markerAsset) return;
    const defaultAt = roundSec(markerAsset.durationSec / 2);
    const atSec = roundSec(
      Math.max(0.05, Math.min(Math.max(0.1, markerAsset.durationSec - 0.05), atOverrideSec ?? defaultAt))
    );
    const pod = state.ad.pods[0];
    const next: CueNode = {
      id: `node-${Date.now().toString().slice(-5)}`,
      atSec,
      type: nodeType,
      podId: nodeType === 'ad_break' ? pod?.id : undefined,
      durationSec: nodeType === 'ad_break' ? (pod?.targetDurationSec ?? 90) : 15,
      scte35EventId:
        nodeType === 'ad_break' && pod ? String(pod.scte35.spliceEventId) : undefined,
      note: nodeType === 'ad_break' ? 'Corte comercial no destructivo' : 'Slate / Espacio técnico',
    };
    setDraftNodes((prev) => [...prev, next].sort((a, b) => a.atSec - b.atSec));
    setSelectedMarkerKind('node');
    setSelectedNodeId(next.id);
  };

  const markerFpsSafe =
    markerAsset && markerAsset.fps > 0 && Number.isFinite(markerAsset.fps) ? markerAsset.fps : 30;

  const continueFromSegment = (seg: VirtualSegment) => {
    const endSec = roundSec(seg.outSec);
    setMarkerPlaying(false);
    if (markerVideoRef.current) safePauseVideo(markerVideoRef.current);
    seekMarker(endSec);
    setMarkInSec(endSec);
    setSelectedMarkerKind('segment');
    setSelectedSegId(seg.id);
  };

  const nudgeSegmentBoundary = (segId: string, field: 'inSec' | 'outSec', deltaFrames: number) => {
    if (!markerAsset) return;
    const fps = markerFpsSafe;
    setDraftSegments((prev) =>
      prev.map((s) => {
        if (s.id !== segId) return s;
        const frameIndex =
          deltaFrames > 0
            ? Math.floor(s[field] * fps + 1e-6) + deltaFrames
            : Math.ceil(s[field] * fps - 1e-6) + deltaFrames;
        const next = roundSec(frameIndex / fps);
        if (field === 'inSec') {
          return { ...s, inSec: Math.max(0, Math.min(next, roundSec(s.outSec - 1 / fps))) };
        }
        return {
          ...s,
          outSec: Math.min(markerAsset.durationSec, Math.max(next, roundSec(s.inSec + 1 / fps))),
        };
      })
    );
  };

  const alignSegmentInToPrevious = (segId: string) => {
    setDraftSegments((prev) => {
      const sorted = [...prev].sort((a, b) => a.inSec - b.inSec);
      const idx = sorted.findIndex((s) => s.id === segId);
      if (idx <= 0) return prev;
      const prevSeg = sorted[idx - 1];
      const target = sorted[idx];
      const nextIn = roundSec(Math.min(prevSeg.outSec, Math.max(0, target.outSec - 0.04)));
      return prev.map((s) => (s.id === segId ? { ...s, inSec: nextIn } : s));
    });
  };

  const chainNextSegment = (segId: string) => {
    setDraftSegments((prev) => {
      const sorted = [...prev].sort((a, b) => a.inSec - b.inSec);
      const idx = sorted.findIndex((s) => s.id === segId);
      if (idx < 0 || idx >= sorted.length - 1) return prev;
      const cur = sorted[idx];
      const next = sorted[idx + 1];
      const nextIn = roundSec(Math.min(cur.outSec, Math.max(0, next.outSec - 0.04)));
      return prev.map((s) => (s.id === next.id ? { ...s, inSec: nextIn } : s));
    });
  };

  const startHiddenRangeDrag = (
    e: React.PointerEvent,
    hidden: HiddenRange,
    mode: 'move' | 'left' | 'right'
  ) => {
    e.stopPropagation();
    setSelectedMarkerKind('hidden');
    setSelectedHiddenId(hidden.id);
    setDragOp({
      kind: 'hidden',
      id: hidden.id,
      mode,
      startX: e.clientX,
      origStart: hidden.startSec,
      origEnd: hidden.endSec,
    });
  };

  const addQuickSegment = (rangeOverride?: { inSec: number; outSec: number }) => {
    if (!markerAsset) return;
    const sorted = [...draftSegments].sort((a, b) => a.inSec - b.inSec);
    let inSec: number;
    let outSec: number;

    if (rangeOverride) {
      inSec = roundSec(Math.max(0, Math.min(markerAsset.durationSec - 0.05, rangeOverride.inSec)));
      outSec = roundSec(Math.max(inSec + 0.05, Math.min(markerAsset.durationSec, rangeOverride.outSec)));
    } else {
      const playhead = roundSec(Math.max(0, Math.min(markerAsset.durationSec, playheadSec)));
      let base = playhead;
      // Sin solape: si la pausa cae dentro de un segmento, el nuevo arranca en su final.
      for (let guard = 0; guard < 64; guard += 1) {
        const hit = sorted.find((s) => base >= s.inSec - 1e-6 && base < s.outSec - 1e-6);
        if (!hit) break;
        base = roundSec(hit.outSec);
      }
      inSec = base;
      const nextIn = sorted.find((s) => s.inSec > inSec + 1e-6)?.inSec;
      const hardEnd =
        nextIn !== undefined ? Math.min(markerAsset.durationSec, nextIn) : markerAsset.durationSec;
      outSec = roundSec(Math.min(hardEnd, inSec + 300));
      if (outSec <= inSec + 0.04) return;
    }

    const next: VirtualSegment = {
      id: `seg-${Date.now().toString().slice(-5)}`,
      label: `Seg ${draftSegments.length + 1}`,
      inSec,
      outSec,
      kind: 'episode_part',
    };
    setDraftSegments((prev) => insertSegmentWithoutOverlap(prev, next));
    setSelectedMarkerKind('segment');
    setSelectedSegId(next.id);
  };

  const segmentOverlaps = findSegmentOverlaps(draftSegments);

  const fixSegmentOverlaps = () => {
    setDraftSegments((prev) => {
      const sorted = [...prev].sort((a, b) => a.inSec - b.inSec || a.outSec - b.outSec);
      const fixed: VirtualSegment[] = [];
      let coveredUntil = -Infinity;
      for (const segment of sorted) {
        const inSec = roundSec(Math.max(segment.inSec, coveredUntil));
        if (segment.outSec - inSec < 0.04) continue;
        fixed.push(inSec === segment.inSec ? segment : { ...segment, inSec });
        coveredUntil = Math.max(coveredUntil, segment.outSec);
      }
      return fixed;
    });
  };

  const addQuickHiddenRange = (
    preset?: 'start' | 'middle' | 'end' | 'from_start_to_playhead' | 'from_playhead_to_end' | 'between_in_playhead'
  ) => {
    if (!markerAsset) return;
    const total = markerAsset.durationSec;
    const curSec = roundSec(Math.max(0, Math.min(total, playheadSec)));
    let startSec = 0;
    let endSec = Math.min(total, 15);
    let label = 'Tramo oculto';

    if (preset === 'from_start_to_playhead') {
      startSec = 0;
      endSec = roundSec(Math.max(0.05, curSec));
      label = 'Ocultar inicio hasta pausa';
    } else if (preset === 'from_playhead_to_end') {
      startSec = roundSec(Math.min(Math.max(0, total - 0.05), curSec));
      endSec = total;
      label = 'Ocultar pausa hasta final';
    } else if (preset === 'between_in_playhead' && markInSec !== null) {
      const a = Math.min(markInSec, curSec);
      const b = Math.max(markInSec, curSec);
      startSec = roundSec(Math.max(0, Math.min(total - 0.05, a)));
      endSec = roundSec(Math.max(startSec + 0.05, Math.min(total, b)));
      label = `Oculto ${formatSecCompact(startSec)}–${formatSecCompact(endSec)}`;
      setMarkInSec(null);
    } else if (preset === 'start' || (!preset && draftHiddenRanges.length === 0)) {
      startSec = 0;
      endSec = Math.min(total, Math.max(5, Math.min(30, Math.round(total * 0.05))));
      label = 'Ocultar inicio';
    } else if (preset === 'end') {
      const span = Math.max(5, Math.min(30, Math.round(total * 0.05)));
      startSec = Math.max(0, total - span);
      endSec = total;
      label = 'Ocultar final';
    } else {
      const span = Math.max(5, Math.min(30, Math.round(total * 0.05)));
      const center = roundSec(Math.min(Math.max(0, total - span), curSec));
      startSec = center;
      endSec = roundSec(Math.min(total, center + span));
      label = `Tramo oculto ${draftHiddenRanges.length + 1}`;
    }

    const next: HiddenRange = {
      id: `hide-${Date.now().toString().slice(-5)}`,
      label,
      startSec,
      endSec,
    };
    setDraftHiddenRanges((prev) => [...prev, next].sort((a, b) => a.startSec - b.startSec));
    setSelectedMarkerKind('hidden');
    setSelectedHiddenId(next.id);
  };

  // Interleaved list of segments, nodes, and hidden ranges for Screen 02 bottom-left
  const combinedTimelineItems = useMemo(() => {
    const items: Array<
      | { kind: 'segment'; sortAt: number; seg: VirtualSegment }
      | { kind: 'node'; sortAt: number; node: CueNode }
      | { kind: 'hidden'; sortAt: number; hidden: HiddenRange }
    > = [
      ...draftSegments.map((seg) => ({ kind: 'segment' as const, sortAt: seg.inSec, seg })),
      ...draftNodes.map((node) => ({ kind: 'node' as const, sortAt: node.atSec, node })),
      ...draftHiddenRanges.map((hidden) => ({ kind: 'hidden' as const, sortAt: hidden.startSec, hidden })),
    ];
    return items.sort((a, b) => a.sortAt - b.sortAt);
  }, [draftSegments, draftNodes, draftHiddenRanges]);

  const assetStatusBadge = (asset: MediaAsset) => {
    if (asset.status === 'purged') {
      return { label: 'ELIMINADO', cls: 'bg-slate-700 text-white' };
    }
    if (asset.status === 'archived') {
      return { label: 'ARCHIVADO', cls: 'bg-amber-600 text-white' };
    }
    if (asset.mediaMissing) {
      return { label: 'ARCHIVO FALTANTE', cls: 'bg-red-600 text-white' };
    }
    if (asset.tags.length === 0) {
      return { label: 'NEEDS TAGS', cls: 'bg-amber-400 text-slate-950' };
    }
    const ageMs = Date.now() - new Date(asset.ingestedAt).getTime();
    if (ageMs < 3600_000) {
      return { label: 'NEW', cls: 'bg-orange-600 text-white' };
    }
    return { label: 'READY', cls: 'bg-emerald-600 text-white' };
  };

  const assetHlsBadge = (asset: MediaAsset) => {
    if (asset.status === 'purged') {
      return {
        label: 'Contenido eliminado · registro histórico',
        cls: 'bg-slate-200 dark:bg-slate-800 border border-slate-400/60 text-slate-700 dark:text-slate-300',
      };
    }
    if (asset.status === 'archived') {
      return {
        label: `No disponible desde ${formatArchiveDate(asset.archivedAt)}`,
        cls: 'bg-amber-100 dark:bg-amber-950/60 border border-amber-400/60 text-amber-800 dark:text-amber-300',
      };
    }
    if (asset.mediaMissing) {
      return {
        label: 'Sin archivo',
        cls: 'bg-red-500/10 border border-red-400/50 text-red-700 dark:text-red-300',
      };
    }
    if (asset.storageOrigin === 'remote_hls') {
      const segTxt = asset.hlsSegmentsCount ? `${asset.hlsSegmentsCount} segs` : 'HLS';
      return {
        label: `Nube / Servidor · ${segTxt}`,
        cls: 'bg-sky-100 dark:bg-sky-950/60 border border-sky-400/60 text-sky-800 dark:text-sky-300',
      };
    }
    if (asset.storageOrigin === 'remote_file') {
      return {
        label: 'URL Externa',
        cls: 'bg-sky-100 dark:bg-sky-950/60 border border-sky-400/60 text-sky-800 dark:text-sky-300',
      };
    }
    if (asset.hlsStatus === 'ready') {
      const segTxt = asset.hlsSegmentsCount ? `${asset.hlsSegmentsCount}×${asset.segmentDurationSec ?? 4}s` : 'OK';
      return {
        label: asset.hlsPresegmentedBy === 'imported' ? `HLS Importado · ${segTxt}` : `HLS Listo · ${segTxt}`,
        cls: 'bg-emerald-100 dark:bg-emerald-950/60 border border-emerald-400/60 text-emerald-800 dark:text-emerald-300',
      };
    }
    if (asset.hlsStatus === 'processing') {
      return {
        label: `Segmentando ${asset.hlsProgressPct ?? 0}%`,
        cls: 'bg-blue-100 dark:bg-blue-950/60 border border-blue-400/60 text-blue-800 dark:text-blue-300 animate-pulse',
      };
    }
    if (asset.hlsStatus === 'queued') {
      return {
        label: 'En cola HLS...',
        cls: 'bg-indigo-100 dark:bg-indigo-950/60 border border-indigo-400/60 text-indigo-800 dark:text-indigo-300',
      };
    }
    if (asset.hlsStatus === 'error') {
      return {
        label: 'Error HLS',
        cls: 'bg-red-100 dark:bg-red-950/60 border border-red-400/60 text-red-800 dark:text-red-300',
      };
    }
    return null;
  };

  const metaAsset = metaDraft
    ? state.sources.find((a) => a.id === metaDraft.assetId) ?? null
    : null;

  return (
    <div className="flex-1 min-h-0 flex flex-col gap-2">
      {/* Contextual Step Action Bar */}
      <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 rounded-[3px] bg-white dark:bg-[#131924] px-3 py-1.5 text-xs text-slate-700 dark:text-slate-200 border border-slate-300 dark:border-[#232D3E] transition-colors">
        <div className="flex flex-wrap items-center gap-2">
          {subTab === 'ingest' && (
            <>
              <span className="font-semibold text-slate-950 dark:text-white">Paso 1 de 6:</span>
              <span>Ingesta de Medios, Renombrado Seguro y Metadatos</span>
            </>
          )}
          {subTab === 'library' && (
            <>
              <span className="font-semibold text-slate-950 dark:text-white">
                Canal: {state.metadataConfig.channelName}
              </span>
              <span className="text-slate-400">|</span>
              <span className="font-mono text-slate-600 dark:text-slate-300">
                {state.sources.length} Clips (lab/sources.json)
              </span>
            </>
          )}
          {subTab === 'marker' && markerAsset && (
            <>
              <span className="font-semibold text-slate-950 dark:text-white">Paso 2 de 6:</span>
              <span>Nodos No Destructivos y Segmentos Virtuales</span>
              <span className="text-slate-400">|</span>
              <span className="font-mono text-amber-700 dark:text-amber-300">
                Activo: {markerAsset.title} ({formatDuration(markerAsset.durationSec)} / {markerAsset.durationSec}s)
              </span>
            </>
          )}
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {subTab === 'ingest' && (
            <>
              <button
                type="button"
                disabled={busy || !selectedAsset}
                onClick={saveInspectorMeta}
                className="rounded bg-[#2F6FED] px-3 py-1.5 font-semibold text-white hover:bg-blue-500 disabled:opacity-50 whitespace-nowrap"
              >
                Guardar Metadatos del Clip
              </button>
              <button
                type="button"
                onClick={() => {
                  if (selectedAsset) setMarkerAssetId(selectedAsset.id);
                  onChangeSubTab('marker');
                }}
                className="rounded bg-[#2E8B57] px-3 py-1.5 font-semibold text-white hover:bg-emerald-600 whitespace-nowrap"
              >
                Siguiente: Marcador de Nodos
              </button>
            </>
          )}
          {subTab === 'library' && (
            <>
              <button
                type="button"
                onClick={() => {
                  setShowIngestForm(true);
                  onChangeSubTab('ingest');
                }}
                className="rounded bg-[#2F6FED] px-3 py-1.5 font-semibold text-white hover:bg-blue-500 whitespace-nowrap"
              >
                + Ingestar Nuevo Clip
              </button>
              <button
                type="button"
                onClick={() => {
                  if (selectedAsset) setMarkerAssetId(selectedAsset.id);
                  onChangeSubTab('marker');
                }}
                className="rounded bg-slate-600 dark:bg-[#4A5363] px-3 py-1.5 font-semibold text-white hover:bg-slate-700 dark:hover:bg-slate-600 whitespace-nowrap"
              >
                Abrir en Marcador
              </button>
            </>
          )}
          {subTab === 'marker' && markerAsset && (
            <>
              {hasUnsavedMarkerChanges && (
                <span className="rounded px-2 py-1 font-mono text-[11px] font-semibold bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 border border-amber-400/70">
                  Cambios sin guardar
                </span>
              )}
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  lastSentMarkerSignatureRef.current = draftSignature;
                  void onSaveCues(markerAsset.id, draftSegments, draftNodes, draftHiddenRanges, draftBoundaries ?? undefined);
                }}
                className="rounded bg-[#2F6FED] px-3 py-1.5 font-semibold text-white hover:bg-blue-500 disabled:opacity-50 whitespace-nowrap"
              >
                Guardar Preparación del Clip
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={async () => {
                  if (hasUnsavedMarkerChanges) {
                    lastSentMarkerSignatureRef.current = draftSignature;
                    await onSaveCues(markerAsset.id, draftSegments, draftNodes, draftHiddenRanges, draftBoundaries ?? undefined);
                  }
                  onGoNextStep();
                }}
                className="rounded bg-[#2E8B57] px-3 py-1.5 font-semibold text-white hover:bg-emerald-600 disabled:opacity-50 whitespace-nowrap"
              >
                Siguiente: Ventanas Avail
              </button>
            </>
          )}
        </div>
      </div>

      {/* SCREEN 1: INGEST & CLIP CATALOG (01_upload) */}
      {subTab === 'ingest' && (
        <div className="flex-1 min-h-0 grid grid-cols-1 gap-2 lg:grid-cols-12 lg:overflow-hidden">
          {/* Left Column: Upload Queue + Files Table */}
          <div className="lg:col-span-7 flex flex-col gap-2 min-h-0 overflow-hidden">
            {/* Upload Dropzone Panel */}
            <div className="shrink-0 flex flex-col max-h-[48vh] overflow-hidden rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-[#F4F7FB] dark:bg-[#0F141C] text-slate-900 dark:text-slate-100">
              <div className="shrink-0 flex items-center justify-between bg-[#DFE5EE] dark:bg-[#161D28] px-3 py-1.5 text-[11px] font-bold tracking-wider text-slate-900 dark:text-slate-100 uppercase border-b border-slate-300 dark:border-[#232D3E]">
                <span>Cola de Subida e Ingesta</span>
                <button
                  type="button"
                  onClick={() => setShowIngestForm((v) => !v)}
                  className="rounded-[3px] bg-[#2F6FED] px-2.5 py-0.5 text-[11px] font-semibold normal-case text-white hover:bg-blue-500"
                >
                  {showIngestForm ? 'Ocultar Formulario' : '+ Alta Manual / Archivo'}
                </button>
              </div>

              <div className="flex-1 min-h-0 overflow-y-auto p-3 space-y-2">
                {!showIngestForm ? (
                  <div className="space-y-2">
                    <label
                      onDragOver={(e) => {
                        e.preventDefault();
                        setDragOver(true);
                      }}
                      onDragLeave={() => setDragOver(false)}
                      onDrop={(e) => {
                        e.preventDefault();
                        setDragOver(false);
                        const droppedList = e.dataTransfer.files;
                        if (droppedList && droppedList.length > 1) {
                          void handleHlsPackageFilesPick(droppedList);
                        } else if (droppedList?.[0]) {
                          handleFilePick(droppedList[0]);
                        }
                      }}
                      className={`flex cursor-pointer flex-col items-center justify-center rounded-[3px] border-2 border-dashed px-4 py-3.5 text-center transition-colors ${
                        dragOver
                          ? 'border-blue-600 bg-blue-50 dark:bg-blue-950/40'
                          : 'border-slate-400 dark:border-[#2C384D] bg-[#E8EDF4] dark:bg-[#0B0F16] hover:border-slate-600 dark:hover:border-slate-400'
                      }`}
                    >
                      <Upload className="mb-1.5 h-5 w-5 text-slate-600 dark:text-slate-400" />
                      <span className="text-xs sm:text-sm font-medium text-slate-800 dark:text-slate-200">
                        Arrastra un Video Completo (.mp4/.mov/.ts) o lote HLS (.m3u8 + .ts)
                      </span>
                      <span className="mt-1 text-[11px] text-slate-600 dark:text-slate-400">
                        Al subir un video completo se pre-segmenta en <span className="font-mono text-emerald-700 dark:text-emerald-400">vod-lab/&lt;slug&gt;/hls/</span> y el master pasa a <span className="font-mono text-blue-700 dark:text-blue-400">media-masters/</span>
                      </span>
                      <input
                        type="file"
                        accept=".mp4,.webm,.mov,.m4v,.ts"
                        onChange={(e) => {
                          handleFilePick(e.target.files?.[0] ?? null);
                          e.currentTarget.value = '';
                        }}
                        className="sr-only"
                      />
                    </label>
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                      <input
                        ref={ingestHlsDirInputRef}
                        type="file"
                        multiple
                        {...({ webkitdirectory: '', directory: '' } as React.InputHTMLAttributes<HTMLInputElement>)}
                        onChange={(e) => {
                          if (e.target.files && e.target.files.length > 0) {
                            void handleHlsPackageFilesPick(e.target.files);
                          }
                          e.currentTarget.value = '';
                        }}
                        className="hidden"
                      />
                      <button
                        type="button"
                        onClick={() => ingestHlsDirInputRef.current?.click()}
                        className="inline-flex cursor-pointer items-center gap-1.5 rounded border border-emerald-600/70 bg-emerald-50 dark:bg-emerald-950/50 px-3 py-1.5 font-semibold text-emerald-900 dark:text-emerald-200 shadow-xs transition-all hover:bg-emerald-100 dark:hover:bg-emerald-900/70 hover:border-emerald-500 active:translate-y-px"
                      >
                        <FolderPlus className="h-3.5 w-3.5" />
                        Subir Carpeta Pre-segmentada (.m3u8 + .ts)
                      </button>

                      <input
                        ref={ingestHlsFilesInputRef}
                        type="file"
                        multiple
                        accept=".m3u8,.ts"
                        onChange={(e) => {
                          if (e.target.files && e.target.files.length > 0) {
                            void handleHlsPackageFilesPick(e.target.files);
                          }
                          e.currentTarget.value = '';
                        }}
                        className="hidden"
                      />
                      <button
                        type="button"
                        onClick={() => ingestHlsFilesInputRef.current?.click()}
                        className="inline-flex cursor-pointer items-center gap-1.5 rounded border border-slate-400 dark:border-slate-500 bg-white dark:bg-[#232A36] px-3 py-1.5 font-semibold text-slate-800 dark:text-slate-100 shadow-xs transition-all hover:bg-slate-100 dark:hover:bg-[#313A4B] hover:border-slate-500 active:translate-y-px"
                      >
                        Seleccionar archivos .m3u8 + .ts
                      </button>

                      <button
                        type="button"
                        onClick={() => {
                          setIngestMode('vod_library');
                          setShowIngestForm(true);
                        }}
                        className="inline-flex cursor-pointer items-center gap-1.5 rounded border border-indigo-600/70 bg-indigo-50 dark:bg-indigo-950/50 px-3 py-1.5 font-semibold text-indigo-900 dark:text-indigo-200 shadow-xs transition-all hover:bg-indigo-100 dark:hover:bg-indigo-900/70 hover:border-indigo-500 active:translate-y-px"
                      >
                        <Tv className="h-3.5 w-3.5" />
                        Usar Videoteca del Servidor
                      </button>

                      <button
                        type="button"
                        onClick={() => {
                          setIngestMode('remote_server');
                          setShowIngestForm(true);
                        }}
                        className="inline-flex cursor-pointer items-center gap-1.5 rounded border border-sky-600/70 bg-sky-50 dark:bg-sky-950/50 px-3 py-1.5 font-semibold text-sky-900 dark:text-sky-200 shadow-xs transition-all hover:bg-sky-100 dark:hover:bg-sky-900/70 hover:border-sky-500 active:translate-y-px"
                      >
                        <Cloud className="h-3.5 w-3.5" />
                        Conectar Servidor Externo / Nube
                      </button>
                    </div>
                  </div>
                ) : (
                  <form onSubmit={submitIngest} className="space-y-3 text-xs">
                    <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                      <label className="block">
                        <span className="font-semibold text-slate-700 dark:text-slate-300">Título Broadcast</span>
                        <input
                          type="text"
                          required={ingestMode === 'single' || ingestMode === 'hls_package'}
                          value={ingestTitle}
                          onChange={(e) => setIngestTitle(e.target.value)}
                          placeholder={
                            ingestMode === 'remote_server'
                              ? 'Opcional (toma el nombre desde la URL)'
                              : ingestMode === 'vod_library'
                                ? 'Opcional: usa el título de cada carpeta'
                                : 'Ej. Especial Cultural — Estreno'
                          }
                          className="mt-1 w-full rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#131820] px-2.5 py-1.5 text-slate-900 dark:text-slate-100"
                        />
                      </label>
                      <label className="block">
                        <span className="font-semibold text-slate-700 dark:text-slate-300">Slug / Carpeta vod-lab</span>
                        <input
                          type="text"
                          value={ingestSlug}
                          onChange={(e) => setIngestSlug(e.target.value)}
                          placeholder="auto-desde-titulo"
                          className="mt-1 w-full rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#131820] px-2.5 py-1.5 font-mono text-slate-900 dark:text-slate-100"
                        />
                      </label>
                    </div>
                    <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                      <label className="block">
                        <span className="font-semibold text-slate-700 dark:text-slate-300">Tipo</span>
                        <select
                          value={ingestKind}
                          onChange={(e) => setIngestKind(e.target.value as MediaKind)}
                          className="mt-1 w-full rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#131820] px-2 py-1.5 text-slate-900 dark:text-slate-100"
                        >
                          {KINDS.map((k) => (
                            <option key={k} value={k}>
                              {mediaKindLabel(k)}
                            </option>
                          ))}
                        </select>
                      </label>
                      {ingestMode !== 'vod_library' && (
                        <label className="block">
                          <span className="font-semibold text-slate-700 dark:text-slate-300">
                            Duración (s){' '}
                            <span className="font-normal text-slate-500 dark:text-slate-400">
                              — opcional, automática
                            </span>
                          </span>
                          <input
                            type="number"
                            min={1}
                            placeholder="Se detecta del archivo"
                            value={ingestDuration}
                            onChange={(e) => setIngestDuration(e.target.value)}
                            className="mt-1 w-full rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#131820] px-2 py-1.5 font-mono text-slate-900 dark:text-slate-100 tabular-nums"
                          />
                          <span className="mt-0.5 block text-[10px] text-slate-500 dark:text-slate-400">
                            Se calcula al elegir el archivo o leer el manifiesto. Solo escríbela si quieres
                            forzar un recorte.
                          </span>
                        </label>
                      )}
                      <label className="block">
                        <span className="font-semibold text-slate-700 dark:text-slate-300">Categoría</span>
                        <CategorySelect
                          value={ingestCategory}
                          options={categoryOptions}
                          onChange={setIngestCategory}
                          className="mt-1 w-full rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#131820] px-2 py-1.5 text-slate-900 dark:text-slate-100"
                          inputClassName="w-full rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#131820] px-2 py-1.5 text-slate-900 dark:text-slate-100"
                        />
                      </label>
                      <label className="block">
                        <span className="font-semibold text-slate-700 dark:text-slate-300">Rating</span>
                        <select
                          value={ingestRating}
                          onChange={(e) => setIngestRating(e.target.value as ContentRating)}
                          className="mt-1 w-full rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#131820] px-2 py-1.5 text-slate-900 dark:text-slate-100"
                        >
                          {RATINGS.map((r) => (
                            <option key={r} value={r}>
                              {r}
                            </option>
                          ))}
                        </select>
                      </label>
                    </div>
                    <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                      <label className="block">
                        <span className="font-semibold text-slate-700 dark:text-slate-300">Resolución</span>
                        <select
                          value={ingestResolution}
                          onChange={(e) => setIngestResolution(e.target.value)}
                          className="mt-1 w-full rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#131820] px-2 py-1.5 font-mono text-slate-900 dark:text-slate-100"
                        >
                          <option value="1280x720">1280x720 (720p)</option>
                          <option value="1920x1080">1920x1080 (1080p)</option>
                          <option value="854x480">854x480 (480p)</option>
                        </select>
                      </label>
                      <label className="block">
                        <span className="font-semibold text-slate-700 dark:text-slate-300">FPS</span>
                        <select
                          value={ingestFps}
                          onChange={(e) => setIngestFps(e.target.value)}
                          className="mt-1 w-full rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#131820] px-2 py-1.5 font-mono text-slate-900 dark:text-slate-100"
                        >
                          <option value="30">30 fps</option>
                          <option value="29.97">29.97 fps</option>
                          <option value="24">24 fps</option>
                          <option value="60">60 fps</option>
                        </select>
                      </label>
                      <label className="block">
                        <span className="font-semibold text-slate-700 dark:text-slate-300">Modo FPS</span>
                        <select
                          value={ingestFrameRateMode}
                          onChange={(e) => setIngestFrameRateMode(e.target.value as FrameRateMode)}
                          className="mt-1 w-full rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#131820] px-2 py-1.5 font-mono text-slate-900 dark:text-slate-100"
                        >
                          <option value="CFR">CFR (Constante)</option>
                          <option value="VFR">VFR (Variable)</option>
                        </select>
                      </label>
                      <label className="block">
                        <span className="font-semibold text-slate-700 dark:text-slate-300">Segmento (s)</span>
                        <select
                          value={ingestSegmentSec}
                          onChange={(e) => setIngestSegmentSec(e.target.value)}
                          className="mt-1 w-full rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#131820] px-2 py-1.5 font-mono text-slate-900 dark:text-slate-100"
                        >
                          <option value="2">2s</option>
                          <option value="4">4s</option>
                          <option value="6">6s</option>
                          <option value="8">8s</option>
                        </select>
                      </label>
                    </div>
                    {(ingestResolution !== channelTargetRes ||
                      Math.abs(Number(ingestFps) - channelTargetFps) > 0.05 ||
                      ingestFrameRateMode !== channelTargetRateMode ||
                      Number(ingestSegmentSec) !== channelTargetSeg) && (
                      <div className="flex items-center gap-1.5 rounded border border-amber-400/70 bg-amber-50 dark:bg-amber-950/40 px-2.5 py-1.5 text-[11px] text-amber-900 dark:text-amber-200">
                        <AlertTriangle className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400 shrink-0" />
                        <span>
                          Este archivo difiere del perfil maestro del canal ({channelTargetRes} · {channelTargetFps}fps{' '}
                          {channelTargetRateMode} · {channelTargetSeg}s). Recomendado normalizar antes de emitir.
                        </span>
                      </div>
                    )}
                    <div className="rounded border border-slate-300 dark:border-[#333C4D] bg-white dark:bg-[#131820] p-2.5 space-y-2.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => setIngestMode('single')}
                          className={`cursor-pointer rounded border px-2.5 py-1 text-[11px] font-semibold transition-all active:translate-y-px ${
                            ingestMode === 'single'
                              ? 'border-[#2F6FED] bg-[#2F6FED] text-white shadow-xs'
                              : 'border-slate-300 dark:border-slate-600 bg-slate-100 dark:bg-[#232A36] text-slate-700 dark:text-slate-200 hover:bg-slate-200 dark:hover:bg-[#313A4B]'
                          }`}
                        >
                          Archivo Único (Auto pre-segmenta a {ingestSegmentSec}s)
                        </button>
                        <button
                          type="button"
                          onClick={() => setIngestMode('hls_package')}
                          className={`cursor-pointer rounded border px-2.5 py-1 text-[11px] font-semibold transition-all active:translate-y-px ${
                            ingestMode === 'hls_package'
                              ? 'border-emerald-500 bg-emerald-600 text-white shadow-xs'
                              : 'border-slate-300 dark:border-slate-600 bg-slate-100 dark:bg-[#232A36] text-slate-700 dark:text-slate-200 hover:bg-slate-200 dark:hover:bg-[#313A4B]'
                          }`}
                        >
                          Carpeta HLS Local (.m3u8 + .ts)
                        </button>
                        <button
                          type="button"
                          onClick={() => setIngestMode('remote_server')}
                          className={`inline-flex cursor-pointer items-center gap-1 rounded border px-2.5 py-1 text-[11px] font-semibold transition-all active:translate-y-px ${
                            ingestMode === 'remote_server'
                              ? 'border-sky-500 bg-sky-600 text-white shadow-xs'
                              : 'border-slate-300 dark:border-slate-600 bg-slate-100 dark:bg-[#232A36] text-slate-700 dark:text-slate-200 hover:bg-slate-200 dark:hover:bg-[#313A4B]'
                          }`}
                        >
                          <Cloud className="h-3 w-3" />
                          Servidor Externo / Nube (URL o Carpeta)
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setIngestMode('vod_library');
                            if (vodLibrary.length === 0 && !vodLibraryBusy) void scanVodLibrary();
                          }}
                          className={`inline-flex cursor-pointer items-center gap-1 rounded border px-2.5 py-1 text-[11px] font-semibold transition-all active:translate-y-px ${
                            ingestMode === 'vod_library'
                              ? 'border-indigo-500 bg-indigo-600 text-white shadow-xs'
                              : 'border-slate-300 dark:border-slate-600 bg-slate-100 dark:bg-[#232A36] text-slate-700 dark:text-slate-200 hover:bg-slate-200 dark:hover:bg-[#313A4B]'
                          }`}
                        >
                          <Tv className="h-3 w-3" />
                          Videoteca del Servidor (HLS local)
                        </button>
                      </div>

                      {ingestMode === 'single' ? (
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <input
                            type="file"
                            accept=".mp4,.webm,.mov,.m4v,.ts"
                            onChange={(e) => {
                              handleFilePick(e.target.files?.[0] ?? null);
                              e.currentTarget.value = '';
                            }}
                            className="cursor-pointer text-[11px] text-slate-700 dark:text-slate-300 file:mr-2.5 file:cursor-pointer file:rounded file:border file:border-slate-400 dark:file:border-slate-500 file:bg-slate-100 dark:file:bg-[#232A36] file:px-2.5 file:py-1 file:text-[11px] file:font-semibold file:text-slate-800 dark:file:text-slate-100 hover:file:bg-slate-200 dark:hover:file:bg-[#313A4B]"
                          />
                          <button
                            type="submit"
                            disabled={busy}
                            className="cursor-pointer rounded bg-[#2F6FED] px-4 py-1.5 font-semibold text-white shadow-xs transition-all hover:bg-blue-500 active:translate-y-px disabled:opacity-50"
                          >
                            Registrar y Pre-segmentar
                          </button>
                        </div>
                      ) : ingestMode === 'hls_package' ? (
                        <div className="space-y-2">
                          <div className="flex flex-wrap items-center gap-2">
                            <input
                              ref={ingestFormHlsDirInputRef}
                              type="file"
                              multiple
                              {...({ webkitdirectory: '', directory: '' } as React.InputHTMLAttributes<HTMLInputElement>)}
                              onChange={(e) => {
                                if (e.target.files && e.target.files.length > 0) {
                                  void handleHlsPackageFilesPick(e.target.files);
                                }
                                e.currentTarget.value = '';
                              }}
                              className="hidden"
                            />
                            <button
                              type="button"
                              onClick={() => ingestFormHlsDirInputRef.current?.click()}
                              className="cursor-pointer rounded border border-emerald-600/70 bg-emerald-50 dark:bg-emerald-950/50 px-2.5 py-1 font-semibold text-emerald-900 dark:text-emerald-200 shadow-xs transition-all hover:bg-emerald-100 dark:hover:bg-emerald-900/70 active:translate-y-px"
                            >
                              Elegir Carpeta (.m3u8 + .ts)
                            </button>

                            <input
                              ref={ingestFormHlsFilesInputRef}
                              type="file"
                              multiple
                              accept=".m3u8,.ts"
                              onChange={(e) => {
                                if (e.target.files && e.target.files.length > 0) {
                                  void handleHlsPackageFilesPick(e.target.files);
                                }
                                e.currentTarget.value = '';
                              }}
                              className="hidden"
                            />
                            <button
                              type="button"
                              onClick={() => ingestFormHlsFilesInputRef.current?.click()}
                              className="cursor-pointer rounded border border-slate-400 dark:border-slate-500 bg-slate-100 dark:bg-[#232A36] px-2.5 py-1 font-semibold text-slate-800 dark:text-slate-100 shadow-xs transition-all hover:bg-slate-200 dark:hover:bg-[#313A4B] active:translate-y-px"
                            >
                              Elegir Archivos (.m3u8 + .ts)
                            </button>
                            <button
                              type="submit"
                              disabled={busy || !hlsPkgManifest || hlsPkgTsFiles.length === 0}
                              className="ml-auto cursor-pointer rounded bg-emerald-600 px-4 py-1.5 font-semibold text-white shadow-xs transition-all hover:bg-emerald-500 active:translate-y-px disabled:opacity-50"
                            >
                              Importar Paquete HLS
                            </button>
                          </div>
                          {hlsPkgSummary && (
                            <div className="rounded bg-emerald-50 dark:bg-emerald-950/40 px-2.5 py-1 font-mono text-[11px] text-emerald-800 dark:text-emerald-300">
                              {hlsPkgSummary}
                            </div>
                          )}
                          {hlsUploadProgress && (
                            <div className="rounded bg-blue-50 dark:bg-blue-950/40 px-2.5 py-1 font-mono text-[11px] text-blue-800 dark:text-blue-200">
                              {hlsUploadProgress}
                            </div>
                          )}
                          {hlsPkgError && (
                            <div className="rounded bg-red-50 dark:bg-red-950/40 px-2.5 py-1 text-[11px] text-red-700 dark:text-red-300">
                              {hlsPkgError}
                            </div>
                          )}
                        </div>
                      ) : ingestMode === 'vod_library' ? (
                        <div className="space-y-2">
                          <div className="rounded border border-indigo-500/40 bg-indigo-50/70 dark:bg-indigo-950/30 px-2.5 py-2 text-[11px] text-indigo-900 dark:text-indigo-200">
                            Importa carpetas HLS que ya existen en el servidor (
                            <span className="font-mono">{vodLibraryRoot || '/home/hypertv/hypertv/vod'}</span>
                            ). Los clips se enlazan por URL y <span className="font-semibold">no se copian</span> a PUIG.
                            La duración y el perfil técnico se leen de cada clip.
                          </div>

                          <div className="flex flex-wrap items-center gap-2">
                            <button
                              type="button"
                              disabled={busy || vodLibraryBusy}
                              onClick={() => void scanVodLibrary()}
                              className="inline-flex items-center gap-1 rounded bg-indigo-600 px-3 py-1.5 font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
                            >
                              <RefreshCw className={`h-3.5 w-3.5 ${vodLibraryBusy ? 'animate-spin' : ''}`} />
                              {vodLibraryBusy ? 'Escaneando...' : 'Escanear videoteca'}
                            </button>
                            <input
                              type="search"
                              value={vodLibrarySearch}
                              onChange={(e) => setVodLibrarySearch(e.target.value)}
                              placeholder="Buscar por título, slug o categoría…"
                              className="min-w-[220px] flex-1 rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#0F131A] px-2.5 py-1.5 text-[11px] text-slate-900 dark:text-slate-100"
                            />
                            <label className="inline-flex items-center gap-1 text-[11px] text-slate-700 dark:text-slate-300">
                              <input
                                type="checkbox"
                                checked={vodLibraryOnlyMissing}
                                onChange={(e) => setVodLibraryOnlyMissing(e.target.checked)}
                              />
                              Ocultar ya importados
                            </label>
                            <button
                              type="button"
                              disabled={busy || vodLibrarySelected.length === 0}
                              onClick={() => void importVodSelection()}
                              className="ml-auto rounded bg-[#2F6FED] px-3 py-1.5 font-semibold text-white hover:bg-blue-500 disabled:opacity-50"
                            >
                              Importar {vodLibrarySelected.length} como {mediaKindLabel(ingestKind)} ({ingestCategory})
                            </button>
                          </div>

                          {vodLibrary.length > 0 && (
                            <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-600 dark:text-slate-300">
                              <span>
                                {vodLibrary.length} carpetas ·{' '}
                                {vodLibrary.filter((i) => !i.alreadyInCatalog).length} sin importar
                              </span>
                              <button
                                type="button"
                                onClick={() =>
                                  setVodLibrarySelected(
                                    vodLibraryVisible.filter((i) => !i.alreadyInCatalog).map((i) => i.slug)
                                  )
                                }
                                className="rounded border border-slate-400 dark:border-slate-600 px-2 py-0.5 font-semibold hover:bg-slate-200 dark:hover:bg-[#313A4B]"
                              >
                                Seleccionar visibles
                              </button>
                              <button
                                type="button"
                                onClick={() => setVodLibrarySelected([])}
                                className="rounded border border-slate-400 dark:border-slate-600 px-2 py-0.5 font-semibold hover:bg-slate-200 dark:hover:bg-[#313A4B]"
                              >
                                Quitar selección
                              </button>
                            </div>
                          )}

                          {vodLibraryError && (
                            <div className="rounded border border-red-400/60 bg-red-50 dark:bg-red-950/50 px-2.5 py-1.5 text-[11px] text-red-700 dark:text-red-300">
                              {vodLibraryError}
                            </div>
                          )}

                          {vodLibrary.length === 0 && !vodLibraryBusy && (
                            <div className="text-[11px] text-slate-500 dark:text-slate-400">
                              Pulsa “Escanear videoteca” para listar las carpetas HLS disponibles en el servidor.
                            </div>
                          )}

                          {vodLibraryVisible.length > 0 && (
                            <div className="max-h-64 divide-y divide-slate-200 overflow-auto rounded border border-slate-300 bg-slate-50 dark:divide-[#2A3241] dark:border-[#343E50] dark:bg-[#0E131B]">
                              {vodLibraryVisible.map((item) => (
                                <label
                                  key={item.slug}
                                  className={`flex cursor-pointer items-start gap-2 px-2.5 py-1.5 text-[11px] ${
                                    item.alreadyInCatalog ? 'cursor-default opacity-60' : ''
                                  }`}
                                >
                                  <input
                                    type="checkbox"
                                    className="mt-0.5"
                                    disabled={item.alreadyInCatalog}
                                    checked={vodLibrarySelected.includes(item.slug)}
                                    onChange={(e) =>
                                      setVodLibrarySelected((prev) =>
                                        e.target.checked
                                          ? [...prev, item.slug]
                                          : prev.filter((slug) => slug !== item.slug)
                                      )
                                    }
                                  />
                                  <span className="min-w-0 flex-1">
                                    <span className="flex flex-wrap items-center gap-1.5">
                                      <span className="font-semibold text-slate-900 dark:text-slate-100">
                                        {item.title}
                                      </span>
                                      {item.alreadyInCatalog && (
                                        <span className="rounded bg-emerald-600/20 px-1.5 py-0.5 text-[9px] font-bold uppercase text-emerald-700 dark:text-emerald-300">
                                          En catálogo ·{' '}
                                          {item.catalogStatus === 'archived'
                                            ? 'archivado'
                                            : item.catalogStatus === 'purged'
                                              ? 'eliminado'
                                              : 'activo'}
                                        </span>
                                      )}
                                    </span>
                                    <span className="block text-[10px] text-slate-500 dark:text-slate-400">
                                      {formatDuration(item.durationSec)} · {item.segmentsCount} segmentos ·{' '}
                                      {item.metaCategory || 'sin categoría'}
                                      {item.resolution ? ` · ${item.resolution}` : ''}
                                    </span>
                                    <span className="block truncate font-mono text-[9px] text-slate-400">
                                      {item.slug}
                                    </span>
                                  </span>
                                </label>
                              ))}
                            </div>
                          )}
                        </div>
                      ) : (
                        <div className="space-y-2.5">
                          <div className="rounded border border-sky-500/40 bg-sky-50/70 dark:bg-sky-950/30 px-2.5 py-2 text-[11px] text-sky-900 dark:text-sky-200">
                            Enlaza listas <span className="font-mono font-semibold">.m3u8</span> (videos pre-segmentados) o{' '}
                            <span className="font-mono font-semibold">.mp4</span> alojados en tu propio servidor o nube (HTTPS con CORS habilitado) sin ocupar almacenamiento temporal del contenedor.
                          </div>

                          <div className="flex flex-wrap items-center gap-2">
                            <input
                              type="url"
                              value={remoteDirectUrl}
                              onChange={(e) => setRemoteDirectUrl(e.target.value)}
                              placeholder="URL directa: https://tu-servidor.com/videos/programa/index.m3u8"
                              className="flex-1 min-w-[240px] rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#0F131A] px-2.5 py-1.5 font-mono text-[11px] text-slate-900 dark:text-slate-100"
                            />
                            <button
                              type="submit"
                              disabled={busy || !remoteDirectUrl.trim()}
                              className="inline-flex items-center gap-1 rounded bg-sky-600 px-3 py-1.5 font-semibold text-white hover:bg-sky-500 disabled:opacity-50"
                            >
                              <Globe className="h-3.5 w-3.5" />
                              Importar URL Directa
                            </button>
                          </div>

                          <div className="border-t border-slate-300 dark:border-[#2C3545] pt-2 space-y-2">
                            <div className="font-semibold text-[11px] text-slate-800 dark:text-slate-200">
                              Escanear Carpeta de Videos Segmentados en tu Servidor (autoindex HTTP/JSON):
                            </div>
                            <div className="flex flex-wrap items-center gap-2">
                              <input
                                type="url"
                                value={remoteFolderUrl}
                                onChange={(e) => setRemoteFolderUrl(e.target.value)}
                                placeholder="https://tu-servidor.com/carpeta-videos-segmentados/"
                                className="flex-1 min-w-[240px] rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#0F131A] px-2.5 py-1.5 font-mono text-[11px] text-slate-900 dark:text-slate-100"
                              />
                              <button
                                type="button"
                                disabled={busy || remoteScanning || !remoteFolderUrl.trim()}
                                onClick={() => void handleScanFolder()}
                                className="inline-flex items-center gap-1 rounded bg-[#2F6FED] px-3 py-1.5 font-semibold text-white hover:bg-blue-500 disabled:opacity-50"
                              >
                                <RefreshCw className={`h-3.5 w-3.5 ${remoteScanning ? 'animate-spin' : ''}`} />
                                {remoteScanning ? 'Escaneando...' : 'Escanear Carpeta'}
                              </button>
                            </div>

                            {remoteScanError && (
                              <div className="rounded bg-red-50 dark:bg-red-950/50 border border-red-400/60 px-2.5 py-1.5 text-[11px] text-red-700 dark:text-red-300">
                                {remoteScanError}
                              </div>
                            )}

                            {remoteScanItems.length > 0 && (
                              <div className="max-h-48 overflow-auto divide-y divide-slate-200 dark:divide-[#2A3241] rounded border border-slate-300 dark:border-[#343E50] bg-slate-50 dark:bg-[#0E131B]">
                                {remoteScanItems.map((item) => (
                                  <div
                                    key={item.manifestUrl}
                                    className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5 text-[11px]"
                                  >
                                    <div className="min-w-0 flex-1">
                                      <div className="font-semibold text-slate-900 dark:text-slate-100 truncate">
                                        {item.title}
                                      </div>
                                      <div className="font-mono text-[10px] text-slate-500 dark:text-slate-400 truncate">
                                        {item.folderName} · {item.mediaType === 'hls' ? `${item.segmentsCount ?? '?'} segs · ~${item.durationSec ?? '?'}s` : 'Archivo remoto'}
                                      </div>
                                    </div>
                                    <div className="flex items-center gap-1.5 shrink-0">
                                      {selectedAsset && (
                                        <button
                                          type="button"
                                          disabled={busy}
                                          onClick={() =>
                                            void onRelinkAssetMedia({
                                              assetId: selectedAsset.id,
                                              mode: 'remote_url',
                                              externalUrl: item.manifestUrl,
                                              durationSec: item.durationSec,
                                              segmentDurationSec: item.segmentDurationSec,
                                            })
                                          }
                                          title={`Usar esta ruta para re-vincular "${selectedAsset.title}"`}
                                          className="rounded border border-amber-500/70 bg-amber-50 dark:bg-amber-950/50 px-2 py-0.5 text-[10px] font-semibold text-amber-800 dark:text-amber-200 hover:bg-amber-100"
                                        >
                                          Re-vincular a seleccionado
                                        </button>
                                      )}
                                      <button
                                        type="button"
                                        disabled={busy || item.alreadyInCatalog}
                                        onClick={() => void importRemoteScannedItem(item)}
                                        className={`rounded px-2.5 py-0.5 text-[10px] font-semibold ${
                                          item.alreadyInCatalog
                                            ? 'bg-emerald-600/20 text-emerald-700 dark:text-emerald-300'
                                            : 'bg-sky-600 text-white hover:bg-sky-500'
                                        }`}
                                      >
                                        {item.alreadyInCatalog ? 'En Catálogo ✓' : 'Importar'}
                                      </button>
                                    </div>
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                  </form>
                )}
              </div>
            </div>

            {/* Files Table Panel */}
            <div className="flex-1 min-h-0 flex flex-col overflow-hidden rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-[#F4F7FB] dark:bg-[#0F141C] text-slate-900 dark:text-slate-100">
              <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 bg-[#DFE5EE] dark:bg-[#161D28] px-3 py-1.5 text-[11px] font-bold tracking-wider text-slate-900 dark:text-slate-100 uppercase border-b border-slate-300 dark:border-[#232D3E]">
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setCatalogView('active')}
                    className={`rounded-[3px] px-2 py-0.5 text-[10px] font-bold normal-case transition-colors ${
                      catalogView === 'active'
                        ? 'bg-blue-600 text-white'
                        : 'bg-slate-200 dark:bg-[#0F141C] text-slate-700 dark:text-slate-300 hover:bg-slate-300 dark:hover:bg-[#232D3E]'
                    }`}
                  >
                    Activos ({activeAssetCount})
                  </button>
                  <button
                    type="button"
                    onClick={() => setCatalogView('archived')}
                    className={`rounded-[3px] px-2 py-0.5 text-[10px] font-bold normal-case transition-colors ${
                      catalogView === 'archived'
                        ? 'bg-amber-600 text-white'
                        : 'bg-slate-200 dark:bg-[#0F141C] text-slate-700 dark:text-slate-300 hover:bg-slate-300 dark:hover:bg-[#232D3E]'
                    }`}
                  >
                    Archivados ({archivedAssetCount})
                  </button>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => onPresegmentMedia()}
                    title="Pre-segmentar a piezas HLS de todos los clips físicos pendientes y archivar masters en media-masters/"
                    className="rounded-[3px] bg-emerald-600 px-2 py-0.5 text-[10px] font-semibold normal-case text-white hover:bg-emerald-500 disabled:opacity-50"
                  >
                    Pre-segmentar Pendientes
                  </button>
                  <input
                    type="text"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="Filtrar archivo..."
                    className="rounded-[3px] bg-white dark:bg-[#0B0F16] border border-slate-300 dark:border-[#263244] px-2 py-0.5 text-[11px] font-normal text-slate-900 dark:text-white placeholder:text-slate-500 dark:placeholder:text-slate-400 focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => setShowIngestForm(true)}
                    className="rounded-[3px] p-1 hover:bg-slate-300 dark:hover:bg-[#232D3E]"
                    title="Nuevo archivo"
                  >
                    <Plus className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>

              <div className="flex-1 min-h-0 overflow-y-auto bg-white dark:bg-[#0B0F16]">
                <table className="w-full text-left text-xs">
                  <thead className="sticky top-0 z-10 bg-slate-600 dark:bg-[#1B2433] text-white">
                    <tr>
                      <th className="px-3 py-1.5 font-medium">Estado</th>
                      <th className="px-3 py-1.5 font-medium">Archivo</th>
                      <th className="px-3 py-1.5 font-medium text-right">Duración / Acción</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200 dark:divide-[#1B2433] bg-white dark:bg-[#0B0F16]">
                    {filteredAssets.map((asset) => {
                      const badge = assetStatusBadge(asset);
                      const isSel = asset.id === selectedAsset?.id;
                      const stats = computeEditedClipStats(asset.durationSec, state.cues[asset.id]);
                      return (
                        <tr
                          key={asset.id}
                          onClick={() => setSelectedAssetId(asset.id)}
                          className={`cursor-pointer transition-colors ${
                            isSel
                              ? 'bg-blue-50 dark:bg-blue-950/50 ring-1 ring-inset ring-blue-500'
                              : 'hover:bg-slate-50 dark:hover:bg-[#1D2430]'
                          }`}
                        >
                          <td className="px-3 py-2 whitespace-nowrap">
                            <span className={`inline-block rounded-sm px-2 py-0.5 text-[10px] font-bold tracking-wide pointer-events-none ${badge.cls}`}>
                              {badge.label}
                            </span>
                          </td>
                          <td className="px-3 py-2 font-medium text-slate-900 dark:text-slate-100">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span>{asset.fileName}</span>
                              {(() => {
                                const hlsBadge = assetHlsBadge(asset);
                                return hlsBadge ? (
                                  <span className={`inline-block rounded-sm px-1.5 py-0.5 text-[9px] font-mono font-semibold pointer-events-none ${hlsBadge.cls}`}>
                                    {hlsBadge.label}
                                  </span>
                                ) : null;
                              })()}
                              {asset.masterBackupPath && (
                                <span className="inline-block rounded-sm bg-slate-200 dark:bg-slate-700 px-1.5 py-0.5 text-[9px] font-mono text-slate-700 dark:text-slate-200 pointer-events-none">
                                  Master respaldado
                                </span>
                              )}
                              {profileIssueByAssetId.has(asset.id) && (
                                <span className="inline-block rounded-sm bg-amber-100 dark:bg-amber-950/60 border border-amber-400/60 px-1.5 py-0.5 text-[9px] font-mono font-bold text-amber-800 dark:text-amber-300 pointer-events-none">
                                  Formato ≠ Perfil
                                </span>
                              )}
                            </div>
                            <div className="text-[11px] text-slate-500 dark:text-slate-400 font-mono">{asset.slug}</div>
                          </td>
                          <td className="px-3 py-2 text-right font-mono text-slate-800 dark:text-slate-200 tabular-nums whitespace-nowrap">
                            <div className="inline-flex items-center justify-end gap-2">
                              {asset.mediaMissing && (asset.status ?? 'active') === 'active' && (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    openRelinkForAsset(asset.id, 'single_file', false);
                                  }}
                                  className="inline-flex cursor-pointer items-center gap-1 rounded border border-red-400 bg-red-600 px-2 py-0.5 font-sans text-[10px] font-bold text-white shadow-xs transition-all hover:bg-red-500 hover:ring-2 hover:ring-red-400/50 active:translate-y-px"
                                  title="Abrir opciones para re-vincular el video perdido"
                                >
                                  <Link2 className="h-2.5 w-2.5" />
                                  Re-vincular
                                </button>
                              )}
                              {stats.isEdited ? (
                                <div>
                                  <div className="font-semibold text-emerald-700 dark:text-emerald-300">
                                    Aire: {formatDuration(stats.totalProgramSpanSec)}
                                  </div>
                                  <div className="text-[10px] text-slate-500 dark:text-slate-400">
                                    Orig: {formatDuration(asset.durationSec)} ({asset.durationSec}s)
                                    {stats.hiddenSec > 0 ? ` · -${stats.hiddenSec}s` : ''}
                                    {stats.breaksSec > 0 ? ` · +${stats.breaksSec}s nodos` : ''}
                                  </div>
                                </div>
                              ) : (
                                <span>
                                  {formatDuration(asset.durationSec)} ({asset.durationSec}s)
                                </span>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                    {filteredAssets.length === 0 && (
                      <tr>
                        <td colSpan={3} className="px-4 py-8 text-center text-[11px] text-slate-500 dark:text-slate-400">
                          {catalogView === 'archived'
                            ? 'No hay clips archivados. Los clips que archives aparecerán aquí con su fecha de baja.'
                            : 'No hay clips activos que coincidan con el filtro.'}
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </div>

          {/* Right Column: Clip Inspector & Metadata */}
          {selectedAsset && (
            <div className="lg:col-span-5 flex flex-col min-h-0 overflow-hidden rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-[#F4F7FB] dark:bg-[#0F141C] text-slate-900 dark:text-slate-100">
              <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 bg-[#DFE5EE] dark:bg-[#161D28] px-3 py-1.5 text-[11px] font-bold tracking-wider text-slate-900 dark:text-slate-100 uppercase border-b border-slate-300 dark:border-[#232D3E]">
                <span className="truncate">Inspector de Clip ({selectedAsset.id})</span>
                <div className="flex items-center gap-1.5 normal-case shrink-0">
                  {assetActionConfirm?.id === selectedAsset.id ? (
                    <div className="flex flex-col items-end gap-1">
                      <div className="max-w-[340px] text-right text-[10px] leading-tight text-slate-600 dark:text-slate-300">
                        {assetRefsBusy ? (
                          'Calculando impacto…'
                        ) : assetRefs ? (
                          <>
                            {assetActionConfirm.mode === 'forget'
                              ? 'Se borrará la ficha del catálogo y no quedará registro.'
                              : assetActionConfirm.mode === 'purge'
                                ? 'Se borrarán los archivos del servidor.'
                                : 'Dejará de emitirse en la parrilla futura.'}{' '}
                            Programas: {assetRefs.programs.length} · Bloques: {assetRefs.gridSlots.length} ·
                            Parrilla: {assetRefs.scheduleOccurrences} · Emisiones: {assetRefs.asRunOccurrences}
                          </>
                        ) : (
                          'No se pudo calcular el impacto.'
                        )}
                      </div>
                      <div className="inline-flex items-center gap-1">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={async () => {
                            if (assetActionConfirm.mode === 'archive') {
                              await onArchiveAsset(selectedAsset.id);
                            } else if (assetActionConfirm.mode === 'forget') {
                              await onForgetAsset(selectedAsset.id);
                            } else {
                              await onPurgeAsset(selectedAsset.id);
                            }
                            setAssetActionConfirm(null);
                            setAssetRefs(null);
                          }}
                          className="cursor-pointer rounded border border-red-400 bg-red-600 px-2 py-0.5 text-[10px] font-bold text-white shadow-xs transition-all hover:bg-red-500 active:translate-y-px disabled:opacity-50"
                        >
                          {assetActionConfirm.mode === 'archive'
                            ? 'Confirmar archivo'
                            : assetActionConfirm.mode === 'forget'
                              ? 'Borrar ficha'
                              : 'Eliminar definitivamente'}
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setAssetActionConfirm(null);
                            setAssetRefs(null);
                          }}
                          className="cursor-pointer rounded border border-slate-400 bg-white dark:bg-[#2A313D] px-2 py-0.5 text-[10px] font-semibold text-slate-800 dark:text-slate-200 hover:bg-slate-200 dark:hover:bg-[#363E4D]"
                        >
                          Cancelar
                        </button>
                      </div>
                    </div>
                  ) : selectedAsset.status === 'purged' ? (
                    <div className="inline-flex items-center gap-1.5">
                      <span className="rounded border border-slate-400/60 bg-slate-200 dark:bg-slate-800 px-2 py-0.5 text-[10px] font-semibold text-slate-700 dark:text-slate-300">
                        Eliminado {formatArchiveDate(selectedAsset.purgedAt)} · registro conservado
                      </span>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void openAssetAction(selectedAsset.id, 'forget')}
                        title="Borra la ficha histórica del catálogo. No se puede deshacer."
                        className="inline-flex cursor-pointer items-center gap-1 rounded border border-red-400/70 bg-red-600/15 px-2 py-0.5 text-[10px] font-semibold text-red-700 dark:text-red-300 transition-all hover:bg-red-600 hover:text-white active:translate-y-px disabled:opacity-40"
                      >
                        <Trash2 className="h-3 w-3" />
                        Borrar ficha
                      </button>
                    </div>
                  ) : (selectedAsset.status ?? 'active') === 'active' ? (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void openAssetAction(selectedAsset.id, 'archive')}
                      title="Archivar este clip: desaparece del catálogo activo y de la parrilla futura, conservando su registro histórico."
                      className="inline-flex cursor-pointer items-center gap-1 rounded border border-amber-400/70 bg-amber-500/15 px-2 py-0.5 text-[10px] font-semibold text-amber-700 dark:text-amber-300 transition-all hover:bg-amber-600 hover:text-white active:translate-y-px disabled:opacity-40"
                    >
                      <Archive className="h-3 w-3" />
                      Archivar Clip
                    </button>
                  ) : (
                    <div className="inline-flex items-center gap-1">
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void onRestoreAsset(selectedAsset.id)}
                        title="Devolver el clip al catálogo activo."
                        className="inline-flex cursor-pointer items-center gap-1 rounded border border-emerald-400/70 bg-emerald-600/15 px-2 py-0.5 text-[10px] font-semibold text-emerald-700 dark:text-emerald-300 transition-all hover:bg-emerald-600 hover:text-white active:translate-y-px disabled:opacity-40"
                      >
                        <RotateCcw className="h-3 w-3" />
                        Restaurar
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void openAssetAction(selectedAsset.id, 'purge')}
                        title="Eliminar definitivamente los archivos del servidor y conservar solo la ficha histórica."
                        className="inline-flex cursor-pointer items-center gap-1 rounded border border-red-400/70 bg-red-600/15 px-2 py-0.5 text-[10px] font-semibold text-red-700 dark:text-red-300 transition-all hover:bg-red-600 hover:text-white active:translate-y-px disabled:opacity-40"
                      >
                        <Trash2 className="h-3 w-3" />
                        Eliminar definitivamente
                      </button>
                    </div>
                  )}
                </div>
              </div>

              <div className="p-3 space-y-3 flex-1 min-h-0 overflow-y-auto flex flex-col justify-between">
                <div className="space-y-3">
                  {selectedAsset.status === 'archived' && (
                    <div className="rounded border border-amber-400/60 bg-amber-500/10 px-3 py-2 text-[11px] leading-snug text-amber-800 dark:text-amber-200">
                      Clip archivado el {formatArchiveDate(selectedAsset.archivedAt)}. No se emitirá en la parrilla
                      futura{selectedAsset.archiveNote ? ` · ${selectedAsset.archiveNote}` : ''}. Puedes restaurarlo o
                      eliminar sus archivos definitivamente.
                    </div>
                  )}
                  {selectedAsset.status === 'purged' && (
                    <div className="rounded border border-slate-400/60 bg-slate-200 dark:bg-slate-800 px-3 py-2 text-[11px] leading-snug text-slate-700 dark:text-slate-300">
                      Contenido eliminado el {formatArchiveDate(selectedAsset.purgedAt)}. Solo se conserva esta ficha
                      histórica (título, duración y referencias).
                    </div>
                  )}
                  {/* Video Preview Box */}
                  <div className="overflow-hidden rounded border border-slate-700 bg-black">
                    <div className="relative aspect-video w-full">
                      {selectedAsset.status === 'purged' ? (
                        <div className="flex h-full w-full items-center justify-center bg-[#0B0F16] p-6 text-center">
                          <div className="space-y-1 text-[11px] text-slate-400">
                            <div className="text-xs font-bold text-slate-300">Contenido eliminado</div>
                            <div>Los archivos fueron borrados del servidor. Se conserva la ficha histórica.</div>
                          </div>
                        </div>
                      ) : selectedAsset.mediaMissing ? (
                        <div className="flex h-full w-full flex-col items-center justify-center gap-2.5 bg-[#1B1216] p-4 text-center">
                          <AlertTriangle className="h-7 w-7 text-red-400" />
                          <div className="space-y-1">
                            <div className="text-xs font-bold text-red-200">
                              Archivo multimedia no encontrado en el almacenamiento local
                            </div>
                            <div className="text-[11px] text-slate-300 max-w-sm">
                              Elige una opción directa abajo para devolver el video sin perder nodos ni programación:
                            </div>
                          </div>
                          <div className="flex flex-wrap items-center justify-center gap-1.5">
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => openRelinkForAsset(selectedAsset.id, 'single_file', true)}
                              className="inline-flex cursor-pointer items-center gap-1.5 rounded border border-red-400 bg-red-600 px-3 py-1.5 text-xs font-semibold text-white shadow-sm transition-all hover:bg-red-500 hover:ring-2 hover:ring-red-400/50 active:translate-y-px disabled:opacity-50"
                            >
                              <Upload className="h-3.5 w-3.5" />
                              Elegir Video (.mp4/.mov)
                            </button>
                            {(donorCandidates.length > 0 || serverLocalFiles.length > 0) && (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => openRelinkForAsset(selectedAsset.id, 'existing_asset', false)}
                                className="inline-flex cursor-pointer items-center gap-1.5 rounded border border-amber-400/80 bg-amber-600 px-3 py-1.5 text-xs font-semibold text-white shadow-sm transition-all hover:bg-amber-500 hover:ring-2 hover:ring-amber-400/50 active:translate-y-px disabled:opacity-50"
                              >
                                <Link2 className="h-3.5 w-3.5" />
                                {donorCandidates.length > 0 ? 'Usar Otro Clip Subido' : 'Usar Archivo del Servidor'}
                              </button>
                            )}
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => openRelinkForAsset(selectedAsset.id, 'remote_url', false)}
                              className="inline-flex cursor-pointer items-center gap-1.5 rounded border border-sky-400/70 bg-sky-700 px-3 py-1.5 text-xs font-semibold text-white shadow-sm transition-all hover:bg-sky-600 hover:ring-2 hover:ring-sky-400/50 active:translate-y-px disabled:opacity-50"
                            >
                              <Cloud className="h-3.5 w-3.5" />
                              URL Externa / HLS
                            </button>
                          </div>
                        </div>
                      ) : selectedAsset.mediaUrl ? (
                        <HlsSmartVideo
                          key={`${selectedAsset.id}:${selectedAsset.mediaUrl}`}
                          src={assetSrc(selectedAsset)}
                          className="h-full w-full object-contain bg-black"
                        />
                      ) : (
                        <>
                          <BroadcastThumbnail
                            asset={selectedAsset}
                            title={selectedAsset.title}
                            className="h-full w-full"
                          />
                          <button
                            type="button"
                            onClick={() => setPreviewPlaying((p) => !p)}
                            className="absolute inset-0 m-auto flex h-12 w-12 cursor-pointer items-center justify-center rounded-full bg-black/65 text-white transition-all hover:bg-black/85 hover:scale-105"
                            title="Reproducir / Pausar vista previa"
                          >
                            {previewPlaying ? <Pause className="h-5 w-5" /> : <Play className="h-5 w-5 ml-0.5" />}
                          </button>
                        </>
                      )}
                    </div>
                    {!selectedAsset.mediaUrl && !selectedAsset.mediaMissing && (
                      <div className="flex items-center gap-2 bg-[#232830] px-3 py-1.5 text-[11px] font-mono text-slate-200 tabular-nums">
                        <button
                          type="button"
                          onClick={() => setPreviewPlaying((p) => !p)}
                          className="cursor-pointer text-white hover:text-amber-400"
                        >
                          {previewPlaying ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
                        </button>
                        <input
                          type="range"
                          min={0}
                          max={selectedAsset.durationSec}
                          value={previewSec}
                          onChange={(e) => setPreviewSec(Number(e.target.value))}
                          className="flex-1 accent-white h-1"
                        />
                        <span>
                          {formatDuration(previewSec)} / {formatDuration(selectedAsset.durationSec)}
                        </span>
                      </div>
                    )}
                  </div>

                  {/* Re-link Media Bar & Expandable Form */}
                  <div
                    ref={relinkPanelRef}
                    className={`rounded border px-2.5 py-2 text-xs transition-all ${
                      relinkPulseHighlight
                        ? 'border-amber-400 bg-amber-50/70 dark:bg-amber-950/30 ring-2 ring-amber-400 shadow-md'
                        : selectedAsset.mediaMissing
                          ? 'border-red-400/70 bg-red-50/70 dark:bg-red-950/30'
                          : 'border-slate-300 dark:border-[#343E50] bg-white/80 dark:bg-[#131820]'
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-1.5">
                          <Link2 className="h-3.5 w-3.5 text-[#2F6FED] shrink-0" />
                          <span>
                            Origen:{' '}
                            {selectedAsset.storageOrigin === 'remote_hls'
                              ? 'Servidor Externo / Nube (HLS .m3u8)'
                              : selectedAsset.storageOrigin === 'remote_file'
                                ? 'Servidor Externo / Nube (Archivo URL)'
                                : selectedAsset.storageOrigin === 'seed'
                                  ? 'Tarjeta Demo Sintética'
                                  : selectedAsset.mediaMissing
                                    ? 'Archivo local perdido (sin binario en disco)'
                                    : 'Almacenamiento Local'}
                          </span>
                        </div>
                        <div className="mt-0.5 truncate font-mono text-[10px] text-slate-600 dark:text-slate-400">
                          {selectedAsset.externalMediaUrl || selectedAsset.fileName}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => setShowRelinkPanel((v) => !v)}
                        className={`cursor-pointer rounded border px-2.5 py-1 text-[11px] font-semibold shadow-xs transition-all active:translate-y-px shrink-0 ${
                          selectedAsset.mediaMissing
                            ? 'border-red-500 bg-red-600 text-white hover:bg-red-500 hover:ring-2 hover:ring-red-400/40'
                            : 'border-slate-400 dark:border-slate-500 bg-slate-100 dark:bg-[#2A313D] text-slate-800 dark:text-slate-100 hover:bg-slate-200 dark:hover:bg-[#3A4354]'
                        }`}
                      >
                        {showRelinkPanel ? 'Ocultar Panel' : 'Re-vincular Media'}
                      </button>
                    </div>

                    {/* Hidden file inputs kept mounted so direct preview buttons work on 1st click */}
                    <input
                      ref={relinkSingleFileInputRef}
                      type="file"
                      accept=".mp4,.webm,.mov,.m4v,.ts"
                      onChange={(e) => {
                        handleRelinkSingleFilePick(e.target.files?.[0] ?? null);
                        e.currentTarget.value = '';
                      }}
                      className="hidden"
                    />
                    <input
                      ref={relinkHlsDirInputRef}
                      type="file"
                      multiple
                      {...({ webkitdirectory: '', directory: '' } as React.InputHTMLAttributes<HTMLInputElement>)}
                      onChange={(e) => {
                        if (e.target.files && e.target.files.length > 0) {
                          void handleRelinkHlsFilesPick(e.target.files);
                        }
                        e.currentTarget.value = '';
                      }}
                      className="hidden"
                    />
                    <input
                      ref={relinkHlsFilesInputRef}
                      type="file"
                      multiple
                      accept=".m3u8,.ts"
                      onChange={(e) => {
                        if (e.target.files && e.target.files.length > 0) {
                          void handleRelinkHlsFilesPick(e.target.files);
                        }
                        e.currentTarget.value = '';
                      }}
                      className="hidden"
                    />

                    {showRelinkPanel && (
                      <div className="mt-2.5 border-t border-slate-300 dark:border-[#2C3545] pt-2.5 space-y-2.5">
                        <div className="text-[11px] text-slate-600 dark:text-slate-300">
                          Puedes reemplazar el archivo con <strong>cualquier nombre</strong> o transferir el video desde otro clip ya subido; se mantiene el ID <span className="font-mono">{selectedAsset.id}</span>, sus nodos, segmentos y parrilla.
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          <button
                            type="button"
                            onClick={() => setRelinkMode('single_file')}
                            className={`cursor-pointer rounded border px-2.5 py-1 text-[10px] font-semibold transition-all active:translate-y-px ${
                              relinkMode === 'single_file'
                                ? 'border-[#2F6FED] bg-[#2F6FED] text-white shadow-xs'
                                : 'border-slate-300 dark:border-slate-600 bg-slate-100 dark:bg-[#232A36] text-slate-700 dark:text-slate-200 hover:bg-slate-200 dark:hover:bg-[#313A4B]'
                            }`}
                          >
                            Subir Video (.mp4/.mov)
                          </button>
                          <button
                            type="button"
                            onClick={() => setRelinkMode('hls_package')}
                            className={`cursor-pointer rounded border px-2.5 py-1 text-[10px] font-semibold transition-all active:translate-y-px ${
                              relinkMode === 'hls_package'
                                ? 'border-emerald-500 bg-emerald-600 text-white shadow-xs'
                                : 'border-slate-300 dark:border-slate-600 bg-slate-100 dark:bg-[#232A36] text-slate-700 dark:text-slate-200 hover:bg-slate-200 dark:hover:bg-[#313A4B]'
                            }`}
                          >
                            Carpeta HLS (.m3u8 + .ts)
                          </button>
                          <button
                            type="button"
                            onClick={() => setRelinkMode('existing_asset')}
                            className={`cursor-pointer rounded border px-2.5 py-1 text-[10px] font-semibold transition-all active:translate-y-px ${
                              relinkMode === 'existing_asset'
                                ? 'border-amber-500 bg-amber-600 text-white shadow-xs'
                                : 'border-slate-300 dark:border-slate-600 bg-slate-100 dark:bg-[#232A36] text-slate-700 dark:text-slate-200 hover:bg-slate-200 dark:hover:bg-[#313A4B]'
                            }`}
                          >
                            Catálogo / Servidor ({donorCandidates.length + serverLocalFiles.length})
                          </button>
                          <button
                            type="button"
                            onClick={() => setRelinkMode('remote_url')}
                            className={`cursor-pointer rounded border px-2.5 py-1 text-[10px] font-semibold transition-all active:translate-y-px ${
                              relinkMode === 'remote_url'
                                ? 'border-sky-500 bg-sky-600 text-white shadow-xs'
                                : 'border-slate-300 dark:border-slate-600 bg-slate-100 dark:bg-[#232A36] text-slate-700 dark:text-slate-200 hover:bg-slate-200 dark:hover:bg-[#313A4B]'
                            }`}
                          >
                            URL Externa / Nube
                          </button>
                        </div>

                        {relinkMode === 'single_file' ? (
                          <div className="space-y-2">
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => relinkSingleFileInputRef.current?.click()}
                              className="flex w-full cursor-pointer items-center justify-center gap-2 rounded border-2 border-dashed border-slate-400 dark:border-slate-500 bg-slate-100/80 dark:bg-[#19202B] px-3 py-2.5 text-[11px] font-semibold text-slate-800 dark:text-slate-100 transition-all hover:border-[#2F6FED] hover:bg-blue-50 dark:hover:bg-[#1E2A3A] active:translate-y-px disabled:opacity-50"
                            >
                              <Upload className="h-4 w-4 text-[#2F6FED]" />
                              {relinkFile
                                ? `Cambiar archivo (${relinkFile.name})`
                                : 'Seleccionar Video de Reemplazo (.mp4, .mov, .webm, .m4v, .ts)'}
                            </button>
                            {relinkFile && (
                              <div className="rounded border border-emerald-500/50 bg-emerald-50 dark:bg-emerald-950/40 px-2.5 py-1.5 font-mono text-[10px] text-emerald-800 dark:text-emerald-200">
                                Listo para subir: {relinkFile.name} · {(relinkFile.size / (1024 * 1024)).toFixed(1)} MB
                                {relinkDurationHint ? ` (~${relinkDurationHint}s)` : ''}
                              </div>
                            )}
                          </div>
                        ) : relinkMode === 'hls_package' ? (
                          <div className="space-y-2">
                            <div className="flex flex-wrap gap-2">
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => relinkHlsDirInputRef.current?.click()}
                                className="inline-flex cursor-pointer items-center gap-1.5 rounded border border-emerald-600/70 bg-emerald-50 dark:bg-emerald-950/50 px-3 py-1.5 text-[11px] font-semibold text-emerald-900 dark:text-emerald-200 shadow-xs transition-all hover:bg-emerald-100 dark:hover:bg-emerald-900/70 active:translate-y-px disabled:opacity-50"
                              >
                                <FolderPlus className="h-3.5 w-3.5" />
                                Elegir Carpeta HLS
                              </button>
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => relinkHlsFilesInputRef.current?.click()}
                                className="inline-flex cursor-pointer items-center gap-1.5 rounded border border-slate-400 dark:border-slate-500 bg-slate-100 dark:bg-[#232A36] px-3 py-1.5 text-[11px] font-semibold text-slate-800 dark:text-slate-100 shadow-xs transition-all hover:bg-slate-200 dark:hover:bg-[#313A4B] active:translate-y-px disabled:opacity-50"
                              >
                                Elegir Archivos .m3u8 + .ts
                              </button>
                            </div>
                            {relinkHlsSummary && (
                              <div className="rounded border border-emerald-500/50 bg-emerald-50 dark:bg-emerald-950/40 px-2.5 py-1 font-mono text-[10px] text-emerald-800 dark:text-emerald-200">
                                {relinkHlsSummary}
                              </div>
                            )}
                          </div>
                        ) : relinkMode === 'existing_asset' ? (
                          <div className="space-y-2">
                            <div className="flex flex-wrap items-center justify-between gap-1.5">
                              <div className="flex flex-wrap gap-1">
                                <button
                                  type="button"
                                  onClick={() => setRelinkSourceOrigin('catalog_clip')}
                                  className={`cursor-pointer rounded border px-2 py-0.5 text-[10px] font-semibold transition-all ${
                                    relinkSourceOrigin === 'catalog_clip'
                                      ? 'border-amber-500 bg-amber-600 text-white'
                                      : 'border-slate-300 dark:border-slate-600 bg-slate-100 dark:bg-[#232A36] text-slate-700 dark:text-slate-200 hover:bg-slate-200 dark:hover:bg-[#313A4B]'
                                  }`}
                                >
                                  Clips del Catálogo ({donorCandidates.length})
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setRelinkSourceOrigin('server_disk')}
                                  className={`cursor-pointer rounded border px-2 py-0.5 text-[10px] font-semibold transition-all ${
                                    relinkSourceOrigin === 'server_disk'
                                      ? 'border-amber-500 bg-amber-600 text-white'
                                      : 'border-slate-300 dark:border-slate-600 bg-slate-100 dark:bg-[#232A36] text-slate-700 dark:text-slate-200 hover:bg-slate-200 dark:hover:bg-[#313A4B]'
                                  }`}
                                >
                                  Archivos Guardados en Servidor ({serverLocalFiles.length})
                                </button>
                              </div>
                              <button
                                type="button"
                                disabled={loadingServerFiles}
                                onClick={() => void refreshServerLocalFiles()}
                                className="inline-flex cursor-pointer items-center gap-1 rounded border border-slate-300 dark:border-slate-600 bg-white dark:bg-[#232A36] px-2 py-0.5 text-[10px] font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-[#313A4B]"
                                title="Volver a escanear media-masters/, media-uploads/ y vod-lab/"
                              >
                                <RefreshCw className={`h-2.5 w-2.5 ${loadingServerFiles ? 'animate-spin' : ''}`} />
                                Re-escanear
                              </button>
                            </div>

                            {relinkSourceOrigin === 'catalog_clip' && donorCandidates.length > 0 ? (
                              <>
                                <label className="block">
                                  <span className="text-[11px] font-semibold text-slate-700 dark:text-slate-300">
                                    Elige otro clip del catálogo con video válido:
                                  </span>
                                  <select
                                    value={relinkSourceAssetId || donorCandidates[0]?.id || ''}
                                    onChange={(e) => setRelinkSourceAssetId(e.target.value)}
                                    className="mt-1 w-full cursor-pointer rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#0F131A] px-2.5 py-1.5 text-xs font-medium text-slate-900 dark:text-slate-100"
                                  >
                                    {donorCandidates.map((cand) => (
                                      <option key={cand.id} value={cand.id}>
                                        {cand.title} ({cand.fileName} · {cand.durationSec}s{cand.storageOrigin === 'seed' ? ' · Demo' : ''})
                                      </option>
                                    ))}
                                  </select>
                                </label>
                                <label className="flex cursor-pointer items-center gap-2 text-[11px] text-slate-700 dark:text-slate-300">
                                  <input
                                    type="checkbox"
                                    checked={relinkDeleteDonor}
                                    onChange={(e) => setRelinkDeleteDonor(e.target.checked)}
                                    className="h-3.5 w-3.5 cursor-pointer accent-amber-600"
                                  />
                                  <span>
                                    Eliminar el clip duplicado después de transferir su video (si no se usa en ningún programa)
                                  </span>
                                </label>
                              </>
                            ) : relinkSourceOrigin === 'server_disk' && serverLocalFiles.length > 0 ? (
                              <label className="block">
                                <span className="text-[11px] font-semibold text-slate-700 dark:text-slate-300">
                                  Elige un archivo o paquete HLS ya guardado en el servidor:
                                </span>
                                <select
                                  value={selectedServerKey || serverLocalFiles[0]?.key || ''}
                                  onChange={(e) => setSelectedServerKey(e.target.value)}
                                  className="mt-1 w-full cursor-pointer rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#0F131A] px-2.5 py-1.5 text-xs font-medium text-slate-900 dark:text-slate-100"
                                >
                                  {serverLocalFiles.map((srv) => (
                                    <option key={srv.key} value={srv.key}>
                                      [{srv.locationLabel}] {srv.label} · {(srv.sizeBytes / (1024 * 1024)).toFixed(1)} MB
                                      {srv.inUseByTitles.length > 0 ? ` (en: ${srv.inUseByTitles.join(', ')})` : ' (Sin asignar)'}
                                    </option>
                                  ))}
                                </select>
                              </label>
                            ) : (
                              <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-amber-400/50 bg-amber-50 dark:bg-amber-950/30 px-2.5 py-2 text-[11px] text-amber-800 dark:text-amber-200">
                                <span>
                                  {relinkSourceOrigin === 'catalog_clip'
                                    ? 'No hay otros clips con video disponible en el catálogo en este momento.'
                                    : 'No hay archivos de video guardados en el almacenamiento local del servidor.'}
                                </span>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setRelinkMode('single_file');
                                    relinkSingleFileInputRef.current?.click();
                                  }}
                                  className="inline-flex cursor-pointer items-center gap-1 rounded border border-amber-500 bg-amber-600 px-2.5 py-1 text-[10px] font-bold text-white hover:bg-amber-500"
                                >
                                  <Upload className="h-3 w-3" />
                                  Subir Video Ahora
                                </button>
                              </div>
                            )}
                          </div>
                        ) : (
                          <input
                            ref={relinkUrlInputRef}
                            type="url"
                            value={relinkExternalUrl}
                            onChange={(e) => setRelinkExternalUrl(e.target.value)}
                            placeholder="https://tu-servidor.com/videos/clip/index.m3u8"
                            className="w-full rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#0F131A] px-2.5 py-1.5 font-mono text-[11px] text-slate-900 dark:text-slate-100"
                          />
                        )}

                        {relinkProgress && (
                          <div className="rounded bg-blue-50 dark:bg-blue-950/40 px-2 py-1 font-mono text-[10px] text-blue-700 dark:text-blue-300">
                            {relinkProgress}
                          </div>
                        )}
                        {relinkError && (
                          <div className="rounded bg-red-50 dark:bg-red-950/40 px-2 py-1 text-[10px] text-red-700 dark:text-red-300">
                            {relinkError}
                          </div>
                        )}

                        {(() => {
                          const usingServerDisk =
                            relinkSourceOrigin === 'server_disk' ||
                            (donorCandidates.length === 0 && serverLocalFiles.length > 0);
                          const relinkReady =
                            relinkMode === 'single_file'
                              ? Boolean(relinkFile)
                              : relinkMode === 'hls_package'
                                ? Boolean(relinkHlsManifest && relinkHlsTsFiles.length > 0)
                                : relinkMode === 'existing_asset'
                                  ? usingServerDisk
                                    ? Boolean(selectedServerKey || serverLocalFiles[0]?.key)
                                    : Boolean(relinkSourceAssetId || donorCandidates[0]?.id)
                                  : Boolean(relinkExternalUrl.trim());
                          return (
                            <div className="flex items-center justify-between gap-2 pt-0.5">
                              <span className="text-[10px] text-slate-500 dark:text-slate-400">
                                {relinkReady
                                  ? 'Listo para aplicar el reemplazo.'
                                  : 'Selecciona primero el archivo, clip o URL arriba.'}
                              </span>
                              <button
                                type="button"
                                disabled={busy || !relinkReady}
                                onClick={() => void submitRelink()}
                                className="inline-flex cursor-pointer items-center gap-1.5 rounded border border-blue-400 bg-[#2F6FED] px-3 py-1.5 text-[11px] font-semibold text-white shadow-sm transition-all hover:bg-blue-500 hover:ring-2 hover:ring-blue-400/50 active:translate-y-px disabled:cursor-not-allowed disabled:border-slate-400 disabled:bg-slate-400/50 disabled:text-slate-200 disabled:shadow-none"
                              >
                                <Link2 className="h-3.5 w-3.5" />
                                {relinkMode === 'existing_asset'
                                  ? usingServerDisk
                                    ? 'Vincular Archivo del Servidor'
                                    : 'Transferir Media Ahora'
                                  : 'Aplicar Re-vínculo'}
                              </button>
                            </div>
                          );
                        })()}
                      </div>
                    )}
                  </div>

                  {/* Metadata Form Fields */}
                  <div className="space-y-2.5 text-xs">
                    <label className="block">
                      <span className="font-semibold text-slate-800 dark:text-slate-200">Título Broadcast:</span>
                      <input
                        type="text"
                        value={editTitle}
                        onChange={(e) => setEditTitle(e.target.value)}
                        className="mt-1 w-full rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#131820] px-2.5 py-1.5 text-sm font-medium text-slate-900 dark:text-slate-100"
                      />
                    </label>

                    <label className="block">
                      <span className="font-semibold text-slate-800 dark:text-slate-200">Tipo de Activo:</span>
                      <select
                        value={editKind}
                        onChange={(e) => setEditKind(e.target.value as MediaKind)}
                        className="mt-1 w-full rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#131820] px-2.5 py-1.5 text-xs text-slate-900 dark:text-slate-100"
                      >
                        {KINDS.map((k) => (
                          <option key={k} value={k}>
                            {mediaKindLabel(k)}
                          </option>
                        ))}
                      </select>
                      <span className="mt-1 block text-[10px] leading-snug text-slate-500 dark:text-slate-400">
                        Cambiar el tipo no mueve ni borra archivos; solo cambia cómo se clasifica el clip en el
                        catálogo y en los selectores.
                      </span>
                    </label>

                    <div className="grid grid-cols-2 gap-2.5">
                      <label className="block">
                        <span className="font-semibold text-slate-800 dark:text-slate-200">
                          Slug / Carpeta (sin romper vínculos):
                        </span>
                        <input
                          type="text"
                          value={editSlug}
                          onChange={(e) => setEditSlug(e.target.value)}
                          className="mt-1 w-full rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#131820] px-2.5 py-1.5 font-mono text-xs text-slate-900 dark:text-slate-100"
                        />
                      </label>

                      <label className="block">
                        <span className="font-semibold text-slate-800 dark:text-slate-200">Categoría:</span>
                        <CategorySelect
                          value={editCategory}
                          options={categoryOptions}
                          onChange={setEditCategory}
                          className="mt-1 w-full rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#131820] px-2.5 py-1.5 text-xs text-slate-900 dark:text-slate-100"
                          inputClassName="w-full rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#131820] px-2.5 py-1.5 text-xs text-slate-900 dark:text-slate-100"
                        />
                      </label>
                    </div>

                    <div>
                      <span className="font-semibold text-slate-800 dark:text-slate-200">Etiquetas (Tags):</span>
                      <div className="mt-1 flex flex-wrap items-center gap-1.5 rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#131820] p-2">
                        {editTags.map((tag) => (
                          <span
                            key={tag}
                            className="inline-flex items-center gap-1 rounded bg-[#56637A] px-2 py-0.5 text-[11px] font-medium text-white"
                          >
                            {tag}
                            <button
                              type="button"
                              onClick={() => setEditTags((prev) => prev.filter((t) => t !== tag))}
                              className="hover:text-amber-300"
                            >
                              ×
                            </button>
                          </span>
                        ))}
                        <div className="inline-flex items-center gap-1">
                          <input
                            type="text"
                            value={newTagInput}
                            onChange={(e) => setNewTagInput(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' && newTagInput.trim()) {
                                e.preventDefault();
                                setEditTags((prev) => Array.from(new Set([...prev, newTagInput.trim()])));
                                setNewTagInput('');
                              }
                            }}
                            placeholder="Nueva..."
                            className="w-20 rounded border border-slate-300 dark:border-slate-600 bg-white dark:bg-[#1B212C] px-1.5 py-0.5 text-[11px] text-slate-900 dark:text-slate-100"
                          />
                          <button
                            type="button"
                            onClick={() => {
                              if (!newTagInput.trim()) return;
                              setEditTags((prev) => Array.from(new Set([...prev, newTagInput.trim()])));
                              setNewTagInput('');
                            }}
                            className="rounded bg-slate-200 dark:bg-[#2E3440] px-1.5 py-0.5 text-[11px] font-bold text-slate-800 dark:text-slate-200 hover:bg-slate-300 dark:hover:bg-[#3A4354]"
                          >
                            +
                          </button>
                        </div>
                      </div>
                    </div>

                    <div>
                      <span className="font-semibold text-slate-800 dark:text-slate-200">
                        Clasificación (Content Rating):
                      </span>
                      <div className="mt-1 flex flex-wrap gap-1">
                        {RATINGS.map((r) => (
                          <button
                            key={r}
                            type="button"
                            onClick={() => setEditRating(r)}
                            className={`rounded border px-2.5 py-1 text-[11px] font-semibold transition-colors ${
                              editRating === r
                                ? 'border-[#2F6FED] bg-[#2F6FED] text-white'
                                : 'border-slate-400 dark:border-slate-600 bg-slate-200 dark:bg-[#2A313D] text-slate-800 dark:text-slate-200 hover:bg-slate-300 dark:hover:bg-[#363E4D]'
                            }`}
                          >
                            {r}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                      <div className="block">
                        <span className="font-semibold text-slate-800 dark:text-slate-200">Resolución:</span>
                        <div className="mt-1 w-full rounded border border-slate-300 dark:border-[#323A49] bg-slate-200/70 dark:bg-[#131820]/70 px-2 py-1 font-mono text-[11px] text-slate-700 dark:text-slate-300">
                          {selectedAsset.resolution}
                        </div>
                      </div>
                      <div className="block">
                        <span className="font-semibold text-slate-800 dark:text-slate-200">FPS:</span>
                        <div className="mt-1 w-full rounded border border-slate-300 dark:border-[#323A49] bg-slate-200/70 dark:bg-[#131820]/70 px-2 py-1 font-mono text-[11px] text-slate-700 dark:text-slate-300">
                          {selectedAsset.fps} fps
                        </div>
                      </div>
                      <div className="block">
                        <span className="font-semibold text-slate-800 dark:text-slate-200">Modo FPS:</span>
                        <div className="mt-1 w-full rounded border border-slate-300 dark:border-[#323A49] bg-slate-200/70 dark:bg-[#131820]/70 px-2 py-1 font-mono text-[11px] text-slate-700 dark:text-slate-300">
                          {selectedAsset.frameRateMode ?? 'CFR'}
                        </div>
                      </div>
                      <div className="block">
                        <span className="font-semibold text-slate-800 dark:text-slate-200">Segmento:</span>
                        <div className="mt-1 w-full rounded border border-slate-300 dark:border-[#323A49] bg-slate-200/70 dark:bg-[#131820]/70 px-2 py-1 font-mono text-[11px] text-slate-700 dark:text-slate-300">
                          {selectedAsset.segmentDurationSec ?? channelTargetSeg}s
                        </div>
                      </div>
                    </div>
                  </div>
                </div>

                <div className="border-t border-slate-300 dark:border-[#333C4D] pt-2.5 text-[11px] text-slate-700 dark:text-slate-300 font-mono tabular-nums space-y-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-sans font-semibold text-slate-900 dark:text-white">Resumen Técnico:</span>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {profileIssueByAssetId.has(selectedAsset.id) ? (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => onNormalizeProfile([selectedAsset.id])}
                          className="rounded bg-amber-600 px-2 py-0.5 font-sans text-[10px] font-semibold text-white hover:bg-amber-500 disabled:opacity-50"
                        >
                          Ajustar a {channelTargetRes} · {channelTargetFps}fps {channelTargetRateMode} · {channelTargetSeg}s
                        </button>
                      ) : (
                        <span className="rounded bg-emerald-600/15 px-2 py-0.5 font-sans text-[10px] font-semibold text-emerald-700 dark:text-emerald-300">
                          Perfil HLS OK ({channelTargetRateMode})
                        </span>
                      )}
                      {selectedAsset.mediaUrl &&
                        !selectedAsset.mediaMissing &&
                        !selectedAsset.storageOrigin?.startsWith('remote') &&
                        selectedAsset.hlsPresegmentedBy !== 'imported' && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => onPresegmentMedia([selectedAsset.id])}
                          className="rounded bg-[#2F6FED] px-2 py-0.5 font-sans text-[10px] font-semibold text-white hover:bg-blue-500 disabled:opacity-50"
                        >
                          {selectedAsset.hlsStatus === 'ready' ? 'Re-segmentar HLS' : 'Pre-segmentar HLS'}
                        </button>
                      )}
                    </div>
                  </div>
                  <div>
                    Duración Fija: {selectedAsset.durationSec}s · {selectedAsset.audioCodec} · {selectedAsset.videoCodec}
                  </div>
                  {(selectedAsset.hlsPlaylistUrl || selectedAsset.masterBackupPath || selectedAsset.externalMediaUrl) && (
                    <div className="text-[10px] text-slate-600 dark:text-slate-400 space-y-0.5">
                      {selectedAsset.externalMediaUrl ? (
                        <div className="truncate">
                          Fuente Externa: <span className="text-sky-700 dark:text-sky-300">{selectedAsset.externalMediaUrl}</span>
                        </div>
                      ) : selectedAsset.hlsPlaylistUrl ? (
                        <div>
                          Pre-segmentado: <span className="text-emerald-700 dark:text-emerald-300">vod-lab/{selectedAsset.slug}/hls/index.m3u8</span>
                        </div>
                      ) : null}
                      {selectedAsset.masterBackupPath && (
                        <div>
                          Respaldo Master: <span className="text-blue-700 dark:text-blue-300">{selectedAsset.masterBackupPath}</span>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {/* SCREEN 7: MEDIA LIBRARY / VIDEOTECA (07_Videoteca) */}
      {subTab === 'library' && (
        <div className="flex-1 min-h-0 flex flex-col gap-2">
          {/* Filter Bar */}
          <div className="shrink-0 flex flex-wrap items-center gap-2 rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-white dark:bg-[#131924] px-3 py-2 text-xs text-slate-800 dark:text-slate-200">
            <div className="flex items-center gap-1.5 flex-1 min-w-[200px]">
              <span className="font-semibold text-slate-700 dark:text-slate-300">Buscar:</span>
              <div className="relative flex-1">
                <input
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Título, slug o ID..."
                  className="w-full rounded border border-slate-400 dark:border-slate-500 bg-white dark:bg-[#131820] px-2.5 py-1 pr-7 text-xs text-slate-900 dark:text-slate-100"
                />
                <Search className="pointer-events-none absolute right-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500 dark:text-slate-400" />
              </div>
            </div>

            <label className="flex items-center gap-1.5">
              <span className="font-semibold text-slate-700 dark:text-slate-300">Categoría:</span>
              <select
                value={categoryFilter}
                onChange={(e) => setCategoryFilter(e.target.value)}
                className="rounded border border-slate-400 dark:border-slate-500 bg-slate-100 dark:bg-[#4E5768] px-2 py-1 text-xs text-slate-900 dark:text-white"
              >
                <option value="all">Todas</option>
                {categories.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </label>

            <label className="flex items-center gap-1.5">
              <span className="font-semibold text-slate-700 dark:text-slate-300">Tipo:</span>
              <select
                value={kindFilter}
                onChange={(e) => setKindFilter(e.target.value as 'all' | MediaKind)}
                className="rounded border border-slate-400 dark:border-slate-500 bg-slate-100 dark:bg-[#4E5768] px-2 py-1 text-xs text-slate-900 dark:text-white"
              >
                <option value="all">Todos</option>
                {KINDS.map((k) => (
                  <option key={k} value={k}>
                    {mediaKindLabel(k)}
                  </option>
                ))}
              </select>
            </label>

            <label className="flex items-center gap-1.5">
              <span className="font-semibold text-slate-700 dark:text-slate-300">Rating:</span>
              <select
                value={ratingFilter}
                onChange={(e) => setRatingFilter(e.target.value as 'all' | ContentRating)}
                className="rounded border border-slate-400 dark:border-slate-500 bg-slate-100 dark:bg-[#4E5768] px-2 py-1 text-xs text-slate-900 dark:text-white"
              >
                <option value="all">Todos</option>
                {RATINGS.map((r) => (
                  <option key={r} value={r}>
                    {r}
                  </option>
                ))}
              </select>
            </label>

            <label className="flex items-center gap-1.5">
              <span className="font-semibold text-slate-700 dark:text-slate-300">Nodos:</span>
              <select
                value={nodeFilter}
                onChange={(e) => setNodeFilter(e.target.value as typeof nodeFilter)}
                className="rounded border border-slate-400 dark:border-slate-500 bg-slate-100 dark:bg-[#4E5768] px-2 py-1 text-xs text-slate-900 dark:text-white"
              >
                <option value="all">Todos</option>
                <option value="has_nodes">Con nodos marcados</option>
                <option value="long_only">Clips largos (&ge;5m)</option>
              </select>
            </label>
          </div>

          <div className="flex-1 min-h-0 grid grid-cols-1 gap-2 xl:grid-cols-[minmax(0,1fr)_320px] 2xl:grid-cols-[minmax(0,1fr)_360px] xl:overflow-hidden">
            {/* Indexed Clips Table */}
            <div className="min-w-0 flex flex-col min-h-0 overflow-hidden rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-[#F4F7FB] dark:bg-[#0F141C] text-slate-900 dark:text-slate-100">
              <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 bg-[#DFE5EE] dark:bg-[#161D28] px-3 py-1.5 text-[11px] font-bold tracking-wider text-slate-900 dark:text-slate-100 uppercase border-b border-slate-300 dark:border-[#232D3E]">
                <span>Clips Indexados ({filteredAssets.length})</span>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => onNormalizeProfile()}
                  title="Ajusta toda la videoteca al perfil maestro del canal y pre-segmenta los clips físicos al valor de segmento configurado"
                  className="rounded-[3px] bg-amber-600 px-2.5 py-0.5 text-[10px] font-bold normal-case text-white hover:bg-amber-500 disabled:opacity-50"
                >
                  Normalizar y Pre-segmentar Todo ({channelTargetSeg}s)
                </button>
              </div>

              <div className="flex-1 min-h-0 overflow-auto bg-white dark:bg-[#0B0F16]">
                <table className="w-full min-w-[640px] table-fixed text-left text-xs">
                  <colgroup>
                    <col style={{ width: 34 }} />
                    <col />
                    <col style={{ width: 96 }} />
                    <col style={{ width: 92 }} />
                    <col style={{ width: 50 }} />
                    <col style={{ width: 46 }} />
                    <col style={{ width: 96 }} />
                  </colgroup>
                  <thead className="sticky top-0 z-10 bg-slate-600 dark:bg-[#1B2433] text-white">
                    <tr>
                      <th className="px-2 py-2 font-medium">#</th>
                      <th className="px-2 py-2 font-medium">Título e ID</th>
                      <th className="px-2 py-2 font-medium leading-tight">Categoría y Tags</th>
                      <th className="px-2 py-2 font-medium text-right">Duración</th>
                      <th className="px-1.5 py-2 font-medium text-center">Rating</th>
                      <th className="px-1.5 py-2 font-medium text-center">Nodos</th>
                      <th className="px-2 py-2 font-medium text-right">Acciones</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-300 dark:divide-[#2B3342] bg-white dark:bg-[#131820]">
                    {filteredAssets.map((asset, i) => {
                      const nodesCount = state.cues[asset.id]?.nodes.length ?? 0;
                      const isSel = asset.id === selectedAsset?.id;
                      const stats = computeEditedClipStats(asset.durationSec, state.cues[asset.id]);
                      return (
                        <tr
                          key={asset.id}
                          onClick={() => setSelectedAssetId(asset.id)}
                          className={`cursor-pointer ${
                            isSel
                              ? 'bg-blue-50 dark:bg-blue-950/50 ring-1 ring-inset ring-blue-500'
                              : 'hover:bg-slate-50 dark:hover:bg-[#1D2430]'
                          }`}
                        >
                          <td className="px-2 py-2.5 font-mono text-slate-500 dark:text-slate-400 tabular-nums">
                            {i + 1}
                          </td>
                          <td className="px-2 py-2.5">
                            <div className="flex items-start gap-2.5">
                              <BroadcastThumbnail
                                asset={asset}
                                compact
                                className="h-11 w-[68px] shrink-0 rounded border border-slate-400 dark:border-slate-600 2xl:h-12 2xl:w-20"
                              />
                              <div className="min-w-0 flex-1">
                                <div className="break-words font-semibold leading-tight text-slate-900 dark:text-slate-100">
                                  {asset.title}
                                </div>
                                <div className="mt-0.5 flex flex-wrap items-center gap-1 font-mono text-[10px] text-slate-500 dark:text-slate-400">
                                  <span className="break-all">{asset.slug}</span>
                                  {(() => {
                                    const hb = assetHlsBadge(asset);
                                    return hb ? (
                                      <span className={`rounded px-1.5 py-0.5 text-[9px] font-bold ${hb.cls}`}>
                                        {hb.label}
                                      </span>
                                    ) : null;
                                  })()}
                                </div>
                              </div>
                            </div>
                          </td>
                          <td className="px-2 py-2.5 text-slate-700 dark:text-slate-300">
                            <div className="break-words font-medium leading-snug">{asset.category}</div>
                            <div className="break-words text-[11px] leading-snug text-slate-500 dark:text-slate-400">
                              {asset.tags.map((t) => `#${t}`).join(' ')}
                            </div>
                          </td>
                          <td className="px-2 py-2.5 text-right font-mono text-slate-800 dark:text-slate-200 tabular-nums">
                            {stats.isEdited ? (
                              <>
                                <div className="whitespace-nowrap font-semibold text-emerald-700 dark:text-emerald-300">
                                  Aire: {formatDuration(stats.totalProgramSpanSec)}
                                </div>
                                <div className="break-words text-[10px] leading-snug text-slate-500 dark:text-slate-400">
                                  Orig: {formatDuration(asset.durationSec)}
                                  {stats.hiddenSec > 0 ? ` · -${stats.hiddenSec}s` : ''}
                                  {stats.breaksSec > 0 ? ` · +${stats.breaksSec}s nodos` : ''}
                                </div>
                              </>
                            ) : (
                              <>
                                <div className="whitespace-nowrap">{formatDuration(asset.durationSec)}</div>
                                <div className="text-[11px] text-slate-500 dark:text-slate-400">({asset.durationSec}s)</div>
                              </>
                            )}
                          </td>
                          <td className="whitespace-nowrap px-1.5 py-2.5 text-center font-mono text-[11px] font-semibold text-slate-700 dark:text-slate-300">
                            {asset.rating}
                          </td>
                          <td className="whitespace-nowrap px-1.5 py-2.5 text-center font-mono tabular-nums">
                            <span
                              className={`inline-block rounded px-1.5 py-0.5 font-semibold ${
                                nodesCount > 0
                                  ? 'bg-amber-400 text-slate-950'
                                  : 'bg-slate-200 dark:bg-[#2B3342] text-slate-700 dark:text-slate-300'
                              }`}
                            >
                              {nodesCount}
                            </span>
                          </td>
                          <td className="px-2 py-2.5 text-right align-middle">
                            <div className="flex w-full flex-col items-stretch gap-1">
                              {asset.mediaMissing && (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    openRelinkForAsset(asset.id, 'single_file', false);
                                  }}
                                  className="w-full cursor-pointer whitespace-nowrap rounded border border-red-400 bg-red-600 px-1.5 py-0.5 text-[10.5px] font-bold leading-tight text-white shadow-xs transition-all hover:bg-red-500 active:translate-y-px"
                                >
                                  Re-vincular
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  openMetaEditor(asset);
                                }}
                                className="w-full cursor-pointer whitespace-nowrap rounded border border-slate-400 dark:border-slate-500 bg-slate-100 dark:bg-[#2A313D] px-1.5 py-0.5 text-[10.5px] font-medium leading-tight text-slate-800 dark:text-slate-100 shadow-xs transition-all hover:bg-slate-200 dark:hover:bg-[#3A4354] active:translate-y-px"
                              >
                                Editar ficha
                              </button>
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setMarkerAssetId(asset.id);
                                  onChangeSubTab('marker');
                                }}
                                className="w-full cursor-pointer whitespace-nowrap rounded border border-slate-400 dark:border-slate-500 bg-slate-100 dark:bg-[#2A313D] px-1.5 py-0.5 text-[10.5px] font-medium leading-tight text-slate-800 dark:text-slate-100 shadow-xs transition-all hover:bg-slate-200 dark:hover:bg-[#3A4354] active:translate-y-px"
                              >
                                Nodos
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Right Clip Inspector */}
            {selectedAsset && (
              <div className="min-w-0 flex flex-col min-h-0 overflow-hidden rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-[#F4F7FB] dark:bg-[#0F141C] text-slate-900 dark:text-slate-100">
                <div className="shrink-0 flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 bg-[#DFE5EE] dark:bg-[#161D28] px-3 py-1.5 text-[11px] font-bold tracking-wider text-slate-900 dark:text-slate-100 uppercase border-b border-slate-300 dark:border-[#232D3E]">
                  <span className="min-w-0 truncate">Inspector de Clip ({selectedAsset.id})</span>
                  <span className="shrink-0 font-normal normal-case text-slate-700 dark:text-slate-300">
                    En {state.programs.filter((p) => p.items.some((i) => i.assetId === selectedAsset.id)).length} Programas
                  </span>
                </div>

                <div className="p-3 space-y-3 flex-1 min-h-0 overflow-y-auto flex flex-col justify-between text-xs">
                  <div className="space-y-3">
                    <div className="overflow-hidden rounded border border-slate-700 bg-black">
                      <div className="aspect-video w-full">
                        {selectedAsset.mediaMissing ? (
                          <div className="flex h-full w-full flex-col items-center justify-center gap-2 bg-[#1B1216] p-3 text-center">
                            <AlertTriangle className="h-6 w-6 text-red-400" />
                            <div className="text-[11px] font-semibold text-red-200">
                              Archivo faltante en disco
                            </div>
                            <button
                              type="button"
                              onClick={() => openRelinkForAsset(selectedAsset.id, 'single_file', false)}
                              className="cursor-pointer rounded border border-red-400 bg-red-600 px-3 py-1 text-[11px] font-semibold text-white shadow-xs transition-all hover:bg-red-500 active:translate-y-px"
                            >
                              Re-vincular en Paso 1
                            </button>
                          </div>
                        ) : selectedAsset.mediaUrl ? (
                          <HlsSmartVideo
                            key={`${selectedAsset.id}:${selectedAsset.mediaUrl}`}
                            src={assetSrc(selectedAsset)}
                            className="h-full w-full object-cover"
                          />
                        ) : (
                          <BroadcastThumbnail asset={selectedAsset} title={selectedAsset.title} className="h-full w-full" />
                        )}
                      </div>
                    </div>

                    <div className="min-w-0 space-y-1.5 break-words text-slate-800 dark:text-slate-200">
                      <div>
                        <span className="font-semibold">Título Broadcast:</span> {selectedAsset.title}
                      </div>
                      <div>
                        <span className="font-semibold">VOD Asset ID:</span>{' '}
                        <span className="break-all rounded bg-[#626C7C] px-2 py-0.5 font-mono text-white">
                          {selectedAsset.slug}
                        </span>
                      </div>
                      <div>
                        <span className="font-semibold">Ruta Metadata:</span>{' '}
                        <span className="break-all font-mono text-slate-700 dark:text-slate-300">
                          vod-lab/{selectedAsset.slug}/meta.json
                        </span>
                      </div>
                      <div>
                        <span className="font-semibold">Nodos Vinculados:</span>{' '}
                        {state.cues[selectedAsset.id]?.segments.length ?? 0} Segmentos ·{' '}
                        {state.cues[selectedAsset.id]?.nodes.length ?? 0} Cortes ·{' '}
                        {state.cues[selectedAsset.id]?.hiddenRanges?.length ?? 0} Tramos Ocultos
                      </div>
                      <div className="flex items-center gap-2 pt-1">
                        <span className="font-semibold">Estado Sync:</span>
                        <span className="inline-flex items-center gap-1 rounded bg-[#2E8B57] px-2.5 py-0.5 font-mono text-[11px] text-white">
                          <Check className="h-3 w-3" />
                          meta.json + vod-durations.json Sincronizado
                        </span>
                      </div>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-300 dark:border-[#333C4D] pt-3">
                    <button
                      type="button"
                      onClick={() => {
                        setMarkerAssetId(selectedAsset.id);
                        onChangeSubTab('marker');
                      }}
                      className="min-w-[170px] flex-1 rounded bg-[#3B76D8] px-3 py-2.5 text-sm font-semibold leading-tight text-white hover:bg-blue-600"
                    >
                      Abrir en Marcador de Nodos
                    </button>
                    <div className="shrink-0 text-right font-mono text-[11px] text-slate-600 dark:text-slate-400">
                      <div>{selectedAsset.resolution} · {selectedAsset.fps}fps</div>
                      <div>{selectedAsset.videoCodec}</div>
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* SCREEN 2: LONG CLIP NODE & SEGMENT MARKER (02_masterclip_timeline) */}
      {subTab === 'marker' && markerAsset && (() => {
        const markerFps = markerAsset.fps > 0 && Number.isFinite(markerAsset.fps) ? markerAsset.fps : 30;
        const exactPlayhead = roundSec(playheadSec);
        const frameNum = Math.round(exactPlayhead * markerFps);
        // Tiempo restante del clip en la vista final: lo que queda por delante del
        // cabezal descontando los tramos ocultos (y sumando los nodos, igual que
        // el total editado). Se recalcula mientras se arrastra u oculta material.
        const mergedHiddenForPlayhead = mergeHiddenRanges(markerAsset.durationSec, draftHiddenRanges);
        const hiddenBeforePlayhead = mergedHiddenForPlayhead.reduce(
          (acc, h) => (exactPlayhead <= h.startSec ? acc : acc + Math.max(0, Math.min(exactPlayhead, h.endSec) - h.startSec)),
          0
        );
        const breaksBeforePlayhead = draftNodes.reduce(
          (acc, n) =>
            n.atSec < exactPlayhead && !mergedHiddenForPlayhead.some((h) => n.atSec > h.startSec && n.atSec < h.endSec)
              ? acc + Math.max(0, n.durationSec)
              : acc,
          0
        );
        const remainingEditedSec = Math.max(
          0,
          roundSec(
            hiddenStats.totalProgramSpanSec -
              Math.max(0, exactPlayhead - hiddenBeforePlayhead) -
              breaksBeforePlayhead
          )
        );
        // Frames realmente vistos en la vista final hasta el cabezal (ocultos
        // descontados, nodos sumados): el contador de frames del clip completo
        // no sirve cuando se oculta material.
        const visibleElapsedSec = Math.max(0, roundSec(hiddenStats.totalProgramSpanSec - remainingEditedSec));
        const visibleFrameNum = Math.round(visibleElapsedSec * markerFps);
        const playheadInsideHidden = draftHiddenRanges.find(
          (h) => playheadSec >= h.startSec && playheadSec < h.endSec
        );
        const playheadPct = Math.min(100, Math.max(0, (playheadSec / Math.max(1, markerAsset.durationSec)) * 100));
        const markInPct =
          markInSec !== null ? Math.min(100, Math.max(0, (markInSec / Math.max(1, markerAsset.durationSec)) * 100)) : null;

        const sortedDraftSegments = [...draftSegments].sort((a, b) => a.inSec - b.inSec);
        const segmentChainInfo = new Map<string, { label: string; cls: string; frames: number }>();
        for (let i = 1; i < sortedDraftSegments.length; i++) {
          const prevSeg = sortedDraftSegments[i - 1];
          const seg = sortedDraftSegments[i];
          const rawFrames = (seg.inSec - prevSeg.outSec) * markerFps;
          const frames = Math.abs(rawFrames) < 0.5 ? 0 : Math.round(rawFrames);
          segmentChainInfo.set(seg.id, {
            label: frames === 0 ? '0f encadenado' : frames > 0 ? `+${frames}f hueco` : `${frames}f solape`,
            cls:
              frames === 0
                ? 'bg-emerald-600/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/40'
                : frames > 0
                  ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/40'
                  : 'bg-rose-600/15 text-rose-700 dark:text-rose-300 border-rose-500/40',
            frames,
          });
        }
        const selectedSegChainIdx = selectedSeg
          ? sortedDraftSegments.findIndex((s) => s.id === selectedSeg.id)
          : -1;
        const prevChainSeg = selectedSegChainIdx > 0 ? sortedDraftSegments[selectedSegChainIdx - 1] : undefined;
        const nextChainSeg =
          selectedSegChainIdx >= 0 && selectedSegChainIdx < sortedDraftSegments.length - 1
            ? sortedDraftSegments[selectedSegChainIdx + 1]
            : undefined;
        const selectedChainInfo = selectedSeg ? segmentChainInfo.get(selectedSeg.id) : undefined;

        const panelTabClass = (active: boolean) =>
          `whitespace-nowrap rounded-[3px] px-2 py-0.5 text-[11px] font-bold ${
            active ? 'bg-[#2F6FED] text-white' : 'bg-[#626C7C] text-slate-200 hover:bg-slate-600'
          }`;

        const markerPanelTabs = (
          <div className="shrink-0 flex items-center justify-between gap-2 bg-[#DFE5EE] dark:bg-[#161D28] px-2 py-1.5 text-[11px] font-bold tracking-wider text-slate-900 dark:text-slate-100 uppercase border-b border-slate-300 dark:border-[#232D3E]">
            <div className="flex flex-wrap items-center gap-1 normal-case">
              <button
                type="button"
                onClick={() => setMarkerPanelTab('clips')}
                className={panelTabClass(markerPanelTab === 'clips')}
              >
                Clips ({state.sources.length})
              </button>
              <button
                type="button"
                onClick={() => setMarkerPanelTab('list')}
                className={panelTabClass(markerPanelTab === 'list')}
              >
                Segmentos y Nodos ({combinedTimelineItems.length})
              </button>
              <button
                type="button"
                onClick={() => setMarkerPanelTab('inspector')}
                className={panelTabClass(markerPanelTab === 'inspector')}
              >
                Inspector
              </button>
            </div>
            <span className="hidden max-w-[110px] truncate font-mono text-[10px] font-normal normal-case text-slate-600 dark:text-slate-400 sm:inline">
              {markerAsset.slug}
            </span>
          </div>
        );

        return (
          <div className="flex-1 min-h-0 flex flex-col gap-2 lg:grid lg:grid-cols-12 lg:grid-rows-[minmax(0,1fr)_auto] lg:gap-2 lg:overflow-hidden">
            {/* Top Split: Player (right) + Segments/Inspector card (left) */}
            <div className="grid grid-cols-1 gap-2 min-h-0 lg:contents">
              {/* Left: Real-Time Preview Player + Exact Pause Marking Controls */}
              <div className="lg:col-span-7 lg:col-start-6 lg:row-start-1 flex flex-col min-h-0 overflow-hidden rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-[#F4F7FB] dark:bg-[#0F141C] text-slate-900 dark:text-slate-100">
                <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 bg-[#DFE5EE] dark:bg-[#161D28] px-3 py-1.5 text-[11px] font-bold tracking-wider text-slate-900 dark:text-slate-100 uppercase border-b border-slate-300 dark:border-[#232D3E]">
                  <span className="inline-flex items-center gap-1.5">
                    <Tv className="h-3.5 w-3.5 text-blue-600 dark:text-blue-400" />
                    Monitor en Tiempo Real
                  </span>
                  <div className="flex items-center gap-1.5 normal-case">
                    <button
                      type="button"
                      onClick={() => setPreviewEditedMode((v) => !v)}
                      title="Activa o desactiva la función Ocultar (y Ad Breaks) en el monitor para ubicar puntos exactos de salida y entrada"
                      className={`inline-flex items-center gap-1 rounded-[3px] px-2 py-0.5 text-[10px] font-bold transition-colors ${
                        previewEditedMode
                          ? 'bg-emerald-600 text-white hover:bg-emerald-500'
                          : 'bg-slate-600 text-slate-100 hover:bg-slate-500'
                      }`}
                    >
                      <EyeOff className="h-3 w-3" />
                      {previewEditedMode ? 'Ocultar: ACTIVO' : 'Ocultar: DESACTIVADO'}
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        setBreakVisualMode((m) => (m === 'slate' ? 'black' : m === 'black' ? 'clip' : 'slate'))
                      }
                      title="Elige cómo visualizar los espacios de Ad Break: slate simulado, negro o el clip de planta configurado"
                      className="rounded-[3px] bg-slate-800 px-2 py-0.5 text-[10px] font-semibold text-amber-300 border border-amber-500/40 hover:bg-slate-700"
                    >
                      Break: {breakVisualMode === 'black' ? 'Negro' : breakVisualMode === 'clip' ? 'Clip' : 'Slate'}
                    </button>
                  </div>
                </div>

                <div className="p-2.5 space-y-2 flex-1 min-h-0 overflow-y-auto flex flex-col justify-between bg-[#0B0E14] text-slate-100">
                  {/* Video / Black / Slate Monitor Stage */}
                  <div className="relative aspect-video max-h-[200px] w-full mx-auto shrink-0 overflow-hidden rounded-[3px] border border-slate-700 bg-black lg:aspect-auto lg:max-h-none lg:min-h-0 lg:flex-1">
                    {markerAsset.mediaMissing ? (
                      <div className="flex h-full w-full flex-col items-center justify-center gap-2 bg-[#1B1216] p-4 text-center">
                        <AlertTriangle className="h-7 w-7 text-red-400" />
                        <div className="text-xs font-bold text-red-200">
                          El archivo de video físico de este clip no está disponible
                        </div>
                        <button
                          type="button"
                          onClick={() => openRelinkForAsset(markerAsset.id, 'single_file', false)}
                          className="inline-flex cursor-pointer items-center gap-1.5 rounded border border-red-400 bg-red-600 px-3 py-1.5 text-xs font-semibold text-white shadow-xs transition-all hover:bg-red-500 active:translate-y-px"
                        >
                          <Link2 className="h-3.5 w-3.5" />
                          Re-vincular Archivo o Servidor
                        </button>
                      </div>
                    ) : markerAsset.mediaUrl ? (
                      <>
                        <video
                          key={markerAsset.id}
                          ref={markerVideoRef}
                          playsInline
                          preload="auto"
                          onClick={toggleMarkerPlay}
                          onLoadedMetadata={() => {
                            setMarkerVideoError(null);
                            if (markerVideoRef.current) {
                              markerVideoRef.current.currentTime = playheadRef.current;
                            }
                          }}
                          onPause={() => {
                            if (suppressNextPauseSyncRef.current) {
                              suppressNextPauseSyncRef.current = false;
                              return;
                            }
                            if (markerVideoRef.current && !markerVideoRef.current.ended) {
                              const t = roundSec(markerVideoRef.current.currentTime);
                              playheadRef.current = t;
                              prevPlayheadRef.current = t;
                              setPlayheadSec(t);
                            }
                          }}
                          onSeeked={() => {
                            if (markerVideoRef.current) {
                              const t = roundSec(markerVideoRef.current.currentTime);
                              playheadRef.current = t;
                              prevPlayheadRef.current = t;
                              setPlayheadSec(t);
                            }
                          }}
                          onEnded={() => setMarkerPlaying(false)}
                          onError={() => {
                            setMarkerPlaying(false);
                            setMarkerVideoError('Error cargando o decodificando el archivo de video.');
                          }}
                          className="h-full w-full object-contain bg-black cursor-pointer"
                        />
                        {markerVideoError && (
                          <div className="absolute inset-x-2 bottom-2 rounded bg-red-900/90 px-2.5 py-1 text-[11px] text-white border border-red-400">
                            {markerVideoError}
                          </div>
                        )}
                      </>
                    ) : (
                      <BroadcastThumbnail
                        asset={markerAsset}
                        title={markerAsset.title}
                        className="h-full w-full"
                      />
                    )}

                    {/* Simulated playhead timecode badge when no physical video file */}
                    {!markerAsset.mediaUrl && !activeBreakState && (
                      <div className="pointer-events-none absolute bottom-2 left-2 rounded bg-black/75 px-2 py-0.5 font-mono text-[11px] font-bold text-emerald-300 border border-emerald-500/40">
                        {markerPlaying ? '● REPRODUCIENDO' : '❚❚ PAUSA'} · {formatTimecode(exactPlayhead, markerFps)}
                      </div>
                    )}

                    {/* Hidden-zone warning badge when scrubbing in Original mode */}
                    {!activeBreakState && playheadInsideHidden && (
                      <div className="pointer-events-none absolute top-2 left-2 right-2 flex items-center justify-between rounded bg-rose-900/90 px-2.5 py-1 text-[10px] font-bold text-rose-100 border border-rose-400">
                        <span className="inline-flex items-center gap-1">
                          <EyeOff className="h-3 w-3" />
                          TRAMO OCULTO ({formatTimecode(playheadInsideHidden.startSec, markerFps)}–{formatTimecode(playheadInsideHidden.endSec, markerFps)})
                        </span>
                        <span>Omitido en emisión</span>
                      </div>
                    )}

                    {/* Live Ad Break / Black / Slate Visualization Overlay */}
                    {activeBreakState && (() => {
                      const isBlack =
                        isAdBreakNode(activeBreakState.node) && breakVisualMode === 'black';
                      const pod = state.ad.pods.find((p) => p.id === activeBreakState.node.podId);
                      const totalBreak = Math.max(1, activeBreakState.node.durationSec);
                      const elapsedPct = Math.min(
                        100,
                        Math.max(0, ((totalBreak - activeBreakState.remainingSec) / totalBreak) * 100)
                      );
                      const remInt = Math.max(0, Math.ceil(activeBreakState.remainingSec));

                      return (
                        <div
                          className={`absolute inset-0 z-20 flex flex-col justify-between p-4 ${
                            isBlack
                              ? 'bg-black text-slate-200'
                              : 'bg-gradient-to-br from-[#0F172A] via-[#17253D] to-[#0B1320] text-white'
                          }`}
                        >
                          {breakVisualMode === 'clip' && tandaSlateSlug && (
                            <BreakSlatePreview src={`/api/planta/hls/${tandaSlateSlug}/index.m3u8`} />
                          )}
                          {!isBlack && (
                            <div
                              className="pointer-events-none absolute inset-0 opacity-15"
                              style={{
                                backgroundImage:
                                  'radial-gradient(#94A3B8 1px, transparent 1px), linear-gradient(to right, rgba(148,163,184,0.12) 1px, transparent 1px)',
                                backgroundSize: '18px 18px, 36px 36px',
                              }}
                            />
                          )}

                          <div className="relative flex items-center justify-between gap-2 text-[11px]">
                            <span
                              className={`rounded px-2 py-0.5 font-mono font-bold ${
                                isBlack
                                  ? 'bg-zinc-900 text-amber-400 border border-zinc-700'
                                  : isAdBreakNode(activeBreakState.node)
                                    ? 'bg-amber-500 text-slate-950'
                                    : 'bg-teal-400 text-slate-950'
                              }`}
                            >
                              {isBlack
                                ? 'ESPACIO EN NEGRO · AD BREAK'
                                : isAdBreakNode(activeBreakState.node)
                                  ? 'SLATE ESPACIO PUBLICITARIO'
                                  : 'SLATE / FILLER TÉCNICO'}
                            </span>
                            <button
                              type="button"
                              onClick={() =>
                                setBreakVisualMode((m) => (m === 'slate' ? 'black' : m === 'black' ? 'clip' : 'slate'))
                              }
                              className="rounded bg-white/10 hover:bg-white/20 px-2 py-0.5 font-mono text-[10px] text-slate-200"
                            >
                              Ver como {isBlack ? 'Slate' : breakVisualMode === 'clip' ? 'Negro' : 'Clip'}
                            </button>
                          </div>

                          <div className="relative text-center space-y-1">
                            <div className="font-mono text-[10px] uppercase tracking-widest text-slate-400">
                              {isBlack
                                ? 'Corte en Negro · Tiempo reservado del Ad Break'
                                : pod
                                  ? `Tanda: ${pod.name}`
                                  : activeBreakState.node.note || 'Inserción SCTE-35'}
                            </div>
                            {breakVisualMode !== 'clip' && (
                              <div className="font-mono text-4xl font-black tracking-tight text-amber-400 tabular-nums">
                                {formatDuration(remInt)}
                              </div>
                            )}
                            {breakVisualMode !== 'clip' && (
                              <div className="font-mono text-[11px] text-slate-300">
                                Restante de {formatDuration(totalBreak)} ({totalBreak}s) · Nodo @{' '}
                                {formatDuration(activeBreakState.node.atSec)}
                              </div>
                            )}
                          </div>

                          <div className="relative space-y-2">
                            {breakVisualMode !== 'clip' && (
                              <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/15">
                                <div
                                  className="h-full bg-amber-400 transition-all duration-200"
                                  style={{ width: `${elapsedPct}%` }}
                                />
                              </div>
                            )}
                            <div className="flex items-center justify-between text-[10px]">
                              <span className="font-mono text-slate-400">
                                SCTE-35 #{activeBreakState.node.scte35EventId || 'AUTO'}
                              </span>
                              <button
                                type="button"
                                onClick={() => setActiveBreakState(null)}
                                className="rounded bg-blue-600 hover:bg-blue-500 px-2.5 py-1 font-semibold text-white"
                              >
                                Saltar corte y seguir clip →
                              </button>
                            </div>
                          </div>
                        </div>
                      );
                    })()}
                  </div>

                  {/* Transport & Frame-by-Frame Stepping */}
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded bg-[#1E2430] px-2.5 py-1.5 border border-slate-700">
                    <div className="flex flex-wrap items-center gap-1">
                      <button
                        type="button"
                        onClick={() => seekMarker(playheadSec - 5)}
                        title="Retroceder 5 segundos"
                        className="rounded bg-slate-700 hover:bg-slate-600 px-1.5 py-1 font-mono text-[10px] font-semibold text-white"
                      >
                        -5s
                      </button>
                      <button
                        type="button"
                        onClick={() => seekMarker(playheadSec - 1)}
                        title="Retroceder 1 segundo (Shift + ←)"
                        className="rounded bg-slate-700 hover:bg-slate-600 p-1 text-white"
                      >
                        <SkipBack className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => stepMarkerFrames(-1)}
                        title="Retroceder 1 cuadro exacto (Flecha Izquierda ←)"
                        className="inline-flex items-center gap-0.5 rounded bg-indigo-700 hover:bg-indigo-600 px-1.5 py-1 font-mono text-[10px] font-bold text-white"
                      >
                        <ChevronLeft className="h-3 w-3" />
                        1f
                      </button>
                      <button
                        type="button"
                        onClick={toggleMarkerPlay}
                        className={`inline-flex items-center gap-1 rounded px-2.5 py-1 text-xs font-bold text-white ${
                          markerPlaying ? 'bg-amber-600 hover:bg-amber-500' : 'bg-[#2E8B57] hover:bg-emerald-600'
                        }`}
                      >
                        {markerPlaying ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
                        {markerPlaying ? 'Pausar' : 'Reproducir'}
                      </button>
                      <button
                        type="button"
                        onClick={() => stepMarkerFrames(1)}
                        title="Avanzar 1 cuadro exacto (Flecha Derecha →)"
                        className="inline-flex items-center gap-0.5 rounded bg-indigo-700 hover:bg-indigo-600 px-1.5 py-1 font-mono text-[10px] font-bold text-white"
                      >
                        1f
                        <ChevronRight className="h-3 w-3" />
                      </button>
                      <button
                        type="button"
                        onClick={() => seekMarker(playheadSec + 1)}
                        title="Avanzar 1 segundo (Shift + →)"
                        className="rounded bg-slate-700 hover:bg-slate-600 p-1 text-white"
                      >
                        <SkipForward className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => seekMarker(playheadSec + 5)}
                        title="Avanzar 5 segundos"
                        className="rounded bg-slate-700 hover:bg-slate-600 px-1.5 py-1 font-mono text-[10px] font-semibold text-white"
                      >
                        +5s
                      </button>
                    </div>

                    <div className="text-right font-mono tabular-nums">
                      <div className="text-xs font-bold text-emerald-300">
                        {formatTimecode(exactPlayhead, markerFps)}{' '}
                        <span className="text-slate-400 font-normal">/ {formatDuration(markerAsset.durationSec)}</span>
                        {Math.abs(hiddenStats.totalProgramSpanSec - markerAsset.durationSec) >= 0.05 && (
                          <span
                            className="ml-2 rounded bg-[#2E8B57] px-1.5 py-0.5 text-[11px] font-semibold text-white"
                            title="Duración final con los cambios actuales (tramos ocultos y nodos), en vivo"
                          >
                            Final: {formatTimecodeMs(hiddenStats.totalProgramSpanSec)} (
                            {hiddenStats.totalProgramSpanSec < markerAsset.durationSec ? '-' : '+'}
                            {formatSecCompact(Math.abs(hiddenStats.totalProgramSpanSec - markerAsset.durationSec))})
                          </span>
                        )}
                        {hiddenStats.isEdited && (
                          <span
                            className="ml-1 rounded bg-slate-700 px-1.5 py-0.5 text-[11px] font-semibold text-slate-100"
                            title="Tiempo que queda por delante del cabezal en la vista final (descontando lo oculto)"
                          >
                            Queda: {formatTimecodeMs(remainingEditedSec)}
                          </span>
                        )}
                      </div>
                      <div className="text-[10px] text-slate-400">
                        {exactPlayhead.toFixed(2)}s · Frame #{frameNum} @ {markerFps}fps
                        {hiddenStats.isEdited && (
                          <span className="ml-1 font-semibold text-emerald-600 dark:text-emerald-400">
                            · visible #{visibleFrameNum} ({visibleElapsedSec.toFixed(2)}s)
                          </span>
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              {/* Bottom: Interactive Master Clip Timeline (full width) */}
              <div className="lg:col-span-12 lg:col-start-1 lg:row-start-2 flex flex-col min-h-0 overflow-hidden rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-[#F4F7FB] dark:bg-[#0F141C] text-slate-900 dark:text-slate-100">
                <div className="shrink-0 flex flex-wrap items-center justify-between gap-x-2 gap-y-1 bg-[#DFE5EE] dark:bg-[#161D28] px-2 py-1 text-[11px] font-bold tracking-wider text-slate-900 dark:text-slate-100 uppercase border-b border-slate-300 dark:border-[#232D3E]">
                  <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
                    <MoveHorizontal className="h-3.5 w-3.5 text-blue-600 dark:text-blue-400" />
                    Línea de Tiempo
                    <span className="font-mono text-[10px] font-normal normal-case text-slate-600 dark:text-slate-400">
                      00:00–{formatDuration(markerAsset.durationSec)}
                    </span>
                  </span>

                  <div className="flex flex-wrap items-center gap-1.5 normal-case">
                    {/* A: marcar IN y ocultar desde la pausa */}
                    <div className="inline-flex items-center gap-0.5 rounded-[3px] border border-slate-400/60 dark:border-[#263244] bg-white dark:bg-[#0B0F16] p-0.5">
                      <span className="px-1 font-mono text-[9px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                        Pausa
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          setMarkerPlaying(false);
                          setMarkInSec(exactPlayhead);
                        }}
                        title={markInSec === null ? 'Marcar IN en la pausa actual' : 'Mover IN a la pausa actual'}
                        className={`rounded-[2px] p-1 ${
                          markInSec !== null
                            ? 'bg-amber-500 text-slate-950'
                            : 'text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-[#1B2433]'
                        }`}
                      >
                        <Bookmark className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          markInSec !== null && Math.abs(markInSec - exactPlayhead) >= 0.04
                            ? addQuickSegment({
                                inSec: Math.min(markInSec, exactPlayhead),
                                outSec: Math.max(markInSec, exactPlayhead),
                              })
                            : addQuickSegment()
                        }
                        title={
                          markInSec !== null && Math.abs(markInSec - exactPlayhead) >= 0.04
                            ? 'Crear segmento desde IN hasta la pausa'
                            : 'Añadir segmento desde la pausa sin solapar (marca IN antes para fijar el rango)'
                        }
                        className="rounded-[2px] p-1 text-blue-600 dark:text-blue-300 hover:bg-blue-100 dark:hover:bg-blue-950/60"
                      >
                        <Brackets className="h-3.5 w-3.5" />
                      </button>
                      <span className="mx-0.5 h-4 w-px bg-slate-300 dark:bg-[#263244]" />
                      <button
                        type="button"
                        disabled={
                          selectedMarkerKind !== 'segment' ||
                          !selectedSeg ||
                          exactPlayhead >= selectedSeg.outSec - 0.001
                        }
                        onClick={() => {
                          if (selectedMarkerKind !== 'segment' || !selectedSeg) return;
                          const target = roundSec(
                            Math.max(0, Math.min(selectedSeg.outSec - 0.04, exactPlayhead))
                          );
                          setDraftSegments((prev) =>
                            prev.map((s) =>
                              s.id === selectedSeg.id
                                ? { ...s, inSec: Math.min(target, roundSec(s.outSec - 0.04)) }
                                : s
                            )
                          );
                        }}
                        title={
                          selectedMarkerKind === 'segment' && selectedSeg
                            ? 'Fijar el inicio (IN) del segmento seleccionado en la pausa'
                            : 'Selecciona un segmento para fijar su IN en la pausa'
                        }
                        className="rounded-[2px] p-1 text-blue-600 dark:text-blue-300 hover:bg-blue-100 dark:hover:bg-blue-950/60 disabled:opacity-30"
                      >
                        <ArrowLeftToLine className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        disabled={
                          selectedMarkerKind !== 'segment' ||
                          !selectedSeg ||
                          exactPlayhead <= selectedSeg.inSec + 0.001
                        }
                        onClick={() => {
                          if (selectedMarkerKind !== 'segment' || !selectedSeg) return;
                          const target = roundSec(
                            Math.min(markerAsset.durationSec, Math.max(selectedSeg.inSec + 0.04, exactPlayhead))
                          );
                          setDraftSegments((prev) =>
                            prev.map((s) =>
                              s.id === selectedSeg.id
                                ? {
                                    ...s,
                                    outSec: Math.max(
                                      roundSec(s.inSec + 0.04),
                                      Math.min(markerAsset.durationSec, target)
                                    ),
                                  }
                                : s
                            )
                          );
                        }}
                        title={
                          selectedMarkerKind === 'segment' && selectedSeg
                            ? 'Fijar el final (OUT) del segmento seleccionado en la pausa'
                            : 'Selecciona un segmento para fijar su OUT en la pausa'
                        }
                        className="rounded-[2px] p-1 text-emerald-600 dark:text-emerald-300 hover:bg-emerald-100 dark:hover:bg-emerald-950/60 disabled:opacity-30"
                      >
                        <ArrowRightToLine className="h-3.5 w-3.5" />
                      </button>
                      <span className="mx-0.5 h-4 w-px bg-slate-300 dark:bg-[#263244]" />
                      <button
                        type="button"
                        onClick={() => addQuickNode(exactPlayhead, 'ad_break')}
                        title="Insertar Ad Break en la pausa"
                        className="rounded-[2px] p-1 text-amber-600 dark:text-amber-300 hover:bg-amber-100 dark:hover:bg-amber-950/60"
                      >
                        <Scissors className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => addQuickNode(exactPlayhead, 'slate_filler')}
                        title="Insertar Slate / Filler en la pausa"
                        className="rounded-[2px] p-1 text-teal-600 dark:text-teal-300 hover:bg-teal-100 dark:hover:bg-teal-950/60"
                      >
                        <Plus className="h-3.5 w-3.5" />
                      </button>
                      {markInSec !== null && (
                        <span className="ml-0.5 inline-flex items-center gap-1 rounded-[2px] border border-amber-500/40 bg-amber-500/15 px-1.5 py-0.5 font-mono text-[10px] font-bold text-amber-700 dark:text-amber-300">
                          IN {formatTimecode(markInSec, markerFps)}
                          <button
                            type="button"
                            onClick={() => setMarkInSec(null)}
                            title="Limpiar la marca IN"
                            className="text-amber-600/80 hover:text-red-600 dark:text-amber-300/80 dark:hover:text-red-400"
                          >
                            <X className="h-3 w-3" />
                          </button>
                        </span>
                      )}
                    </div>

                    {/* B: crear tramos ocultos (grupo separado, acento rojo) */}
                    <div className="inline-flex items-center gap-0.5 rounded-[3px] border border-rose-500/60 bg-rose-100/80 dark:bg-rose-950/40 p-0.5">
                      <span className="px-1 font-mono text-[9px] font-bold uppercase tracking-wider text-rose-700 dark:text-rose-300">
                        Ocultar
                      </span>
                      <button
                        type="button"
                        disabled={markInSec === null || Math.abs(markInSec - exactPlayhead) < 0.04}
                        onClick={() => addQuickHiddenRange('between_in_playhead')}
                        title="Ocultar el tramo exacto entre IN y la pausa"
                        className="rounded-[2px] p-1 text-rose-600 dark:text-rose-300 hover:bg-rose-200/70 dark:hover:bg-rose-900/70 disabled:opacity-30"
                      >
                        <EyeOff className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => addQuickHiddenRange('start')}
                        title="Crear un tramo oculto al inicio del clip"
                        className="rounded-[2px] p-1 text-rose-600 dark:text-rose-300 hover:bg-rose-200/70 dark:hover:bg-rose-900/70"
                      >
                        <ChevronsLeft className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => addQuickHiddenRange('middle')}
                        title="Crear un tramo oculto alrededor de la pausa"
                        className="rounded-[2px] p-1 text-rose-600 dark:text-rose-300 hover:bg-rose-200/70 dark:hover:bg-rose-900/70"
                      >
                        <Focus className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => addQuickHiddenRange('end')}
                        title="Crear un tramo oculto al final del clip"
                        className="rounded-[2px] p-1 text-rose-600 dark:text-rose-300 hover:bg-rose-200/70 dark:hover:bg-rose-900/70"
                      >
                        <ChevronsRight className="h-3.5 w-3.5" />
                      </button>
                      <span className="mx-0.5 h-4 w-px bg-rose-400/50" />
                      <button
                        type="button"
                        onClick={() => setMagnetToPlayhead((v) => !v)}
                        title={
                          magnetToPlayhead
                            ? 'Imán activo: al arrastrar un tramo oculto cerca de la línea roja, se pega a la pausa'
                            : 'Imán desactivado (pulsa para pegar los tramos ocultos a la línea roja)'
                        }
                        className={`rounded-[2px] p-1 ${
                          magnetToPlayhead
                            ? 'bg-rose-600 text-white'
                            : 'text-rose-600 dark:text-rose-300 hover:bg-rose-200/70 dark:hover:bg-rose-900/70'
                        }`}
                      >
                        <Magnet className="h-3.5 w-3.5" />
                      </button>
                    </div>

                    <div className="inline-flex items-center rounded-[3px] border border-slate-400/60 dark:border-[#263244] bg-white dark:bg-[#0B0F16] p-0.5 text-[10px] font-mono">
                      <span className="px-1.5 text-slate-500 dark:text-slate-400">Zoom:</span>
                      {([1, 2, 5, 10, 25] as const).map((z) => (
                        <button
                          key={z}
                          type="button"
                          onClick={() => setTimelineZoom(z)}
                          className={`rounded-[2px] px-1.5 py-0.5 font-bold ${
                            timelineZoom === z
                              ? 'bg-[#2F6FED] text-white'
                              : 'text-slate-700 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-[#1B2433]'
                          }`}
                        >
                          {z}x
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                {draftBoundaries ? (() => {
                  const grid = normalizeGrid(markerAsset.segmentDurationSec);
                  const internalBounds = draftBoundaries.slice(1, -1);
                  const offGrid = internalBounds.filter((value) => !isOnGrid(value, grid));
                  const bakedList = state.cues[markerAsset.id]?.baked ?? [];
                  const bakedCount = offGrid.filter((value) =>
                    bakedList.some((baked) => Math.abs(baked - value) <= 0.02)
                  ).length;
                  const freshOff = offGrid.length - bakedCount;
                  const boundaryValue = draftBoundaries[selectedBoundaryIndex] ?? 0;
                  const boundarySelected =
                    selectedBoundaryIndex > 0 && selectedBoundaryIndex < draftBoundaries.length - 1;
                  const savedBounds = state.cues[markerAsset.id]?.boundaries ?? null;
                  const partitionDirty =
                    JSON.stringify(draftBoundaries) !== JSON.stringify(savedBounds) ||
                    JSON.stringify(draftSegments) !== JSON.stringify(state.cues[markerAsset.id]?.segments ?? []);
                  const actionBtn =
                    'rounded border border-slate-300 bg-white px-1.5 py-0.5 font-mono hover:bg-slate-100 disabled:opacity-40 dark:border-[#2C384D] dark:bg-[#131924] dark:hover:bg-[#1A2230]';
                  return (
                    <div className="shrink-0 flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-emerald-300/80 bg-emerald-50 px-2 py-1 text-[10px] text-slate-700 dark:border-emerald-900/60 dark:bg-emerald-950/25 dark:text-slate-200">
                      <span className="inline-flex items-center gap-1 font-bold uppercase tracking-wider text-emerald-700 dark:text-emerald-300">
                        <Brackets className="h-3 w-3" />
                        Fronteras
                      </span>
                      <span className="font-mono text-slate-500 dark:text-slate-400">
                        {draftBoundaries.length - 1} seg · {draftBoundaries.length - 2} corte(s)
                      </span>
                      <label className="flex items-center gap-1">
                        <span className="text-slate-500 dark:text-slate-400">Divisiones</span>
                        <select
                          value={draftBoundaries.length - 1}
                          onChange={(event) => changeDivisionCount(Number(event.target.value))}
                          className="rounded border border-slate-300 bg-white px-1 py-0.5 font-mono dark:border-[#2C384D] dark:bg-[#131924]"
                        >
                          {Array.from(
                            { length: Math.max(12, draftBoundaries.length - 1) },
                            (_, i) => i + 1
                          ).map((count) => (
                            <option key={count} value={count}>
                              {count}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="flex cursor-pointer items-center gap-1">
                        <input
                          type="checkbox"
                          checked={boundarySnap}
                          onChange={(event) => setBoundarySnap(event.target.checked)}
                          className="accent-emerald-600"
                        />
                        <span>Imán {grid}s</span>
                      </label>
                      <button
                        type="button"
                        onClick={alignAllBoundaries}
                        title="Lleva todas las fronteras internas a la rejilla de segmentos"
                        className="rounded border border-slate-300 bg-white px-1.5 py-0.5 font-semibold hover:bg-slate-100 dark:border-[#2C384D] dark:bg-[#131924] dark:hover:bg-[#1A2230]"
                      >
                        Alinear todo
                      </button>
                      <span className="mx-0.5 h-3 w-px bg-slate-300 dark:bg-[#2C384D]" />
                      <span className="font-mono font-bold text-slate-600 dark:text-slate-300">
                        F{selectedBoundaryIndex}
                      </span>
                      <input
                        type="number"
                        step="0.001"
                        min={0}
                        max={markerAsset.durationSec}
                        value={boundaryInput}
                        onChange={(event) => setBoundaryInput(event.target.value)}
                        onBlur={commitBoundaryInput}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter') {
                            event.preventDefault();
                            commitBoundaryInput();
                          }
                        }}
                        disabled={!boundarySelected}
                        className="w-20 rounded border border-slate-300 bg-white px-1 py-0.5 font-mono dark:border-[#2C384D] dark:bg-[#0B0F16]"
                      />
                      <button
                        type="button"
                        disabled={!boundarySelected}
                        onClick={() => commitBoundary(selectedBoundaryIndex, boundaryValue - 1 / markerFps, false)}
                        className={actionBtn}
                      >
                        −1f
                      </button>
                      <button
                        type="button"
                        disabled={!boundarySelected}
                        onClick={() => commitBoundary(selectedBoundaryIndex, boundaryValue + 1 / markerFps, false)}
                        className={actionBtn}
                      >
                        +1f
                      </button>
                      <button
                        type="button"
                        disabled={!boundarySelected}
                        onClick={() => commitBoundary(selectedBoundaryIndex, snapToGrid(boundaryValue, grid), true)}
                        className={actionBtn}
                      >
                        → {grid}s
                      </button>
                      <button
                        type="button"
                        disabled={!boundarySelected}
                        onClick={() => previewCutAt(boundaryValue)}
                        title="Reproduce ±2.5 s alrededor de esta frontera para ver el corte en movimiento"
                        className="inline-flex items-center gap-1 rounded border border-blue-400/70 bg-blue-600/15 px-1.5 py-0.5 font-semibold text-blue-700 hover:bg-blue-600/25 disabled:opacity-40 dark:text-blue-300"
                      >
                        <Play className="h-3 w-3" />
                        Ver corte
                      </button>
                      {freshOff > 0 ? (
                        <span className="inline-flex items-center gap-1 rounded bg-amber-500/15 px-1.5 py-0.5 font-semibold text-amber-700 dark:text-amber-300">
                          <AlertTriangle className="h-3 w-3" />
                          {freshOff} fuera de rejilla
                        </span>
                      ) : (
                        <span
                          className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-semibold ${
                            bakedCount > 0
                              ? 'bg-violet-500/15 text-violet-700 dark:text-violet-300'
                              : 'bg-emerald-600/15 text-emerald-700 dark:text-emerald-300'
                          }`}
                        >
                          <Check className="h-3 w-3" />
                          {bakedCount > 0 ? `${bakedCount} horneada(s)` : 'todo en frontera'}
                        </span>
                      )}
                      {markerAssetUsage > 0 && (
                        <span
                          className="inline-flex items-center gap-1 rounded bg-amber-500/15 px-1.5 py-0.5 font-semibold text-amber-700 dark:text-amber-300"
                          title="Al guardar, la duración de los programas que usan este clip se recalcula desde las fronteras. Los frames ocultos se descuentan y los nodos/tandas se suman."
                        >
                          <AlertTriangle className="h-3 w-3" />
                          usado por {markerAssetUsage} programa(s)
                        </span>
                      )}
                      <span className="ml-auto flex items-center gap-1">
                        <button
                          type="button"
                          onClick={revertPartition}
                          disabled={!partitionDirty}
                          title="Descarta los cambios de fronteras y vuelve a la partición guardada"
                          className={actionBtn}
                        >
                          <RotateCcw className="mr-0.5 inline h-3 w-3" />
                          Revertir
                        </button>
                        <button
                          type="button"
                          onClick={() => void savePartition()}
                          disabled={partitionSaving || !partitionDirty}
                          className="inline-flex items-center gap-1 rounded bg-[#2E8B57] px-2 py-0.5 font-semibold text-white hover:bg-emerald-600 disabled:opacity-50"
                        >
                          <Save className="h-3 w-3" />
                          {partitionSaving ? 'Guardando…' : 'Guardar partición'}
                        </button>
                      </span>
                    </div>
                  );
                })() : (
                  <div className="shrink-0 flex flex-wrap items-center gap-2 border-b border-slate-300 bg-[#E8EDF4] px-2 py-1 text-[10px] text-slate-600 dark:border-[#232D3E] dark:bg-[#161D28] dark:text-slate-300">
                    <span className="inline-flex items-center gap-1 font-bold uppercase tracking-wider">
                      <Brackets className="h-3 w-3" />
                      Fronteras
                    </span>
                    <span className="text-slate-500 dark:text-slate-400">
                      Sin partición: los segmentos actuales no forman una partición exacta.
                    </span>
                    <button
                      type="button"
                      onClick={createPartition}
                      title="Convierte este clip a partición por fronteras a partir de sus segmentos"
                      className="rounded border border-emerald-500/60 bg-emerald-600/15 px-2 py-0.5 font-bold text-emerald-700 hover:bg-emerald-600/25 dark:text-emerald-300"
                    >
                      Capitular este clip
                    </button>
                    <span className="ml-auto text-slate-400 dark:text-slate-500">
                      Clic en una frontera para fijar el monitor en ese corte.
                    </span>
                  </div>
                )}

                {segmentOverlaps.length > 0 && (
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-300 bg-amber-50 px-2 py-1 text-[11px] dark:border-amber-800 dark:bg-amber-950/30">
                    <span className="flex min-w-0 items-start gap-1.5 text-amber-900 dark:text-amber-200">
                      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                      <span>
                        <strong>{segmentOverlaps.length} solape(s) de segmentos:</strong>{' '}
                        {segmentOverlaps
                          .map((entry) => `«${entry.left.label}» y «${entry.right.label}»`)
                          .join(', ')}
                        . El mismo contenido se emitiría dos veces.
                      </span>
                    </span>
                    <button
                      type="button"
                      onClick={fixSegmentOverlaps}
                      title="Recorta el IN de los segmentos que empiezan antes del final del anterior"
                      className="shrink-0 rounded bg-amber-600 px-2 py-0.5 font-semibold text-white hover:bg-amber-500"
                    >
                      Corregir solapes
                    </button>
                  </div>
                )}

                <div className="bg-[#0E131B] px-2 py-1.5 flex-1 min-h-0 flex flex-col gap-1.5 select-none">
                  {/* Unified Zoomable Timeline Track Coordinate Surface */}
                  <div ref={timelineScrollRef} className="w-full flex-1 min-h-[122px] overflow-x-auto overflow-y-hidden pb-0.5">
                    <div
                      ref={markerTimelineRef}
                      style={{ width: `${timelineZoom * 100}%` }}
                      className="relative min-w-full h-full flex flex-col gap-1.5 pt-2"
                    >
                      {/* Playhead Needle spanning all tracks */}
                      <div
                        style={{ left: `${playheadPct}%` }}
                        className="pointer-events-none absolute top-2 bottom-0 z-40 w-0.5 bg-red-500 shadow-[0_0_8px_rgba(239,68,68,0.8)]"
                      >
                        <div
                          onPointerDown={(e) => {
                            e.stopPropagation();
                            setMarkerPlaying(false);
                            setSelectedMarkerKind('none');
                            setDragOp({ kind: 'playhead' });
                          }}
                          title="Arrastra este tirador para mover el cabezal (o haz clic en la regla)"
                          className="pointer-events-auto -translate-x-1/2 -top-1.5 absolute h-3.5 w-3.5 rotate-45 rounded-[2px] bg-red-500 border border-white cursor-ew-resize"
                        />
                      </div>

                      {/* Mark IN needle if active */}
                      {markInPct !== null && (
                        <div
                          style={{ left: `${markInPct}%` }}
                          className="pointer-events-none absolute top-2 bottom-0 z-30 w-0.5 border-l border-dashed border-amber-400"
                        />
                      )}

                      {/* Track 2: Interactive Scrubber Ruler */}
                      <div
                        onPointerDown={(e) => {
                          const el = markerTimelineRef.current;
                          if (!el) return;
                          const rect = el.getBoundingClientRect();
                          const frac = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
                          setSelectedMarkerKind('none');
                          seekMarker(roundSec(frac * markerAsset.durationSec));
                          setDragOp({ kind: 'playhead' });
                        }}
                        title="Haz clic o arrastra para mover el cabezal de reproducción con precisión sub-segundo"
                        className="shrink-0 flex justify-between font-mono text-[10px] text-slate-300 tabular-nums border-b border-slate-500 pb-1 pt-0 cursor-pointer hover:text-white"
                      >
                        {Array.from({ length: timelineZoom * 5 + 1 }, (_, idx) => {
                          const frac = idx / (timelineZoom * 5);
                          const sec = roundSec(markerAsset.durationSec * frac);
                          return (
                            <span key={idx}>
                              {timelineZoom >= 5 ? formatTimecode(sec, markerFps) : formatDuration(sec)}
                            </span>
                          );
                        })}
                      </div>

                      {/* Track 3: Draggable Node Pins Track */}
                    <div
                      onPointerDown={(e) => {
                        if (e.target === e.currentTarget) setSelectedMarkerKind('none');
                      }}
                      title="Clic en un nodo para seleccionarlo; clic en el fondo para deseleccionar"
                      className="relative h-7 shrink-0 rounded bg-[#181D25]/60"
                    >
                      {draftNodes.length === 0 && (
                        <div className="flex h-full items-center justify-center text-[10px] text-slate-500">
                          Sin nodos — inserta un Ad Break o Slate desde la barra de la línea de tiempo
                        </div>
                      )}
                      {draftNodes.map((node, i) => {
                        const leftPct = Math.min(96, Math.max(4, (node.atSec / markerAsset.durationSec) * 100));
                        const isSel = selectedMarkerKind === 'node' && selectedNode?.id === node.id;
                        const anchored =
                          node.boundaryIndex != null &&
                          draftBoundaries != null &&
                          draftBoundaries[node.boundaryIndex] != null;
                        const fadeMs = normalizeFadeMs(node.fadeMs);
                        return (
                          <div
                            key={node.id}
                            onPointerDown={(e) => {
                              e.stopPropagation();
                              setSelectedMarkerKind('node');
                              setSelectedNodeId(node.id);
                              if (anchored && draftBoundaries) {
                                // Anclado: arrastrar mueve la frontera (y con
                                // ella el nodo), no lo despega del capítulo.
                                setMarkerPlaying(false);
                                setDragOp({
                                  kind: 'boundary',
                                  index: node.boundaryIndex as number,
                                  startX: e.clientX,
                                  origSec: draftBoundaries[node.boundaryIndex as number],
                                });
                                return;
                              }
                              setDragOp({
                                kind: 'node',
                                id: node.id,
                                startX: e.clientX,
                                origAt: node.atSec,
                              });
                            }}
                            style={{ left: `${leftPct}%` }}
                            title={
                              anchored
                                ? `Anclado a la frontera F${node.boundaryIndex}: arrastra para mover el corte`
                                : 'Arrastra horizontalmente para reubicar este corte'
                            }
                            className={`-translate-x-1/2 absolute top-1 inline-flex items-center gap-1 rounded px-2 py-0.5 text-[10px] font-semibold whitespace-nowrap shadow cursor-grab active:cursor-grabbing ${
                              isAdBreakNode(node)
                                ? 'bg-amber-500 text-slate-950'
                                : 'bg-teal-400 text-slate-950'
                            } ${isSel ? 'ring-2 ring-white z-20' : 'z-10'}`}
                          >
                            <MoveHorizontal className="h-2.5 w-2.5 opacity-70" />
                            <span>
                              N{i + 1} @ {formatTimecode(node.atSec, markerFps)} ({node.durationSec}s)
                            </span>
                            {anchored && <Lock className="h-2.5 w-2.5 opacity-80" />}
                            {fadeMs > 0 && (
                              <span
                                className="rounded bg-slate-950/70 px-1 font-mono text-[9px] text-white"
                                title={`Fundido a negro ${(fadeMs / 1000).toFixed(2)}s`}
                              >
                                ◐ {(fadeMs / 1000).toFixed(2)}s
                              </span>
                            )}
                          </div>
                        );
                      })}
                    </div>

                    {/* Track 4: Fixed Master Clip Reference Track (items are selected directly) */}
                    <div
                      onPointerDown={() => setSelectedMarkerKind('none')}
                      title="Clip maestro fijo e intacto: clic en un segmento o tramo para seleccionarlo; clic en el fondo para deseleccionar"
                      className="relative h-[50px] shrink-0 w-full rounded border border-blue-400/60 bg-[#2F5597] overflow-hidden"
                    >
                      {/* Fixed Full-Width Master Clip Header */}
                      <div className="relative z-10 flex items-center justify-between bg-[#25447A]/95 px-2.5 py-0.5 text-[10px] font-semibold text-white border-b border-blue-300/30">
                        <span className="inline-flex items-center gap-1.5 truncate">
                          <Lock className="h-2.5 w-2.5 shrink-0 text-emerald-300" />
                          Clip Maestro Intacto: 00:00 – {formatDuration(markerAsset.durationSec)}
                        </span>
                        <span className="font-mono text-[9px] text-blue-100/90 shrink-0">
                          Base fija no destructiva
                        </span>
                      </div>

                      {/* Continuous Fixed Filmstrip Thumbnails */}
                      <div className="grid grid-cols-6 h-full opacity-80 pointer-events-none">
                        {[0, 1, 2, 3, 4, 5].map((idx) => (
                          <BroadcastThumbnail
                            key={idx}
                            asset={markerAsset}
                            compact
                            className="h-full w-full border-r border-slate-900/40 last:border-r-0"
                          />
                        ))}
                      </div>

                      {/* Segment chapter dividers: click to select the segment directly on the master strip */}
                      {draftSegments.map((seg) => {
                        const leftPct = (seg.inSec / markerAsset.durationSec) * 100;
                        const widthPct = Math.max(
                          2,
                          ((seg.outSec - seg.inSec) / markerAsset.durationSec) * 100
                        );
                        const isSel = selectedMarkerKind === 'segment' && selectedSeg?.id === seg.id;
                        return (
                          <div
                            key={seg.id}
                            style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
                            onPointerDown={(e) => {
                              e.stopPropagation();
                              setSelectedMarkerKind('segment');
                              setSelectedSegId(seg.id);
                            }}
                            title={`Seleccionar segmento: ${seg.label}`}
                            className={`absolute top-5 bottom-0 border-x border-blue-200/30 cursor-pointer transition-colors ${
                              isSel ? 'bg-blue-300/30 ring-2 ring-inset ring-white/80' : 'hover:bg-blue-300/15'
                            }`}
                          >
                            <span className="pointer-events-none inline-block max-w-full truncate rounded-br bg-slate-950/65 px-1.5 py-0.5 font-mono text-[9px] text-blue-100">
                              {seg.label}
                            </span>
                          </div>
                        );
                      })}

                      {/* Fronteras de capítulo: arrastrarlas mueve el corte y el monitor sigue el punto exacto */}
                      {draftBoundaries?.map((value, index) => {
                        if (index === 0 || index === draftBoundaries.length - 1) return null;
                        const grid = normalizeGrid(markerAsset.segmentDurationSec);
                        const leftPct = Math.min(
                          100,
                          Math.max(0, (value / Math.max(1, markerAsset.durationSec)) * 100)
                        );
                        const aligned = isOnGrid(value, grid);
                        const bakedHere =
                          !aligned &&
                          (state.cues[markerAsset.id]?.baked ?? []).some(
                            (baked) => Math.abs(baked - value) <= 0.02
                          );
                        const isSel = selectedBoundaryIndex === index;
                        const color = isSel
                          ? 'bg-blue-400'
                          : aligned
                            ? 'bg-emerald-400'
                            : bakedHere
                              ? 'bg-violet-400'
                              : 'bg-amber-400';
                        return (
                          <div
                            key={`boundary-${index}`}
                            style={{ left: `${leftPct}%` }}
                            onPointerDown={(e) => {
                              e.preventDefault();
                              e.stopPropagation();
                              setMarkerPlaying(false);
                              if (markerVideoRef.current) safePauseVideo(markerVideoRef.current);
                              setSelectedMarkerKind('none');
                              setSelectedBoundaryIndex(index);
                              seekMarker(value);
                              setDragOp({
                                kind: 'boundary',
                                index,
                                startX: e.clientX,
                                origSec: value,
                              });
                            }}
                            title={`Frontera F${index} en ${value.toFixed(3)}s (${formatTimecode(
                              value,
                              markerFps
                            )}). Arrastra para mover el corte; la salida del capítulo anterior y la entrada del siguiente se mueven juntas.`}
                            className="group absolute top-0 bottom-0 z-30 w-3 -translate-x-1/2 cursor-col-resize touch-none"
                          >
                            <div
                              className={`mx-auto h-full w-0.5 ${color} ${
                                isSel ? 'shadow-[0_0_8px_rgba(96,165,250,0.95)]' : ''
                              }`}
                            />
                            <div
                              className={`absolute left-1/2 top-0 h-3 w-3 -translate-x-1/2 rotate-45 rounded-[1px] border border-white shadow dark:border-[#0B0F16] ${color}`}
                            />
                            <span
                              className={`pointer-events-none absolute left-1/2 top-3.5 -translate-x-1/2 whitespace-nowrap rounded bg-slate-950/90 px-1 py-0.5 font-mono text-[9px] text-white ${
                                isSel ? '' : 'hidden group-hover:block'
                              }`}
                            >
                              F{index} · {formatTimecode(value, markerFps)}
                            </span>
                          </div>
                        );
                      })}
                      {draftHiddenRanges.map((h) => {
                        const leftPct = (h.startSec / markerAsset.durationSec) * 100;
                        const widthPct = Math.max(
                          0.8,
                          ((h.endSec - h.startSec) / markerAsset.durationSec) * 100
                        );
                        const isSel = selectedMarkerKind === 'hidden' && selectedHidden?.id === h.id;
                        const cutSec = roundSec(Math.max(0, h.endSec - h.startSec));
                        return (
                          <div
                            key={`mask-${h.id}`}
                            style={{
                              left: `${leftPct}%`,
                              width: `${widthPct}%`,
                              backgroundImage:
                                'repeating-linear-gradient(135deg, rgba(225,29,72,0.55), rgba(225,29,72,0.55) 6px, rgba(15,23,42,0.75) 6px, rgba(15,23,42,0.75) 12px)',
                            }}
                            onPointerDown={(e) => startHiddenRangeDrag(e, h, 'move')}
                            title={`Oculto ${formatTimecode(h.startSec, markerFps)}–${formatTimecode(h.endSec, markerFps)} (-${formatSecCompact(cutSec)}). Arrastra el bloque para moverlo; usa sus bordes para ajustar.`}
                            className={`absolute top-5 bottom-0 z-10 flex items-center justify-center border-x border-rose-400 cursor-grab active:cursor-grabbing ${
                              isSel ? 'ring-2 ring-white z-20' : 'hover:brightness-125'
                            }`}
                          >
                            <div
                              onPointerDown={(e) => startHiddenRangeDrag(e, h, 'left')}
                              title="Ajustar el inicio del tramo oculto"
                              className="absolute left-0 top-0 bottom-0 flex w-3 cursor-ew-resize items-center justify-center rounded-l bg-rose-200/70 text-rose-950 hover:bg-white"
                            >
                              <GripVertical className="h-3 w-3" />
                            </div>
                            <div className="pointer-events-none flex max-w-full items-center justify-center gap-1 overflow-hidden px-3">
                              <EyeOff className="h-2.5 w-2.5 shrink-0 text-rose-100" />
                              <span className="truncate rounded bg-rose-950/90 px-1 py-0.5 font-mono text-[9px] font-bold text-rose-200">
                                {formatDuration(Math.floor(h.startSec))}–{formatDuration(Math.floor(h.endSec))}
                                {widthPct >= 20 ? ` (−${formatSecCompact(cutSec)})` : ''}
                              </span>
                            </div>
                            <div
                              onPointerDown={(e) => startHiddenRangeDrag(e, h, 'right')}
                              title="Ajustar el final del tramo oculto"
                              className="absolute right-0 top-0 bottom-0 flex w-3 cursor-ew-resize items-center justify-center rounded-r bg-rose-200/70 text-rose-950 hover:bg-white"
                            >
                              <GripVertical className="h-3 w-3" />
                            </div>
                          </div>
                        );
                      })}

                      {draftNodes.map((node) => {
                        const leftPct = (node.atSec / markerAsset.durationSec) * 100;
                        return (
                          <div
                            key={`line-${node.id}`}
                            style={{ left: `${leftPct}%` }}
                            className={`pointer-events-none absolute top-0 bottom-0 z-20 w-1 ${
                              isAdBreakNode(node) ? 'bg-amber-400' : 'bg-teal-400'
                            }`}
                          />
                        );
                      })}
                    </div>
                  </div>
                  </div>

                  {/* Summary Strip */}
                  <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 pt-0.5">
                    <div className="text-[10px] text-slate-400">
                      Regla o tirador rojo: mueve el cabezal · frontera (diamante): arrástrala para mover el corte y el monitor lo sigue · clic en un segmento o tramo del maestro para seleccionar · bloque rojo: arrastra o tira de sus bordes · ←/→ ±1f.
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5 font-mono text-[11px] font-semibold tabular-nums">
                      <span className="rounded bg-slate-700 px-2 py-0.5 text-slate-200" title={`${markerAsset.durationSec}s`}>
                        Original: {formatTimecodeMs(markerAsset.durationSec)}
                      </span>
                      {hiddenStats.hiddenSec > 0 && (
                        <span className="rounded bg-rose-700 px-2 py-0.5 text-white" title={`Oculto ${formatSecCompact(hiddenStats.hiddenSec)}`}>
                          Oculto: -{formatTimecodeMs(hiddenStats.hiddenSec)}
                        </span>
                      )}
                      {hiddenStats.breaksSec > 0 && (
                        <span className="rounded bg-teal-700 px-2 py-0.5 text-white" title={`Nodos ${formatSecCompact(hiddenStats.breaksSec)}`}>
                          Nodos: +{formatTimecodeMs(hiddenStats.breaksSec)}
                        </span>
                      )}
                      <span className="rounded bg-[#2E8B57] px-2 py-0.5 text-white" title={`${formatSecCompact(hiddenStats.totalProgramSpanSec)} de programa`}>
                        Clip Editado: {formatTimecodeMs(hiddenStats.totalProgramSpanSec)}
                      </span>
                    </div>
                  </div>
                </div>
              </div>
            </div>

            {/* Bottom: shared card with Clips/List/Inspector tabs (player is top-right; timeline spans below) */}
            <div className="grid grid-cols-1 gap-2 min-h-0 lg:contents">
              {markerPanelTab === 'list' ? (
              <div className="lg:col-span-5 lg:col-start-1 lg:row-start-1 flex flex-col min-h-0 overflow-hidden rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-[#F4F7FB] dark:bg-[#0F141C] text-slate-900 dark:text-slate-100">
                {markerPanelTabs}

                {(state.cues[markerAsset?.id ?? '']?.boundaries?.length ?? 0) > 0 && (
                  <div className="flex items-center gap-2 border-b border-emerald-300 bg-emerald-50 px-3 py-1.5 text-[11px] text-emerald-800 dark:border-emerald-800/60 dark:bg-emerald-950/40 dark:text-emerald-200">
                    <Brackets className="h-3.5 w-3.5 shrink-0" />
                    <span className="min-w-0 flex-1">
                      Este clip usa <strong>partición por fronteras</strong>: arrastra las fronteras en la
                      línea de tiempo de arriba para mover un corte y verlo en el monitor. Aquí solo se ven
                      nodos y tramos ocultos.
                    </span>
                  </div>
                )}

                <div className="flex-1 min-h-0 divide-y divide-slate-200 dark:divide-[#1B2433] bg-white dark:bg-[#0B0F16] overflow-y-auto">
                  {combinedTimelineItems.length === 0 ? (
                    <div className="p-6 text-center text-xs text-slate-600 dark:text-slate-400">
                      Sin segmentos, nodos ni tramos ocultos todavía. Añádelos desde la barra de la línea de tiempo.
                    </div>
                  ) : (
                    combinedTimelineItems.map((entry) => {
                      if (entry.kind === 'hidden') {
                        const isSel = selectedMarkerKind === 'hidden' && selectedHidden?.id === entry.hidden.id;
                        const cutSec = Math.max(0, entry.hidden.endSec - entry.hidden.startSec);
                        return (
                          <div
                            key={entry.hidden.id}
                            onClick={() => {
                              setSelectedMarkerKind('hidden');
                              setSelectedHiddenId(entry.hidden.id);
                              seekMarker(entry.hidden.startSec);
                            }}
                            className={`flex cursor-pointer items-center justify-between gap-3 px-3 py-2 text-xs ${
                              isSel
                                ? 'bg-rose-50 dark:bg-rose-950/40 ring-1 ring-inset ring-rose-500'
                                : 'hover:bg-slate-50 dark:hover:bg-[#1D2430]'
                            }`}
                          >
                            <div className="flex items-center gap-2.5">
                              <div className="flex h-9 w-16 items-center justify-center rounded bg-rose-600 font-mono text-[10px] font-bold text-white shrink-0 gap-1">
                                <EyeOff className="h-3 w-3" />
                                OCULTO
                              </div>
                                <div>
                                  <div className="font-semibold text-slate-900 dark:text-slate-100">
                                    {entry.hidden.label || 'Tramo oculto'} (-{formatSecCompact(cutSec)})
                                  </div>
                                  <div className="font-mono text-[11px] text-rose-700 dark:text-rose-300 tabular-nums">
                                    Desde {formatTimecode(entry.hidden.startSec, markerFps)} ({formatSecCompact(entry.hidden.startSec)}) → Hasta{' '}
                                    {formatTimecode(entry.hidden.endSec, markerFps)} ({formatSecCompact(entry.hidden.endSec)})
                                  </div>
                                </div>
                              </div>
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setDraftHiddenRanges((prev) => prev.filter((h) => h.id !== entry.hidden.id));
                                }}
                                className="rounded p-1 text-slate-500 dark:text-slate-400 hover:bg-red-100 dark:hover:bg-red-950/50 hover:text-red-700 dark:hover:text-red-300"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          );
                        }
                        if (entry.kind === 'segment') {
                          const isSel = selectedMarkerKind === 'segment' && selectedSeg?.id === entry.seg.id;
                          const chain = segmentChainInfo.get(entry.seg.id);
                          return (
                            <div
                              key={entry.seg.id}
                              onClick={() => {
                                setSelectedMarkerKind('segment');
                                setSelectedSegId(entry.seg.id);
                                seekMarker(entry.seg.outSec);
                              }}
                              title="Seleccionar el segmento y llevar el cabezal a su final (así el siguiente empieza justo ahí)"
                              className={`flex cursor-pointer items-center justify-between gap-3 px-3 py-2 text-xs ${
                                isSel
                                  ? 'bg-blue-50 dark:bg-blue-950/50 ring-1 ring-inset ring-blue-500'
                                  : 'hover:bg-slate-50 dark:hover:bg-[#1D2430]'
                              }`}
                            >
                              <div className="flex items-center gap-2.5">
                                <BroadcastThumbnail
                                  asset={markerAsset}
                                  compact
                                  className="h-9 w-16 rounded border border-slate-400 dark:border-slate-600 shrink-0"
                                />
                                <div>
                                  <div className="font-semibold text-slate-900 dark:text-slate-100">
                                    {entry.seg.label}
                                  </div>
                                  <div className="flex flex-wrap items-center gap-1.5 font-mono text-[11px] text-slate-600 dark:text-slate-400 tabular-nums">
                                    <span>
                                      {formatTimecode(entry.seg.inSec, markerFps)} – {formatTimecode(entry.seg.outSec, markerFps)} (
                                      {formatSecCompact(entry.seg.outSec - entry.seg.inSec)})
                                    </span>
                                    {chain && (
                                      <span className={`rounded border px-1 py-0.5 text-[9px] font-bold ${chain.cls}`}>
                                        {chain.label}
                                      </span>
                                    )}
                                  </div>
                                </div>
                              </div>
                              <div className="flex shrink-0 items-center gap-1">
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    continueFromSegment(entry.seg);
                                  }}
                                  title="Pausar en el final de este segmento y marcar ese punto como IN del siguiente"
                                  className="inline-flex items-center gap-0.5 rounded bg-emerald-700 px-2 py-1 text-[10px] font-semibold text-white hover:bg-emerald-600"
                                >
                                  Continuar
                                  <ChevronRight className="h-3 w-3" />
                                </button>
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setDraftSegments((prev) => prev.filter((s) => s.id !== entry.seg.id));
                                  }}
                                  className="rounded p-1 text-slate-500 dark:text-slate-400 hover:bg-red-100 dark:hover:bg-red-950/50 hover:text-red-700 dark:hover:text-red-300"
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </button>
                              </div>
                            </div>
                          );
                        }
                        const isSel = selectedMarkerKind === 'node' && selectedNode?.id === entry.node.id;
                        return (
                          <div
                            key={entry.node.id}
                            onClick={() => {
                              setSelectedMarkerKind('node');
                              setSelectedNodeId(entry.node.id);
                              seekMarker(entry.node.atSec);
                            }}
                            className={`flex cursor-pointer items-center justify-between gap-3 px-3 py-2 text-xs ${
                              isSel
                                ? 'bg-amber-50 dark:bg-amber-950/40 ring-1 ring-inset ring-amber-500'
                                : 'hover:bg-slate-50 dark:hover:bg-[#1D2430]'
                            }`}
                          >
                            <div className="flex items-center gap-2.5">
                              <div
                                className={`flex h-9 w-16 items-center justify-center rounded font-mono text-[11px] font-bold text-slate-950 shrink-0 ${
                                  isAdBreakNode(entry.node) ? 'bg-amber-400' : 'bg-teal-400'
                                }`}
                              >
                                {isAdBreakNode(entry.node) ? 'AD NODE' : 'SLATE'}
                              </div>
                              <div>
                                <div className="font-semibold text-slate-900 dark:text-slate-100">
                                  Nodo @ {formatTimecode(entry.node.atSec, markerFps)} (
                                  {isAdBreakNode(entry.node) ? 'Ad Break' : 'Slate/Filler'} ·{' '}
                                  {entry.node.durationSec}s)
                                </div>
                                <div className="font-mono text-[11px] text-slate-600 dark:text-slate-400">
                                  {entry.node.note || 'Corte virtual'}{' '}
                                  {entry.node.scte35EventId ? `· SCTE #${entry.node.scte35EventId}` : ''}
                                </div>
                              </div>
                            </div>
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                setDraftNodes((prev) => prev.filter((n) => n.id !== entry.node.id));
                              }}
                              className="rounded p-1 text-slate-500 dark:text-slate-400 hover:bg-red-100 dark:hover:bg-red-950/50 hover:text-red-700 dark:hover:text-red-300"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        );
                      })
                    )}
                  </div>
              </div>
              ) : markerPanelTab === 'clips' ? (
              <div className="lg:col-span-5 lg:col-start-1 lg:row-start-1 flex flex-col min-h-0 overflow-hidden rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-[#F4F7FB] dark:bg-[#0F141C] text-slate-900 dark:text-slate-100">
                {markerPanelTabs}
                <div className="flex-1 min-h-0 overflow-y-auto divide-y divide-slate-200 dark:divide-[#1B2433] bg-white dark:bg-[#0B0F16]">
                  {state.sources.map((a) => {
                    const stats = computeEditedClipStats(a.durationSec, state.cues[a.id]);
                    const isActive = a.id === markerAsset.id;
                    return (
                      <div
                        key={a.id}
                        onClick={() => setMarkerAssetId(a.id)}
                        title={`Abrir ${a.title} en el marcador`}
                        className={`flex cursor-pointer items-center gap-2.5 px-2.5 py-1.5 text-xs ${
                          isActive
                            ? 'bg-blue-50 dark:bg-blue-950/50 ring-1 ring-inset ring-blue-500'
                            : 'hover:bg-slate-50 dark:hover:bg-[#1D2430]'
                        }`}
                      >
                        <BroadcastThumbnail
                          asset={a}
                          compact
                          className="h-10 w-18 shrink-0 rounded border border-slate-400 dark:border-slate-600"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="truncate font-semibold text-slate-900 dark:text-slate-100">{a.title}</div>
                          <div className="truncate font-mono text-[10px] text-slate-500 dark:text-slate-400">{a.slug}</div>
                        </div>
                        <div className="shrink-0 text-right font-mono tabular-nums">
                          {stats.isEdited ? (
                            <>
                              <div className="text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
                                Aire {formatDuration(stats.totalProgramSpanSec)}
                              </div>
                              <div className="text-[10px] text-slate-500 dark:text-slate-400">
                                orig {formatDuration(a.durationSec)}
                              </div>
                            </>
                          ) : (
                            <div className="text-[11px] text-slate-700 dark:text-slate-300">
                              {formatDuration(a.durationSec)}
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
              ) : (
              <div className="lg:col-span-5 lg:col-start-1 lg:row-start-1 flex flex-col min-h-0 overflow-hidden rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-[#F4F7FB] dark:bg-[#0F141C] text-slate-900 dark:text-slate-100">
                {markerPanelTabs}

                <div className="shrink-0 border-b border-slate-300 dark:border-[#232D3E] bg-slate-100 dark:bg-[#131A24] px-3 py-1 font-mono text-[10px] font-semibold text-slate-700 dark:text-slate-300">
                  {selectedMarkerKind === 'hidden' && selectedHidden
                    ? `Tramo Oculto (${formatTimecode(selectedHidden.startSec, markerFps)}–${formatTimecode(selectedHidden.endSec, markerFps)})`
                    : selectedMarkerKind === 'node' && selectedNode
                      ? `Nodo @ ${formatTimecode(selectedNode.atSec, markerFps)}`
                      : selectedMarkerKind === 'segment' && selectedSeg
                        ? `Segmento: ${selectedSeg.label}`
                        : 'Sin selección — elige un segmento, nodo o tramo oculto'}
                </div>

                <div className="p-3 space-y-2.5 text-xs flex-1 min-h-0 overflow-y-auto flex flex-col justify-between">
                  {selectedMarkerKind === 'hidden' && selectedHidden ? (
                    <div className="space-y-3">
                      <label className="block">
                        <span className="font-semibold text-slate-800 dark:text-slate-200">Motivo / Etiqueta:</span>
                        <input
                          type="text"
                          value={selectedHidden.label ?? ''}
                          onChange={(e) =>
                            setDraftHiddenRanges((prev) =>
                              prev.map((h) => (h.id === selectedHidden.id ? { ...h, label: e.target.value } : h))
                            )
                          }
                          placeholder="Ej. Intro omitida, Pausa técnica, Créditos"
                          className="mt-1 w-full rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#131820] px-2.5 py-1.5 text-slate-900 dark:text-slate-100"
                        />
                      </label>
                      <div className="grid grid-cols-2 gap-3">
                        <label className="block">
                          <div className="flex items-center justify-between gap-1">
                            <span className="font-semibold text-slate-800 dark:text-slate-200">
                              Desde · {formatTimecode(selectedHidden.startSec, markerFps)}
                            </span>
                            <button
                              type="button"
                              onClick={() =>
                                setDraftHiddenRanges((prev) =>
                                  prev
                                    .map((h) =>
                                      h.id === selectedHidden.id
                                        ? {
                                            ...h,
                                            startSec: roundSec(Math.max(0, Math.min(h.endSec - 0.04, exactPlayhead))),
                                          }
                                        : h
                                    )
                                    .sort((a, b) => a.startSec - b.startSec)
                                )
                              }
                              className="rounded bg-rose-700/90 hover:bg-rose-600 px-1.5 py-0.5 text-[10px] font-semibold text-white"
                            >
                              Usar Pausa
                            </button>
                          </div>
                          <input
                            type="number"
                            step="0.001"
                            min={0}
                            max={Math.max(0, roundSec(selectedHidden.endSec - 0.04))}
                            value={selectedHidden.startSec}
                            onChange={(e) => {
                              const val = roundSec(
                                Math.max(0, Math.min(markerAsset.durationSec - 0.04, Number(e.target.value) || 0))
                              );
                              setDraftHiddenRanges((prev) =>
                                prev
                                  .map((h) =>
                                    h.id === selectedHidden.id
                                      ? { ...h, startSec: roundSec(Math.min(val, h.endSec - 0.04)) }
                                      : h
                                  )
                                  .sort((a, b) => a.startSec - b.startSec)
                              );
                            }}
                            className="mt-1 w-full rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#131820] px-2.5 py-1.5 font-mono text-slate-900 dark:text-slate-100 tabular-nums"
                          />
                        </label>
                        <label className="block">
                          <div className="flex items-center justify-between gap-1">
                            <span className="font-semibold text-slate-800 dark:text-slate-200">
                              Hasta · {formatTimecode(selectedHidden.endSec, markerFps)}
                            </span>
                            <button
                              type="button"
                              onClick={() =>
                                setDraftHiddenRanges((prev) =>
                                  prev.map((h) =>
                                    h.id === selectedHidden.id
                                      ? {
                                          ...h,
                                          endSec: roundSec(
                                            Math.min(
                                              markerAsset.durationSec,
                                              Math.max(h.startSec + 0.04, exactPlayhead)
                                            )
                                          ),
                                        }
                                      : h
                                  )
                                )
                              }
                              className="rounded bg-rose-700/90 hover:bg-rose-600 px-1.5 py-0.5 text-[10px] font-semibold text-white"
                            >
                              Usar Pausa
                            </button>
                          </div>
                          <input
                            type="number"
                            step="0.001"
                            min={roundSec(selectedHidden.startSec + 0.04)}
                            max={markerAsset.durationSec}
                            value={selectedHidden.endSec}
                            onChange={(e) => {
                              const val = roundSec(
                                Math.max(0.04, Math.min(markerAsset.durationSec, Number(e.target.value) || 0.04))
                              );
                              setDraftHiddenRanges((prev) =>
                                prev.map((h) =>
                                  h.id === selectedHidden.id
                                    ? { ...h, endSec: roundSec(Math.max(h.startSec + 0.04, val)) }
                                    : h
                                )
                              );
                            }}
                            className="mt-1 w-full rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#131820] px-2.5 py-1.5 font-mono text-slate-900 dark:text-slate-100 tabular-nums"
                          />
                        </label>
                      </div>
                      <div className="rounded border border-rose-400/50 bg-rose-50 dark:bg-rose-950/30 px-3 py-2 text-[11px] text-rose-900 dark:text-rose-200">
                        Este tramo recorta{' '}
                        <strong className="font-mono">
                          {formatSecCompact(Math.max(0, selectedHidden.endSec - selectedHidden.startSec))}
                        </strong>{' '}
                        con precisión de cuadro en emisión.
                      </div>
                    </div>
                  ) : selectedMarkerKind === 'node' && selectedNode ? (
                    <div className="space-y-3">
                      {(() => {
                        const anchoredAt =
                          selectedNode.boundaryIndex != null && draftBoundaries
                            ? draftBoundaries[selectedNode.boundaryIndex]
                            : null;
                        const isAnchored = anchoredAt != null;
                        return (
                          <>
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-slate-800 dark:text-slate-200">
                          Marca ({formatTimecode(selectedNode.atSec, markerFps)}):
                        </span>
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            disabled={isAnchored}
                            title={isAnchored ? 'Anclado a una frontera: se mueve con ella' : undefined}
                            onClick={() => {
                              const val = roundSec(
                                Math.max(0.04, Math.min(markerAsset.durationSec - 0.04, exactPlayhead))
                              );
                              setDraftNodes((prev) =>
                                prev
                                  .map((n) => (n.id === selectedNode.id ? { ...n, atSec: val } : n))
                                  .sort((a, b) => a.atSec - b.atSec)
                              );
                            }}
                            className="rounded bg-amber-500 hover:bg-amber-400 px-2 py-1 text-[10px] font-bold text-slate-950 disabled:opacity-40"
                          >
                            Fijar en Pausa
                          </button>
                          <input
                            type="number"
                            step="0.001"
                            min={0.04}
                            max={markerAsset.durationSec - 0.04}
                            disabled={isAnchored}
                            value={selectedNode.atSec}
                            onChange={(e) => {
                              const val = roundSec(Number(e.target.value) || 0.04);
                              setDraftNodes((prev) =>
                                prev.map((n) => (n.id === selectedNode.id ? { ...n, atSec: val } : n))
                              );
                            }}
                            className="w-28 rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#131820] px-2.5 py-1 text-right font-mono font-semibold text-slate-900 dark:text-slate-100 tabular-nums disabled:opacity-50"
                          />
                        </div>
                      </div>

                      <div className="flex items-center justify-between gap-3">
                        <span
                          className="font-semibold text-slate-800 dark:text-slate-200"
                          title="Un nodo anclado se mueve con la frontera del capítulo: el corte y el material nunca se separan"
                        >
                          Ancla:
                        </span>
                        <select
                          value={selectedNode.boundaryIndex ?? ''}
                          onChange={(e) => {
                            const raw = e.target.value;
                            if (raw === '') {
                              setDraftNodes((prev) =>
                                prev.map((n) => {
                                  if (n.id !== selectedNode.id) return n;
                                  const { boundaryIndex: _drop, ...rest } = n;
                                  return rest;
                                })
                              );
                              return;
                            }
                            const index = Number(raw);
                            const target = draftBoundaries?.[index];
                            if (target == null) return;
                            setDraftNodes((prev) =>
                              prev.map((n) =>
                                n.id === selectedNode.id
                                  ? { ...n, boundaryIndex: index, atSec: roundMs(target) }
                                  : n
                              )
                            );
                          }}
                          className="w-48 rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#131820] px-2.5 py-1 text-slate-900 dark:text-slate-100"
                        >
                          <option value="">Libre (posición propia)</option>
                          {(draftBoundaries ?? []).slice(1, -1).map((value, idx) => (
                            <option key={idx} value={idx + 1}>
                              Frontera F{idx + 1} · {value.toFixed(2)}s
                            </option>
                          ))}
                        </select>
                      </div>
                      {isAnchored && (
                        <p className="text-[11px] text-emerald-700 dark:text-emerald-300">
                          Anclado a F{selectedNode.boundaryIndex} ({anchoredAt!.toFixed(2)}s). Al arrastrar
                          la frontera, este corte se mueve con ella.
                        </p>
                      )}

                      <div className="flex items-center justify-between gap-3">
                        <span className="font-semibold text-slate-800 dark:text-slate-200">
                          Fundido a negro:
                        </span>
                        <select
                          value={normalizeFadeMs(selectedNode.fadeMs)}
                          onChange={(e) => {
                            const fadeMs = normalizeFadeMs(Number(e.target.value));
                            setDraftNodes((prev) =>
                              prev.map((n) =>
                                n.id === selectedNode.id
                                  ? { ...n, fadeMs: fadeMs > 0 ? fadeMs : undefined }
                                  : n
                              )
                            );
                          }}
                          className="w-48 rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#131820] px-2.5 py-1 font-medium text-slate-900 dark:text-slate-100"
                        >
                          {FADE_OPTIONS_MS.map((ms) => (
                            <option key={ms} value={ms}>
                              {ms === 0 ? 'Corte duro' : `${(ms / 1000).toFixed(2)} s`}
                            </option>
                          ))}
                        </select>
                      </div>
                      <p className="text-[11px] text-slate-600 dark:text-slate-400">
                        El dip va al grupo contiguo de interrupciones: una entrada y una salida. Si este
                        bloque queda pegado a otro, no hay fundido entre ellos.
                      </p>
                          </>
                        );
                      })()}

                      <div className="flex items-center justify-between gap-3">
                        <span className="font-semibold text-slate-800 dark:text-slate-200">Tipo de Nodo:</span>
                        <select
                          value={isAdBreakNode(selectedNode) ? 'ad_break' : 'slate_filler'}
                          onChange={(e) => {
                            const nextType = e.target.value as CueNode['type'];
                            setDraftNodes((prev) =>
                              prev.map((n) => (n.id === selectedNode.id ? { ...n, type: nextType } : n))
                            );
                          }}
                          className="w-48 rounded border border-slate-400 dark:border-[#3A4354] bg-slate-100 dark:bg-[#131820] px-2.5 py-1 font-medium text-slate-900 dark:text-slate-100"
                        >
                          <option value="ad_break">Ad Break (SCTE-35)</option>
                          <option value="slate_filler">Slate / Filler</option>
                        </select>
                      </div>

                      {isAdBreakNode(selectedNode) && (
                        <div className="flex items-center justify-between gap-3">
                          <span className="font-semibold text-slate-800 dark:text-slate-200">Tanda Comercial:</span>
                          <select
                            value={selectedNode.podId ?? ''}
                            onChange={(e) => {
                              const pod = state.ad.pods.find((p) => p.id === e.target.value);
                              setDraftNodes((prev) =>
                                prev.map((n) =>
                                  n.id === selectedNode.id
                                    ? {
                                        ...n,
                                        podId: e.target.value,
                                        durationSec: pod?.targetDurationSec ?? n.durationSec,
                                      }
                                    : n
                                )
                              );
                            }}
                            className="w-48 rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#131820] px-2.5 py-1 text-slate-900 dark:text-slate-100"
                          >
                            {state.ad.pods.map((pod) => (
                              <option key={pod.id} value={pod.id}>
                                {pod.name} ({pod.targetDurationSec}s)
                              </option>
                            ))}
                          </select>
                        </div>
                      )}

                      <div className="flex items-center justify-between gap-3">
                        <span className="font-semibold text-slate-800 dark:text-slate-200">
                          Duración Reservada (s):
                        </span>
                        <input
                          type="number"
                          min={5}
                          value={selectedNode.durationSec}
                          onChange={(e) => {
                            const val = Math.max(5, Number(e.target.value) || 30);
                            setDraftNodes((prev) =>
                              prev.map((n) => (n.id === selectedNode.id ? { ...n, durationSec: val } : n))
                            );
                          }}
                          className="w-28 rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#131820] px-2.5 py-1 text-right font-mono font-semibold text-slate-900 dark:text-slate-100 tabular-nums"
                        />
                      </div>

                      <div className="flex items-center justify-between gap-2 pt-1">
                        <button
                          type="button"
                          onClick={() => {
                            seekMarker(selectedNode.atSec);
                            setActiveBreakState({
                              node: selectedNode,
                              remainingSec: selectedNode.durationSec,
                            });
                            setMarkerPlaying(true);
                          }}
                          className="rounded bg-[#2F6FED] hover:bg-blue-500 px-3 py-1.5 text-[11px] font-semibold text-white"
                        >
                          Previsualizar Break ({selectedNode.durationSec}s) en Monitor
                        </button>
                        <button
                          type="button"
                          onClick={() => setNonDestructiveLock((v) => !v)}
                          className={`rounded-full px-3 py-1 text-[11px] font-bold text-white ${
                            nonDestructiveLock ? 'bg-[#2F6FED]' : 'bg-slate-500'
                          }`}
                        >
                          Lock {nonDestructiveLock ? 'ON' : 'OFF'}
                        </button>
                      </div>
                    </div>
                  ) : selectedMarkerKind === 'segment' && selectedSeg ? (
                    <div className="space-y-3">
                      <label className="block">
                        <span className="font-semibold text-slate-800 dark:text-slate-200">
                          Etiqueta del Segmento:
                        </span>
                        <input
                          type="text"
                          value={selectedSeg.label}
                          onChange={(e) =>
                            setDraftSegments((prev) =>
                              prev.map((s) => (s.id === selectedSeg.id ? { ...s, label: e.target.value } : s))
                            )
                          }
                          className="mt-1 w-full rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#131820] px-2.5 py-1.5 text-slate-900 dark:text-slate-100"
                        />
                      </label>
                      <div className="grid grid-cols-2 gap-3">
                        <label className="block">
                          <div className="flex items-center justify-between gap-1">
                            <span className="font-semibold text-slate-800 dark:text-slate-200">
                              Entrada ({formatTimecode(selectedSeg.inSec, markerFps)}):
                            </span>
                            <button
                              type="button"
                              onClick={() =>
                                setDraftSegments((prev) =>
                                  prev.map((s) =>
                                    s.id === selectedSeg.id
                                      ? { ...s, inSec: roundSec(Math.max(0, Math.min(s.outSec - 0.04, exactPlayhead))) }
                                      : s
                                  )
                                )
                              }
                              className="rounded bg-blue-600 hover:bg-blue-500 px-1.5 py-0.5 text-[10px] font-semibold text-white"
                            >
                              Usar Pausa
                            </button>
                          </div>
                          <input
                            type="number"
                            step="0.001"
                            min={0}
                            value={selectedSeg.inSec}
                            onChange={(e) =>
                              setDraftSegments((prev) =>
                                prev.map((s) =>
                                  s.id === selectedSeg.id ? { ...s, inSec: roundSec(Number(e.target.value) || 0) } : s
                                )
                              )
                            }
                            className="mt-1 w-full rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#131820] px-2.5 py-1.5 font-mono text-slate-900 dark:text-slate-100 tabular-nums"
                          />
                          <div className="mt-1 grid grid-cols-2 gap-1">
                            <button
                              type="button"
                              onClick={() => nudgeSegmentBoundary(selectedSeg.id, 'inSec', -1)}
                              title="Retroceder 1 frame"
                              className="rounded bg-slate-700 px-1 py-0.5 text-[10px] font-semibold text-white hover:bg-slate-600"
                            >
                              −1f
                            </button>
                            <button
                              type="button"
                              onClick={() => nudgeSegmentBoundary(selectedSeg.id, 'inSec', 1)}
                              title="Avanzar 1 frame"
                              className="rounded bg-slate-700 px-1 py-0.5 text-[10px] font-semibold text-white hover:bg-slate-600"
                            >
                              +1f
                            </button>
                          </div>
                        </label>
                        <label className="block">
                          <div className="flex items-center justify-between gap-1">
                            <span className="font-semibold text-slate-800 dark:text-slate-200">
                              Salida ({formatTimecode(selectedSeg.outSec, markerFps)}):
                            </span>
                            <button
                              type="button"
                              onClick={() =>
                                setDraftSegments((prev) =>
                                  prev.map((s) =>
                                    s.id === selectedSeg.id
                                      ? {
                                          ...s,
                                          outSec: roundSec(
                                            Math.min(
                                              markerAsset.durationSec,
                                              Math.max(s.inSec + 0.04, exactPlayhead)
                                            )
                                          ),
                                        }
                                      : s
                                  )
                                )
                              }
                              className="rounded bg-blue-600 hover:bg-blue-500 px-1.5 py-0.5 text-[10px] font-semibold text-white"
                            >
                              Usar Pausa
                            </button>
                          </div>
                          <input
                            type="number"
                            step="0.001"
                            min={0.04}
                            value={selectedSeg.outSec}
                            onChange={(e) =>
                              setDraftSegments((prev) =>
                                prev.map((s) =>
                                  s.id === selectedSeg.id ? { ...s, outSec: roundSec(Number(e.target.value) || 0.04) } : s
                                )
                              )
                            }
                            className="mt-1 w-full rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#131820] px-2.5 py-1.5 font-mono text-slate-900 dark:text-slate-100 tabular-nums"
                          />
                          <div className="mt-1 grid grid-cols-2 gap-1">
                            <button
                              type="button"
                              onClick={() => nudgeSegmentBoundary(selectedSeg.id, 'outSec', -1)}
                              title="Retroceder 1 frame"
                              className="rounded bg-slate-700 px-1 py-0.5 text-[10px] font-semibold text-white hover:bg-slate-600"
                            >
                              −1f
                            </button>
                            <button
                              type="button"
                              onClick={() => nudgeSegmentBoundary(selectedSeg.id, 'outSec', 1)}
                              title="Avanzar 1 frame"
                              className="rounded bg-slate-700 px-1 py-0.5 text-[10px] font-semibold text-white hover:bg-slate-600"
                            >
                              +1f
                            </button>
                          </div>
                        </label>
                      </div>

                      <div className="space-y-1.5 rounded border border-slate-300 dark:border-[#333C4D] bg-slate-50 dark:bg-[#131820] p-2">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-semibold text-slate-700 dark:text-slate-300">
                            Corte con el anterior:
                          </span>
                          {selectedChainInfo ? (
                            <span
                              className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-bold ${selectedChainInfo.cls}`}
                            >
                              {selectedChainInfo.label}
                            </span>
                          ) : (
                            <span className="font-mono text-[10px] text-slate-500">primer segmento</span>
                          )}
                        </div>
                        <div className="grid grid-cols-2 gap-1.5">
                          <button
                            type="button"
                            disabled={!prevChainSeg}
                            onClick={() => alignSegmentInToPrevious(selectedSeg.id)}
                            title={
                              prevChainSeg
                                ? `Copiar el OUT de "${prevChainSeg.label}" como IN de este segmento`
                                : 'No hay segmento anterior'
                            }
                            className="rounded bg-slate-700 px-1.5 py-1 text-[10px] font-semibold text-white hover:bg-slate-600 disabled:opacity-40"
                          >
                            IN = OUT anterior
                          </button>
                          <button
                            type="button"
                            disabled={!nextChainSeg}
                            onClick={() => chainNextSegment(selectedSeg.id)}
                            title={
                              nextChainSeg
                                ? `Copiar este OUT como IN de "${nextChainSeg.label}"`
                                : 'No hay segmento siguiente'
                            }
                            className="rounded bg-emerald-700 px-1.5 py-1 text-[10px] font-semibold text-white hover:bg-emerald-600 disabled:opacity-40"
                          >
                            OUT = IN siguiente
                          </button>
                        </div>
                        {nextChainSeg && (
                          <div className="font-mono text-[10px] text-slate-500 dark:text-slate-400">
                            Siguiente: {nextChainSeg.label} · IN {formatTimecode(nextChainSeg.inSec, markerFps)}
                          </div>
                        )}
                      </div>
                    </div>
                  ) : (
                    <p className="text-slate-600 dark:text-slate-400">
                      Sin selección. Haz clic en un segmento, nodo o tramo oculto —o en una fila de la lista— para editarlo. Haz clic fuera de esos elementos (fondo del clip maestro o regla) para deseleccionar sin alterar nada.
                    </p>
                  )}

                  <p className="border-t border-slate-300 dark:border-[#333C4D] pt-2.5 text-[11px] text-slate-600 dark:text-slate-400">
                    Usa <span className="font-semibold text-slate-800 dark:text-slate-200">Continuar</span> en un segmento para pausar justo en su salida y dejar ese punto marcado como IN del siguiente; el aviso indica si quedó encadenado (0f), con hueco (+Nf) o con solape (−Nf). Los cortes virtuales insertan disparadores SCTE-35 dinámicamente durante el playout sin alterar el archivo maestro; los tramos ocultos se saltan en reproducción y reducen la duración editada.
                  </p>
                </div>
              </div>
              )}
            </div>
          </div>
        );
      })()}

      {metaDraft && (
        <div
          className="fixed inset-0 z-[100] flex items-center justify-center bg-slate-950/70 p-4 backdrop-blur-sm"
          onClick={() => {
            if (!metaSaving) setMetaDraft(null);
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Editar ficha del clip"
            onClick={(e) => e.stopPropagation()}
            className="flex max-h-[92vh] w-full max-w-4xl flex-col overflow-hidden rounded-[6px] border border-slate-300 bg-[#F4F7FB] text-slate-900 shadow-2xl dark:border-[#2C384D] dark:bg-[#111722] dark:text-slate-100"
          >
            <div className="flex shrink-0 items-start justify-between gap-3 border-b border-slate-300 bg-[#DFE5EE] px-4 py-3 dark:border-[#232D3E] dark:bg-[#161D28]">
              <div className="flex items-start gap-3">
                <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded bg-[#2F6FED] text-white">
                  <Edit3 className="h-4 w-4" />
                </div>
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="text-sm font-bold uppercase tracking-wider text-slate-950 dark:text-white">
                      Editar ficha del clip
                    </h2>
                    <span className="rounded bg-[#2F6FED] px-1.5 py-0.5 text-[9px] font-black text-white">
                      MODO EDICIÓN
                    </span>
                  </div>
                  <div className="mt-0.5 truncate font-mono text-[10px] text-slate-600 dark:text-slate-400">
                    {metaDraft.assetId} · {mediaKindLabel(metaDraft.kind)}
                    {metaAsset?.resolution ? ` · ${metaAsset.resolution}` : ''}
                    {metaAsset?.fps ? ` · ${metaAsset.fps}fps` : ''}
                  </div>
                </div>
              </div>
              <button
                type="button"
                disabled={metaSaving}
                onClick={() => setMetaDraft(null)}
                className="rounded p-1 text-slate-600 transition-colors hover:bg-slate-300/60 hover:text-slate-900 disabled:opacity-40 dark:text-slate-300 dark:hover:bg-[#2A3342] dark:hover:text-white"
                aria-label="Cerrar"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto p-4">
              <div className="mb-3 overflow-hidden rounded border border-slate-300 bg-black dark:border-[#2C3545]">
                <div className="relative h-56 w-full sm:h-72">
                  {metaAsset?.status === 'purged' ? (
                    <div className="flex h-full w-full flex-col items-center justify-center gap-1 bg-[#0B0F16] text-center text-[11px] text-slate-400">
                      <span className="text-xs font-bold text-slate-300">Contenido eliminado</span>
                      <span>Los archivos fueron borrados del servidor. Solo queda la ficha.</span>
                    </div>
                  ) : metaAsset?.mediaUrl ? (
                    <HlsSmartVideo
                      key={`${metaAsset.id}:${metaAsset.mediaUrl}`}
                      src={assetSrc(metaAsset)}
                      className="h-full w-full bg-black object-contain"
                    />
                  ) : metaAsset ? (
                    <BroadcastThumbnail
                      asset={metaAsset}
                      title={metaDraft.title}
                      className="h-full w-full"
                    />
                  ) : (
                    <div className="flex h-full w-full items-center justify-center bg-[#0B0F16] text-[11px] text-slate-400">
                      Vista previa no disponible
                    </div>
                  )}
                </div>
                <div className="flex items-center justify-between gap-2 border-t border-slate-700 bg-[#0D1219] px-3 py-1.5 text-[10px] text-slate-400">
                  <span>Vista previa del clip</span>
                  <span className="truncate font-mono">
                    {metaAsset?.externalMediaUrl || metaAsset?.mediaUrl || metaAsset?.hlsPlaylistUrl || 'sin media'}
                  </span>
                </div>
              </div>

              {metaAsset?.status === 'archived' && (
                <div className="mb-3 rounded border border-amber-400/60 bg-amber-500/10 px-3 py-2 text-[11px] leading-snug text-amber-800 dark:text-amber-200">
                  Clip archivado. Puedes corregir su ficha, pero seguirá fuera de la parrilla hasta que lo
                  restaures.
                </div>
              )}
              {metaAsset?.status === 'purged' && (
                <div className="mb-3 rounded border border-slate-400/60 bg-slate-200 px-3 py-2 text-[11px] leading-snug text-slate-700 dark:bg-slate-800 dark:text-slate-300">
                  Ficha histórica de contenido eliminado. Solo se conservan los metadatos.
                </div>
              )}

              <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                <div className="space-y-3">
                  <label className="block">
                    <span className="text-[11px] font-bold uppercase tracking-wide text-slate-700 dark:text-slate-300">
                      Título broadcast
                    </span>
                    <input
                      type="text"
                      value={metaDraft.title}
                      onChange={(e) => setMetaDraft((prev) => (prev ? { ...prev, title: e.target.value } : prev))}
                      className="mt-1 w-full rounded border border-slate-400 bg-white px-2.5 py-1.5 text-sm font-medium text-slate-900 dark:border-[#3A4354] dark:bg-[#131820] dark:text-slate-100"
                    />
                    <span className="mt-0.5 block text-[10px] text-slate-500 dark:text-slate-400">
                      Nombre con el que aparece en la videoteca, la parrilla y el EPG.
                    </span>
                  </label>

                  <label className="block">
                    <span className="text-[11px] font-bold uppercase tracking-wide text-slate-700 dark:text-slate-300">
                      ID broadcast / slug
                    </span>
                    <input
                      type="text"
                      value={metaDraft.slug}
                      onChange={(e) => setMetaDraft((prev) => (prev ? { ...prev, slug: e.target.value } : prev))}
                      className="mt-1 w-full rounded border border-slate-400 bg-white px-2.5 py-1.5 font-mono text-xs text-slate-900 dark:border-[#3A4354] dark:bg-[#131820] dark:text-slate-100"
                    />
                    <span className="mt-0.5 block text-[10px] text-slate-500 dark:text-slate-400">
                      Identificador estable. Cambiarlo renombra la carpeta y conserva los vínculos.
                    </span>
                  </label>

                  <div className="grid grid-cols-2 gap-2.5">
                    <label className="block">
                      <span className="text-[11px] font-bold uppercase tracking-wide text-slate-700 dark:text-slate-300">
                        Tipo de activo
                      </span>
                      <select
                        value={metaDraft.kind}
                        onChange={(e) =>
                          setMetaDraft((prev) =>
                            prev ? { ...prev, kind: e.target.value as MediaKind } : prev
                          )
                        }
                        className="mt-1 w-full rounded border border-slate-400 bg-white px-2 py-1.5 text-xs text-slate-900 dark:border-[#3A4354] dark:bg-[#131820] dark:text-slate-100"
                      >
                        {KINDS.map((k) => (
                          <option key={k} value={k}>
                            {mediaKindLabel(k)}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="block">
                      <span className="text-[11px] font-bold uppercase tracking-wide text-slate-700 dark:text-slate-300">
                        Categoría
                      </span>
                      <CategorySelect
                        value={metaDraft.category}
                        options={categoryOptions}
                        onChange={(v) =>
                          setMetaDraft((prev) => (prev ? { ...prev, category: v } : prev))
                        }
                        className="mt-1 w-full rounded border border-slate-400 bg-white px-2 py-1.5 text-xs text-slate-900 dark:border-[#3A4354] dark:bg-[#131820] dark:text-slate-100"
                        inputClassName="w-full rounded border border-slate-400 bg-white px-2 py-1.5 text-xs text-slate-900 dark:border-[#3A4354] dark:bg-[#131820] dark:text-slate-100"
                      />
                    </label>
                  </div>

                  <label className="block">
                    <span className="text-[11px] font-bold uppercase tracking-wide text-slate-700 dark:text-slate-300">
                      Duración (s)
                    </span>
                    <input
                      type="number"
                      min={1}
                      value={metaDraft.durationSec}
                      onChange={(e) =>
                        setMetaDraft((prev) => (prev ? { ...prev, durationSec: e.target.value } : prev))
                      }
                      className="mt-1 w-full rounded border border-slate-400 bg-white px-2.5 py-1.5 font-mono text-xs text-slate-900 tabular-nums dark:border-[#3A4354] dark:bg-[#131820] dark:text-slate-100"
                    />
                    <span className="mt-0.5 block text-[10px] text-slate-500 dark:text-slate-400">
                      Modifica la duración solo si el clip está mal medido: la parrilla reserva ese tiempo.
                    </span>
                  </label>

                  <div className="grid grid-cols-3 gap-2">
                    <div>
                      <div className="text-[10px] font-bold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                        SOM
                      </div>
                      <div className="mt-1 rounded border border-slate-300 bg-slate-200/60 px-2 py-1 font-mono text-[11px] text-slate-700 dark:border-[#323A49] dark:bg-[#131820]/70 dark:text-slate-300">
                        {formatTimecode(0, metaAsset?.fps ?? 30)}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] font-bold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                        EOM
                      </div>
                      <div className="mt-1 rounded border border-slate-300 bg-slate-200/60 px-2 py-1 font-mono text-[11px] text-slate-700 dark:border-[#323A49] dark:bg-[#131820]/70 dark:text-slate-300">
                        {formatTimecode(Number(metaDraft.durationSec) || 0, metaAsset?.fps ?? 30)}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] font-bold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                        Duración neta
                      </div>
                      <div className="mt-1 rounded border border-slate-300 bg-slate-200/60 px-2 py-1 font-mono text-[11px] text-slate-700 dark:border-[#323A49] dark:bg-[#131820]/70 dark:text-slate-300">
                        {formatDuration(Number(metaDraft.durationSec) || 0)}
                      </div>
                    </div>
                  </div>
                </div>

                <div className="space-y-3">
                  <div>
                    <span className="text-[11px] font-bold uppercase tracking-wide text-slate-700 dark:text-slate-300">
                      Clasificación TV / rating parental
                    </span>
                    <div className="mt-1 grid grid-cols-3 gap-1">
                      {RATINGS.map((r) => (
                        <button
                          key={r}
                          type="button"
                          onClick={() =>
                            setMetaDraft((prev) => (prev ? { ...prev, rating: r } : prev))
                          }
                          className={`rounded border px-2 py-1 text-[11px] font-semibold transition-colors ${
                            metaDraft.rating === r
                              ? 'border-[#2F6FED] bg-[#2F6FED] text-white'
                              : 'border-slate-400 bg-slate-200 text-slate-800 hover:bg-slate-300 dark:border-slate-600 dark:bg-[#2A313D] dark:text-slate-200 dark:hover:bg-[#363E4D]'
                          }`}
                        >
                          {r}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div>
                    <span className="text-[11px] font-bold uppercase tracking-wide text-slate-700 dark:text-slate-300">
                      Etiquetas y flags broadcast
                    </span>
                    <div className="mt-1 flex flex-wrap items-center gap-1.5 rounded border border-slate-400 bg-white p-2 dark:border-[#3A4354] dark:bg-[#131820]">
                      {metaDraft.tags.map((tag) => (
                        <span
                          key={tag}
                          className="inline-flex items-center gap-1 rounded bg-[#56637A] px-2 py-0.5 text-[11px] font-medium text-white"
                        >
                          {tag}
                          <button
                            type="button"
                            onClick={() =>
                              setMetaDraft((prev) =>
                                prev ? { ...prev, tags: prev.tags.filter((t) => t !== tag) } : prev
                              )
                            }
                            className="hover:text-amber-300"
                            aria-label={`Quitar ${tag}`}
                          >
                            ×
                          </button>
                        </span>
                      ))}
                      <div className="inline-flex items-center gap-1">
                        <input
                          type="text"
                          value={metaNewTag}
                          onChange={(e) => setMetaNewTag(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              addMetaTag();
                            }
                          }}
                          placeholder="Nueva etiqueta…"
                          className="w-32 rounded border border-slate-300 bg-white px-1.5 py-0.5 text-[11px] text-slate-900 dark:border-slate-600 dark:bg-[#1B212C] dark:text-slate-100"
                        />
                        <button
                          type="button"
                          onClick={addMetaTag}
                          className="rounded bg-slate-200 px-1.5 py-0.5 text-[11px] font-bold text-slate-800 hover:bg-slate-300 dark:bg-[#2E3440] dark:text-slate-200 dark:hover:bg-[#3A4354]"
                        >
                          +
                        </button>
                      </div>
                    </div>
                    <span className="mt-0.5 block text-[10px] text-slate-500 dark:text-slate-400">
                      Enter para añadir. Se usan como flags de contenido y búsqueda.
                    </span>
                  </div>

                  <div className="rounded border border-slate-300 bg-white/70 p-2.5 text-[11px] leading-relaxed text-slate-700 dark:border-[#2C3545] dark:bg-[#0D1219] dark:text-slate-300">
                    <div className="mb-1 text-[10px] font-bold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                      Ficha técnica
                    </div>
                    <div className="grid grid-cols-2 gap-x-3 gap-y-1">
                      <div>
                        <span className="text-slate-500 dark:text-slate-400">Estado:</span>{' '}
                        {metaAsset?.status === 'archived'
                          ? 'Archivado'
                          : metaAsset?.status === 'purged'
                            ? 'Eliminado'
                            : 'Activo'}
                      </div>
                      <div>
                        <span className="text-slate-500 dark:text-slate-400">Resolución:</span>{' '}
                        {metaAsset?.resolution ?? '—'}
                      </div>
                      <div>
                        <span className="text-slate-500 dark:text-slate-400">FPS:</span>{' '}
                        {metaAsset ? `${metaAsset.fps} · ${metaAsset.frameRateMode ?? 'CFR'}` : '—'}
                      </div>
                      <div>
                        <span className="text-slate-500 dark:text-slate-400">Segmento:</span>{' '}
                        {metaAsset?.segmentDurationSec ?? channelTargetSeg}s
                      </div>
                    </div>
                    {metaAsset?.externalMediaUrl && (
                      <div className="mt-1 truncate font-mono text-[10px] text-sky-700 dark:text-sky-300">
                        {metaAsset.externalMediaUrl}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            </div>

            <div className="shrink-0 border-t border-slate-300 bg-[#E8EDF4] px-4 py-3 dark:border-[#232D3E] dark:bg-[#161D28]">
              {metaError && (
                <div className="mb-2 rounded border border-red-400/60 bg-red-50 px-2.5 py-1.5 text-[11px] text-red-700 dark:bg-red-950/50 dark:text-red-300">
                  {metaError}
                </div>
              )}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[10px] text-slate-500 dark:text-slate-400">
                  Se actualiza el catálogo, la parrilla y los vínculos sin romper IDs.
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={metaSaving}
                    onClick={() => setMetaDraft(null)}
                    className="rounded border border-slate-400 bg-white px-4 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-200 disabled:opacity-50 dark:border-slate-600 dark:bg-[#2A313D] dark:text-slate-100 dark:hover:bg-[#363E4D]"
                  >
                    Cancelar
                  </button>
                  <button
                    type="button"
                    disabled={metaSaving || busy}
                    onClick={() => void saveMetaDraft()}
                    className="inline-flex items-center gap-1.5 rounded bg-[#2F6FED] px-4 py-1.5 text-xs font-bold text-white shadow-xs transition-all hover:bg-blue-500 active:translate-y-px disabled:opacity-50"
                  >
                    <Check className="h-3.5 w-3.5" />
                    {metaSaving ? 'Guardando…' : 'Guardar cambios'}
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

    </div>
  );
};
