/**
 * Launcher registration shape.
 *
 * The launcher must live in the official `sidebar.workspaces.header.action`
 * slot: custom sidebar themes (for example dsh-claude-style's standalone search
 * layout) hide or reposition the shipped search slot, so the old foreign-node
 * injection plus "is the search slot squeezed?" probe permanently suppressed
 * the button. These static checks guard that the launcher stays a real slot
 * entry and that the fragile DOM bookkeeping does not come back.
 */
import assert from 'node:assert/strict'
import { readClient } from './client-helpers.mjs'

const source = readClient()

// Registered in the official header action slot beside the shipped controls.
assert.match(
  source,
  /ctx\.slots\.inject\('sidebar\.workspaces\.header\.action',\s*\(\)\s*=>\s*ctx\.slots\.register\(/,
  'the launcher registers through the official header action slot',
)
const registration = source.match(
  /ctx\.slots\.inject\('sidebar\.workspaces\.header\.action',[\s\S]*?\n        \)\n/,
)
assert.ok(registration, 'header action slot registration block exists')
assert.match(registration[0], /name:\s*'sidebar\.workspaces\.header\.action'/, 'registers for the header action slot')
assert.match(registration[0], /LauncherButton/, 'renders the launcher component')
assert.match(registration[0], /id:\s*'workspace-manager'/, 'uses the plugin id as the slot cell id')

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

// Slot entries are React elements owned by the sidebar; injecting foreign DOM
// nodes into its header (and suppressing them on a squeezed search slot) is
// what broke under custom sidebar themes.
assert.doesNotMatch(source, /class\*="searchSlot"/, 'no longer probes the themeable search slot')
assert.doesNotMatch(component[0], /querySelector|closest|data-sidebar-workspace-header|searchSlot/, 'launcher component touches no header DOM')
assert.doesNotMatch(registration[0], /data-sidebar-workspace-header|searchSlot|MutationObserver|ResizeObserver/, 'registration needs no DOM observation')
assert.doesNotMatch(source, /syncLauncher|scheduleLauncher|launcherSuppressedWidth|createLauncherNode/, 'DOM launcher bookkeeping removed')
assert.doesNotMatch(source, /insertBefore\(launcher/, 'no foreign node inserted into the official header')

console.log('launcher slot: ok')
