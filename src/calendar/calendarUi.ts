import { calHexToRgba } from '../utils/calendarEngine';

export const CAL_INPUT_CLS =
  'w-full rounded-[3px] border border-slate-300 dark:border-[#2B374C] bg-white dark:bg-[#0B0F16] px-2 py-1 text-xs text-slate-900 dark:text-slate-100 outline-none focus:border-[#2F6FED] dark:focus:border-[#4C8DFF] disabled:opacity-50';

export const CAL_LABEL_CLS =
  'mb-1 block text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400';

export const CAL_PRIMARY_BTN =
  'inline-flex items-center gap-1 rounded-[3px] bg-[#2F6FED] px-2.5 py-1.5 text-[11px] font-semibold text-white hover:bg-blue-500 disabled:cursor-not-allowed disabled:opacity-50';

export const CAL_GHOST_BTN =
  'inline-flex items-center gap-1 rounded-[3px] border border-slate-300 dark:border-[#2B374C] bg-white dark:bg-[#161D29] px-2.5 py-1.5 text-[11px] font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-[#1E2736] disabled:cursor-not-allowed disabled:opacity-50';

export const CAL_DANGER_BTN =
  'inline-flex items-center gap-1 rounded-[3px] border border-red-300 dark:border-red-500/50 bg-red-50 dark:bg-red-950/50 px-2.5 py-1.5 text-[11px] font-semibold text-red-700 dark:text-red-300 hover:bg-red-100 dark:hover:bg-red-900/60 disabled:cursor-not-allowed disabled:opacity-50';

export const CAL_PANEL_CLS =
  'rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-white dark:bg-[#0F141C] text-slate-900 dark:text-slate-100';

export const CAL_PANEL_HEAD_CLS =
  'flex items-center justify-between gap-2 border-b border-slate-300 dark:border-[#232D3E] bg-[#DFE5EE] dark:bg-[#161D28] px-3 py-1.5 text-[11px] font-bold text-slate-900 dark:text-slate-100';

export function calAlpha(hex: string, alpha: number): string {
  return calHexToRgba(hex, alpha);
}

export function calNormText(v: unknown): string {
  return String(v ?? '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}
