/*
 * The names a step gives the Mac helper, read as the helper reads them (native/macctl), so that what the server judges
 * before a step runs is what the helper then does with it:
 * - the accessibility action of a `secondary` step: Actions.secondary takes `name`, else `axAction`, else AXPress (as
 *   Req.string reads a field), and performs the first of the element's actions AXActionName.resolve finds for it, as it
 *   was asked or as Commands.normalizeAction spells it («␠press» → AXPress);
 * - the menu item a path or a pop-up button's value chooses: MenuPath.parse splits the path, and MenuPath.match finds
 *   the item by its title without the spaces around it nor a trailing «…» or «...», in any case and accents.
 * Swift compares text by its characters as a person sees them (a letter and its accent are one) and treats two
 * spellings of the same character as equal: the helpers below do the same.
 */

/**
 * Swift's CharacterSet.whitespaces, read off Foundation itself: the tab, the spaces, and the zero width space too
 * (U+200B, a space in Unicode's first versions, which Foundation still trims).
 */
const SPACE = String.raw`\u{9}\u{20}\u{A0}\u{1680}\u{2000}-\u{200B}\u{202F}\u{205F}\u{3000}`
/** Swift's CharacterSet.whitespacesAndNewlines: those and the line breaks. */
const SPACE_OR_LINE = String.raw`${SPACE}\u{A}-\u{D}\u{85}\u{2028}\u{2029}`
/** At either end of a text. */
const SPACES = new RegExp(String.raw`^[${SPACE}]+|[${SPACE}]+$`, 'gu')
const SPACES_AND_LINES = new RegExp(String.raw`^[${SPACE_OR_LINE}]+|[${SPACE_OR_LINE}]+$`, 'gu')

const segmenter = new Intl.Segmenter('en', { granularity: 'grapheme' })
/** A text as Swift's characters: a letter with its accents, an emoji with its modifiers, are one. */
const characters = (s: string) => Array.from(segmenter.segment(s), (g) => g.segment)
/** Swift's == on texts: two spellings of the same characters are the same text. */
const same = (a: string | undefined, b: string) => a !== undefined && a.normalize('NFC') === b.normalize('NFC')
/** Swift's a.lowercased() == b.lowercased(). */
const sameName = (a: string, b: string) => same(a.toLowerCase(), b.toLowerCase())

/**
 * Req.string: a text, or the digits of a number; true, false, a list or an object are no text at all. A text as the
 * helper receives it: Foundation's JSONSerialization drops one U+FEFF at the start of each text it reads.
 */
function helperString(v: unknown): string | undefined {
  if (typeof v === 'string') return v.replace(/^\u{FEFF}/u, '')
  return typeof v === 'number' && Number.isFinite(v) ? String(v) : undefined
}

/** AXActionName.display: an app's own action, «Name:Copy\nTarget:…», by its name. */
function display(raw: string): string {
  const c = characters(raw)
  if (![...'Name:'].every((x, i) => same(c[i], x))) return raw
  const rest = c.slice(5)
  const end = rest.indexOf('\n')
  return (end < 0 ? rest : rest.slice(0, end)).join('').replace(SPACES, '') || raw
}

/** The actions Commands.normalizeAction knows by name, by their name in lower case. */
const NAMED: Record<string, string> = {
  press: 'AXPress',
  showmenu: 'AXShowMenu',
  confirm: 'AXConfirm',
  cancel: 'AXCancel',
  raise: 'AXRaise',
  increment: 'AXIncrement',
  decrement: 'AXDecrement',
  pick: 'AXPick',
  open: 'AXOpen',
  scrolltovisible: 'AXScrollToVisible',
}

/**
 * Commands.normalizeAction: without the spaces around it, «AX…» as it is, a name it knows as macOS spells it, and any
 * other «expand» as «AXExpand».
 */
export function normalizeAction(s: string): string {
  const t = s.replace(SPACES, '')
  const c = characters(t)
  if (same(c[0], 'A') && same(c[1], 'X')) return t
  const known = Object.keys(NAMED).find((k) => same(t.toLowerCase(), k))
  return known ? NAMED[known]! : `AX${(c[0] ?? '').toUpperCase()}${c.slice(1).join('')}`
}

