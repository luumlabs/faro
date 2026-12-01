import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { externalStyle } from '../src/api/device.ts'

/*
 * A page opened from the iPhone or iPad app (the Tailscale sign-in, a provider's, a link) comes up in the in-app
 * Safari. Asked as a «popover», the iPhone shows a sheet, but an iPad shows a real popover, and without a size it
 * is a small empty box: her Tailscale sign-in on the iPad stayed blank. The style follows the width of the window.
 */
test('the in-app Safari is a sheet on an iPhone and the whole screen on an iPad or anything wider (A194)', () => {
  assert.equal(externalStyle(390, 'iPhone'), 'popover')
  assert.equal(externalStyle(720, 'iPhone'), 'popover')
  assert.equal(externalStyle(721, 'iPhone'), 'fullscreen')
  // An iPad in Split View or Stage Manager is still a regular size class at 678 or 639 pt: a popover there is an empty box.
  assert.equal(externalStyle(678, 'iPad'), 'fullscreen')
  assert.equal(externalStyle(639, 'iPad'), 'fullscreen')
  assert.equal(externalStyle(1024, 'iPad'), 'fullscreen')
  // The phone's breakpoint is the shell's own.
  const source = readFileSync(new URL('../src/api/device.ts', import.meta.url), 'utf8')
  const shell = readFileSync(new URL('../src/styles/shell.css', import.meta.url), 'utf8')
  assert.match(shell, new RegExp(`@media \\(max-width: ${/width <= (\d+)/.exec(source)![1]}px\\)`))
  // Nothing opens the in-app Safari with a fixed style of its own.
  const platform = readFileSync(new URL('../src/api/platform.ts', import.meta.url), 'utf8')
  assert.match(platform, /Browser\.open\(\{ url, presentationStyle: externalStyle\(window\.innerWidth, device\) \}\)/)
  assert.doesNotMatch(platform, /presentationStyle: '(popover|fullscreen)'/)
})

test('a tap on the iPhone\'s clock scrolls the place on screen to its top: the page listens for what the native shell sends (A214)', () => {
  const swift = readFileSync(new URL('../../mobile/ios/App/App/AppDelegate.swift', import.meta.url), 'utf8')
  const event = /dispatchEvent\(new Event\('([^']+)'\)\)/.exec(swift.slice(swift.indexOf('listenForStatusBarTap')))?.[1]
  assert.equal(event, 'faro:statusTap')
  const tap = readFileSync(new URL('../src/api/status-tap.ts', import.meta.url), 'utf8')
  assert.match(tap, new RegExp(`addEventListener\\('${event}'`))
  assert.match(readFileSync(new URL('../src/api/shell.ts', import.meta.url), 'utf8'), /startStatusTap\(\)/)
})
