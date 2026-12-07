import type { HiddenRange, MediaKind, VodCueEntry } from '../types/playout';

export function roundSec(val: number): number {
  if (!Number.isFinite(val)) return 0;
  return Math.round(val * 1000) / 1000;
}

/** Redondea un instante a la rejilla de frames (1/fps) más cercana. */
export function roundToFrame(sec: number, fps = 30): number {
  if (!Number.isFinite(sec)) return 0;
  const safeFps = fps > 0 && Number.isFinite(fps) ? fps : 30;
  return Math.round(sec * safeFps) / safeFps;
}

export function formatDuration(totalSeconds: number): string {
  const sec = Math.max(0, Math.round(totalSeconds));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) {
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function formatTimecode(totalSeconds: number, fps = 30): string {
  const safe = Math.max(0, Number.isFinite(totalSeconds) ? totalSeconds : 0);
  const safeFps = fps > 0 && Number.isFinite(fps) ? fps : 30;
  const maxFrames = Math.max(1, Math.round(safeFps));
  const totalFrames = Math.round(safe * safeFps);
  const frames = totalFrames % maxFrames;
  const wholeSec = Math.floor(totalFrames / maxFrames);
  const h = Math.floor(wholeSec / 3600);
  const m = Math.floor((wholeSec % 3600) / 60);
  const s = wholeSec % 60;
  const ff = String(frames).padStart(2, '0');
  if (h > 0) {
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}:${ff}`;
  }
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}:${ff}`;
}

/** Formatea un instante o duración como HH:MM:SS:MMM (milisegundos), más legible para ubicarse. */
export function formatTimecodeMs(totalSeconds: number): string {
  const safe = Math.max(0, Number.isFinite(totalSeconds) ? totalSeconds : 0);
  const totalMs = Math.round(safe * 1000);
  const ms = totalMs % 1000;
  const wholeSec = Math.floor(totalMs / 1000);
  const h = Math.floor(wholeSec / 3600);
  const m = Math.floor((wholeSec % 3600) / 60);
  const s = wholeSec % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}:${String(ms).padStart(3, '0')}`;
}

export function formatSecCompact(sec: number): string {
  const r = roundSec(Math.max(0, sec));
  return Number.isInteger(r) ? `${r}s` : `${r.toFixed(2)}s`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function mediaKindLabel(kind: MediaKind): string {
  switch (kind) {
    case 'long_vod':
      return 'VOD Largo';
    case 'program':
      return 'Programa';
    case 'ad':
      return 'Comercial';
    case 'promo':
      return 'Promo';
    case 'bumper':
      return 'Bumper / ID';
    case 'slate':
      return 'Slate';
  }
}

export function mergeHiddenRanges(rawDur: number, hiddenRanges?: HiddenRange[]): Array<{ startSec: number; endSec: number }> {
  if (!hiddenRanges || hiddenRanges.length === 0 || rawDur <= 0) return [];
  const normalized = hiddenRanges
    .map((h) => ({
      startSec: roundSec(Math.max(0, Math.min(rawDur - 0.04, h.startSec))),
      endSec: roundSec(Math.max(0.04, Math.min(rawDur, h.endSec))),
    }))
    .filter((h) => h.endSec - h.startSec >= 0.04)
    .sort((a, b) => a.startSec - b.startSec);

  const merged: Array<{ startSec: number; endSec: number }> = [];
  for (const r of normalized) {
    const last = merged[merged.length - 1];
    if (!last || r.startSec > last.endSec) merged.push({ ...r });
    else last.endSec = Math.max(last.endSec, r.endSec);
  }
  return merged;
}

export function computeEditedClipStats(
  rawDurationSec: number,
  cueEntry?: VodCueEntry
): {
  rawSec: number;
  hiddenSec: number;
  breaksSec: number;
  effectivePlayableSec: number;
  totalProgramSpanSec: number;
  isEdited: boolean;
} {
  const rawSec = Math.max(1, roundSec(rawDurationSec));
  const merged = mergeHiddenRanges(rawSec, cueEntry?.hiddenRanges);
  const hiddenSec = roundSec(merged.reduce((sum, r) => sum + (r.endSec - r.startSec), 0));
  const effectivePlayableSec = Math.max(0.1, roundSec(rawSec - hiddenSec));

  const nodes = cueEntry?.nodes ?? [];
  const breaksSec = roundSec(
    nodes.reduce((sum, n) => {
      const insideHidden = merged.some((h) => n.atSec > h.startSec && n.atSec < h.endSec);
      return insideHidden ? sum : sum + Math.max(0, n.durationSec);
    }, 0)
  );

  const totalProgramSpanSec = roundSec(effectivePlayableSec + breaksSec);
  return {
    rawSec,
    hiddenSec,
    breaksSec,
    effectivePlayableSec,
    totalProgramSpanSec,
    isEdited: hiddenSec > 0 || breaksSec > 0,
  };
}
