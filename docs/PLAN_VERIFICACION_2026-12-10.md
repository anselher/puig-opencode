# Verificación del plan contra el código — 2026-12-10

Alcance: comprobar, leyendo el repositorio, cada afirmación del plan por fases
(contrato, player/admin/slate, servicio de publicidad, slate a voluntad, limpieza)
antes de implementar. No se modificó ningún archivo de producción ni se llamó a
ningún endpoint de guardado.

Veredicto: el plan es ejecutable, pero **tres afirmaciones no se sostienen** y hay
**una contradicción interna** que impide implementarlo tal como está escrito. Las
correcciones están abajo; la Fase 1 revisada queda al final.

---

## 1. Afirmaciones del plan que el código confirma

| Afirmación | Evidencia |
|---|---|
| `live-clean.m3u8` elimina `CUE-OUT`, `CUE-IN` y `DATERANGE` | `server.ts:940-945` filtra las líneas después de construir el manifiesto |
| El conector externo usa solo `spots[0]` | `hlsEngine.ts:2201-2210` |
| El override externo solo aplica a ítems `ad_creative` con `scte35.eventId` | `hlsEngine.ts:2204-2206` |
| La petición al módulo se hace server-side (sin CORS) | `hlsEngine.ts:1698-1712` con `fetch` del servidor |
| El contrato `POST /ad-decision` ya está definido | `public/assets/aistudio/MODULO_PUBLICIDAD_SPEC_c237c7e0.md:28-69` |
| Existe una prueba síncrona del conector | `POST /api/ad-connector/test-decision`, `server.ts:786-797` |
| El guardado del marcador es solo por botón explícito | `CatalogSection.tsx:2076-2100`; no hay llamada automática a `onSaveCues` |
| El EPG XML ya se publica | `server.ts:1172-1177`, `playoutStore.ts:5177-5217` |
| No hay ningún login ni sesión | no existe middleware de auth en `server.ts`; todas las rutas son públicas |
| El marcador solo se guarda con botón | confirmado, el autoguardado ya no existe |

## 2. Afirmaciones que no se sostienen (corregir el plan)

### 2.1 La pausa ya tiene `durationSec`; lo que falta es el pool, no la duración

`CueNode` ya lleva `podId` y `durationSec` (`src/types/playout.ts:140-150`) y
`ProgramSlotItem` también (`:169-187`). La colocación de la pausa en el programa
no necesita rediseño.

Lo que sí está acoplado es el contenido: `compileLinearSchedule` expande el pod
en un ítem por spot (`server/playoutStore.ts:577-635`) y los pods se derivan de
`avails[].items` con activos y duraciones fijas (`:1981-1994`, tipos `:291-304`).

Corrección al plan: no se cambia el modelo de colocación. Se cambia **qué se
expande**: la ventana pasa a ser un solo bloque de tipo pausa con
`durationSec` + `poolId`, y la lista de spots sale del motor. La duración ya
existe; el pool es el campo nuevo.

### 2.2 `live-clean` no es "el feed de proveedores" por definición

El comentario de `server.ts:923-925` dice que `live-clean` es para proveedores
externos que no deben recibir marcadores. El requisito dice lo contrario: el feed
de proveedores **debe poder** llevar los marcadores. El motor incluso emite los
cues dentro del bloque de slate a propósito (`hlsEngine.ts:2270-2287`) y luego
`server.ts:940-945` los borra. El código se contradice a sí mismo.

Corrección: el feed de proveedores/player es `live-player.m3u8` (slate + cues).
`live-clean.m3u8` se conserva solo como "sin marcadores" para quien lo necesite,
y se documenta cuál consume cada integración. Además, el filtrado por texto debe
sustituirse por un parámetro del motor (`emitScte35`), no por un `filter` de
líneas: hoy el motor cree que emite cues y el servidor los quita después.

### 2.3 El slate no admite duraciones a voluntad

