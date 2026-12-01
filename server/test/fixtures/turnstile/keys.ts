/**
 * Cloudflare's OFFICIAL Turnstile test keys (docs: turnstile/troubleshooting/testing/). They only work on `localhost`
 * and `127.0.0.1`, never on a real deployment, and they are the only keys a test may use: no site's own key is ever
 * copied here and nothing solves a real challenge.
 *
 *   pass        always passes                          → the happy path, must end in a `clear` verdict
 *   fail        always fails with an error code        → must end in `blocked`, never in `clear`
 *   interactive forces an interactive challenge       → the user's case: a human must tap the checkbox
 */
export const TURNSTILE_TEST_KEYS = {
  pass: '1x00000000000000000000AA',
  fail: '2x00000000000000000000AB',
  interactive: '3x00000000000000000000FF',
} as const

export type TurnstileMode = keyof typeof TURNSTILE_TEST_KEYS
export const TURNSTILE_MODES = Object.keys(TURNSTILE_TEST_KEYS) as TurnstileMode[]
