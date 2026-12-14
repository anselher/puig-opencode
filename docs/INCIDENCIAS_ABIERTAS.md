# Incidencias abiertas — PUIG

## 2026-12-10 — Relleno automático usaba el bumper en vez del negro (resuelto)

**Síntoma:** el programa de himnos (10 min) tenía 498 s de contenido y 102 s
de relleno. El relleno automático tomaba `asset-a524db14` (bumper) porque
`metadataConfig.autoFillerAssetId` apuntaba ahí. El precalentado del slate de la
tanda (`slate-5m-ya-regresamos`) se confundía con la generación del relleno.

**Arreglo:** `autoFillerAssetId` = `asset-bf80f22e` (`slate-negro`), un HLS
pre-renderizado de 300 s en segmentos de 4 s. Al guardar, el servidor recalculó
todos los programas y la cola: el relleno de 102 s de `prog-49123` quedó con
`slug: slate-negro` y `asset-bf80f22e`. El feed nativo ya usaba el slate del
player para `slate_filler`; ahora el programa y la ruta legacy también coinciden.

**Límite:** el negro se usa por segmentos completos y se corta el contenedor
(el único ajuste permitido). Un resto menor a 4 s no se parte, para no
re-encodear.

**Nota:** el ffmpeg que se veía era el precalentado del slate de la tanda
(18:55), no el relleno del programa. Terminó con `ffmpeg 0` y el servidor al
79 % idle.

## 2026-12-10 — El loop bloqueaba la parrilla guardada (resuelto)

**Síntoma:** con una parrilla guardada y un programa en curso, el canal seguía
en `contingency_loop`. El botón de emergencia había dejado `loop.json` activo
con `reason: ""`, y el código solo soltaba el loop si el motivo era
`Sin parrilla programada — loop automático`.

**Arreglo:**
- Guardar una parrilla no vacía ahora corta cualquier loop activo, sea
  automático o manual. Es la acción explícita de emitir la parrilla.
- El loop manual sigue sirviendo como override: si se activa después de guardar
  la parrilla, se mantiene hasta pulsar “Volver a Parrilla Lineal” o guardar
  otra parrilla.
- El player recrea hls.js al pasar de loop a lineal (`feedKey`), porque la
  `MEDIA-SEQUENCE` y la línea de tiempo cambian de golpe.

**Verificación (2026-12-10):**
- `POST /api/contingency` con el loop apagado: `/api/onair` pasó a `linear` y
  `loop.json` conservó sus 2 ítems.
- El feed oficial siguió en `MODE="NATIVE"`, 12 segmentos, URIs estables.
- A las 18:45 entró `Tardes Felices | El Festival de los Robots` con
  `#EXT-X-DISCONTINUITY`; el player cruzó la frontera sin reiniciarse (12 s
  continuos, 0 errores de hls.js).
- El bloque 18:35–18:45 era el sign-on (himnos + slate); el negro era el
  relleno programado, no un fallo del loop.

## 2026-12-10 — Loop nativo cortado/reiniciado cada ~4 s (resuelto)

**Síntoma:** con el loop de contingencia el player se detenía y reiniciaba cada
4 s; en el navegador se veía `emptied` → `waiting` → `seek` al borde vivo y unos
3 s de negro antes de volver.

**Causa:** `buildSegmentKey` incluía `ptsOffset`, que en la ventana nativa era
la hora de la petición del manifiesto. Cada refresco de `live-player.m3u8`
generaba URIs nuevas para los mismos fragmentos y hls.js 1.7.4 abortaba con
`levelParsingError: media sequence mismatch`; el player destruía y recreaba el
pipeline cada 4 s.

**No era el hueco de frames del origen.** El hueco existe (en VisionQuest E02
`seg000` acaba en PTS 5.400 y `seg001` empieza en 5.466, ~1 frame), pero hls.js
lo absorbe sin cortes. La copia que sirve PUIG es byte a byte la de la
videoteca (`md5` idéntico); el proyecto no re-segmentó ni corrompió el clip.
El activo es `storageOrigin: remote_hls` y apunta a `:9000`.

**Arreglo:**
- `buildSegmentKey` ignora `ptsOffset` cuando `serveDirect`: la clave depende
  solo del contenido servido.
- `PROGRAM-DATE-TIME` se calcula con el inicio del fragmento, no con `nowMs`.
- Si la ventana empieza en una frontera de ítem, retrocede un segmento para que
  `#EXT-X-DISCONTINUITY` no caiga en el índice 0 y el `cc` de hls.js no cambie
  entre refrescos.

**Verificación:** tres manifiestos consecutivos con solapamiento, 0
discrepancias de URI; player 25 s continuos, 0 `waiting`/`emptied`, 0 errores
de hls.js; `MODE="NATIVE"`, `FFmpeg 0`, servidor al 92 % idle.

## 2026-12-10 — Corte/pausa segundos después de volver de la tanda

**Síntoma reportado:** tras la pausa de 15:00:13–15:05:13, el player volvió al
programa y unos segundos después hubo un corte o pausa de pocos segundos; luego
continuó con normalidad.

**No corregido todavía.** Se priorizó terminar la Fase 3 (slate del player) y
dejar el registro para no perderlo.

**Mitigación aplicada (2026-12-10):** se añadió el precalentado de los primeros
~2 min del programa que entra después de la pausa y se apagó el precalentado de
los spots legacy, que competía por CPU. Falta confirmarlo en una pausa real.

**Contexto de la prueba:**
- Pausa real: 15:00:13–15:05:13. Ocho anuncios, 299,77 s.
- El player entró tarde (15:00:42) y reprodujo desde el spot 2/8.
- Reloj del video medido: 13,7 s de retardo respecto al reloj del servidor.
- En el log del motor se vieron segmentos lentos de 4–7 s (`[slow]`) alrededor
  de la emisión.

**Hipótesis a revisar, en orden:**
1. Transición slate → programa en `live-player.m3u8`: segmento parcial, cola de
   menos de 0,5 s o discontinuidad mal tolerada por hls.js.
2. Precalentado del programa siguiente: el bloque posterior a la pausa no está
   cubierto por el precalentado masivo (que solo prepara la tanda). El primer
   segmento del programa se fabrica al aire y en el Celeron tarda varios
   segundos.
3. Buffer del vivo durante la pausa: el `<video>` del programa sigue debajo,
   silenciado; si el buffer se drena o hls.js cambia de nivel al desmontar el
   overlay, puede haber un tirón.
4. Competencia de ffmpeg: la pausa ya no debería encodear (slate precalentado),
   pero el programa siguiente y los anuncios por el proxy pueden coincidir.
5. Caché de segmentos: verificar que no se purga el borde vivo al cambiar de
   tanda (`MAX_CACHED_SEGMENTS` y `clearHlsCache`).

**Cómo reproducir:** dejar el player abierto antes de una pausa, comprobar el
regreso y anotar la hora exacta del corte. Revisar en ese instante
`/home/hypertv/puig-server.log` (`[slow]`, `[warm]`, `[404]`) y el estado de
`hls.currentLevel`/buffer del player.

**Relacionado:** el desfase de tiempo del overlay ya se corrigió con el reloj
`PROGRAM-DATE-TIME`; este corte es distinto y ocurre después de la pausa.
