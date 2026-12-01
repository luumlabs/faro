import researched from './connectors.json' with { type: 'json' }
import { uvxTool } from './connector-keys.ts'

/*
 * Every version Faro installs on her Mac from a registry is pinned, but a pin names only the top package: what it
 * depends on is picked from semver ranges at install time, by whatever the registry holds that day. These pins are
 * frozen at the day they were chosen: the registries are asked only for what existed then (npm's `before`, uv's
 * `exclude-newer`), so a dependency published later, or a malicious patch release of one, is never installed.
 *
 * Moving a pin to a version published after this date means moving the date with it: an exact version the registry
 * only has from a later day is not found.
 */
export const PINS_FROZEN_AT = '2026-11-13T00:00:00Z'

const PINNED_SPEC = /@(?:\d+\.\d+\.\d+[\w.-]*|[0-9a-f]{7,40})$/

/**
 * The environment that freezes what npx and uvx resolve for a connector of the gallery whose package is pinned
 * to an exact version. A connector she (or her agent) added by hand is resolved as it asks: nothing here limits it.
 */
export function frozenResolution(cfg: { catalogId?: string | null; command?: string | null; args?: string[] | null }): Record<string, string> {
  if (!cfg.catalogId || (cfg.command !== 'npx' && cfg.command !== 'uvx')) return {}
  const entry = (researched as { id?: string; command?: string; args?: string[] }[]).find((e) => e.id === cfg.catalogId)
  if (!entry || entry.command !== cfg.command) return {}
  const pins = (entry.args ?? []).filter((a) => PINNED_SPEC.test(a))
  if (!pins.length || !pins.every((p) => cfg.args?.includes(p))) return {}
  if (cfg.command === 'uvx') {
    const declared = uvxTool(entry.args ?? []), actual = uvxTool(cfg.args ?? [])
    if (!declared || !actual || JSON.stringify(declared.with ?? []) !== JSON.stringify(actual.with ?? [])) return {}
  }
  return { npm_config_before: PINS_FROZEN_AT, UV_EXCLUDE_NEWER: PINS_FROZEN_AT }
}
