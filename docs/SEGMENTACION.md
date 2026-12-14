# Segmentación y línea de tiempo nativa (2026-12-10)

## Respuesta corta

**4 s es correcto.** No hay que recortar los clips. El motor ya no usa una rejilla
global de 4 s para el player: emite los segmentos del origen tal cual, incluida
la cola corta (2/3 s) del último segmento, y el siguiente clip empieza en su
propio segmento con `#EXT-X-DISCONTINUITY`. El único relleno/recorte es el final
del contenedor de 5 min, con slate.

## Por qué antes se re-encodeaba

- El motor legacy usa `bucket = epoch / 4` y un bucle que asume 4 s exactos.
- Un clip de 30 s son 7×4 + 2 s y uno de 139 s son 34×4 + 3 s; la cola no encaja
  en la rejilla global y se re-encodeaba.
- Además, el pase directo estaba detrás de `PUIG_LIVE_PASSTHROUGH=1` (apagado) y
  `canGoDirect` exigía coincidencia exacta de segmento.
- La orden de no re-encodear no se cumplía: el ffmpeg capturado con `-ss 1.000`
  y `libx264` era la prueba.

## Implementación

- `buildNativePlayerManifest` construye una línea de tiempo por ítem:
  segmentos nativos, `EXTINF` real, `PROGRAM-DATE-TIME` por segmento/ítem y
  discontinuidad al cambiar de clip.
- El feed oficial `live-player.m3u8` usa esa ruta (`MODE="NATIVE"`). Si una
  ventana contiene un ítem sin HLS local, cae al motor legacy solo para esa
  ventana (no para todo el día).
- Los segmentos se sirven directo desde el HLS de la videoteca; no pasan por
  ffmpeg.
- El slate de pausa/contenedor también se sirve directo desde su HLS.
- Se corrigió el slug `mazinger_z_e01_t01_series` → carpeta real
  `mazinger_z_E01_t01_series` usando el resolutor de la URL.

## Prueba

- Ventana del mazinger (15:10): 12 segmentos nativos, sin fallback.
- Ventana de 30 s (15:31:50): nativa; el ítem anterior `ANSELHER-DEMOREEL`
  aporta un último segmento de 3.633 s.
- Ventana de 139 s (15:34:20): nativa, último segmento `3.000` s.
- Feed `live-player`: `MODE="NATIVE"`, 12 segmentos, segmento HTTP 200.
- Player: 11,1 s de retardo medido, media clock por PDT.
- CPU sin ffmpeg durante el slate nativo; el re-encode del programa desaparece
  en los clips HLS.
- El hueco de 1 frame entre segmentos del origen no corta la reproducción. El
  corte cada 4 s del loop era la URI del manifiesto, que cambiaba en cada
  petición (ver `INCIDENCIAS_ABIERTAS.md`).

## Regla para futuros clips

- Segmentar a 4 s (o al mismo tamaño que el motor).
- El último segmento puede ser más corto; no hay que forzar la duración total.
- Subir el HLS ya segmentado; el motor lo copia directo.
- Los creativos de publicidad son VOD y no pasan por esta rejilla; cualquier
  duración.

## Pendiente

- Validar una pausa completa con el feed nativo (slate + overlay + CUE-IN).
- Si algún asset no tiene HLS local, la ventana cae al motor legacy; conviene
  subirlo segmentado para mantener cero re-encode.
- El final del contenedor de 5 min puede quedar con slate parcial; es el único
  punto donde se permite ajuste.