`renderPlantaSlate` rechaza menos de 4 s y más de 900 s
(`server/plantaSlates.ts:123-125`). En emisión, el motor alinea el slate para
terminar en el CUE-IN y lo **recorta contra el último segmento**
(`server/hlsEngine.ts:2311-2337`): si la pausa dura más que el slate, no lo
repite ni lo genera; se queda en el final. La afirmación "sin repetición, termina
en 300.000 s" solo es cierta porque la pausa actual mide exactamente 300 s.

Corrección: para duraciones arbitrarias hay dos caminos y hay que elegir uno:
1. slate neutro en bucle (`srcStartSec % slateEnd`) con el contador dibujado en el
   player — el vídeo se repite, el contador no; o
2. renderizar un slate por duración (caro en CPU, inviable por pausa en este equipo).

El plan ya elige el camino 1 como modo por defecto; hay que quitar el recorte y el
límite de 900 s del render, y añadir un slate neutro sin cuenta atrás horneada.
El slate con contador grabado queda solo para el modo `render` y para `live-clean`.

## 3. Contradicción interna del plan (resolver antes de codificar)

El plan dice a la vez:
- "La pausa pasa a ser una ventana de N minutos con `durationSec` + `poolId`, **no
  una lista de spots en el motor**."
- "`live.m3u8` queda legacy **con anuncios locales** para monitor/rollback."

Si la lista de spots sale del motor, `live.m3u8` no puede montar anuncios locales:
no tiene con qué. Las dos cosas no pueden ser ciertas.

Salida compatible con el rollback: conservar `avails[].items` como **lista legacy**
en `pods.json`, y que el nuevo camino ignore `items` y use `durationSec` + `poolId`.
`live.m3u8` sigue expandiendo `items` (legacy); `live-player.m3u8` emite un bloque
de pausa. El flag `PUIG_BREAK_MODE=slate|ads` decide qué camino se sirve, sin tocar
la parrilla. Así se retira el stitching del camino nuevo sin perder el rollback.

## 4. Huecos verificados que el plan no cubre

### 4.1 `scte35Active` es falso casi toda la pausa (🟡 Major)

`computeLiveNowState` marca `scte35Active` solo si el ítem actual tiene
`signal === 'CUE-OUT'` (`playoutStore.ts:1673`). En la pausa, solo el primer ítem
lleva ese CUE-OUT; el resto de spots no. Un player que use ese campo para enseñar
el contador lo apaga a los pocos segundos.

Hace falta un cálculo que abarque `CUE-OUT..CUE-IN`, no el ítem suelto.

### 4.2 `currentItem` cae a `queue[0]` fuera de la cola del día (🟡 Major)

`playoutStore.ts:1666-1669`: si la hora actual no cae en ningún ítem de la cola
compilada, devuelve el primer ítem del día. Pasada la medianoche, o si la parrilla
del día termina antes de las 24:00, el player mostraría el primer programa del día
como "al aire". El endpoint del player necesita resolver el día y el loop, no caer
al primer ítem.

### 4.3 `/api/onair` no existe y `/api/workspace` no sirve para el player (🔴 Blocker de Fase 1)

No hay endpoint ligero. `GET /api/workspace` (`server.ts:138-144`) devuelve todo el
estado, **escribe** `live-now.json` y `grid.json` en cada lectura
(`playoutStore.ts:2013-2015`, `:2083`) y **construye el manifiesto HLS**
(`:2119-2127`), lo que puede encolar encodes. Un player público que lo sondee cada
segundo castiga los 2 núcleos del Celeron.

`/api/onair` debe leer un estado ya calculado (cola compilada + `liveNow` en
memoria), sin escribir ni construir manifiesto, y devolver: programa al aire,
progreso, siguiente programa, pausa activa con inicio/fin, y decisión de anuncios
cacheada para esa pausa.

### 4.4 La decisión puede cambiar a mitad de pausa (🟡 Major)