/**
 * The action a `secondary` step names for the helper, sent to it in one spelling so that both read the same one: an
 * action the helper knows by name, however it was written («␠Press», «\tAXPress», «pick»…), as macOS spells it, which
 * the helper performs as it is; any other (an app's own action, «Copiar», «Mover a la papelera») exactly as the helper
 * reads it, so it does with it what it always did. A step without a name in text (a number counts as its digits) asks
 * for AXPress.
 */
export function macAction(s: { name?: unknown; axAction?: unknown }): string {
  const read = helperString(s.name) ?? helperString(s.axAction) ?? 'AXPress'
  // As AXActionName.resolve finds it: as read, in any case («axpress»), or as normalizeAction spells it («␠press»).
  const n = normalizeAction(read)
  const named = Object.values(NAMED).find((k) => sameName(k, n) || sameName(k, read))
  // A text that starts with U+FEFF loses it on the way (helperString): sent with one more, the helper reads it whole.
  return named ?? (read.startsWith('\u{FEFF}') ? `\u{FEFF}${read}` : read)
}

/** What the helper does for a click on an element that offers it (Actions.click, Act.primaryActions): a press. */
const PRESSES = ['AXPress', 'AXConfirm', 'AXPick', 'AXOpen']
/**
 * Whether an action (as macAction sends it, or as a reading shows it: «Press») presses what it acts on: one of those,
 * or an app's own action asked by what macOS reports for it («Name:Press\nTarget:…»), which is pressed by that name.
 */
export function isPress(name: string): boolean {
  const read = helperString(name) ?? ''
  return PRESSES.includes(macAction({ name })) || (read.startsWith('Name:') && PRESSES.includes(macAction({ name: display(read) })))
}

/**
 * Whether an element offers an action (as macAction sends it), as AXActionName.resolve finds it among the element's
 * actions as the helper reads them out (describe: «Press» for AXPress, an app's own action by its name): as the helper
 * reads it, or as Commands.normalizeAction spells it. An app's own action cannot be told from one of macOS's with the
 * same name there, so either is taken as offered: the helper itself refuses what it does not find.
 */
export function offersAction(offered: string[], name: string): boolean {
  const read = helperString(name) ?? ''
  const finds = (n: string) => offered.some((o) => sameName(o, n) || sameName(`AX${o}`, n))
  // An app's action asked by what macOS reports for it («Name:Copy\nTarget:…») is the one shown by its name.
  return finds(read) || finds(display(read)) || finds(normalizeAction(read))
}

/**
 * MenuPath.parse: the items of a menu's path («Archivo > Exportar como PDF…»), where «\>» is a «>» inside an item;
 * undefined for a path the helper refuses (an empty item).
 */
export function menuItems(path: string): string[] | undefined {
  const parts: string[] = []
  let current = ''
  let escaping = false
  for (const ch of characters(path)) {
    if (escaping) {
      current += ch
      escaping = false
    } else if (ch === '\\') escaping = true
    else if (ch === '>') {
      parts.push(current)
      current = ''
    } else current += ch
  }
  if (escaping) current += '\\'
  parts.push(current)
  const items = parts.map((p) => p.replace(SPACES_AND_LINES, ''))
  return items.some((p) => !p) ? undefined : items
}

/**
 * A menu item's title as MenuPath.match compares it, before case and accents: without the spaces around it, nor a
 * trailing «…» or «...», with each run of spaces one space. «Pagar…» chooses an item «Pagar», and «Pagar» one «Pagar…».
 */
export function menuTitle(title: string): string {
  let s = title.replace(/\u{A0}/gu, ' ').replace(SPACES_AND_LINES, '')
  for (;;) {
    const c = characters(s)
    if (same(c.at(-1), '…')) s = c.slice(0, -1).join('')
    else if (c.length >= 3 && c.slice(-3).every((x) => same(x, '.'))) s = c.slice(0, -3).join('')
    else break
    s = s.replace(SPACES, '')
  }
  return s.split(/\s+/).filter(Boolean).join(' ')
}

/**
 * The item a text chooses in a menu, at least as broadly as MenuPath.match takes it, which ignores width too
 * («Ｐａｇａｒ» chooses «Pagar»): the title it matches, as menuTitle leaves it.
 */
export const menuChoice = (text: string) => menuTitle(text.normalize('NFKC'))
