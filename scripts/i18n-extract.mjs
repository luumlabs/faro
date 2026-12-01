#!/usr/bin/env node
// scripts/i18n-extract.mjs: moves a file's fixed texts into the Spanish catalog and rewrites them as t()/tr()/say().
//   node scripts/i18n-extract.mjs --dry <files…>              → prints `ns.key<TAB>texto` for what it would move
//   node scripts/i18n-extract.mjs --apply --en <tsv> <files…>  → rewrites the files, writes es/<ns>.ts and en/<ns>.ts
// The English file has one line per key: `ns.key<TAB>English`; `-` as the English leaves that text where it is
// (not visible: an id, a CSS value). Keys come from the Spanish text, so a dry run and an apply agree.
// UI and Mac: JSX text (sentences with {expr} and inline <b>… become one message), visible attributes, and string
// literals that read as words. Server: only what she reads (UserError, notices, Bitácora titles, approval titles).
// Plurals, sentences built from pieces and grammar in code are left for a person (see 06-idiomas.md §6 M3–M5).
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs'
import { join, relative, dirname, basename } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const { parseAst } = await import(createRequire(join(ROOT, 'package.json')).resolve('rolldown/parseAst'))

const argv = process.argv.slice(2)
const DRY = argv.includes('--dry')
const APPLY = argv.includes('--apply')
const enIdx = argv.indexOf('--en')
const EN_FILE = enIdx >= 0 ? argv[enIdx + 1] : null
const FILES = argv.filter((a, i) => !a.startsWith('--') && !(enIdx >= 0 && i === enIdx + 1))

