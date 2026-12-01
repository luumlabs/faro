import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { LocalNotificationsPlugin } from '@capacitor/local-notifications'
import { postAndroidNotice } from '../src/api/notices/android.ts'
import type { NoticeAsk } from '../src/api/notices/rules.ts'

test('Android copies the right actions into concurrent notices and clears the shared group after success or failure', async () => {
  const delivered = new Map<number, string[]>()
  let group: string[] = []
  const plugin: Pick<LocalNotificationsPlugin, 'schedule' | 'registerActionTypes'> = {
    async registerActionTypes({ types }) { group = (types[0]!.actions ?? []).map(a => a.id) },
    async schedule({ notifications }) {
      const n = notifications[0]!
      assert.equal(n.isExactNotification, false)
      await Promise.resolve()
      if (n.id === 2) throw new Error('system refused this notice')
      delivered.set(n.id, n.actionTypeId ? [...group] : [])
      return { notifications: [{ id: n.id }] }
    },
  }
  const post = (n: number, ask?: NoticeAsk) => postAndroidNotice(plugin as LocalNotificationsPlugin, { id: n, title: 'Faro', body: 'Question' }, ask, s => s ?? '')
  const make = (n: number) => ({ id: String(n), options: ['a', 'b', 'c'].map(s => ({ id: n + s, label: s })) })
  const outcomes = await Promise.allSettled([post(1, make(1)), post(2, make(2)), post(3, make(3)), post(4, { ...make(4), replyPolicy: 'choice_only' }), post(5)])
  assert.deepEqual(outcomes.map(o => o.status), ['fulfilled', 'rejected', 'fulfilled', 'fulfilled', 'fulfilled'])
  assert.deepEqual(delivered.get(1), ['opt:1a', 'opt:1b', 'later'])
  assert.deepEqual(delivered.get(3), ['opt:3a', 'opt:3b', 'later'])
  assert.deepEqual(delivered.get(4), [])
  assert.deepEqual(delivered.get(5), [])
  assert.deepEqual(group, [])
})
