// Page-only subset of the real Faro handback snapshot. No session identifiers or account data.
export const cloudflareTerminal = {
  url: 'https://debug.challenges.cloudflare.com/',
  title: 'Turnstile Troubleshooter',
  text: 'Security Check Failed\nError: 600010 (Unknown)\nTurnstile Failed Despite Passing All Checks\nTurnstile Status:\nfailed\nNo automation detected\nClock synchronized',
  elements: 'alert Turnstile Failed Despite Passing All Checks',
}
