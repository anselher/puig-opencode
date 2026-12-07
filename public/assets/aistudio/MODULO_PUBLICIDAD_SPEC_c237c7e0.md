# Especificación del Módulo Independiente de Publicidad (Ad Server / SSAI)

Este documento resume todo lo necesario para construir y continuar en un **proyecto aparte** el módulo comercial de publicidad que antes vivía dentro de **PUIG — Playout Lab** (`Margarita Channel`).

---

## 1. División de Responsabilidades entre Proyectos

### Qué queda en **Playout Core (`PUIG — Playout Lab`)**
- Ingesta y marcado no destructivo de programas y clips largos.
- Armador de contenedores horarios múltiplos de 5 minutos y parrilla diaria.
- Definición de **ventanas de pausa (`Ad Avails`)** con duración fija y respaldo local (promos internas, bumpers, slate).
- Señalización técnica **SCTE-35** (`#EXT-X-CUE-OUT`, `#EXT-X-CUE-IN`, `#EXT-X-DATERANGE`) en el manifiesto HLS `.m3u8`.
- Bitácora técnica de emisión (`as-run.json`) y contingencia (`loop` / `slate`).

### Qué debe vivir en el **Nuevo Proyecto: Módulo de Publicidad (Ad Server)**
- **Anunciantes y Campañas**: fechas de vigencia, prioridad, presupuesto y cuota objetivo de impresiones (*pacing*).
- **Catálogo de Creativos / Spots Comerciales**: archivo/URL de video, duración exacta, peso de rotación (*weight*), `creativeUpid`, restricciones de *rating* y categoría.
- **Motor de Decisión (`POST /ad-decision`)**: recibe una petición desde el Playout por cada ventana `Ad Avail` y selecciona los spots que quepan dentro de `durationSec` respetando rotación, pesos y *pacing*.
- **Control de Rotación e Impresiones**: cursores de rotación por campaña, conteo de impresiones servidas (*VAST/beacons* o reporte comercial) y facturación.

---

## 2. Contrato HTTP entre Playout y el Módulo de Publicidad

El Playout se comunica con este módulo mediante una petición `POST` JSON configurada en **Conector Ad y Triggers → Endpoint URL**.

### Request enviado por Playout (`POST /ad-decision`)
Headers opcionales:
- `Content-Type: application/json`
- `Authorization: <apiKeyHeader>` (si se configura en el conector del Playout)

Body JSON:
```json
{
  "channelSlug": "margarita-channel",
  "availId": "pod-prime-90",
  "availName": "Ventana Avail Prime 90s",
  "scteEventId": "4101",
  "durationSec": 90,
  "rating": "ATP",
  "category": "Documentales",
  "scheduledAt": "2026-12-03T20:00:00.000Z"
}
```

### Response esperado por Playout (`200 OK`)
El Ad Server debe responder dentro del timeout configurado (por defecto **1500 ms**). La suma de `durationSec` de los `spots` devueltos **no debe superar** el `durationSec` solicitado; si sobran segundos, el Playout rellena automáticamente la diferencia con continuidad local / Slate.

```json
{
  "spots": [
    {
      "spotId": "crea-cafe-30",
      "title": "Café Austral Origen 30s",
      "mediaUrl": "https://tu-ad-server.app/media/ad-cafe-austral-30s.mp4",
      "durationSec": 30,
      "creativeUpid": "AD-CAFE-0030"
    },
    {
      "spotId": "crea-ebike-20",
      "title": "Movilidad E-Bike 20s",
      "mediaUrl": "https://tu-ad-server.app/media/ad-movilidad-20s.mp4",
      "durationSec": 20,
      "creativeUpid": "AD-EBIKE-0020"
    }
  ]
}
```

### Regla de Respaldo (Fallback)
Si el Ad Server tarda más de `timeoutMs`, responde con error HTTP o no hay spots disponibles, el Playout **no se detiene**: ejecuta automáticamente la continuidad local del Avail (bumper/promo/slate) y deja registrado `EXTERNAL_AD_FALLBACK` en su bitácora técnica.

---

## 3. Ventanas Avail Existentes en Playout (Referencia)

Actualmente el canal define estas ventanas de pausa en `lab/avails.json`:

