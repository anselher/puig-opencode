import React from 'react';
import { Tv, X } from 'lucide-react';
import type { LabWorkspaceState, ProgramContainer } from '../types/playout';
import { formatDuration } from '../utils/formatters';
import {
  ProgramMonitorPlayer,
  ProgramPlaylistList,
  useProgramMonitor,
} from './ProgramMonitorPlayer';

export interface ProgramMonitorModalProps {
  open: boolean;
  onClose: () => void;
  program: ProgramContainer | null;
  state: LabWorkspaceState;
  /** Same trim the compiler applies to a grid slot. Omit to monitor the full program. */
  remainingSlotSec?: number;
  sourceLabel?: string;
}

export const ProgramMonitorModal: React.FC<ProgramMonitorModalProps> = ({
  open,
  onClose,
  program,
  state,
  remainingSlotSec,
  sourceLabel,
}) => {
  const engine = useProgramMonitor({
    program,
    state,
    remainingSlotSec,
    active: open,
  });
  const { playlist, totalSec, blockIndex, playing, expanded, seekTo } = engine;

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/70 p-2 backdrop-blur-sm sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Monitor de programa"
    >
      <div className="flex h-full max-h-[95vh] w-full max-w-6xl flex-col overflow-hidden rounded-[3px] border border-slate-300 bg-[#F4F7FB] text-slate-900 shadow-2xl dark:border-[#2C384D] dark:bg-[#0F141C] dark:text-slate-100">
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-slate-300 bg-[#DFE5EE] px-3 py-2 dark:border-[#232D3E] dark:bg-[#161D28]">
          <div className="flex min-w-0 items-center gap-2">
            <Tv className="h-4 w-4 shrink-0 text-[#2F6FED] dark:text-blue-400" />
            <div className="min-w-0">
              <div className="truncate text-xs font-bold uppercase tracking-wider text-slate-900 dark:text-slate-100">
                Monitor de Programa · {program?.title ?? 'Sin programa'}
              </div>
              <div className="truncate text-[11px] text-slate-600 dark:text-slate-400">
                {sourceLabel ? `${sourceLabel} · ` : ''}
                {playlist.length} bloques · {formatDuration(totalSec)} · solo lectura
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded p-1 text-slate-600 hover:bg-slate-300/60 hover:text-slate-900 dark:text-slate-300 dark:hover:bg-[#232D3E] dark:hover:text-white"
            title="Cerrar monitor"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="grid min-h-0 flex-1 grid-cols-1 gap-2 overflow-y-auto p-2 lg:grid-cols-12 lg:overflow-hidden">
          <div className="flex min-h-0 flex-col gap-2 lg:col-span-8">
            <ProgramMonitorPlayer engine={engine} />
          </div>

          <div className="flex min-h-0 flex-col overflow-hidden rounded-[3px] border border-slate-300 bg-[#F4F7FB] text-slate-900 dark:border-[#232D3E] dark:bg-[#0F141C] dark:text-slate-100 lg:col-span-4">
            <div className="shrink-0 border-b border-slate-300 bg-[#DFE5EE] px-3 py-1.5 text-[11px] font-bold uppercase tracking-wider text-slate-900 dark:border-[#232D3E] dark:bg-[#161D28] dark:text-slate-100">
              Playlist del programa
            </div>
            <ProgramPlaylistList
              playlist={playlist}
              currentIndex={blockIndex}
              onSeek={seekTo}
            />
          </div>
        </div>

        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-slate-300 bg-[#E8EDF4] px-3 py-1.5 text-[11px] dark:border-[#232D3E] dark:bg-[#121822]">
          <span className="text-slate-600 dark:text-slate-400">
            Total expandido: <strong>{formatDuration(totalSec)}</strong>
            {expanded ? ` · objetivo ${formatDuration(expanded.targetSec)}` : ''}
            {playing ? ' · reproduciendo' : ''}
          </span>
          <button
            type="button"
            onClick={onClose}
            className="rounded bg-[#2F6FED] px-3 py-1 text-[11px] font-semibold text-white hover:bg-blue-500"
          >
            Cerrar
          </button>
        </div>
      </div>
    </div>
  );
};
