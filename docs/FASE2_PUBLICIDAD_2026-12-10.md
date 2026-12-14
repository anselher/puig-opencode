# Fase 2 — Servicio de publicidad externo (2026-12-10)

Estado: servicio separado en `192.168.1.150:3400`, PUIG conectado por
`http://127.0.0.1:3400/ad-decision`, player con overlay de spots. Solo se
importaron clips reales de la videoteca (`:9000`), ya segmentados; ningún asset
dummy ni transcodificación al aire.

## Servicio

- Código: `adserver/server.mjs` (Node sin dependencias) + `adserver/public/index.html`.
- Despliegue: `/home/hypertv/puig-adserver`; log `/home/hypertv/puig-adserver.log`.
- Panel: `http://192.168.1.150:3400/` · contraseña en
  `data/admin-password.txt` (modo 600).
- Contrato: `POST /ad-decision` con `{channelSlug, availId, scteEventId,
  durationSec, rating, category, scheduledAt, playerUrl?}`. Respuesta
  `{decisionId, spots[], usedFallback, remainingSec}`.
- Decisión: filtra por campaña activa, fechas, pacing, canal/player, duración y
  peso; rotación por peso (smooth weighted round-robin) persistida en
  `state.json`. No repite creativo en la misma pausa.
- Impresión: `POST /impression` incrementa `deliveredImpressions` y guarda el
  evento. PUIG lo reenvía desde `POST /api/ads/impression` para no exponer la
  API key ni abrir CORS.
- Panel: campañas, creativos, pools, simulador, decisiones e importación de
  bundle.

## Importación

`POST /api/import` acepta el bundle de PUIG (`avails`, `sources`, `campaigns`,
`creatives`). Crea:

- campaña `camp-local` si no hay ninguna;
- un creativo por ítem de avail con URL `http(s)` real;
- un pool por avail con su `durationSec`, `scteEventId` y lista de creativos.

Se descartan ítems `autoFiller`, duraciones menores de 1 s y medios que no sean
`http(s)`. Resultado actual: 2 pools (`pod-80715` 300 s, `pod-45503` 180 s),
14 creativos, 1 campaña. Simulación de 300 s: 8 spots, 299.77 s, 0.23 s de
slate.

## Integración con PUIG

- `hlsEngine` pide la decisión ~2-3 min antes (ventana de 90 s sobre el reloj
  adelantado del precalentado), la cachea y la congela hasta 5 s después del
  CUE-IN. La clave es `slot:evento:inicio de pausa`, no solo el evento.
- `/api/onair` incluye `ads` solo mientras la pausa está activa y la decisión
  corresponde a esa pausa. Si no hay decisión o el módulo falla, `ads: []` y el
  player mantiene el slate con contador.
- `decisionUrl` por ventana (`AdAvailTemplate`) con caída al endpoint global.
- El endpoint de decisión admite loopback/LAN (es configuración del operador),
  no pasa por el bloqueo SSRF de medios.
- Proxy `GET /api/ads/media?src=...`: trae el HLS de `:9000`, reescribe las URI
  de segmentos al mismo origen y las sirve. Sin esto el navegador falla por CORS.
  Hosts permitidos por `PUIG_AD_MEDIA_HOSTS` (por defecto `192.168.1.150:9000`).
- Admin: el conector quedó en `mode=external_api`, `enabled=true`,
  `endpointUrl=http://127.0.0.1:3400/ad-decision`, timeout 1200 ms.

## Player

`src/player/AdOverlay.tsx` reproduce los spots sobre el vivo:

- calcula el spot y el segundo según `break.elapsedSec` corregido con `nowIso`,
  así un player que entra tarde arranca donde toca;
- soporta HLS (por el proxy) y MP4, con `inSec` para clips recortados;
- silencia el vivo mientras hay anuncio y lo restaura al terminar;
- envía `start` y `complete` a `/api/ads/impression`;
- si el audio automático se bloquea, muestra “Activar sonido”;
- al acabar la lista o si no hay spots, vuelve al contador de pausa.

## Pruebas realizadas

- `/health` 200; panel con login; contrato de decisión 8 spots / 300 s / 146 ms.
- Simulación de pool 300 s: 8 spots reales, 299.77 s.
- Proxy: playlist reescrita a `/api/ads/media?src=...`; segmento `video/mp2t`
  242144 bytes, HTTP 200.
- PUIG: test de decisión OK, sin fallback; `/api/onair` en lineal con próxima
  pausa y `poolId=pod-80715`.
- `vite build` correcto; `tsc` sin errores nuevos en los archivos tocados.

## Prueba en vivo (15:00)

- Prefetch a las 14:56:45: 8 spots, 299.77 s, pool `pod-80715`, sin fallback.
- Pausa real 15:00:13–15:05:13. El player se abrió a las 15:00:42 (entró
  tarde) y arrancó en el spot 2/8, con el contador de pausa en 273 s.
- Overlay visible con badge `ANUNCIO`, título del spot, progreso 2/8 y botón de
  sonido. El vivo siguió debajo, silenciado.
- 7 impresiones `start` registradas en el módulo; 2 `complete`. La rotación
  avanzó (cursores con `serves`).
- Al terminar la lista, el player volvió al programa (`Tardes Felices`) sin
  re-sintonizar. `/api/onair` pasó a `mode=linear` y `ads=[]`.
- El feed `live-player.m3u8` mantuvo sus marcadores; el player no depende de
  ellos para el contador.

## Corrección del TTL de la decisión

La primera versión calculaba el fin de caché como `ahora + duración`, lo que
caducaba a mitad de pausa y volvía a decidir (se vio una decisión a las 15:01:51
dentro de la pausa). Ahora se ancla a la hora absoluta del CUE-IN y al epoch de
la ventana de precalentado:

`breakEndMs = nowMs + (breakEndSecOfDay - nowSecOfDay) * 1000`

`nowMs` es el epoch de esa ventana (con el override de +120 s del precalentado),
no `Date.now()`. Así la caché vive desde el prefetch hasta 5 s después del
CUE-IN, incluso si se pide 3 minutos antes.

## Panel

- URL recomendada: `http://192.168.1.150:3300/admodule/` (proxy de PUIG).
- Directo: `http://192.168.1.150:3400/`; el puerto ya está abierto en el firewall.
- Contraseña: en `data/admin-password.txt` (modo 600).
- El proxy reenvía cookies y cuerpo JSON; el login del módulo es independiente
  del login de PUIG.

## Targeting por URL

- El player manda `?player=<origen>` en `/api/onair`.
- El playout pide una decisión por pausa y player (`ensurePlayerAdDecision`),
  cacheada aparte; la decisión de canal queda como respaldo.
- Probado en el módulo: creativo con `targetPlayerUrls` devuelve 1 spot con el
  player correcto y 0 sin él.

## Pendiente

- Migrar el editor de tanda/timeline al módulo y retirar `avails[].items` del
  camino nuevo. `live.m3u8` sigue usando la lista legacy.
- Panel del módulo: falta subida de archivos; hoy los creativos se cargan por
  URL (la videoteca real ya está segmentada).
- Rotación/pacing por día y topes por hora, si se necesitan.
- Validar en una pausa real el reloj del video, el slate neutro y el corte
  posterior a la pausa.
