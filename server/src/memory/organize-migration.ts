import type { App } from '../app.ts'
import { language } from '../i18n/index.ts'
import { now } from '../util.ts'
import { entityKind, organizedProfile } from './organization.ts'
import { memoryText } from './view.ts'

/** Metadata-only entity repair. IDs, evidence, facts, grants and human profile sections are preserved. */
export function migrateMemoryOrganization(app: Pick<App, 'db' | 'memory'>) {
  if (app.db.setting('memory.organization.v1', false)) return
  app.db.tx(() => {
    const facts = app.memory.list({ limit: null, includeHistory: true })
    let repaired = 0
    for (const e of app.memory.entities()) {
      const kind = entityKind(e, facts.filter(m => m.subjectId === e.id))
      if (kind !== e.kind) {
        app.db.update('entities', e.id, { kind, updated_at: now() })
        repaired++
      }
    }
    const eligible = app.memory.list({ owner: null, limit: null, forModel: true }).filter(m => !m.audience && m.confidence >= 0.7 && !m.sensitive && !m.bank)
    const profile = app.memory.profile()
    // A profile-only legacy install has no source facts to project yet; do not erase its only copy.
    if (profile.version && facts.length) {
      app.memory.setProfile(organizedProfile(eligible, app.memory.entities(), memoryText, language().locale, app.memory.categoryOverrides()), { expectedVersion: profile.version, byModel: true })
      // Frozen summaries may still contain the old generated profile. Rebuild those on the next turn.
      app.db.run("UPDATE conversations SET memory_snapshot = '', snapshot_at = NULL")
    }
    app.db.setSetting('memory.organization.v1', { at: now(), repairedEntities: repaired })
  })
}
