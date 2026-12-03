/*
 * The conversation's view as the app runs it, for a test in a page (support/dom.ts): the real Faro view and question
 * card over the real store, drafts and questions, so what she does on screen goes through the same code to a client
 * the test holds (attachClient). Bundled whole by the test, with no stand-ins for the store or the questions.
 */
export { Faro } from '../../src/views/Faro.tsx'
export { AskCard } from '../../src/ui/AskCard.tsx'
export { attachClient, detachClient, getState, requestConversation, setState, useStore } from '../../src/api/store.ts'
export { ApiError, FaroClient } from '../../src/api/client.ts'
export { platform } from '../../src/api/platform.ts'
export { upsertAsk } from '../../src/api/asks.ts'
export { flushDrafts, readDraft } from '../../src/api/drafts.ts'
export { TopSlotsContext } from '../../src/ui/TopSlots.tsx'
