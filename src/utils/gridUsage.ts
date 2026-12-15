import type { GridSlot } from '../types/playout';

export interface GridDayClock {
  dateIso: string;
  minOfDay: number;
}

/**
 * Un bloque de parrilla solo cuenta si todavía puede emitirse: es de un día
 * futuro, o es de hoy y aún no termina. Los bloques de días pasados y los de
 * hoy ya terminados no deben bloquear la eliminación de un programa (si no,
 * quedaría imposible de limpiar para siempre).
 */
export function slotStillPending(
  dateKey: string,
  slot: Pick<GridSlot, 'endMin'>,
  clock: GridDayClock
): boolean {
  if (!dateKey) return true;
  if (dateKey < clock.dateIso) return false;
  if (dateKey > clock.dateIso) return true;
  return slot.endMin > clock.minOfDay;
}

/**
 * Bloques vivos (en emisión o futuros) de un programa en la parrilla.
 * Devuelve etiquetas legibles como `hoy 10:40–14:00` o `2026-12-16 08:00–09:00`.
 */
export function programGridUsages(params: {
  programId: string;
  activeGridDate: string;
  grid: GridSlot[];
  gridsByDate?: Record<string, GridSlot[]>;
  clock: GridDayClock;
}): string[] {
  const { programId, activeGridDate, grid, gridsByDate, clock } = params;
  if (!programId) return [];
  const usages: string[] = [];
  const seen = new Set<string>();
  const add = (dateKey: string, slot: GridSlot) => {
    const label = `${dateKey === clock.dateIso ? 'hoy' : dateKey} ${slot.startTime}–${slot.endTime}`;
    if (seen.has(label)) return;
    seen.add(label);
    usages.push(label);
  };

  for (const slot of grid ?? []) {
    if (slot.programId !== programId) continue;
    if (!slotStillPending(activeGridDate, slot, clock)) continue;
    add(activeGridDate, slot);
  }
  for (const [dateKey, slots] of Object.entries(gridsByDate ?? {})) {
    if (dateKey < clock.dateIso) continue;
    for (const slot of slots ?? []) {
      if (slot.programId !== programId) continue;
      if (!slotStillPending(dateKey, slot, clock)) continue;
      add(dateKey, slot);
    }
  }
  return usages;
}
