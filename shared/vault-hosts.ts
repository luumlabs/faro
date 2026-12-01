/*
 * Password managers on the web, in one place for both sides:
 *  - the server hides what may be a secret in every reading of their pages (server/src/tools/browser.ts);
 *  - the desktop takes no picture of them for the agent, and puts the Mac's clipboard back when a step of the agent
 *    made one of them copy to it (desktop/src/agent-browser.ts): a password she revealed there would reach the model
 *    in pixels, or leave the page on the clipboard, where nothing can hide it.
 *
 * The pages stay open to the agent (to sign in, to open an entry for her). Only hosts: nothing read from a page. Each
 * is the manager's own domain (its web vault and the regions it is served from), never a guess.
 */

const VAULT_HOSTS = new RegExp(
  String.raw`(^|\.)(` +
    [
      String.raw`pass\.proton\.me`,
      String.raw`1password\.(com|eu|ca)`,
      String.raw`bitwarden\.(com|eu)`,
      String.raw`lastpass\.(com|eu)`,
      String.raw`dashlane\.com`,
      // Keeper's regions: United States, Europe, Australia, Canada, Japan, and its government cloud.
      String.raw`keepersecurity\.(com|eu|com\.au|ca|jp|us)`,
      String.raw`nordpass\.com`,
      String.raw`passwords\.google\.com`,
      String.raw`roboform\.com`,
      String.raw`enpass\.io`,
      String.raw`icloud\.com(\.cn)?`,
      // Zoho Vault, in each of Zoho's data centres.
      String.raw`vault\.zoho\.(com|eu|in|com\.au|jp)`,
      String.raw`vault\.zohocloud\.ca`,
      String.raw`cloud\.passbolt\.com`,
      String.raw`passwords\.avira\.com`,
    ].join('|') +
    String.raw`)$`,
  'i',
)

/** Whether `raw` is the address of a password manager's page (false for anything else, and for a bad URL). */
export function vaultHost(raw: string | undefined | null): boolean {
  try {
    return VAULT_HOSTS.test(new URL(String(raw ?? '')).hostname)
  } catch {
    return false
  }
}