const VISIBLE_ATTR = /^(title|aria-label|aria-description|aria-roledescription|aria-valuetext|placeholder|alt|label|help|hint|footer|about|heading|empty|sub|lead|note|caption|subtitle|description|confirmLabel|cancelLabel|action|actionLabel|tooltip|text|message|detail|body|eyebrow|kicker|prompt|question|emptyText|doneLabel|more)$/
const CODE_ATTR = /^(className|class|id|key|d|viewBox|href|src|type|role|name|fill|stroke|style|htmlFor|inputMode|autoComplete|enterKeyHint|autoCapitalize|lang|dir|rel|target|method|accept|pattern|tone|variant|icon|kind|size|mode|to|place|route|value|defaultValue|data-[\w-]+|xmlns|transform|points|cx|cy|r|x|y|width|height|strokeWidth|strokeLinecap|strokeLinejoin|preserveAspectRatio|clipPath|mask|filter|gradientTransform|offset|stopColor|fontFamily|textAnchor|dominantBaseline|tabIndex|step|min|max|form|slot|is|part|loading|decoding|referrerPolicy|sandbox|allow|crossOrigin|integrity|media|sizes|srcSet|useMap|wrap|spellCheck|draggable|hidden|open|ref|aria-controls|aria-describedby|aria-labelledby|aria-owns|aria-activedescendant|aria-hidden|aria-live|aria-current|aria-haspopup|aria-expanded|aria-pressed|aria-checked|aria-selected|aria-modal|aria-orientation|aria-sort|aria-busy|aria-invalid|aria-autocomplete|aria-level|aria-posinset|aria-setsize|aria-valuemax|aria-valuemin|aria-valuenow|aria-errormessage|aria-keyshortcuts)$/
const CODE_PROP = /^(id|value|kind|type|key|icon|tone|variant|role|route|to|href|path|place|mode|tool|tools|className|class|cls|status|state|event|color|url|src|channel|command|accel|accelerator|role|ns|lang|locale|currency|unit|format|align|position|side|sel|selector|pattern|regex|match|test|area|tag|name_id|dataKey|field|sort|code|step|phase|page|view|tab|section|anchor|font|easing|curve|ease|shape|layout|style|theme|scheme|level|tier|stage|slot|keys|accept|mime|ext|method|endpoint|api|query|param|params|env|bundleId|appId|bundle|domain|host|origin|protocol|scheme|token|secret|hash|sha|cmd|args|argv|file|dir|folder|ext)$/
const SPANISH = /[áéíóúñü¿¡«»…]|\b(de|la|el|los|las|que|tu|tus|te|en|con|para|por|no|un|una|y|es|se|lo|al|del|sin|más|ya|hay|hoy|mi|me|su|sus|o|a)\b/i
const CODEY = /^[\w.:/#@$%{}()[\]=<>|&*+-]+$|var\(|^https?:|^[a-z]+(-[a-z]+)+$|cubic-bezier|rgba?\(|^\d|^[.#]?[a-z][\w-]*(\s+[.#]?[a-z][\w-]*)*\s*[{>~+]|^\s*$/
const IGNORE_CALLS = /^(console|log)\.|\.(querySelector\w*|getElementById|addEventListener|removeEventListener|getItem|setItem|removeItem|startsWith|endsWith|includes|split|replace|replaceAll|test|match|matchAll|closest|matches|setProperty|getPropertyValue|add|remove|toggle|contains|has|get|delete|setAttribute|getAttribute|removeAttribute|indexOf|lastIndexOf|send|invoke|on|once|off|emit|handle|removeHandler|removeListener|addListener|publish|subscribe|setSetting|setting|run|prepare|exec|all|pragma|search|localeCompare|padStart|padEnd|join|createElement|postMessage|open|fetch|warn|error|info|debug|trace|assert|keys|is)$|^(t|tr|say|tIn|msg|fetch|require|import|RegExp|URL|URLSearchParams|matchMedia|setTimeout|clearTimeout|structuredClone|Symbol|BigInt|Number|parseInt|parseFloat|encodeURIComponent|decodeURIComponent|encodeURI|cls|cx|classNames|clsx|css|keyframes|haptic|track|debug|log|err|warn|spawn|execFile|execFileSync|spawnSync|join|resolve|dirname|basename|existsSync|readFileSync|writeFileSync|mkdirSync|statSync|readdirSync|rmSync|setSetting|setting|bump|navigate|nav|go|emitEvent|event|ipcRenderer|pathOf|placePath|ApiError)$/
const WORD_RE = /\p{L}/u
const BRAND = /^(Faro|Mac|iPhone|Touch ID|Face ID|Actual|Actual Budget|Proton|Proton Mail|Proton Pass|ChatGPT|OpenAI|Anthropic|Claude|Kokoro|Tailscale|Keychain|macOS|iOS|Safari|Chrome|Mail|Electron|GitHub|Ollama|OpenRouter|Esc|Enter|Return|Tab|Space|Backspace|Delete|ArrowUp|ArrowDown|ArrowLeft|ArrowRight|Escape|Shift|Meta|Alt|Control|OK|SF Pro|Gmail|Google|Apple|WhatsApp|Telegram|Slack|Notion|Spotify|Zoom|Gemini|Mistral|Groq|DeepSeek|xAI|Grok|Llama|Qwen|Brave|Firefox|Arc|Edge|Plaid|Stripe|PayPal|Visa|Mastercard|Amex|USD|EUR|MCP|API|URL|JSON|SQL|IMAP|SMTP|HTTP|HTTPS|SSH|VPN|DNS|LLM|IA|AI|TTS|STT|Bearer|Basic|Authorization|Origin|Accept|Cookie|Location|Referer|Host|Range|Date|Error|TypeError|Fragment|Promise|Object|Array|String|Number|Boolean|Symbol|Map|Set|Infinity|NaN|Function|Math|Intl|Node|Element|Window|Document|Event|Image|Audio|Video|Blob|File|Buffer|Request|Response|Headers|Default|None|Unknown|Linux|Darwin|Windows|Helvetica|Arial|Menlo|Monaco|Inter|Georgia|Times|Courier|Lucía|Hermes|Mónica|Samantha|Paulina|Jorge|Monica|Nova|Coral|Alloy|Shimmer|Echo|Fable|Onyx|Sage|Ash|Ballad|Verse|Opus|Sonnet|Haiku)$/

const LOOSE = process.argv.includes('--loose')
const NO_ERRORS = process.argv.includes('--no-errors')
const SCAN = process.argv.includes('--scan')
const isVisibleCode = (s) => {
  // A template that starts with an expression (`${name}. Opciones`, `${label}: ${level}. Cambiar`): its words are
  // what follows the punctuation after it.
  const x = (s.startsWith('{}') ? s.replace(/\{\}/g, ' ').replace(/^[\s.,:;·—–-]+/, '') : s.replace(/\{\}/g, ' ')).trim()
  // --loose: also lowercase words («pulsar», «una tecla»), for a person to sort out file by file
  if (LOOSE && x.length > 2 && /^[a-záéíóúñü][a-záéíóúñü ]*$/u.test(x) && ((/\s/.test(x) && SPANISH.test(x)) || /[áéíóúñ]/.test(x) || /^[a-z]{3,}(ar|er|ir|ado|ada|ados|adas|ido|ida|ando|iendo|ción|mente)$/.test(x) || /^(hoy|ayer|semana|mes|meses|años?|nunca|siempre|pasos|cosas|ninguna|ninguno|todos|todas|nada|algo|otra|otro|unos|unas)$/.test(x))) return true
  if (x.length < 2 || !WORD_RE.test(x) || BRAND.test(x)) return false
  if (/^[A-ZÁÉÍÓÚÑ¿¡][a-záéíóúñü]+[.…!?:]?$/u.test(x)) return true
  if (CODEY.test(x)) return false
  if (/^[a-z0-9 _/.:-]+$/.test(x) && !SPANISH.test(` ${x} `.replace(/[_/.:-]/g, ' '))) return false // lowercase ascii without a Spanish word: an id
  if (/^[a-z][a-zA-Z0-9]*$/.test(x)) return false // camelCase id
  if (/^[A-Z0-9_]+$/.test(x)) return false // CONSTANT
  if (/^[\w-]+\.(ts|tsx|js|mjs|json|css|png|svg|webp|jpg|html|md|db|plist|sh|app)$/.test(x)) return false
  if (BRAND.test(x)) return false
  return SPANISH.test(x) || /^[A-ZÁÉÍÓÚÑ¿¡][\p{L}'’]+[.…!?:]?$/u.test(x) || (/\s/.test(x) && /^[A-ZÁÉÍÓÚÑ¿¡«]/u.test(x)) || /[áéíóúñ¿¡]/i.test(x)
}

// ── namespaces ──
function nsFor(rel) {
  const base = basename(rel).replace(/\.(tsx?|mts)$/, '')
  const area = rel.startsWith('server/') ? 'server' : rel.startsWith('desktop/') ? 'desktop' : 'ui'
  let ns = base.replace(/[-.](\w)/g, (_, c) => c.toUpperCase())
  ns = ns.charAt(0).toLowerCase() + ns.slice(1)
  // A few names that would repeat or read badly.
  const special = {
    'ui/src/components/chat/steps.ts': 'chatSteps',
    'ui/src/components/chat/turn.ts': 'chatTurn',
    'ui/src/components/chat/work.ts': 'chatWork',
    'ui/src/api/notifications.ts': 'notifications',
    'desktop/src/notifications.ts': 'notices',
    'desktop/src/notifications-core.ts': 'noticesCore',
    'server/src/api/http.ts': 'http',
    'server/src/tools/finance.ts': 'financeTools',
    'server/src/services/finance.ts': 'finance',
    'server/src/tools/browser.ts': 'browserTools',
    'server/src/api/browser.ts': 'browserApi',
    'server/src/tools/agents.ts': 'agentTools',
    'server/src/api/agents.ts': 'agentsApi',
    'server/src/agents/agents.ts': 'agents',
    'server/src/skills/index.ts': 'skills',
    'server/src/tools/mac.ts': 'macTools',
    'server/src/api/money.ts': 'moneyApi',
    'server/src/skills/tools.ts': 'skillTools',
    'server/src/tools/memory.ts': 'memoryTools',
    'server/src/memory/memory.ts': 'memory',
  }
  return { ns: special[rel] ?? ns, area }
}

// ── catalogs ──
const catDir = (area, lang) => join(ROOT, area === 'ui' ? 'ui/src/i18n' : area === 'server' ? 'server/src/i18n' : 'desktop/src/i18n', lang)
const quote = (s) => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n')}'`
function readCatalog(file) {
  if (!existsSync(file)) return new Map()
  const src = readFileSync(file, 'utf8')
  const map = new Map()
  for (const m of src.matchAll(/^ {2}(\w+): ('(?:[^'\\]|\\.)*'|\{[^\n]*\}),?$/gm)) {
    const raw = m[2]
    map.set(m[1], raw.startsWith('{') ? { raw } : eval(raw))
  }
  return map
}
function writeCatalog(file, map, header) {
  mkdirSync(dirname(file), { recursive: true })
  const body = [...map].map(([k, v]) => `  ${k}: ${typeof v === 'string' ? quote(v) : v.raw},`).join('\n')
  writeFileSync(file, `${header}export default {\n${body}\n}\n`)
}

function slug(text) {
  const words = text
    .replace(/\{(\w+)\}/g, ' $1 ')
    .replace(/<\/?\w+>/g, ' ')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^A-Za-z0-9 ]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
  let out = ''
  for (const w of words) {
    const piece = out ? w.charAt(0).toUpperCase() + w.slice(1).toLowerCase() : w.toLowerCase()
    if (out && out.length + piece.length > 28) break
    out += piece
  }
  if (!out) out = 'txt'
  if (/^\d/.test(out)) out = `n${out}`
  return out
}

// ── JSX text, as React reads it ──
const ENTITIES = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”', hellip: '…', mdash: '—', ndash: '–', middot: '·', laquo: '«', raquo: '»', rsaquo: '›', lsaquo: '‹', thinsp: ' ', zwj: '‍', copy: '©', times: '×', larr: '←', rarr: '→', uarr: '↑', darr: '↓' }
const decode = (s) => s.replace(/&(#x?[0-9a-f]+|\w+);/gi, (all, e) => (e[0] === '#' ? String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)) : ENTITIES[e] ?? all))
function jsxText(value) {
  const lines = value.split(/\r\n|\n|\r/)
  let last = 0
  lines.forEach((l, i) => /[^ \t]/.test(l) && (last = i))
  let str = ''
  lines.forEach((line, i) => {
    let s = line.replace(/\t/g, ' ')
    if (i !== 0) s = s.replace(/^[ ]+/, '')
    if (i !== lines.length - 1) s = s.replace(/[ ]+$/, '')
    if (s) {
      if (i !== last) s += ' '
      str += s
    }
  })
  return decode(str)
}

// ── one file ──
function process1(file, en, out) {
  const abs = join(ROOT, file)
  const rel = relative(ROOT, abs)
  const src = readFileSync(abs, 'utf8')
  const { ns, area } = nsFor(rel)
  const mode = area === 'server' ? 'sinks' : 'visible'
  const ast = parseAst(src, { lang: rel.endsWith('x') ? 'tsx' : 'ts' }, rel)
  const esFile = join(catDir(area, 'es'), `${ns}.ts`)
  const esCat = out.catalogs.get(esFile) ?? readCatalog(esFile)
  out.catalogs.set(esFile, esCat)
  const byText = new Map([...esCat].filter(([, v]) => typeof v === 'string').map(([k, v]) => [v, k]))
  const hints = new Map()
  const keyFor = (text, node) => {
    // --scan (scripts/i18n-scan.mjs): every fixed text counts, also one the catalog already has elsewhere
    if (SCAN) out.fresh.push({ ns, key: byText.get(text) ?? slug(text), text, file: rel, area, line: node?.start !== undefined ? src.slice(0, node.start).split('\n').length : undefined })
    if (byText.has(text)) return byText.get(text)
    const hint = node && hints.get(node)
    const base = hint ? hint.replace(/[^A-Za-z0-9]+(\w)/g, (_, c) => c.toUpperCase()).replace(/[^A-Za-z0-9]/g, '').replace(/^\d/, 'n$&') : slug(text)
    let k = base
    let i = 2
    while (esCat.has(k) && esCat.get(k) !== text) k = `${base}${i++}`
    esCat.set(k, text)
    byText.set(text, k)
    if (!SCAN) out.fresh.push({ ns, key: k, text, file: rel, area })
    return k
  }
  const skip = (k) => en && en.get(`${ns}.${k}`) === '-'
  const edits = []
  let usesT = false
  let usesTr = false
  const S = (n) => src.slice(n.start, n.end)
  const literal = (n) => (n?.type === 'Literal' && typeof n.value === 'string' ? n.value : undefined)
  // A file with its own `t` (a date, a loop variable) gets the functions under another name.
  const bound = new Set()
  ;(function scanIds(x) {
    if (!x || typeof x.type !== 'string') return
    if (x.type === 'Identifier') bound.add(x.name)
    for (const k in x) {
      if (k === 'start' || k === 'end') continue
      const v = x[k]
      if (Array.isArray(v)) v.forEach(scanIds)
      else if (v && typeof v === 'object') scanIds(v)
    }
  })(ast)
  const imported = (name) => src.match(new RegExp(`import \\{[^}]*\\b${name}(?: as (\\w+))?\\b[^}]*\\} from '[^']*i18n/(?:index|rich)\\.ts'`))
  const pick = (name, alias) => {
    const m = imported(name)
    if (m) return m[1] ?? name
    return bound.has(name) ? alias : name
  }
  const T = pick('t', 'tx')
  const TR = pick('tr', 'trx')
  const SAY = pick('say', 'sayx')
  const consumed = new Set()

  /** Placeholder names for expressions: `name` for x.name, `money` for money(x), else v. */
  const names = (exprs) => {
    const used = new Set()
    return exprs.map((e) => {
      let x = e
      while (x && /^(ChainExpression|TSNonNullExpression|TSAsExpression|ParenthesizedExpression|AwaitExpression)$/.test(x.type)) x = x.expression ?? x.argument
      let n = x?.type === 'Identifier' ? x.name : x?.type === 'MemberExpression' && !x.computed ? x.property.name : x?.type === 'CallExpression' ? (x.callee.type === 'Identifier' ? x.callee.name : x.callee.property?.name) : undefined
      if (!n || !/^\w+$/.test(n) || n === 'length') n = n === 'length' ? 'n' : 'v'
      let m = n
      let i = 2
      while (used.has(m)) m = `${n}${i++}`
      used.add(m)
      return { name: m, shorthand: x?.type === 'Identifier' && x === e && x.name === m }
    })
  }
  // Nested rewriting: an edit's builder renders sub-ranges with the edits inside them applied.
  const render = (start, end) => {
    const inner = edits.filter((e) => e.start >= start && e.end <= end && !(e.start === start && e.end === end)).sort((a, b) => a.start - b.start)
    let s = ''
    let at = start
    for (const e of inner) {
      if (e.start < at) continue
      s += src.slice(at, e.start) + e.build()
      at = e.end
    }
    return s + src.slice(at, end)
  }
  const paramsObj = (exprs) => {
    const ns_ = names(exprs)
    return `{ ${exprs.map((e, i) => (ns_[i].shorthand ? ns_[i].name : `${ns_[i].name}: ${render(e.start, e.end)}`)).join(', ')} }`
  }
  const call = (fn, k, exprs) => (exprs.length ? `${fn}('${ns}.${k}', ${paramsObj(exprs)})` : `${fn}('${ns}.${k}')`)

  /** A string literal or template as a message: the text with {names}, or undefined. */
  const asMessage = (n) => {
    if (n.type === 'Literal' && typeof n.value === 'string') return { text: n.value, exprs: [] }
    if (n.type === 'TemplateLiteral') {
      const nm = names(n.expressions)
      let text = ''
      n.quasis.forEach((q, i) => {
        text += q.value.cooked ?? q.value.raw
        if (i < n.expressions.length) text += `{${nm[i].name}}`
      })
      return { text, exprs: n.expressions }
    }
  }
  const addLiteral = (n, fn = SAY) => {
    const m = asMessage(n)
    if (!m) return false
    const probe = m.text.replace(/\{\w+\}/g, '{}')
    if (!isVisibleCode(probe)) return false
    if (m.text.includes('\n') && mode !== 'sinks' && m.text.length > 400) return false
    const k = keyFor(m.text, n)
    if (skip(k)) return true
    if (fn === T) usesT = true
    edits.push({ start: n.start, end: n.end, build: () => call(fn, k, m.exprs) })
    return true
  }

  // ── JSX children runs ──
  const SIMPLE_INLINE = /^(b|strong|em|i|a|span|code|kbd|mark|u|small|s|q|abbr|cite|dfn|sup|sub|time)$/
  const hasWords = (n) => {
    let found = false
    const w = (x) => {
      if (!x || typeof x.type !== 'string' || found) return
      if (x.type === 'Literal' && typeof x.value === 'string' && WORD_RE.test(x.value)) return void (found = true)
      if (x.type === 'TemplateLiteral' && x.quasis.some((q) => WORD_RE.test(q.value.cooked ?? ''))) return void (found = true)
      if (/^JSX/.test(x.type)) return void (found = true)
      for (const k in x) if (k !== 'start' && k !== 'end') (Array.isArray(x[k]) ? x[k].forEach(w) : x[k] && typeof x[k] === 'object' && w(x[k]))
    }
    w(n)
    return found
  }
  const simpleExpr = (c) => c.type === 'JSXExpressionContainer' && c.expression.type !== 'JSXEmptyExpression' && !/^(ConditionalExpression|LogicalExpression|ArrowFunctionExpression|FunctionExpression|ArrayExpression|ObjectExpression)$/.test(c.expression.type) && !hasWords(c.expression)
  const taggable = (c) => {
    if (c.type !== 'JSXElement' || c.openingElement.selfClosing || !c.closingElement) return false
    const nm = c.openingElement.name
    if (nm.type !== 'JSXIdentifier' || !SIMPLE_INLINE.test(nm.name)) return false
    if (c.openingElement.attributes.some((a) => a.type === 'JSXAttribute' && literal(a.value) && VISIBLE_ATTR.test(a.name.name?.name ?? a.name.name))) return false
    return c.children.length > 0 && c.children.every((k) => (k.type === 'JSXText' && WORD_RE.test(k.value)) || simpleExpr(k)) && c.children.some((k) => k.type === 'JSXText' && jsxText(k.value).trim())
  }
  const doRun = (run) => {
    // trim whitespace-only texts at both ends
    while (run.length && run[0].type === 'JSXText' && !jsxText(run[0].value).trim()) run.shift()
    while (run.length && run.at(-1).type === 'JSXText' && !jsxText(run.at(-1).value).trim()) run.pop()
    // an expression at an end belongs to the sentence only if the text touches it on the same line
    const trimEnds = () => {
      let changed = true
      while (changed && run.length) {
        changed = false
        while (run.length && run[0].type === 'JSXText' && !jsxText(run[0].value).trim()) (run.shift(), (changed = true))
        while (run.length && run.at(-1).type === 'JSXText' && !jsxText(run.at(-1).value).trim()) (run.pop(), (changed = true))
        if (run.length > 1 && run[0].type !== 'JSXText' && run[1].type === 'JSXText' && /^[ \t]*[\r\n]/.test(run[1].value)) (run.shift(), (changed = true))
        if (run.length > 1 && run.at(-1).type !== 'JSXText' && run.at(-2).type === 'JSXText' && /[\r\n][ \t]*$/.test(run.at(-2).value)) (run.pop(), (changed = true))
      }
    }
    trimEnds()
    if (!run.some((c) => c.type === 'JSXText' && WORD_RE.test(jsxText(c.value)))) return
    if (run.length === 1 && BRAND.test(jsxText(run[0].value).trim())) return
    // a lone expression at an end is not part of the sentence unless text touches it on the same line
    let text = ''
    const exprs = []
    const tags = []
    const exprNames = names(run.flatMap((c) => (c.type === 'JSXExpressionContainer' ? [c.expression] : c.type === 'JSXElement' ? c.children.filter((k) => k.type === 'JSXExpressionContainer').map((k) => k.expression) : [])))
    let ei = 0
    const tagCount = {}
    for (const c of run) {
      if (c.type === 'JSXText') text += jsxText(c.value)
      else if (c.type === 'JSXExpressionContainer') {
        text += `{${exprNames[ei].name}}`
        exprs.push({ e: c.expression, name: exprNames[ei++].name })
      } else {
        const nm = c.openingElement.name.name
        tagCount[nm] = (tagCount[nm] ?? 0) + 1
        const tag = tagCount[nm] > 1 ? `${nm}${tagCount[nm]}` : nm
        let inner = ''
        for (const k of c.children) {
          if (k.type === 'JSXText') inner += jsxText(k.value)
          else {
            inner += `{${exprNames[ei].name}}`
            exprs.push({ e: k.expression, name: exprNames[ei++].name })
          }
        }
        text += `<${tag}>${inner}</${tag}>`
        tags.push({ tag, open: S(c.openingElement), close: S(c.closingElement) })
      }
    }
    const lead = /^\s/.test(text) && !/^\s*$/.test(text)
    const trail = /\s$/.test(text)
    const msgText = text.trim()
    if (!WORD_RE.test(msgText.replace(/\{\w+\}/g, '').replace(/<\/?\w+>/g, ''))) return
    if (CODEY.test(msgText) && !SPANISH.test(msgText) && !/^[A-ZÁÉÍÓÚÑ¿¡][a-záéíóúñü]+[.…!?:]?$/u.test(msgText)) return
    const k = keyFor(msgText, run[0])
    if (skip(k)) return
    for (const c of run) consumed.add(c)
    const start = run[0].start
    const end = run.at(-1).end
    edits.push({
      start,
      end,
      build: () => {
        const params = exprs.length ? `{ ${exprs.map((x) => (x.e.type === 'Identifier' && x.e.name === x.name ? x.name : `${x.name}: ${render(x.e.start, x.e.end)}`)).join(', ')} }` : undefined
        let expr
        if (!tags.length && !exprs.length) {
          usesT = true
          expr = `{${T}('${ns}.${k}')}`
        } else {
          usesTr = true
          const tagFns = tags.length ? `{ ${tags.map((g) => `${g.tag}: (s) => ${g.open}{s}${g.close}`).join(', ')} }` : undefined
          expr = `{${TR}('${ns}.${k}', ${params ?? 'undefined'}${tagFns ? `, ${tagFns}` : ''})}`
        }
        return `${lead ? "{' '}" : ''}${expr}${trail ? "{' '}" : ''}`
      },
    })
  }

  const walk = (n, parent) => {
    if (!n || typeof n.type !== 'string') return
    if (/^(ImportDeclaration|ExportAllDeclaration|TSLiteralType|TSImportType|TSTypeAnnotation|TSTypeAliasDeclaration|TSInterfaceDeclaration|TSTypeReference|TSModuleDeclaration|TSEnumDeclaration|TaggedTemplateExpression)$/.test(n.type)) return
    if (n.type === 'ExportNamedDeclaration' && n.source) return
    if (n.type === 'ExpressionStatement' && n.directive) return
    // `const TXT = { clave: 'texto' }` (the tables of this round): the table's own names become the keys.
    if (n.type === 'VariableDeclarator' && /^TXT/.test(n.id?.name ?? '')) {
      let init = n.init
      while (init && /^(TSAsExpression|TSSatisfiesExpression|ParenthesizedExpression)$/.test(init.type)) init = init.expression
      for (const p of init?.type === 'ObjectExpression' ? init.properties : []) {
        const kn = p.key?.type === 'Identifier' ? p.key.name : literal(p.key)
        if (!kn) continue
        let v = p.value
        if (v?.type === 'ArrowFunctionExpression' && v.body?.type !== 'BlockStatement') v = v.body
        if (v?.type === 'Literal' || v?.type === 'TemplateLiteral') hints.set(v, kn)
        if (v?.type === 'ArrayExpression') v.elements.forEach((e, i) => e && hints.set(e, `${kn}${i + 1}`))
      }
    }
    if (mode === 'sinks') {
      // `const TXT = { … }`: the tables of this round hold what she reads, on the server too
      if ((n.type === 'Literal' || n.type === 'TemplateLiteral') && hints.has(n)) return void addLiteral(n)
      // UserError('…'), notifications.send({ title, body }), activity.add(…, …, '…'), describe → { title }
      // --no-errors: a file whose errors the model reads (tool results), not her; those stay in Spanish (06 §6 M7)
      if (n.type === 'NewExpression' && n.callee.name === 'UserError' && n.arguments[0] && !NO_ERRORS) addLiteral(n.arguments[0])
      if (n.type === 'CallExpression' && n.callee.type === 'MemberExpression') {
        const name = S(n.callee.object).split('.').pop() + '.' + (n.callee.property.name ?? '')
        if (/^(notifications\.send|notifications\.add|app\.notify|notices\.send)$/.test(name)) for (const p of n.arguments[0]?.properties ?? []) if (/^(title|body)$/.test(p.key?.name)) addLiteral(p.value)
        if (name === 'activity.add' && n.arguments[2]) addLiteral(n.arguments[2])
      }
      if (n.type === 'Property' && n.key?.name === 'title' && /tool:\s*'|describe/.test(src.slice(Math.max(0, n.start - 240), n.start))) addLiteral(n.value)
    } else {
      if (n.type === 'JSXElement' || n.type === 'JSXFragment') {
        let run = []
        const flush = () => {
          if (run.length) doRun(run)
          run = []
        }
        for (const c of n.children) {
          if (c.type === 'JSXText' || simpleExpr(c) || taggable(c)) {
            if (c.type === 'JSXText' && /\n\s*$/.test(c.value) && /^\s*\n/.test(c.value) && run.length && !jsxText(c.value).trim()) {
              // a line break between pieces: still the same sentence only if both sides are text-ish
              run.push(c)
              continue
            }
            run.push(c)
          } else flush()
        }
        flush()
        if (n.type === 'JSXElement') walk(n.openingElement, n)
        for (const c of n.children) if (c.type !== 'JSXText' && !consumed.has(c)) walk(c, n)
        return
      }
      if (n.type === 'JSXAttribute') {
        const name = n.name.name?.name ?? n.name.name
        if (CODE_ATTR.test(name)) return
        const v = n.value
        if (v?.type === 'Literal' && typeof v.value === 'string') {
          const ok = VISIBLE_ATTR.test(name) ? WORD_RE.test(v.value) && !BRAND.test(v.value.trim()) : isVisibleCode(v.value)
          if (ok) {
            const k = keyFor(v.value, v)
            if (!skip(k)) {
              usesT = true
              edits.push({ start: v.start, end: v.end, build: () => `{${T}('${ns}.${k}')}` })
            }
          }
          return
        }
        if (v?.type === 'JSXExpressionContainer') return walk(v.expression, n)
        return
      }
      if (n.type === 'CallExpression') {
        const cal = n.callee.type === 'MemberExpression' ? `${S(n.callee.object).split('.').pop()}.${n.callee.property.name ?? ''}` : n.callee.name ?? ''
        // an ignored call's arguments are data (a selector, a key, a separator); what it is called on is not
        if (IGNORE_CALLS.test(cal)) return void (n.callee.type === 'MemberExpression' && walk(n.callee.object, n))
      }
      if (n.type === 'NewExpression' && /^(RegExp|URL|URLSearchParams|Intl\.\w+|Date|Map|Set|WebSocket|Worker|Blob|File|Request|Headers|Response|Event|CustomEvent|KeyboardEvent|MouseEvent|ResizeObserver|MutationObserver|IntersectionObserver)$/.test(S(n.callee))) return
      if (n.type === 'BinaryExpression' && /^([!=]==?|in|instanceof)$/.test(n.operator)) return
      if (n.type === 'SwitchCase') {
        for (const c of n.consequent) walk(c, n)
        return
      }
      if (n.type === 'MemberExpression' && n.computed && literal(n.property) !== undefined) return walk(n.object, n)
      if (n.type === 'Property') {
        const keyName = n.key?.type === 'Identifier' ? n.key.name : literal(n.key)
        // A code-like key (`kind`, `type`, `tools`, `tone = '…'`) holds data; its value still counts when it is a table
        // of this round (`const TXT = { page: '…' }`), an object of its own (`event: { did: '…' }`) or a function
        // that returns words (`type: (s) => \`escribir «…»\``).
        if (!n.computed && keyName && CODE_PROP.test(keyName)) {
          let v = n.value
          while (v && /^(TSAsExpression|TSSatisfiesExpression|ParenthesizedExpression)$/.test(v.type)) v = v.expression
          if (v && (hints.has(v) || /^(ObjectExpression|ArrowFunctionExpression|FunctionExpression)$/.test(v.type))) return walk(v, n)
          return
        }
        if (n.computed) walk(n.key, n)
        return walk(n.value, n)
      }
      if (n.type === 'Literal' || n.type === 'TemplateLiteral') {
        if (addLiteral(n, T)) {
          if (n.type === 'TemplateLiteral') for (const e of n.expressions) walk(e, n)
          return
        }
        if (n.type === 'Literal') return
      }
    }
    for (const k in n) {
      if (k === 'start' || k === 'end' || k === 'type') continue
      const v = n[k]
      if (Array.isArray(v)) v.forEach((x) => walk(x, n))
      else if (v && typeof v === 'object') walk(v, n)
    }
  }
  walk(ast, null)
  if (!edits.length) return
  if (DRY) return
  // top-level edits only; nested ones are applied by their parent's builder
  const top = edits.filter((e) => !edits.some((o) => o !== e && o.start <= e.start && o.end >= e.end && !(o.start === e.start && o.end === e.end)))
  top.sort((a, b) => b.start - a.start)
  let next = src
  let shift = 0
  const lastImport0 = ast.body.filter((b) => b.type === 'ImportDeclaration').at(-1)
  for (const e of top) {
    const built = e.build()
    if (lastImport0 && e.end <= lastImport0.start) shift += built.length - (e.end - e.start)
    next = next.slice(0, e.start) + built + next.slice(e.end)
  }
  // imports, after the file's last import (nothing before it was edited)
  const lastImport = ast.body.filter((b) => b.type === 'ImportDeclaration').at(-1)
  const importAt = lastImport ? lastImport.end + shift : 0
  const fns = []
  if (mode === 'sinks') fns.push(SAY === 'say' ? 'say' : `say as ${SAY}`)
  else if (usesT) fns.push(T === 't' ? 't' : `t as ${T}`)
  const relTo = (target) => {
    let r = relative(dirname(abs), join(ROOT, target)).replace(/\\/g, '/')
    if (!r.startsWith('.')) r = `./${r}`
    return r
  }
  const lines = []
  const iRoot = area === 'ui' ? 'ui/src/i18n' : area === 'server' ? 'server/src/i18n' : 'desktop/src/i18n'
  if (fns.length && !imported(mode === 'sinks' ? 'say' : 't')) lines.push(`import { ${fns.join(', ')} } from '${relTo(`${iRoot}/index.ts`)}'`)
  if (usesTr && !imported('tr')) lines.push(`import { ${TR === 'tr' ? 'tr' : `tr as ${TR}`} } from '${relTo(`${iRoot}/rich.ts`)}'`)
  if (lines.length) next = importAt ? next.slice(0, importAt) + '\n' + lines.join('\n') + next.slice(importAt) : lines.join('\n') + '\n' + next
  writeFileSync(abs, next)
  out.changed.push(rel)
}

