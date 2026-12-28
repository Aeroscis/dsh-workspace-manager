/**
 * Launcher registration shape.
 *
 * The launcher must live in the official `sidebar.workspaces.header.action`
 * slot on DSH 0.4+: custom sidebar themes (for example dsh-claude-style's
 * standalone search layout) hide or reposition the shipped search slot, so the
 * old foreign-node injection plus "is the search slot squeezed?" probe
 * permanently suppressed the button. These static checks guard the primary
 * slot entry; the legacy DSH 0.2/0.3 fallback is allowed only behind the
 * "slot was not declared" gate.
 */
import assert from 'node:assert/strict'
import { readClient } from './client-helpers.mjs'

const source = readClient()

// Registered in the official header action slot beside the shipped controls.
assert.match(
  source,
  /ctx\.slots\.inject\('sidebar\.workspaces\.header\.action',\s*\(\)\s*=>\s*\{/,
  'the launcher registers through the official header action slot',
)
const registration = source.match(
  /ctx\.slots\.inject\('sidebar\.workspaces\.header\.action',[\s\S]*?\n        \}\)\n/,
)
assert.ok(registration, 'header action slot registration block exists')
assert.match(registration[0], /name:\s*'sidebar\.workspaces\.header\.action'/, 'registers for the header action slot')
assert.match(registration[0], /LauncherButton/, 'renders the launcher component')
assert.match(registration[0], /id:\s*'workspace-manager'/, 'uses the plugin id as the slot cell id')
assert.match(registration[0], /launcherSlotDeclared = true/, 'records that the official slot exists')
assert.match(registration[0], /stopLegacyLauncher\(\)/, 'stops any legacy fallback once the slot is declared')

// The popover and outside-click handling still find the button by attribute.
assert.match(source, /const LAUNCHER_ATTR = 'data-wsm-launcher'/)
const component = source.match(/function LauncherButton\(\) \{[\s\S]*?\n        \}\n/)
assert.ok(component, 'LauncherButton component exists')
assert.match(component[0], /\[LAUNCHER_ATTR\]: ''/, 'button carries the launcher attribute')
assert.match(component[0], /'aria-expanded': open \? 'true' : 'false'/, 'exposes the expanded state')
assert.match(component[0], /'aria-label': label/, 'exposes a localized label')
assert.match(component[0], /dangerouslySetInnerHTML:\s*\{ __html: MANAGE_ICON_SVG \}/, 'renders the manager icon')
assert.match(component[0], /panel\.set\(\{\s*open: true,\s*anchor:/, 'click opens the popover anchored on the button')
assert.match(component[0], /getBoundingClientRect\(\)/, 'anchors on the live button rectangle')
assert.match(component[0], /if \(panel\.get\(\)\.open\) \{[\s\S]*?open: false/, 'second click closes the popover')

// Slot entries are React elements owned by the sidebar; the primary launcher
// component must not touch the themeable header DOM.
assert.doesNotMatch(component[0], /querySelector|closest|data-sidebar-workspace-header|searchSlot/, 'launcher component touches no header DOM')
assert.doesNotMatch(registration[0], /data-sidebar-workspace-header|searchSlot|MutationObserver|ResizeObserver/, 'registration needs no DOM observation')

// Legacy DSH 0.2/0.3 fallback: those releases lack the slot entirely. The old
// DOM insertion may only start when the slot was never declared.
const startLegacy = source.match(/function startLegacyLauncher\(\) \{[\s\S]*?\n        \}\n/)
assert.ok(startLegacy, 'legacy fallback exists for hosts without the slot')
assert.match(startLegacy[0], /if \(legacyLauncherActive \|\| launcherSlotDeclared \|\| typeof document === 'undefined'\) return/, 'legacy fallback is gated on the slot being absent')
const fallbackEffect = source.match(/ctx\.effect\(\(\) => \{\n          if \(launcherSlotDeclared\) return \(\) => \{\}[\s\S]*?\}, 'workspace-manager: launcher fallback'\)/)
assert.ok(fallbackEffect, 'fallback effect is registered')
assert.match(fallbackEffect[0], /if \(!launcherSlotDeclared\) startLegacyLauncher\(\)/, 'fallback only starts when the slot was not declared')

console.log('launcher slot: ok')
