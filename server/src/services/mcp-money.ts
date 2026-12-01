import { MCP_CATALOG } from './mcp-catalog.ts'

/** Connectors that charge, pay or refund: their actions count as money for the gate. */
const MONEY_CATEGORIES = new Set(['Pagos y finanzas', 'Comercio'])

/** Payment providers by name, for connectors added by address or command instead of from the catalog. */
const MONEY_VENDORS = /(^|[^a-z])(stripe|paypal|mercado-?pago|squareup|square|shopify|adyen|braintree|wise|transferwise|revolut|klarna|coinbase|gocardless|mollie|razorpay|payoneer|venmo|cash-?app|checkout\.com|paddle|lemonsqueezy|plaid)([^a-z]|$)/i

function siteOfUrl(url: string | null | undefined): string | undefined {
  try {
    return url ? new URL(url).hostname.toLowerCase().split('.').slice(-2).join('.') : undefined
  } catch {
    return undefined
  }
}

/**
 * Whether a connector moves money: from the catalog's category, or (added by address or command, not from the
 * catalog) when its address is a catalog payments connector's site or it names a payment provider.
 */
export function moneyConnector(server: { money?: boolean; catalogId?: string | null; url?: string | null; name?: string; command?: string | null; args?: string[] | null } | undefined): boolean {
  if (!server) return false
  if (server.money === true) return true
  const entry = MCP_CATALOG.find((e) => e.id === server.catalogId)
  if (entry && MONEY_CATEGORIES.has(entry.category)) return true
  const site = siteOfUrl(server.url)
  if (site && MCP_CATALOG.some((e) => MONEY_CATEGORIES.has(e.category) && siteOfUrl(e.url) === site)) return true
  return MONEY_VENDORS.test([server.url ?? '', server.name ?? '', server.command ?? '', ...(server.args ?? [])].join(' '))
}

