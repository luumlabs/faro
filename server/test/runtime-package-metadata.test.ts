import test from 'node:test'
import assert from 'node:assert/strict'
import { stripContacts } from '../scripts/clean-package-metadata.mjs'

test('staged npm and bundled JSON keep runtime fields and bug URLs after removing contributor contacts', () => {
  const required = { name: 'example', version: '1.0.0', exports: './index.js', license: 'MIT' }
  const manifest = { ...required, bugs: { url: 'https://example.org/issues', email: 'test@example.org' },
    author: 'Example', contributors: ['example'], maintainers: [], _npmUser: {}, _maintainers: [], authors: [] }
  assert.equal(stripContacts(manifest), true)
  assert.deepEqual(manifest, { ...required, bugs: { url: 'https://example.org/issues' } })
  assert.equal(stripContacts(manifest), false)
  assert.equal(stripContacts({ bugs: 'https://example.org/issues' }), false)
})

test('staged manifests omit optional GitHub links while preserving dependencies and other funding URLs', () => {
  const other = { type: 'individual', url: 'https://example.org/support' }
  const dependencies = { component: 'github:example/component' }
  const manifest = { dependencies, license: 'MIT', repository: { type: 'git', url: 'git+ssh://git@github.com/example/component.git' },
    bugs: 'https://github.com/example/component/issues', homepage: 'https://example.github.io/component',
    funding: ['https://github.com/sponsors/example', other] }
  assert.equal(stripContacts(manifest), true)
  assert.deepEqual(manifest, { dependencies, license: 'MIT', funding: [other] })
  assert.equal(stripContacts(manifest), false)
  const shorthand = { repository: 'example/component', funding: [{ url: 'https://github.com/sponsors/example' }] }
  assert.equal(stripContacts(shorthand), true)
  assert.deepEqual(shorthand, {})
})
