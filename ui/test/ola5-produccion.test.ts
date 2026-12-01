import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = join(import.meta.dirname, '..')
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8')

describe('Ola 5 — rendimiento, code splitting y accesibilidad visual', () => {
  it('carga diferida (React.lazy + Suspense) para Ajustes, Finanzas, Pair y Welcome, y difiere montaje de Finanzas', () => {
    const app = read('src/App.tsx')
    assert.match(app, /const Ajustes = lazy\(\(\) => import\('\.\/views\/Ajustes\.tsx'\)/)
    assert.match(app, /const loadFinanzas = \(\) => import\('\.\/views\/Finanzas\.tsx'\)/)
    assert.match(app, /const Finanzas = lazy\(loadFinanzas\)/)
    assert.match(app, /const Pair = lazy\(\(\) => import\('\.\/views\/Pair\.tsx'\)/)
    assert.match(app, /const Welcome = lazy\(\(\) => import\('\.\/views\/Welcome\.tsx'\)/)
    assert.match(app, /<Suspense fallback=\{null\}>[\s\S]*<Finanzas \/>/)
    assert.match(app, /<Suspense fallback=\{null\}>[\s\S]*<Ajustes /)
    // Pre-mounts only Faro chat after 1.8s; keeps Finanzas unmounted until visited so /api/banking is deferred.
    assert.doesNotMatch(app, /setTimeout\(\(\) => setMounted\(\['bitacora',\s*'faro',\s*'finanzas'\]\)/)
    assert.match(app, /setMounted\(\(m\) => \(m\.includes\('faro'\) \? m : \[\.\.\.m, 'faro'\]\)\)/)
  })

  it('pausa las animaciones SMIL de SkyBirds cuando su vista no está activa', () => {
    const app = read('src/App.tsx')
    const birds = read('src/art/SkyBirds.tsx')
    const motion = read('src/art/sky-motion.ts')
    assert.match(motion, /export const ViewActiveContext = createContext<boolean>\(true\)/)
    assert.match(app, /<ViewActiveContext\.Provider value=\{isActive && !reconnecting\}>/)
    assert.match(birds, /const viewActive = useContext\(ViewActiveContext\)/)
    assert.match(birds, /\{!reduced && viewActive && \(\s*<animate/)
  })

  it('coalesce de browser.frame a un commit por frame de animación y limpieza al desconectar', () => {
    const store = read('src/api/store.ts')
    assert.match(store, /const pendingFrames = new Map<string, State\['frames'\]\[string\]>\(\)/)
    assert.match(store, /const commitFrames = rafCoalesce\(\(\) => \{/)
    assert.match(store, /case 'browser\.frame':[\s\S]*pendingFrames\.set\(e\.sessionKey,[\s\S]*commitFrames\(\)/)
    assert.match(store, /commitFrames\.cancel\(\)[\s\S]*pendingFrames\.clear\(\)/)
  })

  it('Slides.tsx evita recorrer todas las conversaciones cuando el mensaje trae conversationId directo', () => {
    const slides = read('src/chat/Slides.tsx')
    assert.match(slides, /const directConversationId = \(message as \{ conversationId\?: string \} \| undefined\)\?\.conversationId/)
    assert.match(slides, /if \(directConversationId\) return directConversationId/)
  })

  it('cards.css no anima filter: blur() en .notice y base.css soporta prefers-reduced-transparency', () => {
    const cards = read('src/styles/cards.css')
    const base = read('src/styles/base.css')
    const noticeIn = cards.match(/@keyframes notice-in \{[\s\S]*?\n\}/)?.[0] ?? ''
    const noticeOut = cards.match(/@keyframes notice-out \{[\s\S]*?\n\}/)?.[0] ?? ''
    assert.ok(noticeIn.length > 0 && noticeOut.length > 0, 'notice keyframes exist')
    assert.doesNotMatch(noticeIn, /filter:\s*blur/)
    assert.doesNotMatch(noticeOut, /filter:\s*blur/)
    assert.match(base, /@media \(prefers-reduced-transparency: reduce\)/)
  })
})
