import type {
  AdAvailTemplate,
  AdCampaign,
  AdCreative,
  AdPod,
  AdPoolSyncStatus,
  AsRunHistoryResult,
  AssetReferences,
  CalendarImportResult,
  CalendarStore,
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
  PlantaSlateDraft,
  PlantaSlateSummary,
  ProgramContainer,
  RemoteScanItem,
  ScteTriggerRule,
  ServerClockInfo,
  ServerLocalMediaItem,
  ServerSystemStats,
  SlateInfo,
  VirtualSegment,
  VodLibraryItem,
  VodLibraryScanResult,
  VodMetaOverridesMap,
} from '../types/playout';

async function handleJson<T>(res: Response): Promise<T> {
  const rawText = await res.text();
  let data: { error?: string } | null = null;
  try {
    data = rawText ? (JSON.parse(rawText) as { error?: string }) : null;
  } catch {
    if (res.status === 413) {
      throw new Error('El video superó el límite de tamaño por petición HTTP.');
    }
    throw new Error(`El servidor devolvió una respuesta inesperada (HTTP ${res.status}).`);
  }
  if (!res.ok) {
    throw new Error(data?.error || `Error HTTP ${res.status}`);
  }
  return data as T;
}

const CHUNK_SIZE_BYTES = 4 * 1024 * 1024; // 4 MB chunks to avoid proxy 413 limits

