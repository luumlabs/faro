/*
 * The slides of a deck and the context that tells them which message showed them, bundled together (support/render.ts
 * `load`), so a test that draws a slide inside its message shares one copy of the context with it.
 */
export { SlideBlock, sharesAnswers } from '../../src/chat/Slides.tsx'
export { VisualContext } from '../../src/chat/context.ts'
