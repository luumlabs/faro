import type { BankAccount } from '../../../shared/banking'

/** A bank's name as a key: no accents, no punctuation, one case. */
export function normalizedInstitution(value: string): string {
  return value.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/&/g, ' and ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/\s+/g, ' ')
}

/** Keep different connections and currencies separate, even when their display brand matches. */
export function institutionAccounts(accounts: BankAccount[]) {
  const groups = new Map<string, { key: string; institution: string; provider: BankAccount['provider']; currency: string; accounts: BankAccount[] }>()
  for (const account of accounts) {
    const name = normalizedInstitution(account.institution)
    // Missing institutions are not evidence that two accounts belong to the same bank.
    const key = JSON.stringify([account.provider, account.currency, name || account.id])
    let group = groups.get(key)
    if (!group) { group = { key, institution: account.institution, provider: account.provider, currency: account.currency, accounts: [] }; groups.set(key, group) }
    group.accounts.push(account)
  }
  return [...groups.values()]
}