export const playoutApi = {
  getWorkspace(): Promise<LabWorkspaceState> {
    return fetch('/api/workspace').then((r) => handleJson<LabWorkspaceState>(r));
  },

  /** Orden del editor vs. pool del módulo externo (posición clip a clip). */
  getPoolSync(): Promise<AdPoolSyncStatus> {
    return fetch('/api/ad/pool-sync').then((r) => handleJson<AdPoolSyncStatus>(r));
  },

  pushPoolOrder(): Promise<AdPoolSyncStatus & { pushed?: { ok: boolean; status?: number } }> {
    return fetch('/api/ad/pool-sync', { method: 'POST' }).then((r) =>
      handleJson<AdPoolSyncStatus & { pushed?: { ok: boolean; status?: number } }>(r)
    );
  },

  getSystemStats(): Promise<ServerSystemStats> {
    return fetch('/api/system/stats').then((r) => handleJson<ServerSystemStats>(r));
  },

  async ingestMedia(formData: FormData): Promise<LabWorkspaceState> {
    const fileEntry = formData.get('file');
    if (fileEntry instanceof File && fileEntry.size > 2 * 1024 * 1024) {
      const totalChunks = Math.ceil(fileEntry.size / CHUNK_SIZE_BYTES);
      const uploadId = `up-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      let uploadedFileName = '';
      let originalFileName = fileEntry.name;

      for (let i = 0; i < totalChunks; i++) {
        const start = i * CHUNK_SIZE_BYTES;
        const end = Math.min(fileEntry.size, start + CHUNK_SIZE_BYTES);
        const chunk = fileEntry.slice(start, end);
        const params = new URLSearchParams({
          uploadId,
          chunkIndex: String(i),
          totalChunks: String(totalChunks),
          fileName: fileEntry.name,
        });
        const chunkRes = await fetch(`/api/media/upload-chunk?${params.toString()}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: chunk,
        });
        const chunkData = await handleJson<{
          completed: boolean;
          uploadedFileName?: string;
          originalFileName?: string;
        }>(chunkRes);
        if (chunkData.completed && chunkData.uploadedFileName) {
          uploadedFileName = chunkData.uploadedFileName;
          originalFileName = chunkData.originalFileName || fileEntry.name;
        }
      }

      const metaFd = new FormData();
      formData.forEach((value, key) => {
        if (key !== 'file') metaFd.append(key, value);
      });
      metaFd.append('uploadedFileName', uploadedFileName);
      metaFd.append('originalFileName', originalFileName);

      const ingestRes = await fetch('/api/media/ingest', { method: 'POST', body: metaFd });
      return handleJson<LabWorkspaceState>(ingestRes);
    }

    const res = await fetch('/api/media/ingest', { method: 'POST', body: formData });
    return handleJson<LabWorkspaceState>(res);
  },

  renameAsset(payload: {
    assetId: string;
    title: string;
    slug: string;
    kind?: MediaKind;
    category: string;
    tags: string[];
    rating: string;
    durationSec?: number;
    resolution?: string;
    fps?: number;
    frameRateMode?: 'CFR' | 'VFR';
    segmentDurationSec?: number;
  }): Promise<LabWorkspaceState> {
    return fetch('/api/media/rename', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }).then((r) => handleJson<LabWorkspaceState>(r));
  },

  normalizeProfile(assetIds?: string[]): Promise<LabWorkspaceState> {
    return fetch('/api/media/normalize-profile', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ assetIds }),
    }).then((r) => handleJson<LabWorkspaceState>(r));
  },

  presegmentMedia(assetIds?: string[], force = false): Promise<LabWorkspaceState> {
    return fetch('/api/media/presegment', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ assetIds, force }),
    }).then((r) => handleJson<LabWorkspaceState>(r));
  },

  clearHlsCache(force = false): Promise<{ ok: boolean; deleted: number; kept: number }> {
    const qs = force ? '?force=1' : '';
    return fetch(`/api/hls/clear-cache${qs}`, { method: 'POST' }).then((r) =>
      handleJson<{ ok: boolean; deleted: number; kept: number }>(r)
    );
  },

  listPlantaSlates(): Promise<{ slates: PlantaSlateSummary[] }> {
    return fetch('/api/planta/slates').then((r) => handleJson<{ slates: PlantaSlateSummary[] }>(r));
  },

  uploadPlantaBackground(file: File): Promise<{ kind: 'image' | 'video'; fileName: string }> {
    const fd = new FormData();
    fd.append('file', file);
    return fetch('/api/planta/background', { method: 'POST', body: fd }).then((r) =>
      handleJson<{ kind: 'image' | 'video'; fileName: string }>(r)
    );
  },

  uploadChannelBugLogo(file: File): Promise<{ ok: true; updatedAt: string }> {
    const fd = new FormData();
    fd.append('file', file, file.name);
    return fetch('/api/branding/bug', { method: 'POST', body: fd }).then((r) =>
      handleJson<{ ok: true; updatedAt: string }>(r)
    );
  },

  deleteChannelBugLogo(): Promise<{ ok: true; updatedAt: string }> {
    return fetch('/api/branding/bug', { method: 'DELETE' }).then((r) =>
      handleJson<{ ok: true; updatedAt: string }>(r)
    );
  },

  uploadPlantaHls(files: File[]): Promise<{ slug: string; segmentCount: number }> {
    const fd = new FormData();
    for (const f of files) fd.append('files', f, f.name);
    return fetch('/api/planta/upload-hls', { method: 'POST', body: fd }).then((r) =>
      handleJson<{ slug: string; segmentCount: number }>(r)
    );
  },

  getPlantaConfig(): Promise<{ tandaSlateSlug: string | null; playerSlateSlug: string | null }> {
    return fetch('/api/planta/config').then((r) =>
      handleJson<{ tandaSlateSlug: string | null; playerSlateSlug: string | null }>(r)
    );
  },

  savePlantaConfig(
    config: { tandaSlateSlug?: string | null; playerSlateSlug?: string | null }
  ): Promise<{ tandaSlateSlug: string | null; playerSlateSlug: string | null }> {
    return fetch('/api/planta/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(config),
    }).then((r) =>
      handleJson<{ tandaSlateSlug: string | null; playerSlateSlug: string | null }>(r)
    );
  },

  renderPlantaSlate(draft: PlantaSlateDraft): Promise<PlantaSlateSummary> {
    return fetch('/api/planta/slates', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(draft),
    }).then((r) => handleJson<PlantaSlateSummary>(r));
  },

  async ingestHlsPackageFiles(payload: {
    title: string;
    slug?: string;
    kind: string;
    category: string;
    tags: string;
    rating: string;
    durationSec?: number;
    resolution?: string;
    fps?: number;
    frameRateMode?: 'CFR' | 'VFR';
    segmentDurationSec?: number;
    manifestFile: File;
    tsFiles: File[];
    onProgress?: (done: number, total: number, currentName: string) => void;
  }): Promise<LabWorkspaceState> {
    const stagingId = `hls-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const allFiles = [payload.manifestFile, ...payload.tsFiles];

    for (let idx = 0; idx < allFiles.length; idx++) {
      const f = allFiles[idx];
      const totalChunks = Math.max(1, Math.ceil(f.size / CHUNK_SIZE_BYTES));
      for (let c = 0; c < totalChunks; c++) {
        const slice =
          totalChunks === 1
            ? f
            : f.slice(c * CHUNK_SIZE_BYTES, Math.min(f.size, (c + 1) * CHUNK_SIZE_BYTES));
        const params = new URLSearchParams({
          stagingId,
          fileName: f.name,
          chunkIndex: String(c),
        });
        const res = await fetch(`/api/media/hls-upload-piece?${params.toString()}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: slice,
        });
        await handleJson<{ ok: boolean }>(res);
      }
      payload.onProgress?.(idx + 1, allFiles.length, f.name);
    }

    const ingestRes = await fetch('/api/media/ingest-hls-package', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: payload.title,
        slug: payload.slug,
        kind: payload.kind,
        category: payload.category,
        tags: payload.tags,
        rating: payload.rating,
        stagingId,
        manifestFileName: payload.manifestFile.name,
        durationSec: payload.durationSec,
        resolution: payload.resolution,
        fps: payload.fps,
        frameRateMode: payload.frameRateMode,
        segmentDurationSec: payload.segmentDurationSec,
      }),
    });
    return handleJson<LabWorkspaceState>(ingestRes);
  },

  listServerLocalFiles(): Promise<{ items: ServerLocalMediaItem[] }> {
    return fetch('/api/media/server-files').then((r) => handleJson<{ items: ServerLocalMediaItem[] }>(r));
  },

  scanVodLibrary(): Promise<VodLibraryScanResult> {
    return fetch('/api/media/vod-library?force=1').then((r) => handleJson<VodLibraryScanResult>(r));
  },

  importVodLibrary(payload: {
    slugs: string[];
    kind: MediaKind;
    category: string;
    rating: string;
    tags?: string[];
  }): Promise<LabWorkspaceState> {
    return fetch('/api/media/vod-library/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }).then((r) => handleJson<LabWorkspaceState>(r));
  },

  async relinkAssetMedia(payload: {
    assetId: string;
    mode: 'single_file' | 'hls_package' | 'remote_url' | 'existing_asset' | 'server_file';
    file?: File;
    manifestFile?: File;
    tsFiles?: File[];
    externalUrl?: string;
    sourceAssetId?: string;
    deleteSourceAsset?: boolean;
    serverFileName?: string;
    serverHlsSlug?: string;
    durationSec?: number;
    resolution?: string;
    fps?: number;
    frameRateMode?: 'CFR' | 'VFR';
    segmentDurationSec?: number;
    onProgress?: (done: number, total: number, currentName: string) => void;
  }): Promise<LabWorkspaceState> {
    const endpoint = `/api/media/${encodeURIComponent(payload.assetId)}/relink`;

    if (payload.mode === 'server_file') {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'server_file',
          serverFileName: payload.serverFileName,
          serverHlsSlug: payload.serverHlsSlug,
          durationSec: payload.durationSec,
          resolution: payload.resolution,
          fps: payload.fps,
          frameRateMode: payload.frameRateMode,
          segmentDurationSec: payload.segmentDurationSec,
        }),
      });
      return handleJson<LabWorkspaceState>(res);
    }

    if (payload.mode === 'existing_asset') {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'existing_asset',
          sourceAssetId: payload.sourceAssetId,
          deleteSourceAsset: Boolean(payload.deleteSourceAsset),
          durationSec: payload.durationSec,
          resolution: payload.resolution,
          fps: payload.fps,
          frameRateMode: payload.frameRateMode,
          segmentDurationSec: payload.segmentDurationSec,
        }),
      });
      return handleJson<LabWorkspaceState>(res);
    }

    if (payload.mode === 'single_file') {
      if (!payload.file) {
        throw new Error('Selecciona el archivo de video de reemplazo.');
      }
      if (payload.file.size > 2 * 1024 * 1024) {
        const totalChunks = Math.ceil(payload.file.size / CHUNK_SIZE_BYTES);
        const uploadId = `relink-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
        let uploadedFileName = '';
        let originalFileName = payload.file.name;
        for (let i = 0; i < totalChunks; i++) {
          const start = i * CHUNK_SIZE_BYTES;
          const end = Math.min(payload.file.size, start + CHUNK_SIZE_BYTES);
          const chunk = payload.file.slice(start, end);
          const params = new URLSearchParams({
            uploadId,
            chunkIndex: String(i),
            totalChunks: String(totalChunks),
            fileName: payload.file.name,
          });
          const chunkRes = await fetch(`/api/media/upload-chunk?${params.toString()}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/octet-stream' },
            body: chunk,
          });
          const chunkData = await handleJson<{
            completed: boolean;
            uploadedFileName?: string;
            originalFileName?: string;
          }>(chunkRes);
          payload.onProgress?.(i + 1, totalChunks, payload.file.name);
          if (chunkData.completed && chunkData.uploadedFileName) {
            uploadedFileName = chunkData.uploadedFileName;
            originalFileName = chunkData.originalFileName || payload.file.name;
          }
        }
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            mode: 'single_file',
            uploadedFileName,
            originalFileName,
            durationSec: payload.durationSec,
            resolution: payload.resolution,
            fps: payload.fps,
            frameRateMode: payload.frameRateMode,
            segmentDurationSec: payload.segmentDurationSec,
          }),
        });
        return handleJson<LabWorkspaceState>(res);
      }

      const fd = new FormData();
      fd.append('mode', 'single_file');
      fd.append('file', payload.file);
      if (payload.durationSec) fd.append('durationSec', String(payload.durationSec));
      if (payload.resolution) fd.append('resolution', payload.resolution);
      if (payload.fps) fd.append('fps', String(payload.fps));
      if (payload.frameRateMode) fd.append('frameRateMode', payload.frameRateMode);
      if (payload.segmentDurationSec) fd.append('segmentDurationSec', String(payload.segmentDurationSec));
      const res = await fetch(endpoint, { method: 'POST', body: fd });
      return handleJson<LabWorkspaceState>(res);
    }

    if (payload.mode === 'hls_package') {
      if (!payload.manifestFile || !payload.tsFiles || payload.tsFiles.length === 0) {
        throw new Error('Selecciona el archivo .m3u8 y los segmentos .ts para re-vincular.');
      }
      const stagingId = `relinkhls-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const allFiles = [payload.manifestFile, ...payload.tsFiles];
      for (let idx = 0; idx < allFiles.length; idx++) {
        const f = allFiles[idx];
        const totalChunks = Math.max(1, Math.ceil(f.size / CHUNK_SIZE_BYTES));
        for (let c = 0; c < totalChunks; c++) {
          const slice =
            totalChunks === 1
              ? f
              : f.slice(c * CHUNK_SIZE_BYTES, Math.min(f.size, (c + 1) * CHUNK_SIZE_BYTES));
          const params = new URLSearchParams({
            stagingId,
            fileName: f.name,
            chunkIndex: String(c),
          });
          const res = await fetch(`/api/media/hls-upload-piece?${params.toString()}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/octet-stream' },
            body: slice,
          });
          await handleJson<{ ok: boolean }>(res);
        }
        payload.onProgress?.(idx + 1, allFiles.length, f.name);
      }
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'hls_package',
          stagingId,
          manifestFileName: payload.manifestFile.name,
          durationSec: payload.durationSec,
          resolution: payload.resolution,
          fps: payload.fps,
          frameRateMode: payload.frameRateMode,
          segmentDurationSec: payload.segmentDurationSec,
        }),
      });
      return handleJson<LabWorkspaceState>(res);
    }

    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'remote_url',
        externalUrl: payload.externalUrl,
        durationSec: payload.durationSec,
        resolution: payload.resolution,
        fps: payload.fps,
        frameRateMode: payload.frameRateMode,
        segmentDurationSec: payload.segmentDurationSec,
      }),
    });
    return handleJson<LabWorkspaceState>(res);
  },

  deleteMediaAsset(assetId: string): Promise<LabWorkspaceState> {
    return fetch(`/api/media/${encodeURIComponent(assetId)}`, {
      method: 'DELETE',
    }).then((r) => handleJson<LabWorkspaceState>(r));
  },

  archiveMediaAsset(assetId: string, note?: string): Promise<LabWorkspaceState> {
    return fetch(`/api/media/${encodeURIComponent(assetId)}/archive`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note: note ?? '' }),
    }).then((r) => handleJson<LabWorkspaceState>(r));
  },

  restoreMediaAsset(assetId: string): Promise<LabWorkspaceState> {
    return fetch(`/api/media/${encodeURIComponent(assetId)}/restore`, {
      method: 'POST',
    }).then((r) => handleJson<LabWorkspaceState>(r));
  },

  purgeMediaAsset(assetId: string): Promise<LabWorkspaceState> {
    return fetch(`/api/media/${encodeURIComponent(assetId)}?mode=purge`, {
      method: 'DELETE',
    }).then((r) => handleJson<LabWorkspaceState>(r));
  },

  forgetMediaAsset(assetId: string): Promise<LabWorkspaceState> {
    return fetch(`/api/media/${encodeURIComponent(assetId)}?mode=forget`, {
      method: 'DELETE',
    }).then((r) => handleJson<LabWorkspaceState>(r));
  },

  getAssetReferences(assetId: string): Promise<AssetReferences> {
    return fetch(`/api/media/${encodeURIComponent(assetId)}/references`).then((r) =>
      handleJson<AssetReferences>(r)
    );
  },

  ingestRemoteMedia(payload: {
    title: string;
    slug?: string;
    kind: string;
    category: string;
    tags: string;
    rating: string;
    externalUrl: string;
    durationSec?: number;
    resolution?: string;
    fps?: number;
    frameRateMode?: 'CFR' | 'VFR';
    segmentDurationSec?: number;
  }): Promise<LabWorkspaceState> {
    return fetch('/api/media/ingest-remote', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }).then((r) => handleJson<LabWorkspaceState>(r));
  },

  scanRemoteFolder(
    folderUrl: string,
    saveAsDefault = true
  ): Promise<{ folderUrl: string; items: RemoteScanItem[] }> {
    return fetch('/api/media/remote-scan', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ folderUrl, saveAsDefault }),
    }).then((r) => handleJson<{ folderUrl: string; items: RemoteScanItem[] }>(r));
  },

  saveCues(
    assetId: string,
    segments: VirtualSegment[],
    nodes: CueNode[],
    hiddenRanges: HiddenRange[] = [],
    boundaries?: number[]
  ): Promise<LabWorkspaceState> {
    return fetch(`/api/cues/${encodeURIComponent(assetId)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ segments, nodes, hiddenRanges, boundaries }),
    }).then((r) => handleJson<LabWorkspaceState>(r));
  },

  saveProgram(program: ProgramContainer): Promise<LabWorkspaceState> {
    return fetch('/api/programs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(program),
    }).then((r) => handleJson<LabWorkspaceState>(r));
  },

  deleteProgram(programId: string): Promise<LabWorkspaceState> {
    return fetch(`/api/programs/${encodeURIComponent(programId)}`, {
      method: 'DELETE',
    }).then((r) => handleJson<LabWorkspaceState>(r));
  },

  getSystemClock(): Promise<ServerClockInfo> {
    return fetch('/api/system/clock').then((r) => handleJson<ServerClockInfo>(r));
  },

  saveAvail(avail: AdAvailTemplate): Promise<LabWorkspaceState> {
    return fetch('/api/avails', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(avail),
    }).then((r) => handleJson<LabWorkspaceState>(r));
  },

  saveAdPod(pod: AdPod): Promise<LabWorkspaceState> {
    return fetch('/api/ad/pods', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(pod),
    }).then((r) => handleJson<LabWorkspaceState>(r));
  },

  saveAdConfig(payload: {
    campaigns?: AdCampaign[];
    creatives?: AdCreative[];
    triggers?: ScteTriggerRule[];
  }): Promise<LabWorkspaceState> {
    return fetch('/api/ad/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }).then((r) => handleJson<LabWorkspaceState>(r));
  },

  saveAdConnector(payload: {
    adConnector?: ExternalAdConnectorConfig;
    scteTriggers?: ScteTriggerRule[];
  }): Promise<LabWorkspaceState> {
    return fetch('/api/ad-connector/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }).then((r) => handleJson<LabWorkspaceState>(r));
  },

  testAdDecision(payload: {
    availId?: string;
    connector?: Partial<ExternalAdConnectorConfig>;
  }): Promise<ExternalAdDecisionResult> {
    return fetch('/api/ad-connector/test-decision', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }).then((r) => handleJson<ExternalAdDecisionResult>(r));
  },

  getMigrationAdBundle(): Promise<Record<string, unknown>> {
    return fetch('/api/migration/ad-bundle').then((r) => handleJson<Record<string, unknown>>(r));
  },

  serveAdTest(podId: string): Promise<LabWorkspaceState> {
    return fetch('/api/ad/serve-test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ podId }),
    }).then((r) => handleJson<LabWorkspaceState>(r));
  },

  saveGrid(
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
  ): Promise<LabWorkspaceState> {
    return fetch('/api/grid', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        slots,
        backupLabel,
        date: options?.date,
        gridSettings: options?.gridSettings,
      }),
    }).then((r) => handleJson<LabWorkspaceState>(r));
  },

  compileSchedule(): Promise<LabWorkspaceState> {
    return fetch('/api/compile', { method: 'POST' }).then((r) => handleJson<LabWorkspaceState>(r));
  },

  saveCalendar(calendar: CalendarStore): Promise<LabWorkspaceState> {
    return fetch('/api/calendar', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ calendar }),
    }).then((r) => handleJson<LabWorkspaceState>(r));
  },

  /** Importa al calendario las parrillas diarias ya guardadas en la plataforma. */
  importCalendarFromPlatform(params?: { daysBack?: number }): Promise<CalendarImportResult> {
    return fetch('/api/calendar/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ daysBack: params?.daysBack ?? 30 }),
    }).then((r) => handleJson<CalendarImportResult>(r));
  },

  /** Historial de emisión (as-run) por rango de fechas del canal. */
  getAsRunHistory(params?: {
    from?: string;
    to?: string;
    limit?: number;
  }): Promise<AsRunHistoryResult> {
    const qs = new URLSearchParams();
    if (params?.from) qs.set('from', params.from);
    if (params?.to) qs.set('to', params.to);
    if (params?.limit) qs.set('limit', String(params.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return fetch(`/api/asrun/history${suffix}`).then((r) => handleJson<AsRunHistoryResult>(r));
  },

  saveContingency(payload: { loop?: LoopConfig; slateInfo?: SlateInfo }): Promise<LabWorkspaceState> {
    return fetch('/api/contingency', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }).then((r) => handleJson<LabWorkspaceState>(r));
  },

  saveEngineSettings(payload: {
    metadataConfig?: MetadataConfig;
    epgConfig?: EpgConfig;
    vodMetaOverrides?: VodMetaOverridesMap;
  }): Promise<LabWorkspaceState> {
    return fetch('/api/engine/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }).then((r) => handleJson<LabWorkspaceState>(r));
  },

  renameProject(payload: {
    channelName: string;
    channelSlug?: string;
    internalBaseName?: string;
    syncEpg?: boolean;
    syncSlate?: boolean;
  }): Promise<LabWorkspaceState> {
    return fetch('/api/project/rename', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }).then((r) => handleJson<LabWorkspaceState>(r));
  },

  createCheckpoint(label: string): Promise<LabWorkspaceState> {
    return fetch('/api/backups/checkpoint', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label }),
    }).then((r) => handleJson<LabWorkspaceState>(r));
  },

  restoreBackup(backupId: string): Promise<LabWorkspaceState> {
    return fetch('/api/backups/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ backupId }),
    }).then((r) => handleJson<LabWorkspaceState>(r));
  },

  readRawFile(filePath: string): Promise<{ path: string; content: string }> {
    return fetch(`/api/raw-file?path=${encodeURIComponent(filePath)}`).then((r) =>
      handleJson<{ path: string; content: string }>(r)
    );
  },
};
