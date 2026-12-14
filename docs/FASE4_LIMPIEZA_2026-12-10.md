# Fase 4 — Limpieza y asignación pool/URL (2026-12-10)

Estado: parcial. El camino nuevo queda asignado desde el admin sin mover todavía
el editor legacy.

## Hecho

- `AdAvailTemplate` y `AdPod` aceptan `decisionUrl`. El motor ya lo usaba; ahora
  se puede editar en “Paso 3: Ventanas Avail”.
- El editor de ventanas muestra:
  - banner que explica que el player oficial usa el pool/URL del módulo y que la
    lista de spots es legacy para `live.m3u8`;
  - enlace directo “Abrir módulo” a `/admodule/`;
  - campo “URL de decisión propia (opcional)” por ventana.
- El conector global apunta a `http://127.0.0.1:3400/ad-decision`.
- El panel del módulo gestiona campañas, creativos, pools, simulación e
  impresiones; el admin de PUIG ya no necesita editar creativos para el camino
  nuevo.
- El panel directo en `:3400` funciona tras abrir el puerto; `/admodule/` queda
  como acceso por 3300.

## Pendiente

- Retirar el editor de timeline/lista de spots del admin cuando se decida retirar
  `live.m3u8`. Hoy se conserva como rollback y sigue alimentando el feed legacy.
- Mover cualquier edición de creativos que quede en el admin al módulo.
- Limpiar archivos temporales antiguos de la raíz del proyecto en el servidor
  (`*-test.tmp.ts`, `geom-test*.tmp.ts`, etc.), previa confirmación.
- corregir el corte posterior a la pausa (`INCIDENCIAS_ABIERTAS.md`).