| `availId` | Nombre | Duración Total | `scteEventId` | `upid` | Notas |
|---|---|---:|---:|---|---|
| `pod-express-60` | Ventana Avail Express 60s | 60s | `4201` | `MARG-POD-60-01` | En Playout tiene 10s bumper + 20s promo local + 30s slate libre |
| `pod-prime-90` | Ventana Avail Prime 90s | 90s | `4101` | `MARG-POD-90-01` | En Playout tiene 10s bumper + 80s slate libre |

Triggers SCTE-35 configurados en `lab/scte-triggers.json`:
- `CUE-OUT`: `segmentationTypeId: "0x34"`, `preRollMs: 2000`, `tagFormat: "BOTH"` (`EXT-X-DATERANGE` + `EXT-X-CUE-OUT`).
- `CUE-IN`: `segmentationTypeId: "0x35"`, `tagFormat: "EXT-X-DATERANGE"`.

---

## 4. Datos Heredados Disponibles para Migrar (`lab/ad/`)

Antes de separar el módulo existían estas campañas, creativos y cursores (que también se descargan completos haciendo clic en **Exportar Bundle Ad Externo** dentro de Playout):

### Campañas (`lab/ad/campaigns.json`)
```json
[
  {
    "id": "camp-austral",
    "name": "Café Austral Otoño",
    "advertiser": "Tostadores del Sur S.A.",
    "priority": 10,
    "active": true,
    "targetImpressions": 12000,
    "deliveredImpressions": 4320,
    "startDate": "2026-11-01",
    "endDate": "2026-12-31"
  },
  {
    "id": "camp-ebike",
    "name": "Movilidad Urbana Q4",
    "advertiser": "VeloCity Bikes",
    "priority": 8,
    "active": true,
    "targetImpressions": 8500,
    "deliveredImpressions": 3110,
    "startDate": "2026-11-15",
    "endDate": "2026-12-31"
  }
]
```

### Creativos (`lab/ad/creatives.json`)
```json
[
  {
    "id": "crea-cafe-30",
    "campaignId": "camp-austral",
    "assetId": "asset-ad-cafe-sur",
    "title": "Café Austral Origen 30s",
    "durationSec": 30,
    "weight": 60,
    "scteUpid": "AD-CAFE-0030",
    "active": true
  },
  {
    "id": "crea-ebike-20",
    "campaignId": "camp-ebike",
    "assetId": "asset-ad-movilidad",
    "title": "Movilidad E-Bike 20s",
    "durationSec": 20,
    "weight": 40,
    "scteUpid": "AD-EBIKE-0020",
    "active": true
  },
  {
    "id": "crea-audio-15",
    "campaignId": "camp-ebike",
    "assetId": "asset-ad-audio-hi",
    "title": "Monitores Studio Pro 15s",
    "durationSec": 15,
    "weight": 30,
    "scteUpid": "AD-AUDIO-0015",
    "active": true
  }
]
```

### Cursores de Rotación (`lab/ad/cursors.json`)
```json
{
  "camp-austral": {
    "lastCreativeIndex": 0,
    "totalServes": 148
  },
  "camp-ebike": {
    "lastCreativeIndex": 1,
    "totalServes": 96
  }
}
```

---

## 5. Checklist de Arranque para el Nuevo Proyecto

1. **Exportar Bundle desde Playout**: en **Programas y Señalización → Conector Ad y Triggers**, pulsa **Exportar Bundle Ad Externo** para obtener el archivo `.json` actualizado.
2. **Crear el proyecto Ad Server aparte** con las siguientes vistas mínimas:
   - **Campañas y Pacing**: alta/edición, prioridad, fechas y objetivo de impresiones.
   - **Creativos y Media Comercial**: subida de spots MP4, duración, `weight`, `scteUpid`, validación técnica (720p/1080p CFR).
   - **Simulador / Log de Decisiones**: probar qué spots devuelve para `60s` o `90s` y revisar el avance de cursores.
   - **Importador de Bundle**: cargar el `.json` exportado desde PUIG Playout Lab.
3. **Exponer el endpoint `POST /ad-decision`** siguiendo exactamente el contrato de la Sección 2.
4. **Conectar ambos proyectos**:
   - En PUIG Playout Lab, ir a **Conector Ad y Triggers**.
   - Cambiar modo a **HTTP Ad-Decision (`POST /ad-decision`)**.
   - Pegar la URL pública del endpoint del nuevo módulo (ej. `https://tu-ad-server/ad-decision`).
   - Pulsar **Guardar Conector y Triggers** y luego **Probar Decisión Externa** para verificar latencia, spots devueltos y fallback.
