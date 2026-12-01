import { vaultChatFields, type VaultChatFields } from '../../../shared/vault-chat.ts'

/** Local parsing only. A document can contain notes, but it must identify one unambiguous account. */
export function credentialFileFields(text: string): VaultChatFields {
  const trimmed = text.trim()
  if (trimmed.startsWith('{') || /^```json\s/i.test(trimmed)) return vaultChatFields(trimmed)
  // Preserve the established compact chat format. Markdown documents use one field per line below.
  if (!/[\r\n]/.test(trimmed) && !/^\s*[-*]/.test(trimmed)) return vaultChatFields(trimmed)
  const fields: VaultChatFields = {}
  const seen = new Set<keyof VaultChatFields>()
  const names: Record<string, Exclude<keyof VaultChatFields, 'authMethod'>> = {
    sitio: 'domain', pagina: 'domain', web: 'domain', dominio: 'domain', domain: 'domain', site: 'domain', url: 'domain',
    'inicio de sesion': 'domain', login: 'domain', 'sign in': 'domain',
    usuario: 'username', correo: 'username', email: 'username', username: 'username', user: 'username',
    'usuario / correo': 'username', 'usuario/correo': 'username', 'usuario / email': 'username', 'username / email': 'username',
    contrasena: 'password', password: 'password', passphrase: 'password', clave: 'password',
    nombre: 'label', name: 'label', etiqueta: 'label', label: 'label',
  }
  for (const line of text.split(/\r?\n/)) {
    // Strip decoration on the label, never punctuation or markdown inside the value.
    const normalized = line.replace(/^\s*[-*]\s+/, '').replace(/^\s*\*\*([^\n:*]+):?\*\*\s*:?\s*/, '$1: ')
    const match = /^\s*([^:=\n]{1,60})\s*[:=]\s*(.*)$/.exec(normalized)
    if (!match) continue
    const key = names[match[1]!.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase().trim()]
    if (!key) continue
    if (seen.has(key)) return {} // Duplicate labels are ambiguous, even if their values happen to match.
    seen.add(key)
    let value = match[2]!.trim()
    if (!value) return {}
    const closing: Record<string, string> = { '`': '`', '"': '"', "'": "'", '«': '»', '“': '”' }
    const close = closing[value[0]!]
    if (close) {
      if (!value.endsWith(close) || value.length < 3) return {}
      value = value.slice(1, -1)
    }
    if (key === 'domain') value = /^\[[^\]]+\]\((https?:\/\/[^\s)]+)\)$/.exec(value)?.[1] ?? /^<(https?:\/\/[^\s<>]+)>$/.exec(value)?.[1] ?? value
    fields[key] = value
  }
  const previous = vaultChatFields(text)
  if (!fields.domain && previous.domain) fields.domain = previous.domain
  return seen.size ? fields : previous
}
