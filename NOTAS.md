# Notas de PUIG

## Pase directo HLS (`PUIG_LIVE_PASSTHROUGH`) - experimental, apagado

**Estado:** implementado pero NO se usa por ahora. Sin la variable de entorno el
comportamiento es el de siempre (cada segmento pasa por ffmpeg).

**Idea:** cuando un ítem completo de la parrilla se compone de segmentos enteros
del HLS origen, servir el `.ts` tal cual (lectura de archivo, cero procesos
ffmpeg) con `EXT-X-PROGRAM-DATE-TIME` por segmento para anclarlo al reloj del
canal. ffmpeg sigue disponible para vivo real, slates, cortes fuera de rejilla y
clips con otro perfil.

**Resultado de la prueba (2026-12-07, canal real):**
- Los 12 segmentos de la ventana salieron en pase directo, byte a byte idénticos
  al origen, y en el navegador se reprodujo sin errores durante varios minutos.
- Al cruzar una frontera de programa, **la imagen se congeló y el audio siguió**.

**Por qué falla:** el audio AAC de los clips arranca ~53 ms antes que el vídeo.
Al servir segmentos con el PTS del origen, el reproductor termina con un hueco en
la pista de vídeo mientras el audio permanece continuo, dentro de un mismo tramo
que no lleva `EXT-X-DISCONTINUITY`. Añadir la discontinuidad en el cambio de modo
no cubre el hueco, porque ocurre en medio de un tramo continuo.

**Por qué no se usa por el momento:** para que funcione de verdad habría que
remuxear en Node para reescribir el PTS (mucho más código y riesgo), o exigir
que todos los clips origen tengan audio y vídeo perfectamente alineados. Con el
canal estable sobre el camino de copia con ffmpeg (~0,35 s por segmento), no
compensa.
