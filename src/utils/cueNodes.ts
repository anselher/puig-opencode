import type { CueNode } from '../types/playout';

type CueNodeLike = { type?: string; podId?: string };

/**
 * Un nodo con tanda es un Ad Break aunque el dato viejo no traiga `type`.
 * Debe usarse en todos los lectores (editor de clip, programas y playout)
 * para que el color, la etiqueta y la emisión coincidan.
 */
export function isAdBreakNode(node: CueNodeLike): boolean {
  return node.type === 'ad_break' || (!node.type && Boolean(node.podId));
}

/** Tipo canónico de un nodo: `slate_filler` solo si no tiene tanda. */
export function normalizeCueNodeType(node: CueNodeLike): CueNode['type'] {
  return isAdBreakNode(node) ? 'ad_break' : 'slate_filler';
}

/** Devuelve el nodo con `type` explícito, sin tocar el resto de campos. */
export function normalizeCueNode<T extends CueNodeLike>(node: T): T & { type: CueNode['type'] } {
  const type = normalizeCueNodeType(node);
  return node.type === type ? (node as T & { type: CueNode['type'] }) : { ...node, type };
}
