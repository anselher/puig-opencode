import React, { useEffect, useState } from 'react';
import type { MediaAsset, MediaKind, ThumbnailTheme } from '../types/playout';

interface BroadcastThumbnailProps {
  asset?: Partial<MediaAsset>;
  title?: string;
  kind?: MediaKind;
  theme?: ThumbnailTheme;
  className?: string;
  compact?: boolean;
  badgeText?: string;
}

function resolveTheme(asset?: Partial<MediaAsset>, kind?: MediaKind, theme?: ThumbnailTheme): ThumbnailTheme {
  if (theme) return theme;
  if (asset?.thumbnailTheme) return asset.thumbnailTheme;
  const slug = (asset?.slug ?? '').toLowerCase();
  const k = kind ?? asset?.kind;
  if (slug.includes('patagonia')) return 'nature_4k';
  if (slug.includes('sesion') || slug.includes('musica')) return 'music_live';
  if (slug.includes('cine') || slug.includes('cultura')) return 'studio_talk';
  if (slug.includes('cafe')) return 'ad_cafe';
  if (slug.includes('bici') || slug.includes('movilidad')) return 'ad_ebike';
  if (slug.includes('audio')) return 'ad_audio';
  if (k === 'bumper') return 'station_id';
  if (k === 'promo') return 'promo_cam';
  if (k === 'slate') return 'slate';
  if (k === 'ad') return 'ad_cafe';
  return 'studio_talk';
}

function resolvePosterUrl(asset?: Partial<MediaAsset>): string | null {
  const playlist = asset?.hlsPlaylistUrl || (asset?.mediaUrl?.startsWith('/api/vod-hls/') ? asset.mediaUrl : undefined);
  let folder = '';
  if (playlist && playlist.startsWith('/api/vod-hls/')) {
    folder = playlist.slice('/api/vod-hls/'.length).split('?')[0].split('/').filter(Boolean)[0] || '';
  }
  if (!folder && asset?.slug) folder = encodeURIComponent(asset.slug);
  if (!folder) return null;
  const version = asset?.updatedAt ? `?v=${encodeURIComponent(asset.updatedAt)}` : '';
  return `/api/vod-hls/${folder}/poster.jpg${version}`;
}

