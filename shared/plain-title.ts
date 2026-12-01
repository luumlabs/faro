/*
 * A chat's title is plain words: the sessions list and the chat's header show it as text, never as Markdown. What an
 * agent wrote and stands as a title (its hello in a chat with no title yet, a reason it gave, a routine it named) is
 * read without its marks: «Hola. Soy **Rumbo**: tus viajes…» is «Hola. Soy Rumbo: tus viajes…». A mark that a
 * clipped line cut in half («Soy **Rum») goes too. Her own words name a chat as she typed them, and are not passed
 * through here.
 */

/** Text without the marks of Markdown, on one line. A text that is nothing but marks stays as it was. */
export function plainTitle(text: string): string {
  const plain = text
    // The fences of a block of code, a picture's or a link's words without its address.
    .replace(/```[^\n]*/g, ' ')
    .replace(/!?\[([^\]\n]*)\]\([^)\n]*\)/g, '$1')
    // What opens a line: a heading, a quote, the mark of a list.
    .replace(/^[ \t]*(?:#{1,6}|>+|[-*+]|\d{1,3}[.)])[ \t]+/gm, '')
    // Bold and struck; then italics (an underscore inside a word, as in a file's name, is no mark), then code.
    .replace(/(\*\*|__|~~)(?=\S)([^\n]*?\S)\1/g, '$2')
    .replace(/(^|[^\p{L}\p{N}_])_(?=\S)([^_\n]*?\S)_(?![\p{L}\p{N}_])/gu, '$1$2')
    .replace(/\*(?=\S)([^*\n]*?\S)\*/g, '$1')
    .replace(/`([^`\n]+)`/g, '$1')
    // A mark left alone.
    .replace(/\*\*|~~|`+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return plain || text.replace(/\s+/g, ' ').trim()
}
