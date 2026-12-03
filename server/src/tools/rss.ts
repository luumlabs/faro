import { DOMParser } from '@xmldom/xmldom'

/** Only immediate RSS fields are metadata. HTML, CDATA or comments in a description may themselves name a title or date. */
export function rssItems(xml: string, limit: number) {
  if (xml.length > 1_500_000 || /<!DOCTYPE/i.test(xml)) throw new SyntaxError('Unexpected RSS document')
  const parser = new DOMParser({ onError: () => { throw new SyntaxError('Invalid RSS document') } })
  const root = parser.parseFromString(xml, 'application/xml').documentElement
  if (root?.tagName !== 'rss') throw new SyntaxError('Expected a publisher RSS feed')
  const channel = Array.from(root.children).find(e => e.tagName === 'channel')
  const items: { title: string; link: string; description: string; pubDate: string; source: string; sourceUrl: string }[] = []
  if (!channel) return items
  for (const item of Array.from(channel.children)) {
    if (item.tagName !== 'item') continue
    const result = { title: '', link: '', description: '', pubDate: '', source: '', sourceUrl: '' }
    for (const child of Array.from(item.children)) {
      const tag = child.tagName
      if (tag !== 'title' && tag !== 'link' && tag !== 'description' && tag !== 'pubDate' && tag !== 'source') continue
      // Conflicting duplicates do not get to replace an earlier field.
      if (!result[tag]) {
        result[tag] = Array.from(child.childNodes).filter(node => node.nodeType === 3 || node.nodeType === 4)
          .map(node => node.nodeValue).join('').trim()
        if (tag === 'source') result.sourceUrl = child.getAttribute('url') ?? ''
      }
    }
    items.push(result)
    if (items.length >= limit) break
  }
  return items
}
