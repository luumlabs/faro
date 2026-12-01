import assert from 'node:assert/strict'
import { test } from 'node:test'
import { NEW_TABS_A_MINUTE, noOpener, opening, POPUPS_A_MINUTE } from '../src/agent-popup.ts'

// A sign-in pop-up as a page asks for one: a named window with a size.
const ask = (over: Partial<Parameters<typeof opening>[0]> = {}) => opening({ url: 'https://accounts.example/login', features: 'width=480,height=640', disposition: 'new-window', named: true, fromPopup: false, frozen: false, allowed: true, recent: 0, tabs: 0, ...over })

test('a page that asks for a web page, or for an empty window to send to one, gets a pop-up', () => {
  assert.equal(ask(), 'popup')
  assert.equal(ask({ url: 'http://example.com/' }), 'popup')
  assert.equal(ask({ url: 'HTTPS://EXAMPLE.COM/' }), 'popup')
  assert.equal(ask({ url: 'about:blank' }), 'popup')
})

test('nothing that is not a web page opens, in any window', () => {
  for (const url of ['', 'javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,<p>x', 'blob:https://example.com/1', 'chrome://settings', 'faro://x', 'about:srcdoc', 'mailto:a@b.c', ' https://example.com/']) {
    assert.equal(ask({ url }), 'deny', url)
    assert.equal(ask({ url, fromPopup: true }), 'deny', url)
    assert.equal(ask({ url, frozen: true }), 'deny', url)
  }
})

test('outside a collaboration’s lease nothing opens, not even to load in the same window', () => {
  assert.equal(ask({ allowed: false }), 'deny')
  assert.equal(ask({ allowed: false, fromPopup: true }), 'deny')
  assert.equal(ask({ allowed: false, url: 'about:blank' }), 'deny')
})

test('one deep: what a pop-up opens replaces its own page; an empty window from it is nothing', () => {
  assert.equal(ask({ fromPopup: true }), 'same')
  assert.equal(ask({ fromPopup: true, url: 'about:blank' }), 'deny')
  assert.equal(ask({ fromPopup: true, recent: 99 }), 'same', 'loading in the same window is not a pop-up to count')
})

test('while she solves a verification nothing new comes in front and the window is not sent elsewhere: a link of the widget leaves the challenge where it is', () => {
  assert.equal(ask({ frozen: true }), 'deny')
  assert.equal(ask({ frozen: true, disposition: 'foreground-tab' }), 'deny')
  assert.equal(ask({ frozen: true, url: 'about:blank' }), 'deny')
  // Outside a hold nothing changes.
  assert.equal(ask({ frozen: false }), 'popup')
  assert.equal(ask({ frozen: false, fromPopup: true }), 'same')
})

test('a challenge held in a pop-up (a sign-in window) is not replaced by a link of its widget either', () => {
  assert.equal(ask({ frozen: true, fromPopup: true }), 'deny')
  assert.equal(ask({ frozen: true, fromPopup: true, disposition: 'foreground-tab', named: false, features: '' }), 'deny')
})

test('a minute’s allowance: a person’s retries fit, a loop does not', () => {
  assert.equal(ask({ recent: POPUPS_A_MINUTE - 1 }), 'popup')
  assert.equal(ask({ recent: POPUPS_A_MINUTE }), 'deny')
  assert.equal(ask({ recent: POPUPS_A_MINUTE, url: 'about:blank' }), 'deny')
  assert.ok(POPUPS_A_MINUTE >= 4 && POPUPS_A_MINUTE <= 20)
})

test('a request that says itself it keeps no opener gets no window: the window that asked goes there', () => {
  // As a page writes them (and as Chromium reads a boolean feature): alone, =yes, =true, a number other than 0.
  for (const features of ['noopener', 'noreferrer', 'width=300,height=300,noopener', 'NOOPENER=1, width=300', 'noopener=yes', 'noopener = true', 'width=300 noreferrer', 'noopener=2']) {
    assert.equal(noOpener({ features, disposition: 'new-window' }), true, features)
    assert.equal(ask({ features }), 'same', features)
    assert.equal(ask({ features, recent: 99 }), 'same', 'no window is made, so the windows’ allowance does not apply')
    assert.equal(ask({ features, url: 'about:blank' }), 'deny', 'an empty tab nobody can reach is nothing')
  }
  // Not asked for, or asked not to: the opener is kept, and it is a pop-up.
  for (const features of ['', 'width=480,height=640', 'popup', 'noopener=0', 'noopener=no', 'noopener=false', 'noopenerx', 'xnoopener=1']) {
    assert.equal(noOpener({ features, disposition: 'new-window' }), false, features)
    assert.equal(ask({ features }), 'popup', features)
  }
  // A ⌘-click is a tab in the background, which no script can ask for: never an opener.
  assert.equal(noOpener({ features: '', disposition: 'background-tab' }), true)
  assert.equal(ask({ features: '', disposition: 'background-tab', named: false }), 'same')
  // A plain link and `window.open(url)` look the same here: allowed, and told apart once the window exists.
  assert.equal(ask({ features: '', disposition: 'foreground-tab', named: false }), 'popup')
})

test('past the windows’ allowance a plain link still goes where it points, in the same window; anything else gets nothing', () => {
  const link = { features: '', disposition: 'foreground-tab', named: false, recent: POPUPS_A_MINUTE }
  assert.equal(ask(link), 'same')
  assert.equal(ask({ ...link, url: 'about:blank' }), 'deny')
  assert.equal(ask({ ...link, named: true }), 'deny', 'a window asked for by name is a pop-up someone waits for')
  assert.equal(ask({ ...link, features: 'popup' }), 'deny')
  assert.equal(ask({ ...link, disposition: 'new-window' }), 'deny')
})

test('sending the window elsewhere has its own allowance: more than anyone clicks, fewer than a loop asks for', () => {
  const tab = { features: 'noopener', disposition: 'foreground-tab', named: false }
  assert.equal(ask({ ...tab, tabs: NEW_TABS_A_MINUTE - 1 }), 'same')
  assert.equal(ask({ ...tab, tabs: NEW_TABS_A_MINUTE }), 'deny')
  // Every way that ends in the same window: from a pop-up, during a verification, a plain link past the windows' allowance.
  assert.equal(ask({ fromPopup: true, tabs: NEW_TABS_A_MINUTE }), 'deny')
  assert.equal(ask({ frozen: true, tabs: NEW_TABS_A_MINUTE }), 'deny')
  assert.equal(ask({ features: '', disposition: 'foreground-tab', named: false, recent: POPUPS_A_MINUTE, tabs: NEW_TABS_A_MINUTE }), 'deny')
  assert.ok(NEW_TABS_A_MINUTE > POPUPS_A_MINUTE && NEW_TABS_A_MINUTE <= 60)
})
