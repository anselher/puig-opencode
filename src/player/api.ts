import type { EpgJson, OnAirState } from '../types/playout';

export interface PlayerRuntimeConfig {
  /** Base de la API. Vacío = mismo origen. */
  API: string;
  /** URL absoluta o relativa del feed que ve el player. */
  HLS: string;
}

function readRuntimeConfig(): PlayerRuntimeConfig {
  const raw =
    (window as unknown as { PUIG_CONFIG?: Partial<PlayerRuntimeConfig> }).PUIG_CONFIG ?? {};
  const apiBase = String(raw.API ?? '').replace(/\/+$/, '');
  const hls = String(raw.HLS ?? '').trim();
  return {
    API: apiBase,
    HLS: hls || `${apiBase}/api/hls/live-player.m3u8`,
  };
}

export const playerConfig = readRuntimeConfig();

function apiUrl(pathname: string): string {
  return `${playerConfig.API}${pathname}`;
}

async function getJson<T>(pathname: string, signal?: AbortSignal): Promise<T> {
  const res = await fetch(apiUrl(pathname), { cache: 'no-store', signal });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as T;
}

export function fetchOnAir(signal?: AbortSignal): Promise<OnAirState> {
  const player = encodeURIComponent(window.location.origin);
  return getJson<OnAirState>(`/api/onair?player=${player}`, signal);
}

export function fetchEpg(signal?: AbortSignal): Promise<EpgJson> {
  return getJson<EpgJson>('/api/epg', signal);
}
