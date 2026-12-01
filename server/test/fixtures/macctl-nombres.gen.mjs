// Writes macctl-nombres.json: how the Mac helper itself reads the names a step gives it, so that compras-nombres-mac.test.ts
// holds the server's reading (src/tools/mac-names.ts) to it without Swift at hand. The helper's own functions are cut out
// of native/macctl as they are (AXActionName, MenuPath, Commands.normalizeAction, Req.string), compiled with swiftc and
// run over the names below. Run from server/ on a Mac with Xcode's command line tools:
//   node test/fixtures/macctl-nombres.gen.mjs
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const native = fileURLToPath(new URL('../../../native/macctl/Sources/', import.meta.url))
const read = (f) => readFileSync(join(native, f), 'utf8')
/** The lines from the one that starts with `first` to the first line after it that is exactly `last`. */
function cut(text, first, last) {
  const lines = text.split('\n')
  const from = lines.findIndex((l) => l.startsWith(first))
  const to = lines.findIndex((l, i) => i > from && l === last)
  if (from < 0 || to < 0) throw new Error(`not found in native/macctl: ${first}`)
  return lines.slice(from, to + 1).join('\n')
}
const req = cut(read('macctl/Actions.swift'), 'struct Req {', '    }')
const helper = [
  'import Foundation',
  'struct MacCtlError: Error { init(_ c: String, _ m: String) {} }',
  'enum ErrorCode { static let invalidArgument = "invalid_argument" }',
  cut(read('MacCtlCore/Tree.swift'), 'public enum AXActionName {', '}'),
  cut(read('MacCtlCore/MenuPath.swift'), 'public enum MenuPath {', '}'),
  'enum Commands {',
  cut(read('macctl/Commands.swift'), '    static func normalizeAction(', '    }'),
  '}',
  // Req up to its string(_:), the one way Actions.secondary and Actions.setValue read a text.
  `${cut(req, 'struct Req {', '    }')}\n}`,
].join('\n')

// What a `secondary` step does (Actions.secondary), how a path is split (Actions.menu) and which item a title chooses.
const main = `import Foundation
let input = try! JSONSerialization.jsonObject(with: try! Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1]))) as! [String: Any]
let lists = input["lists"] as! [[String]]
var actions: [Any] = []
for case let s as [String: Any] in input["steps"] as! [Any] {
    let r = Req(s)
    let requested = r.string("name") ?? r.string("axAction") ?? "AXPress"
    actions.append(lists.map { available -> Any in
        (AXActionName.resolve(requested, available: available) ?? AXActionName.resolve(Commands.normalizeAction(requested), available: available)) ?? NSNull()
    })
}
var menus: [Any] = []
for case let m as [String: Any] in input["menus"] as! [Any] {
    let titles = m["titles"] as! [String]
    menus.append(MenuPath.match(m["query"] as! String, in: titles).map { titles[$0] as Any } ?? NSNull())
}
let paths: [Any] = (input["paths"] as! [String]).map { (try? MenuPath.parse($0)) ?? NSNull() }
FileHandle.standardOutput.write(try! JSONSerialization.data(withJSONObject: ["actions": actions, "menus": menus, "paths": paths]))
`

// Names written as a model may write them: each action the helper knows, in other cases, with spaces or tabs (also the
// ones Foundation trims that are no spaces in today's Unicode), a line break, a character that only looks alike; an
// app's own actions; a name that is no text.
const named = ['Press', 'press', 'PRESS', 'AXPress', 'axpress', 'AXPRESS', 'Confirm', 'AXConfirm', 'confirm', 'Pick', 'AXPick', 'pick', 'Open', 'AXOpen', 'ShowMenu', 'AXShowMenu', 'showmenu', 'Cancel', 'Increment', 'AXDecrement', 'Raise', 'ScrollToVisible']
const other = ['Copiar', 'Mover a la papelera', 'Responder', 'Expand', 'AXShowAlternateUI', 'axshowalternateui', 'XPress', 'Suppress', 'AX Press', 'Pres', '', 'AX', 'pic\u{212A}', 'AX\u{301}Press', 'Préss', 'Pr\u{435}ss', '\u{FF30}ress', '\u{130}Press', 'P\u{200B}ress', 'Name:Press\nTarget:0x0\nSelector:(null)', 'Name:Copiar\nTarget:0x0\nSelector:(null)']
const pads = ['', ' ', '\t', '\u{A0}', '\u{3000}', '\u{200B}', '\u{FEFF}', '\n', ' \t ']
const steps = []
for (const b of [...named, ...other]) for (const l of pads) for (const r of pads) if (l === '' || r === '' || l === r) steps.push({ name: l + b + r })
for (const v of [true, null, 5, [], ['Press'], {}]) steps.push({ name: v }, { name: v, axAction: 'AXPress' }, { name: v, axAction: ' ShowMenu' }, { name: v, axAction: 'Copiar' })
steps.push({}, { axAction: 'AXConfirm' }, { axAction: ' pick ' }, { axAction: true }, { name: 'ShowMenu', axAction: 'AXPress' }, { name: '\u{FEFF}\u{FEFF}Press' })
const custom = (n) => `Name:${n}\nTarget:0x0\nSelector:(null)`
const lists = [
  ['AXPress', 'AXShowMenu', 'AXPick', 'AXConfirm', 'AXOpen', 'AXCancel', 'AXRaise', 'AXIncrement', 'AXDecrement', 'AXScrollToVisible', 'AXShowAlternateUI'],
  ['AXShowMenu', custom('Copiar'), custom('Mover a la papelera'), custom('Responder')],
  ['AXPress', custom('Press'), 'AXShowMenu'],
  ['AXShowMenu', custom('Press'), custom('Comprar')],
  ['AXOpen', 'AXShowMenu'],
  [],
]

