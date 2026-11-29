/**
 * Sidebar row pin button.
 *
 * The pin block is DOM code (it walks the official sidebar rows and appends a
 * button), so it cannot be tested with the pure-function slicing the other
 * suites use. This file supplies the few DOM pieces the block actually touches
 * — createElement, querySelector(All), appendChild, closest, attributes — and
 * runs the real source through them. Nothing is copied out of client.js.
 *
 * What is locked here:
 *   - every workspace row gets a button, pinned or not (the button is the only
 *     way to pin from the sidebar);
 *   - the button trails the official action group, so the shipped buttons keep
 *     their position;
 *   - the Ungrouped bucket (empty row key) is left alone;
 *   - a pass that changes nothing reuses the same node and does not repaint;
 *   - clicking toggles through `togglePin` in both directions;
 *   - the press never reaches the row (no expand/collapse, no row drag);
 *   - React rebuilding the action group gets the button back, and a rebuilt row
 *     gets its own button.
 */
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readClient } from './client-helpers.mjs'

// --------------------------------------------------------------- DOM stub
class StubElement {
  constructor(tag) {
    this.tagName = String(tag || 'div').toUpperCase()
    this.children = []
    this.parentElement = null
    this.attributes = {}
    this.listeners = {}
    this._html = ''
  }
  get className() {
    return this.attributes.class ?? ''
  }
  set className(value) {
    this.attributes.class = String(value)
  }
  set innerHTML(value) {
    this._html = String(value)
  }
  get innerHTML() {
    return this._html
  }
  get type() {
    return this.attributes.type
  }
  set type(value) {
    this.attributes.type = String(value)
  }
  get title() {
    return this.attributes.title ?? ''
  }
  set title(value) {
    this.attributes.title = String(value)
  }
  get firstChild() {
    return this.children[0] ?? null
  }
  get firstElementChild() {
    return this.children[0] ?? null
  }
  get lastElementChild() {
    return this.children[this.children.length - 1] ?? null
  }
  setAttribute(name, value) {
    this.attributes[name] = String(value)
  }
  getAttribute(name) {
    return name in this.attributes ? this.attributes[name] : null
  }
  hasAttribute(name) {
    return name in this.attributes
  }
  appendChild(child) {
    child.parentElement = this
    this.children.push(child)
    return child
  }
  removeChild(child) {
    const at = this.children.indexOf(child)
    if (at >= 0) this.children.splice(at, 1)
    child.parentElement = null
    return child
  }
  remove() {
    this.parentElement?.removeChild(this)
  }
  addEventListener(type, handler) {
    ;(this.listeners[type] ??= []).push(handler)
  }
  dispatch(type, event) {
    for (const handler of this.listeners[type] ?? []) handler(event)
  }
  _walk(out = []) {
    for (const child of this.children) {
      out.push(child)
      child._walk(out)
    }
    return out
  }
  _matches(selector) {
    const startsWith = /^\[([\w-]+)\^=["']?(.*?)["']?\]$/.exec(selector)
    if (startsWith) return (this.getAttribute(startsWith[1]) ?? '').startsWith(startsWith[2])
    const contains = /^\[class\*=["']?(.*?)["']?\]$/.exec(selector)
    if (contains) return this.className.includes(contains[1])
    const attr = /^\[([\w-]+)\]$/.exec(selector)
    if (attr) return this.hasAttribute(attr[1])
    return false
  }
  querySelectorAll(selector) {
    return this._walk().filter((node) => node._matches(selector))
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null
  }
  closest(selector) {
    let node = this
    while (node) {
      if (node._matches(selector)) return node
      node = node.parentElement
    }
    return null
  }
}

function buildHarness(pinnedIds) {
  const body = new StubElement('body')
  const document = {
    body,
    createElement: (tag) => new StubElement(tag),
    querySelectorAll: (selector) => body.querySelectorAll(selector),
    querySelector: (selector) => body.querySelector(selector),
  }
  const subscribers = []
  let pinned = [...pinnedIds]
  const prefs = {
    get: () => ({ autoRise: true, pinned, panelWidth: null }),
    subscribe: (fn) => {
      subscribers.push(fn)
      return () => {}
    },
  }
  const togglePin = (id) => {
    pinned = pinned.includes(id) ? pinned.filter((other) => other !== id) : [...pinned, id]
    for (const fn of subscribers) fn()
  }

  // The official project row: a div with a text span and one action group whose
  // class name carries a CSS-Modules hash, exactly like the shipped build.
  const addRow = (id) => {
    const row = new StubElement('div')
    row.className = '_Rows_projectRow_hash1'
    row.setAttribute('data-row-key', `workspace:${id}`)
    row.appendChild(new StubElement('span'))
    const actions = new StubElement('span')
    actions.className = '_Rows_rowActions_hash2'
    actions.appendChild(new StubElement('button')) // ⋮ menu
    actions.appendChild(new StubElement('button')) // new session
    row.appendChild(actions)
    body.appendChild(row)
    return { row, actions }
  }

  const source = readClient()
  const start = source.indexOf('const PIN_BUTTON_ATTR')
  const end = source.indexOf('ctx.effect(() => {', start)
  assert.ok(start > 0, 'pin block start marker not found in client.js')
  assert.ok(end > start, 'pin block end marker not found in client.js')
  const sandbox = {
    document,
    prefs,
    t: () => (key) => ({ pin: '置顶', unpin: '取消置顶' })[key] ?? key,
    togglePin,
  }
  vm.runInNewContext(
    `${source.slice(start, end)}\nthis.__pin = { syncRowPins, PIN_BUTTON_ATTR }`,
    sandbox,
  )
  return { ...sandbox.__pin, addRow, prefs, body, getPinned: () => pinned }
}

// ------------------------------------------------------------------ checks
const harness = buildHarness(['ws-pinned'])
const free = harness.addRow('ws-free')
const pinnedRow = harness.addRow('ws-pinned')
const ungrouped = harness.addRow('')
harness.syncRowPins()

const { PIN_BUTTON_ATTR } = harness
const buttonOf = (scope) => scope.querySelector(`[${PIN_BUTTON_ATTR}]`)

const freeButton = buttonOf(free.row)
const pinnedButton = buttonOf(pinnedRow.row)
assert.ok(freeButton, 'an unpinned row also gets a button: it is the only in-row way to pin')
assert.ok(pinnedButton, 'a pinned row gets a button')
assert.equal(buttonOf(ungrouped.row), null, 'the Ungrouped bucket has no workspace id and is skipped')

assert.equal(freeButton.parentElement, free.actions, 'the button lives in the official action group')
assert.equal(free.actions.lastElementChild, freeButton, 'the button trails the group, so the shipped buttons never move')
assert.equal(free.actions.children.length, 3, 'two official buttons plus the pin')

assert.equal(freeButton.getAttribute('data-on'), 'false')
assert.equal(freeButton.getAttribute('aria-pressed'), 'false')
assert.equal(freeButton.title, '置顶')
assert.match(freeButton.innerHTML, /fill="none"/, 'unpinned draws the outline glyph')
assert.equal(pinnedButton.getAttribute('data-on'), 'true')
assert.equal(pinnedButton.title, '取消置顶')
assert.match(pinnedButton.innerHTML, /fill="currentColor"/, 'pinned draws the solid glyph')

// A pass that finds nothing to do reuses the node and leaves the glyph alone.
const glyph = freeButton.innerHTML
harness.syncRowPins()
assert.equal(buttonOf(free.row), freeButton, 'the same node is reused')
assert.equal(freeButton.innerHTML, glyph, 'an unchanged state does not repaint the icon')

// Clicking toggles through the shared togglePin, both directions.
const press = (button) =>
  button.dispatch('click', { preventDefault() {}, stopPropagation() {} })
press(freeButton)
assert.deepEqual(harness.getPinned(), ['ws-pinned', 'ws-free'])
harness.syncRowPins()
assert.equal(freeButton.getAttribute('data-on'), 'true', 'the state repaints after pinning')
assert.equal(freeButton.title, '取消置顶')
press(pinnedButton)
assert.deepEqual(harness.getPinned(), ['ws-free'])
harness.syncRowPins()
assert.equal(pinnedButton.getAttribute('data-on'), 'false')

// The press must not reach the row: that row click expands/collapses and is
// also the drag handle.
let rowClicks = 0
free.row.addEventListener('click', () => {
  rowClicks += 1
})
freeButton.dispatch('pointerdown', { stopPropagation() {} })
freeButton.dispatch('click', { preventDefault() {}, stopPropagation() {} })
assert.equal(rowClicks, 0, 'the press never reaches the official row')
// ...and it really was a press: ws-free is back to unpinned.
assert.deepEqual(harness.getPinned(), [])
harness.syncRowPins()
assert.equal(freeButton.getAttribute('data-on'), 'false')
// Re-pin so the rebuild checks below have a state to observe.
press(buttonOf(free.row))
harness.syncRowPins()
assert.deepEqual(harness.getPinned(), ['ws-free'])

// React rebuilt the action group: the button is re-mounted in the new group.
const rebuiltGroup = new StubElement('span')
rebuiltGroup.className = '_Rows_rowActions_rebuilt'
rebuiltGroup.appendChild(new StubElement('button'))
free.row.appendChild(rebuiltGroup)
free.row.removeChild(free.actions)
harness.syncRowPins()
const restored = buttonOf(free.row)
assert.ok(restored, 'the button is re-mounted when the action group is rebuilt')
assert.equal(restored.parentElement, rebuiltGroup)
assert.equal(rebuiltGroup.lastElementChild, restored)

// React rebuilt the whole row: the new node gets its own button.
const replacement = harness.addRow('ws-free')
free.row.remove()
harness.syncRowPins()
assert.ok(buttonOf(replacement.row), 'a rebuilt row gets its own button')
assert.equal(
  buttonOf(replacement.row).getAttribute('data-on'),
  'true',
  'the rebuilt row reflects the current pin state',
)

console.log('row pin button: ok')
