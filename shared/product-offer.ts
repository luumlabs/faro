/** Availability as published by a shop on the page that the product card opens. */
export const stockStates = ['InStock', 'OutOfStock', 'SoldOut', 'PreOrder', 'PreSale', 'BackOrder', 'Discontinued', 'LimitedAvailability', 'OnlineOnly', 'InStoreOnly', 'Reserved', 'MadeToOrder'] as const
export type StockState = typeof stockStates[number]
export function stockState(value: unknown): StockState | undefined {
  return stockStates.find(state => value === state)
}

/** A calendar day remains valid through the end of that day (UTC when the shop gives no time zone). */
export function offerDeadline(value: unknown): number | undefined {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined
  const start = Date.parse(value + 'T00:00:00Z')
  return Number.isFinite(start) && new Date(start).toISOString().startsWith(value) ? start + 86400000 : undefined
}

export interface OfferSnapshot {
  availability?: StockState
  priceValidUntil?: string
  offerReadAt?: string
  seller?: string
}