export const BroadcastThumbnail: React.FC<BroadcastThumbnailProps> = ({
  asset,
  title,
  kind,
  theme,
  className = '',
  compact = false,
  badgeText,
}) => {
  const resolved = resolveTheme(asset, kind, theme);
  const label = badgeText ?? (resolved === 'station_id' ? 'ID' : resolved === 'slate' ? 'SLATE' : '');
  const posterUrl = resolvePosterUrl(asset);
  const [posterState, setPosterState] = useState<'loading' | 'loaded' | 'error'>(posterUrl ? 'loading' : 'error');

  useEffect(() => {
    setPosterState(posterUrl ? 'loading' : 'error');
  }, [posterUrl]);

  const showPoster = posterState === 'loaded';

  const palette: Record<ThumbnailTheme, { bg1: string; bg2: string; accent: string; sub: string }> = {
    studio_talk: { bg1: '#1E2A44', bg2: '#3B2840', accent: '#3B82F6', sub: '#F59E0B' },
    news_desk: { bg1: '#16284C', bg2: '#0F1B33', accent: '#38BDF8', sub: '#EF4444' },
    nature_4k: { bg1: '#15323E', bg2: '#234C5A', accent: '#34D399', sub: '#BAE6FD' },
    music_live: { bg1: '#281B3E', bg2: '#131628', accent: '#A855F7', sub: '#F472B6' },
    station_id: { bg1: '#1F3A52', bg2: '#2C5364', accent: '#E2E8F0', sub: '#38BDF8' },
    ad_cafe: { bg1: '#3D2618', bg2: '#1F140E', accent: '#F59E0B', sub: '#FDE68A' },
    ad_ebike: { bg1: '#1B334B', bg2: '#0F1E2E', accent: '#60A5FA', sub: '#93C5FD' },
    ad_audio: { bg1: '#1F2430', bg2: '#0F1219', accent: '#10B981', sub: '#6EE7B7' },
    promo_cam: { bg1: '#1D293B', bg2: '#2B3A55', accent: '#F59E0B', sub: '#94A3B8' },
    slate: { bg1: '#2A2316', bg2: '#1B170F', accent: '#D97706', sub: '#FBBF24' },
  };

  const c = palette[resolved];

  return (
    <div
      className={`relative overflow-hidden select-none ${className}`}
      style={{
        background: `linear-gradient(135deg, ${c.bg1} 0%, ${c.bg2} 100%)`,
      }}
    >
      <svg
        viewBox="0 0 160 90"
        preserveAspectRatio="xMidYMid slice"
        className="h-full w-full block"
        aria-hidden="true"
      >
        {resolved === 'studio_talk' && (
          <>
            <rect x="0" y="62" width="160" height="28" fill="#0F172A" opacity="0.55" />
            <rect x="48" y="14" width="64" height="36" rx="3" fill={c.accent} opacity="0.28" stroke={c.accent} strokeWidth="1" />
            <circle cx="32" cy="48" r="7" fill="#E2E8F0" opacity="0.7" />
            <rect x="24" y="56" width="16" height="18" rx="3" fill="#94A3B8" opacity="0.6" />
            <circle cx="126" cy="48" r="7" fill="#E2E8F0" opacity="0.7" />
            <rect x="118" y="56" width="16" height="18" rx="3" fill="#CBD5E1" opacity="0.6" />
            <rect x="64" y="58" width="32" height="5" rx="2" fill={c.sub} opacity="0.8" />
          </>
        )}

        {resolved === 'nature_4k' && (
          <>
            <path d="M0 70 L36 32 L72 58 L112 24 L160 66 L160 90 L0 90 Z" fill={c.sub} opacity="0.25" />
            <path d="M0 74 L55 44 L95 68 L138 38 L160 55 L160 90 L0 90 Z" fill={c.accent} opacity="0.35" />
            <circle cx="128" cy="20" r="8" fill="#FEF3C7" opacity="0.6" />
          </>
        )}

        {resolved === 'music_live' && (
          <>
            <circle cx="80" cy="42" r="24" fill={c.accent} opacity="0.25" />
            <rect x="44" y="62" width="72" height="4" rx="2" fill={c.sub} opacity="0.7" />
            <rect x="58" y="34" width="6" height="26" rx="2" fill="#E2E8F0" opacity="0.7" />
            <rect x="77" y="24" width="6" height="36" rx="2" fill={c.sub} opacity="0.85" />
            <rect x="96" y="38" width="6" height="22" rx="2" fill="#E2E8F0" opacity="0.7" />
          </>
        )}

        {(resolved === 'ad_cafe' || resolved === 'ad_ebike' || resolved === 'ad_audio' || resolved === 'promo_cam') && (
          <>
            <circle cx="35" cy="26" r="22" fill={c.accent} opacity="0.18" />
            <rect x="24" y="48" width="112" height="18" rx="2" fill="#000000" opacity="0.35" />
            <rect x="30" y="54" width="58" height="4" rx="1" fill={c.sub} opacity="0.85" />
            <rect x="30" y="61" width="36" height="3" rx="1" fill="#E2E8F0" opacity="0.6" />
          </>
        )}

        {(resolved === 'station_id' || resolved === 'slate' || resolved === 'news_desk') && (
          <>
            <line x1="0" y1="72" x2="160" y2="72" stroke={c.accent} strokeWidth="2" opacity="0.5" />
            <rect x="28" y="24" width="104" height="38" rx="3" fill="#000000" opacity="0.3" stroke={c.accent} strokeOpacity="0.4" />
            <rect x="38" y="38" width="84" height="4" rx="1" fill={c.sub} opacity="0.75" />
          </>
        )}
      </svg>

      {posterUrl && posterState !== 'error' && (
        <img
          src={posterUrl}
          alt=""
          loading="lazy"
          decoding="async"
          draggable={false}
          onLoad={() => setPosterState('loaded')}
          onError={() => setPosterState('error')}
          className={`pointer-events-none absolute inset-0 h-full w-full object-cover transition-opacity duration-150 ${
            showPoster ? 'opacity-100' : 'opacity-0'
          }`}
        />
      )}

      {!compact && title && (
        <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/80 via-black/35 to-transparent px-2 py-1">
          <div className="truncate text-[10px] font-medium text-white/90">{title}</div>
        </div>
      )}

      {label && !showPoster && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
          <span className="font-display text-sm font-bold tracking-wider text-white/90 drop-shadow">
            {label}
          </span>
        </div>
      )}
    </div>
  );
};
