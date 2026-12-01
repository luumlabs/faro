import { memo, useMemo } from 'react'
import { splitProse } from '../components/chat/prose.ts'
import { closeMarkdown } from '../components/chat/steps.ts'
import { markdownHtml } from '../components/markdown.ts'

/*
 * What Faro says: text on the paper, from Markdown, through the one sanitizer (components/markdown.ts). This is the
 * only place in the conversation where outside words become HTML (ui/test/markdown-policy.test.ts keeps it so).
 *
 * An answer is drawn in parts (components/chat/prose.ts): while it is being written only the last part is rendered
 * again, and when the reply in flight becomes a stored message with the same words nothing is rebuilt.
 */

const Part = memo(function Part({ text }: { text: string }) {
  const html = useMemo(() => markdownHtml(text), [text])
  return <div className="prose-part" dangerouslySetInnerHTML={{ __html: html }} />
})

/** `messageId`: the answer's own message, as `data-message`, so words she selects in it can say where they came from. */
export const Prose = memo(function Prose({ text, writing = false, className = '', messageId }: { text: string; writing?: boolean; className?: string; messageId?: string }) {
  const parts = useMemo(() => splitProse(text), [text])
  return (
    <div className={`prose selectable${className ? ` ${className}` : ''}`} data-message={messageId}>
      {parts.map((part, i) => (
        // A reply cut mid-word never shows raw markers («**Los…»): what it left open is closed while it is written.
        <Part key={i} text={writing && i === parts.length - 1 ? closeMarkdown(part) : part} />
      ))}
    </div>
  )
})
