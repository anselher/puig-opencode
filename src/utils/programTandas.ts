import type { AdPod, CueNode, ProgramSlotItem } from '../types/playout';
import { isAdBreakNode } from './cueNodes';
import { normalizeFadeMs } from './transitions';

export function roundTandaSec(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 1000) / 1000;
}

/** Duración real de una tanda (suma de sus spots/rellenos). */
export function podItemsDurationSec(pod: AdPod | undefined): number {
  if (!pod) return 0;
  return roundTandaSec(pod.items.reduce((sum, item) => sum + (Number(item.durationSec) || 0), 0));
}

/**
 * Tope efectivo de una tanda explícita: manda el objetivo elegido por el
 * operador (targetDurationSec) y, si existe, el override de esta ocurrencia.
 * Si los creativos suman más que el objetivo, el sobrante se corta.
 */
export function podInstanceLimitSec(item: ProgramSlotItem, pod: AdPod | undefined): number | undefined {
  const total = pod ? podItemsDurationSec(pod) : undefined;
  const target = pod ? roundTandaSec(Number(pod.targetDurationSec) || 0) : 0;
  let limit =
    target > 0 ? Math.min(total && total > 0 ? total : target, target) : total;
  const custom = Number(item.instanceDurationSec);
  if (Number.isFinite(custom) && custom > 0) {
    limit = Math.min(limit ?? custom, custom);
  }
  return limit != null ? Math.max(0, roundTandaSec(limit)) : undefined;
}

/**
 * Reparte la duración efectiva de una tanda entre sus spots en orden. Si hay
 * tope, el último spot que entra puede quedar recortado y los siguientes ya no
 * se emiten.
 */
export function slicePodItemsForDuration(
  pod: AdPod,
  limitSec?: number
): Array<{ podItem: AdPod['items'][number]; nominalSec: number }> {
  const total = podItemsDurationSec(pod);
  let remaining =
    limitSec != null && Number.isFinite(limitSec)
      ? Math.max(0, roundTandaSec(Math.min(total, limitSec)))
      : undefined;
  const out: Array<{ podItem: AdPod['items'][number]; nominalSec: number }> = [];
  for (const podItem of pod.items) {
    const itemDur = Math.max(0, Number(podItem.durationSec) || 0);
    if (itemDur <= 0) continue;
    const nominal = remaining != null ? Math.min(itemDur, remaining) : itemDur;
    if (nominal <= 0.0005) break;
    out.push({ podItem, nominalSec: roundTandaSec(nominal) });
    if (remaining != null) {
      remaining = roundTandaSec(remaining - nominal);
      if (remaining <= 0.0005) break;
    }
  }
  return out;
}

export interface EffectiveNodeTanda {
  podId?: string;
  isAd: boolean;
  podOverride: boolean;
  durationOverrideSec?: number;
  fadeMs: number;
}

/** Resuelve la tanda efectiva de un nodo interno para esta ocurrencia del programa. */
export function effectiveNodeTanda(item: ProgramSlotItem, node: CueNode): EffectiveNodeTanda {
  const overridePodId = item.nodePodOverrides?.[node.id];
  const rawDuration = item.nodeDurationOverrides?.[node.id];
  const durationOverrideSec =
    typeof rawDuration === 'number' && Number.isFinite(rawDuration) && rawDuration > 0
      ? roundTandaSec(rawDuration)
      : undefined;
  const fadeOverrides = item.nodeFadeOverrides;
  const hasFadeOverride =
    Boolean(fadeOverrides) && Object.prototype.hasOwnProperty.call(fadeOverrides, node.id);
  const fadeMs = normalizeFadeMs(hasFadeOverride ? fadeOverrides![node.id] : node.fadeMs);
  return {
    podId: overridePodId || node.podId,
    isAd: overridePodId ? true : isAdBreakNode(node),
    podOverride: Boolean(overridePodId),
    durationOverrideSec,
    fadeMs,
  };
}

/** Tope efectivo para los spots de una tanda asociada a un nodo interno. */
export function nodePodLimitSec(
  eff: EffectiveNodeTanda,
  pod: AdPod | undefined,
  fallbackDurationSec?: number
): number | undefined {
  if (!pod) return eff.durationOverrideSec;
  const total = podItemsDurationSec(pod) || fallbackDurationSec || 0;
  const target = roundTandaSec(Number(pod.targetDurationSec) || 0);
  let limit = target > 0 ? Math.min(total > 0 ? total : target, target) : total;
  if (eff.durationOverrideSec != null) limit = Math.min(limit || eff.durationOverrideSec, eff.durationOverrideSec);
  return limit > 0 ? Math.max(0, roundTandaSec(limit)) : eff.durationOverrideSec;
}