La caché de decisión caduca a los 90 s (`hlsEngine.ts:1734`) y el prefetch se
dispara para cualquier ítem con cue dentro de 90 s (`:1970-1972`). En una pausa de
5 min, el siguiente build del manifiesto vuelve a pedir y puede devolver otra cosa.
La decisión debe congelarse por pausa (clave pausa, no evento, y sin recaducidad
hasta el CUE-IN).

Además el prefetch pide la duración **total de la pausa** (`:1980`) y luego solo se
usa el primer spot en un ítem suelto, sin comprobar que su duración quepa en ese
ítem. Un spot de 30 s puede caer en un hueco de 10 s. Confirmado en `:2204-2210`.

### 4.5 No hay URL de decisión por pausa (🟡 Major)

`ExternalAdConnectorConfig` tiene un único `endpointUrl` global
(`src/types/playout.ts:308-320`). El requisito dice "el SCTE-35 dispara **la URL
asignada**". Falta un `decisionUrl` por pool/ventana (o por canal) con caída al
conector global. Sin eso, todas las pausas van al mismo endpoint.

### 4.6 El targeting por URL del player es inejecutable tal como está (🔴 Blocker de Fase 2)

La petición al módulo envía solo `channelSlug`, `availId`, `scteEventId`,
`durationSec`, `rating`, `category`, `scheduledAt` (`hlsEngine.ts:1701-1710`). El
playout no sabe qué player está mirando, así que no puede pedir "anuncios para
esta URL". Y la decisión se pide server-side, sin CORS.

Hay que elegir una:
- **A**: el player manda su identidad a `/api/onair?player=...`; el playout la
  reenvía al módulo y cachea por (pausa, player). Más preciso, más claves de caché.
- **B**: el módulo segmenta solo por canal; el player filtra un pool devuelto que
  incluya `targetUrls`. Más simple, menos preciso.
- **C**: el player pide la decisión directo al módulo (CORS). Contradice "sin CORS".

Sin esta decisión, la frase "los anuncios solo se ven si están programados para ese
canal o URL en ese player" no se puede cumplir.

### 4.7 El login no existe y el allowlist hay que definirlo entero (🔴 Blocker de Fase 1)

Todas las rutas son públicas, incluidas las de escritura. El allowlist público
mínimo: `/api/hls/*` (ya tiene CORS en `server.ts:912-921`), `/api/hls/epg.xml`,
`/api/onair`, `/api/epg`, estáticos del player y `/admin` (solo la página de login).
Todo lo demás, detrás de cookie.

No hay dependencia de cookies ni de sesiones (`package.json`): una cookie firmada
con HMAC de `node:crypto` evita añadir paquetes. Secreto y contraseña por entorno.

`/api/onair` no está bajo `/api/hls`, así que si el player vive en otro origen
(config runtime `window.PUIG_CONFIG`), necesita su propio CORS.

### 4.8 `/admin` hoy devuelve el player (🟡 Major)

`app.get('*')` sirve `dist/index.html` (`server.ts:1508-1513`) y `vite.config.ts` no
declara entradas múltiples. Al convertir `index.html` en player, `/admin` servirá
el player. Hacen falta: `admin.html`, `build.rollupOptions.input` con las dos
entradas, ruta explícita `/admin` y un catch-all que no la capture.

### 4.9 El EPG JSON no existe (🟢 Nit)

Solo hay XML (`/api/hls/epg.xml`). El player puede parsearlo, pero un `/api/epg`
JSON con la misma fuente (`gridsByDate`, `buildEpgXml:5191-5200`) evita parsear XML
en el cliente. Reutilizar el mismo cálculo, no duplicarlo.

### 4.10 El precalentado del slate lee el JSON por segmento (🟢 Nit)

`hlsEngine.ts:2301` llama a `readPlantaConfig()` dentro del bucle de segmentos del
bloque. En un Celeron eso es E/S repetida por cada segmento y por cada build
(cada 3 s y por cada petición de playlist). Cachear en memoria.

## 5. Fase 1 revisada (alcance exacto)

