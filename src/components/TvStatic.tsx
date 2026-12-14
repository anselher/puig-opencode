import React from 'react';

/**
 * Estática de TV antigua (ruido + líneas de barrido + parpadeo) dibujada con
 * CSS/SVG. No requiere GIF ni vídeo: es una sola capa ligera y en bucle.
 */
export const TvStatic: React.FC<{ className?: string }> = ({ className }) => (
  <div className={`tv-static ${className ?? ''}`} aria-hidden="true">
    <div className="tv-static__noise" />
    <div className="tv-static__bands" />
    <div className="tv-static__flicker" />
    <div className="tv-static__vignette" />
  </div>
);
