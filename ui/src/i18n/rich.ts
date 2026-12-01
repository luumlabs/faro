import { createElement, Fragment, type ReactNode } from 'react'
import { splitTags, type Params } from './core.ts'
import { t, type Key } from './index.ts'

/**
 * A sentence with emphasis, a link or a live value inside, as one message: «Escribe <b>{frase}</b> para confirmar».
 * Strings and numbers fill their {holes} as t() does; anything else (an element, a component) is placed where its
 * {hole} is. Each <tag> is painted by the function of the same name; never HTML. A tag without one stays plain.
 */
export function tr(key: Key, params?: Record<string, ReactNode>, tags?: Record<string, (s: ReactNode) => ReactNode>): ReactNode {
  const plain: Params = {}
  const nodes: Record<string, ReactNode> = {}
  for (const [k, v] of Object.entries(params ?? {})) {
    if (typeof v === 'string' || typeof v === 'number') plain[k] = v
    else if (v === null || v === undefined || typeof v === 'boolean') plain[k] = ''
    else nodes[k] = v
  }
  const text = t(key, plain)
  const fill = (s: string): ReactNode[] =>
    s
      .split(/\{(\w+)\}/)
      .map((part, i) => (i % 2 ? (part in nodes ? nodes[part] : `{${part}}`) : part))
      .filter((p) => p !== '')
  const parts = splitTags(text).flatMap((p): ReactNode[] => {
    if (typeof p === 'string') return fill(p)
    const inner = createElement(Fragment, null, ...fill(p.text))
    return [tags?.[p.tag] ? tags[p.tag]!(inner) : inner]
  })
  return createElement(Fragment, null, ...parts)
}
