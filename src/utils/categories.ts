/* ==========================================================================
   Catálogo único de categorías de la plataforma.
   Lo comparten el calendario, la videoteca, el armador de programas y la
   parrilla: todas las listas desplegables leen de aquí y cualquier categoría
   nueva (creada en el calendario o al editar un activo/programa) se suma al
   catálogo persistido en lab/categories.json.
   ========================================================================== */

export interface CategoryPreset {
  name: string;
  color: string;
}

export const CATEGORY_PALETTE = [
  '#2b6e95',
  '#1b4e6b',
  '#2f7d77',
  '#3f7a3a',
  '#6f6d1a',
  '#c98a12',
  '#d95c1b',
  '#a63a2f',
  '#7a4a6e',
  '#6b4b8a',
];

/** Categorías base introducidas con el Calendario de programación. */
export const PLATFORM_DEFAULT_CATEGORIES: CategoryPreset[] = [
  { name: 'Magazine', color: '#2b6e95' },
  { name: 'Cocina', color: '#c98a12' },
  { name: 'Noticias', color: '#1b4e6b' },
  { name: 'Telenovela', color: '#d95c1b' },
  { name: 'Infantil', color: '#2f7d77' },
  { name: 'Cine', color: '#6f6d1a' },
  { name: 'Deportes', color: '#3f7a3a' },
  { name: 'Opinión', color: '#7a4a6e' },
  { name: 'Documental', color: '#8a5a2b' },
  { name: 'Música', color: '#a63a2f' },
  { name: 'Especiales', color: '#6b4b8a' },
];

const CATEGORY_MAX_LEN = 60;

export function normalizeCategoryName(value: unknown): string {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, CATEGORY_MAX_LEN);
}

export function categoryColorFor(name: string): string {
  const clean = normalizeCategoryName(name).toLowerCase();
  const found = PLATFORM_DEFAULT_CATEGORIES.find(
    (c) => c.name.toLowerCase() === clean
  );
  if (found) return found.color;
  const known = CATEGORY_PALETTE.find((c) => c.toLowerCase() === String(name || '').toLowerCase());
  if (known) return known;
  // Color estable por nombre para categorías nuevas.
  let hash = 0;
  for (let i = 0; i < clean.length; i++) hash = (hash * 31 + clean.charCodeAt(i)) >>> 0;
  return CATEGORY_PALETTE[hash % CATEGORY_PALETTE.length];
}

/**
 * Combina el catálogo persistido con las categorías base y las que ya usan los
 * activos/programas. Orden: base del calendario → persistidas nuevas → usadas
 * (alfabético). Deduplica sin distinguir mayúsculas.
 */
export function mergeCategoryCatalog(
  persisted?: Array<string | null | undefined> | null,
  discovered?: Array<string | null | undefined> | null
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (raw: unknown): void => {
    const name = normalizeCategoryName(raw);
    if (!name) return;
    const key = name.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(name);
  };
  for (const c of PLATFORM_DEFAULT_CATEGORIES) add(c.name);
  for (const c of persisted ?? []) add(c);
  const extras = Array.from(
    new Set(
      (discovered ?? [])
        .map((v) => normalizeCategoryName(v))
        .filter((v) => v.length > 0 && !seen.has(v.toLowerCase()))
    )
  ).sort((a, b) => a.localeCompare(b, 'es'));
  for (const c of extras) add(c);
  return out;
}

/** Devuelve la lista con `name` agregada si no existía (sin distinguir mayúsculas). */
export function addCategoryToCatalog(list: string[], name: string): string[] {
  const clean = normalizeCategoryName(name);
  if (!clean) return list;
  if (list.some((c) => c.toLowerCase() === clean.toLowerCase())) return list;
  return [...list, clean];
}