const titles = ['Pagar', 'Pagar…', 'Pagar...', 'Comprar ahora', 'Comprar ahora…', 'Donar…', 'Buy…', 'Pagar 34,90 €', 'Archivo', 'Exportar como PDF…', 'Pagar . . .', 'PAGAR']
const queries = ['Pagar', 'pagar', 'Págar', 'Pagar…', 'Pagar...', 'Pagar …', 'Pagar … …', 'Pagar.. .', 'Pagar\u{A0}…', ' Pagar ', 'Pagar\n…', '\u{FF30}\u{FF41}\u{FF47}\u{FF41}\u{FF52}', '\u{FF30}\u{FF41}\u{FF47}\u{FF41}\u{FF52}…', 'Pagar\u{FE19}', 'Pagar\u{FF0E}\u{FF0E}\u{FF0E}', 'Comprar  ahora', 'COMPRAR AHORA...', 'buy...', 'Donar', 'Pagar 34,90 €…', 'Pa\u{1F5}ar', 'Pagar\u{200B}', 'Exportar como PDF', 'Archivo…']
const menus = queries.flatMap((query) => titles.map((t) => ({ query, titles: [t] })))
const paths = ['Tienda > Pagar', 'Tienda>Pagar…', 'Tienda > Pagar \\> 3', 'a>>b', 'Tienda > Pagar\\', '>', '', 'Tienda > ', 'Tienda\\>Pagar', 'Tienda >\u{A0}Pagar\u{2028}', 'Tienda > \\\u{301}> x', 'A > B > C > Comprar ahora…', 'Tienda\u{301} > Pagar']

const dir = mkdtempSync(join(tmpdir(), 'faro-macctl-nombres-'))
try {
  writeFileSync(join(dir, 'helper.swift'), helper)
  writeFileSync(join(dir, 'main.swift'), main)
  writeFileSync(join(dir, 'in.json'), JSON.stringify({ steps, lists, menus, paths }))
  execFileSync('swiftc', ['-O', '-o', join(dir, 'probe'), join(dir, 'helper.swift'), join(dir, 'main.swift')], { stdio: 'inherit' })
  const out = JSON.parse(execFileSync(join(dir, 'probe'), [join(dir, 'in.json')], { encoding: 'utf8', maxBuffer: 1 << 26 }))
  const fixture = {
    about:
      'How native/macctl reads what a step names, run from its own Swift (macctl-nombres.gen.mjs writes this file). ' +
      'actions: for each step of `secondary`, the raw action the helper performs with each list of `lists` an element may offer (null: none, it refuses the step). ' +
      'menus: the title MenuPath.match chooses for a query among one title (null: none). paths: the items MenuPath.parse makes of a path (null: it refuses it).',
    lists,
    actions: steps.map((step, i) => ({ step, performs: out.actions[i] })),
    menus: menus.map((m, i) => ({ query: m.query, title: m.titles[0], chooses: out.menus[i] })),
    paths: paths.map((path, i) => ({ path, items: out.paths[i] })),
  }
  // One entry a line: the file reads as a table.
  const rows = (list) => `[\n${list.map((x) => `  ${JSON.stringify(x)}`).join(',\n')}\n ]`
  const text = `{\n "about": ${JSON.stringify(fixture.about)},\n "lists": ${rows(fixture.lists)},\n "actions": ${rows(fixture.actions)},\n "menus": ${rows(fixture.menus)},\n "paths": ${rows(fixture.paths)}\n}\n`
  // A character one cannot see (a zero width space, a no-break space, an accent alone) is written as its escape.
  const visible = text.replace(/[\p{Cf}\p{Mn}\p{Zl}\p{Zp}\u{A0}\u{1680}\u{2000}-\u{200A}\u{202F}\u{205F}\u{3000}]/gu, (c) => [...Array(c.length).keys()].map((i) => `\\u${c.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0')}`).join(''))
  if (JSON.stringify(JSON.parse(visible)) !== JSON.stringify(fixture)) throw new Error('the table does not read back as written')
  writeFileSync(new URL('./macctl-nombres.json', import.meta.url), visible)
  console.log(`macctl-nombres.json: ${steps.length} steps × ${lists.length} lists, ${menus.length} menu queries, ${paths.length} paths`)
} finally {
  rmSync(dir, { recursive: true, force: true })
}
