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

/** Connectors that read her own money: her budget, her accounts, her movements (YNAB, PocketSmith…). */
const BANK_CATEGORIES = new Set(['Finanzas personales'])

/**
 * Personal-finance services and bank aggregators by name, for connectors added by address or command instead of from
 * the catalog (`npx ynab-mcp-server`, a Lunch Money server at a host of its own). Whole names only, like MONEY_VENDORS,
 * written with a hyphen, a space, an underscore or nothing between their words («Actual Budget», «lunch-money»,
 * «saltedge»); never a common word on its own («actual», «mint», «monarch», «teller», «tink»): those only as the service's
 * own address (api.teller.io, tink.com) or with the word that makes them the service (actual-mcp, Monarch Money).
 */
const BANK_VENDORS =
  /(^|[^a-z])(ynab|pocketsmith|monarch[-_\s]?(?:money|mcp)|api\.monarch\.com|lunch[-_\s]?money|actual[-_\s]?(?:budget|mcp)|@actual-app|firefly[-_\s]?iii|copilot[-_\s]?money|simplefin|plaid|gocardless|nordigen|yapily|akahu|pluggy|enable[-_\s]?banking|teller\.io|truelayer|tink\.com|salt[-_\s]?edge|belvo|finicity)([^a-z]|$)/i

/**
 * The names (never the values) of the environment variables such a server is started with: ACTUAL_SERVER_URL,
 * ACTUAL_BUDGET_SYNC_ID, YNAB_API_TOKEN, PLAID_CLIENT_ID… Each service's own prefix, never a common word on its own.
 */
const BANK_ENV =
  /(^|[^a-z0-9])(ynab|pocketsmith|monarch_(?:money|email|password|token|mfa)|lunch_?money|actual_(?:server|password|budget|sync|encryption)|firefly_iii|copilot_money|simplefin|plaid|gocardless|nordigen|yapily|akahu|pluggy|enable_?banking|truelayer|salt_?edge|belvo|finicity)(?=[^a-z0-9]|$)/i

/**
 * Whether what a connector answers carries her bank data: from the catalog's category, or (added by address or
 * command, not from the catalog) when its address is on the site of a catalog personal-finance connector, it names a
 * personal-finance service, or the names of the variables it is started with are a personal-finance service's. `bank`:
 * what the hub worked out when it had the whole command line (services/mcp.ts keeps the arguments out of sight). Its
 * answers then mark the conversation that reads them (services/bank-context.ts): they reach only her main agent.
 */
export function bankConnector(server: { bank?: boolean; catalogId?: string | null; url?: string | null; name?: string; command?: string | null; args?: string[] | null; envKeys?: string[] | null } | undefined): boolean {
  if (!server) return false
  if (server.bank === true) return true
  const entry = MCP_CATALOG.find((e) => e.id === server.catalogId)
  if (entry && BANK_CATEGORIES.has(entry.category)) return true
  const site = siteOfUrl(server.url)
  if (site && MCP_CATALOG.some((e) => BANK_CATEGORIES.has(e.category) && siteOfUrl(e.url) === site)) return true
  if (BANK_VENDORS.test([server.url ?? '', server.name ?? '', server.command ?? '', ...(server.args ?? [])].join(' '))) return true
  return BANK_ENV.test((server.envKeys ?? []).filter((k) => typeof k === 'string').join(' '))
}