// ── main ──
const en = new Map()
if (EN_FILE) {
  for (const line of readFileSync(EN_FILE, 'utf8').split('\n')) {
    const tab = line.indexOf('\t')
    if (tab > 0) en.set(line.slice(0, tab).trim(), line.slice(tab + 1))
  }
}
const out = { catalogs: new Map(), fresh: [], changed: [] }
for (const f of FILES) process1(f, en, out)
if (DRY) {
  if (argv.includes('--json')) console.log(JSON.stringify(out.fresh))
  else for (const x of out.fresh) console.log(`${x.ns}.${x.key}\t${x.text.replace(/\n/g, '\\n')}`)
  process.exit(0)
}
if (APPLY) {
  const missing = []
  for (const [file, map] of out.catalogs) {
    // drop the texts that stayed in the code
    for (const [k] of map) if (en.get(`${basename(file, '.ts')}.${k}`) === '-') map.delete(k)
    writeCatalog(file, map, '')
    const enFile = file.replace(/\/es\/([^/]+)$/, '/en/$1')
    const enCat = readCatalog(enFile)
    const ns = basename(file, '.ts')
    for (const [k, v] of map) {
      if (enCat.has(k)) continue
      const e = en.get(`${ns}.${k}`)
      if (e === undefined) {
        missing.push(`${ns}.${k}\t${typeof v === 'string' ? v : v.raw}`)
        continue
      }
      enCat.set(k, e.startsWith('@') ? { raw: e.slice(1) } : e.replace(/\\n/g, '\n'))
    }
    for (const [k] of enCat) if (!map.has(k)) enCat.delete(k)
    writeCatalog(enFile, enCat, '')
  }
  console.log(`changed ${out.changed.length} files, ${out.fresh.length} new keys`)
  if (missing.length) {
    console.log(`missing English (${missing.length}):`)
    for (const m of missing) console.log(m)
  }
}
