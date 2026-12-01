/** Incognito follows both the conversation and work delegated from it. No tool registration dependency. */
export function fromIncognito(ctx: { app: any; conversationId: string; incognito?: boolean }): boolean {
  if (ctx.incognito) return true
  try { return !!ctx.app.conversations.get(ctx.conversationId).incognito } catch { return false }
}