1. **Feed `live-player.m3u8`**: `serveLivePlaylist` pasa a recibir
   `{replaceAds, emitCue}`. Nueva ruta con `replaceAds: true, emitCue: true`. El
   filtro de texto de `server.ts:940-945` se retira y el borrado de cues pasa a ser
   un parámetro del motor. `live.m3u8` y `live-clean.m3u8` no cambian de comportamiento.
2. **Bloque de pausa con `durationSec`**: en `compileLinearSchedule`, si la ventana
   tiene `poolId`, emitir un ítem de pausa de `durationSec` con CUE-OUT/CUE-IN en
   los bordes. Mantener la expansión legacy de `items` solo para
   `PUIG_BREAK_MODE=ads` y para `live.m3u8`.
3. **Slate neutro en bucle**: quitar el recorte en `hlsEngine.ts:2311-2337` y usar
   `srcStartSec % slateEnd`; quitar el techo de 900 s del render
   (`plantaSlates.ts:123-125`). El contador lo dibuja el player.
4. **`GET /api/onair`**: estado en memoria, sin escrituras ni manifiesto. Programa
   al aire con progreso, siguiente, pausa activa con inicio/fin/restante, y
   `ads` de la pausa (vacío hasta Fase 2). Resolver día y loop; no caer a `queue[0]`.
5. **`GET /api/epg`**: JSON derivado del mismo cálculo que el XML.
6. **Player en `/`**: entrada `index.html`, config runtime
   `window.PUIG_CONFIG = { API, HLS }`, hls.js ya está en `package.json`, lista EPG
   y contador dibujado en la pausa. Sin llamadas de escritura.
7. **Admin en `/admin`**: `admin.html` + `src/admin.tsx`, el dashboard actual sin
   cambios funcionales, ruta explícita en Express y `rollupOptions.input`.
8. **Login**: cookie HMAC httpOnly, `SameSite=Lax`, secreto por entorno, allowlist
   de rutas públicas y rate limit básico en el POST de login. Sin dependencias nuevas.
9. **Prueba de pausa de 30 s**: cuenta de procesos `ffmpeg` en 0 durante la pausa,
   player entra a mitad y el contador cuadra con el CUE-IN.

Queda fuera de Fase 1 (Fase 2): servicio de publicidad externo, decisión por pausa,
URL por pool, targeting (4.6) y overlay de anuncios.

## 6. Protocolo de prueba sin tocar la parrilla

Solo GET y lectura. Ningún `/api/programas`, `/api/grid`, `/api/compile`,
`/api/avails`, `/api/ad/*`, `/api/cues/*`, `/api/planta/*`.

- Comparar hash de `lab/grid.json`, `lab/programs.json`, `lab/avails.json` y
  `lab/schedule.json` antes y después de la prueba.
- Reproducir `/` 30 s antes de una pausa, durante y después.
- `GET /api/onair` cada segundo: `break.active` empieza en el CUE-OUT y termina en
  el CUE-IN, `remainingSec` baja monótono y no cambia de valor al recargar.
- Contar `ffmpeg` durante la pausa: debe ser 0.
- `curl -s /api/hls/live-player.m3u8 | grep -c CUE-` > 0; lo mismo para
  `DATERANGE`.
- `curl -s /api/hls/live-clean.m3u8 | grep -c CUE-` = 0 (comportamiento actual).
- El player no debe pedir `/api/workspace` en ningún momento (comprobar en red).

## 7. Decisiones pendientes antes de implementar

1. Targeting (4.6): A, B o C.
2. `live-clean`: ¿se mantiene sin cues para compatibilidad o se retira y todos los
   proveedores pasan a `live-player.m3u8`?
3. Slate por defecto: ¿bucle neutro con contador en el player (recomendado por el
   plan) o render con contador horneado?
4. Rollback (sección 3): ¿se conserva `avails[].items` como lista legacy para
   `live.m3u8` y `PUIG_BREAK_MODE=ads`?
5. Contraseña de admin: valor por entorno y si se guarda en claro o hash.
