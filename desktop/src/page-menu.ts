/*
 * The page's own context menu on the Mac (docs/visual/diseno-articulos.md §1.6, §3.3): Faro's page asks for a menu
 * over a card or words she selected («Leer», «Elegir», «Preguntar sobre esto», «Copiar»…) and the system draws it.
 * The main process only draws it and answers which line she chose: it never does anything by itself, and the page
 * decides what each id means. What the page sends is checked here first (pure, tested in menu-de-la-pagina.test.ts):
 * a short list, each line an id of plain letters and a short label, or a separator.
 */

export type PageMenuItem = { id: string; label: string } | { separator: true }

export const PAGE_MENU = { items: 12, label: 60 } as const
const ID = /^[a-z-]{1,24}$/

/** The menu the page asked for, as the system will draw it; undefined when it is not one (nothing is drawn). */
export function pageMenu(raw: unknown): PageMenuItem[] | undefined {
  if (!Array.isArray(raw) || !raw.length || raw.length > PAGE_MENU.items) return undefined
  const out: PageMenuItem[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return undefined
    const o = item as Record<string, unknown>
    if (o.separator === true) {
      // Never two in a row, nor at either end.
      if (out.length && !('separator' in out[out.length - 1]!)) out.push({ separator: true })
      continue
    }
    if (typeof o.id !== 'string' || !ID.test(o.id) || typeof o.label !== 'string') return undefined
    const label = o.label.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, ' ').trim()
    if (!label || label.length > PAGE_MENU.label || out.some((x) => 'id' in x && x.id === o.id)) return undefined
    out.push({ id: o.id, label })
  }
  while (out.length && 'separator' in out[out.length - 1]!) out.pop()
  return out.length ? out : undefined
}
