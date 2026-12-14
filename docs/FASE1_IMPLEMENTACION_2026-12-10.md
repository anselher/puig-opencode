# Fase 1 — Player oficial y admin con login (2026-12-10)

Estado: desplegado en `192.168.1.150:3300`, proceso `tsx server.ts`,
`NODE_ENV=production`. La grilla y la cola guardadas no se tocaron
(`lab/grid.json` 12:08, `lab/schedule.json` 12:15; la prueba se hizo después
de las 14:20).

## Qué quedó funcionando

| Pieza | Dónde | Comprobación |
|---|---|---|
| Player público | `GET /` → `dist/index.html` | captura con video, reloj y guía |
| Admin con login | `GET /admin` → `dist/admin.html` | formulario y error de clave |
| Feed oficial | `GET /api/hls/live-player.m3u8` | programa + slate + `CUE-OUT`/`CUE-IN`/`DATERANGE`, sin anuncios locales |
| Feed sin cues | `GET /api/hls/live-clean.m3u8` | 0 etiquetas SCTE-35 |
| Estado del player | `GET /api/onair` | público, sin escrituras ni manifiestos |
| Guía JSON | `GET /api/epg` | 5 bloques de hoy, `America/Caracas` |
| Login | `POST /api/auth/login` | cookie HMAC httpOnly, `SameSite=Lax`, 12 h |
| Sesión | `GET /api/auth/me` | `{authenticated:false}` sin cookie |
| Protección | middleware `/api` | `/api/workspace` sin cookie = 401, con cookie = 200 |

## Contador y pausa

`onAirStateAt` (`server/playoutStore.ts`) calcula la pausa desde el `CUE-OUT`
hasta el `CUE-IN`, no desde el ítem suelto. Prueba sobre la cola real:

- 1 minuto antes: `startsInSec=60`, modo `linear`.
- 10 s después del CUE-OUT: modo `break`, `remaining=289.9`, `duration=300`,
  `poolId=pod-80715`, `eventId=4300`.
- Mitad de la pausa: `elapsed=150.0`, `remaining=149.9`.
- Último segundo: sigue `break`.
- 1 s después del CUE-IN: `linear`, pausa inactiva.
- Barrido de 48 h: 40 minutos de pausa y 16 transiciones (8 pausas de 5 min).

El player dibuja el contador con `break.endsAtIso` y corrige el reloj del
cliente con `nowIso`; el video sigue debajo y no se re-sintoniza.

## Cambios de motor

- `emitScte35` en `buildLiveHlsManifest`: el filtrado de cues dejó de ser un
  `filter` de líneas en `server.ts`; ahora el motor decide qué emite.
- `live-player.m3u8` usa `replaceAdsWithSlate: true` + `emitScte35: true`.
- El bloque de slate emite `#EXT-X-CUE-IN` al llegar al fin del bloque. Antes
  solo se veía al cambiar de ítem y una ventana que entraba al final de la
  pausa no lo recibía.
- Slate en bucle cuando la pausa dura más que el slate: `elapsed % slateEnd`.
  Así una pausa de cualquier duración no necesita un slate nuevo.
- `poolId` se añade a `PlayoutQueueItem.scte35` al compilar; si la cola es
  anterior, `/api/onair` lo resuelve por `eventId`/`upid` contra `avails`.

## Pruebas ejecutadas

- `tsx` sobre `onAirStateAt`: los seis puntos de la pausa y el barrido de 48 h.
- `tsx` sobre `buildLiveHlsManifest`:
  - inicio de pausa: 1 `CUE-OUT`, 1 `DATERANGE`, 0 “External Ad”;
  - fin de pausa: 1 `CUE-IN`;
  - ventana completa: ambos cues y 76 segmentos de slate;
  - `live-clean`: 0 cues.
- `curl` de las rutas: `/`, `/admin`, `/admin/`, `/admin/parrilla`,
  `/admin.html`, `/api/onair`, `/api/epg`, feeds.
- Login: clave mala 401, clave buena 200, `/api/workspace` 200 con cookie,
  cookie `HttpOnly`, logout 200.
- `ffmpeg` durante la comprobación: 0 procesos.
- `vite build` correcto; `tsc` sin errores en los archivos de Fase 1 (quedan
  114 errores preexistentes en archivos sueltos de la raíz).

## Operación

- Contraseña del admin: se genera una si no existe `PUIG_ADMIN_PASSWORD` y se
  guarda en `lab/admin-password.txt` (modo 600). Para fijarla:
  `PUIG_ADMIN_PASSWORD=...` en `restart-puig.sh`.
- Secreto de cookie: `PUIG_ADMIN_SECRET` o `lab/admin-secret.txt` (600).
- Los proveedores que hoy usan `live-clean.m3u8` deben pasar a
  `live-player.m3u8` si necesitan los marcadores. `live-clean` queda como
  variante sin cues.
- `live.m3u8` sigue igual: camino legacy con anuncios locales para monitor y
  rollback.

## Pendiente (Fase 2)

- Servicio de publicidad externo y `POST /ad-decision` por pausa, con decisión
  congelada hasta el CUE-IN.
- Overlay de anuncios en el player (hoy solo contador).
- URL de decisión por pool/ventana; hoy el conector tiene una sola URL global.
- Targeting por URL del player: el playout no sabe qué player mira. Hay que
  elegir A (identidad en `/api/onair?player=`), B (pool por canal) o C (CORS).
- Retirar `avails[].items` del camino nuevo y dejar `live.m3u8` como legacy.

## Desviación consciente

No se quitó el tope de 900 s del render de slates. El bucle cubre pausas de
cualquier duración y un render de una hora bloquearía los dos núcleos. El tope
solo limita el clip pregrabado, no la duración de la pausa.
