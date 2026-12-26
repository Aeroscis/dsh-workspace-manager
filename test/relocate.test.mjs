/**
 * Relocation core, exercised without a live DSH host.
 *
 * `lib/relocate.js` targets DSH 0.4's environment model. Tested here:
 *   1. name/occupancy/path validation and the completed-prefix boundary;
 *   2. moveDirectory/rollbackMove over real temp directories;
 *   3. relocateWorkspace/probeWorkspace against a fake Host: updating the
 *      default environment's resources in place (same workspace id), forking
 *      conversations through `data.fork` + `agents.createFromData`, keeping
 *      sessions already at the target, archiving/detaching the rest, and
 *      rolling the directory back when the environment write fails.
 */
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  completedPrefixBoundary,
  isInsideRoot,
  moveDirectory,
  occupied,
  pathsEqual,
  probeWorkspace,
  relocateWorkspace,
  rollbackMove,
  validateName,
  workspaceMainDirectory,
} from '../lib/relocate.js'

// ------------------------------------------------------------- validateName
if (process.platform === 'win32') {
  assert.equal(validateName('new-name'), undefined)
  assert.equal(validateName(' con'), '「con」是 Windows 保留名')
  // 'a:b' resolves to basename 'b' on win32, so the separator check fires first;
  // use a character that stays a single basename segment to reach the char list.
  assert.equal(validateName('a:b'), '目录名只能是单段路径，不能含路径分隔符')
  assert.equal(validateName('a<b'), '目录名含 Windows 不允许的字符（< > : " | ? *）')
  assert.equal(validateName('a\\b'), '目录名只能是单段路径，不能含路径分隔符')
  // The name is trimmed first, so trailing spaces never reach the check;
  // trailing dots do.
  assert.equal(validateName('sp '), undefined)
  assert.equal(validateName('dot.'), '目录名不能以空格或点结尾（Windows 会静默去掉它们）')
}
assert.equal(validateName(''), '目录名不能为空')
assert.equal(validateName('..'), '目录名不能是 . 或 ..')

// --------------------------------------------------------- completed prefix
assert.equal(completedPrefixBoundary([]), undefined)
assert.equal(completedPrefixBoundary(undefined), undefined)
assert.equal(completedPrefixBoundary([{ type: 'user/message', seq: 0 }]), undefined)

// A completed prefix carries everything up to the boundary plus trailing bookkeeping.
const events = [
  { type: 'session/start', seq: 0 },
  { type: 'turn/start', seq: 1 },
  { type: 'user/message', seq: 2 },
  { type: 'turn/end', seq: 3 },
  // Trailing bookkeeping that belongs to the completed turn, not a new one:
  { type: 'session/title', seq: 4 },
  { type: 'turn/start', seq: 5 },
  { type: 'user/message', seq: 6 },
]
assert.equal(completedPrefixBoundary(events), 4)

// A new user message after the boundary does not leak into the prefix.
const events2 = [
  { type: 'turn/start', seq: 0 },
  { type: 'turn/end', seq: 1 },
  { type: 'user/message', seq: 2, surfaceOp: 'append' },
]
assert.equal(completedPrefixBoundary(events2), 1, 'the pending user message stays out of the prefix')

// ------------------------------------------------------------------ occupied
const base = await mkdtemp(join(tmpdir(), 'wsm-relocate-'))
try {
  const source = join(base, 'proj')
  await mkdir(source, { recursive: true })
  await writeFile(join(source, 'hello.txt'), 'hi', 'utf8')

  // ----------------------------------------------------- pathsEqual / inside
  // 用真实临时路径断言，平台无关：这段以前拿写死的 `D:\...` 直接断言，
  // 在 Linux 上 `isInsideRoot` 恒为 false，CI 从 0.4.0 起就一直红。
  assert.equal(pathsEqual(base, base), true)
  assert.equal(isInsideRoot(base, join(base, 'inner')), true)
  assert.equal(isInsideRoot(base, join(base, 'inner', 'deeper')), true)
  assert.equal(isInsideRoot(base, `${base}-sibling`), false)
  assert.equal(isInsideRoot(base, base), false)
  if (process.platform === 'win32') {
    // Windows 额外语义：大小写不敏感。
    assert.equal(pathsEqual('D:\\a\\b', 'd:\\A\\B'), true)
    assert.equal(isInsideRoot('D:\\root', 'D:\\root\\inner'), true)
  }

  assert.equal(occupied(source), true)
  assert.equal(occupied(join(base, 'missing')), false)

  // ------------------------------------------------------- moveDirectory
  const target = join(base, 'renamed')
  assert.equal(await moveDirectory(source, target), 'rename')
  await assert.rejects(stat(source), (error) => error.code === 'ENOENT')
  await assert.doesNotReject(stat(join(target, 'hello.txt')))

  // ------------------------------------------------------ rollbackMove
  // An environment-update failure mid-orchestration must not leave the folder
  // displaced: rollback puts it back byte-for-byte.
  const displaced = join(base, 'moved-again')
  await moveDirectory(target, displaced)
  assert.equal(await rollbackMove(target, displaced), true)
  await assert.doesNotReject(stat(join(target, 'hello.txt')))
  await assert.rejects(stat(displaced), (error) => error.code === 'ENOENT')
} finally {
  await rm(base, { recursive: true, force: true })
}

// ------------------------------------------------------------ fake Host
/**
 * Build a fake 0.4 Host around real temp directories.
 * `observe` maps a session id to its observation (header.cwd, events, optional
 * projections); `sessionsLive` lists the ids that still have a live Session.
 */
function makeHost({ workspaceId = 'w1', envId = 'env1', resources, sessionIds = [], observe = {}, sessionsLive = [], failures = {} }) {
  const calls = {
    setResources: [],
    archived: [],
    detached: [],
    attached: [],
    createdFromData: [],
    forks: [],
    canceled: [],
    created: [],
    disposed: [],
  }
  const workspace = {
    id: workspaceId,
    title: 'proj',
    defaultEnvironmentId: envId,
    sessionIds: [...sessionIds],
    async attachSession(id) {
      if (!this.sessionIds.includes(id)) this.sessionIds.unshift(id)
      calls.attached.push(id)
    },
    async detachSession(id) {
      this.sessionIds = this.sessionIds.filter((candidate) => candidate !== id)
      calls.detached.push(id)
    },
  }
  const environments = new Map([[envId, { id: envId, resources, createdAt: '', updatedAt: '' }]])
  const envStore = {
    get: (id) => environments.get(id),
    mainDirectory: (id) => {
      const environment = environments.get(id)
      if (environment === undefined) throw new Error(`no environment ${id}`)
      return environment.resources[0].path
    },
    async setResources(id, next) {
      calls.setResources.push({ id, resources: next })
      if (failures.setResources) throw new Error('setResources failed')
      const environment = environments.get(id)
      environment.resources = next
      return environment
    },
    async unavailable() {
      return []
    },
  }
  const registry = {
    environments: envStore,
    get: (id) => (id === workspaceId ? workspace : undefined),
    async archiveSession(sessionId, options) {
      if (failures.archive) throw new Error('archive failed')
      calls.archived.push({ sessionId, options })
    },
  }
  let plainCounter = 0
  const sessionController = {
    async create(request) {
      calls.created.push(request)
      plainCounter += 1
      return { sessionId: `session-plain-${plainCounter}` }
    },
    cancel(request) {
      calls.canceled.push(request.sessionId)
      return { accepted: true }
    },
  }
  const sessionQuery = {
    async observeSession(sessionId) {
      const spec = observe[sessionId]
      if (spec === undefined) throw new Error(`no such session ${sessionId}`)
      const events = spec.events ?? []
      const state = { disposed: false }
      const observation = {
        header: { id: sessionId, cwd: spec.headerCwd },
        cursor: events.length - 1,
        events,
        persistedEventCount: spec.persistedEventCount ?? events.length,
        projections: spec.projections,
        data: {
          async readEvents(from, to) {
            return events.slice(from ?? 0, to ?? events.length)
          },
          async fork(childId, options) {
            calls.forks.push({ childId, options })
            return { childId, options, close: async () => {} }
          },
        },
        dispose() {
          state.disposed = true
          calls.disposed.push(sessionId)
        },
        [Symbol.dispose]() {
          state.disposed = true
          calls.disposed.push(sessionId)
        },
      }
      return observation
    },
  }
  const agents = {
    async create(request) {
      calls.created.push(request)
      return { agent: {}, dispose: async () => {} }
    },
    async createFromData(data, options) {
      calls.createdFromData.push({ data, options })
      return { agent: {}, dispose: async () => {} }
    },
  }
  const presets = {
    async resolve(id) {
      return { id: id ?? 'standard' }
    },
    async mount() {
      return { id: 'standard' }
    },
  }
  const defaultModel = {
    currentSelection() {
      return { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' }
    },
  }
  const live = new Set(sessionsLive)
  const ctx = {
    get(name) {
      switch (name) {
        case 'workspaceRegistry':
          return registry
        case 'sessions':
          return { get: (id) => (live.has(id) ? { id } : undefined) }
        case 'sessionController':
          return sessionController
        case 'sessionQuery':
          return sessionQuery
        case 'agents':
          return agents
        case 'agentPresets':
          return presets
        case 'agentDefaultModel':
          return defaultModel
        default:
          return undefined
      }
    },
  }
  return { ctx, registry, workspace, envStore, environments, calls }
}

// ------------------------------------------------------------------ probe
{
  const baseDir = await mkdtemp(join(tmpdir(), 'wsm-probe-'))
  try {
    const host = makeHost({
      resources: [{ kind: 'dir', path: baseDir }, { kind: 'dir', path: join(baseDir, 'extra') }],
      sessionIds: ['s1', 's2'],
    })
    assert.equal(workspaceMainDirectory(host.registry, host.workspace), baseDir)
    const probe = await probeWorkspace(host.ctx, 'w1')
    assert.equal(probe.ok, true)
    assert.equal(probe.environmentId, 'env1')
    assert.equal(probe.path, baseDir)
    assert.equal(probe.sessionCount, 2)
    assert.equal(probe.dirExists, true)
    assert.equal(probe.isDirectory, true)
    assert.equal((await probeWorkspace(host.ctx, 'missing')).ok, false)
  } finally {
    await rm(baseDir, { recursive: true, force: true })
  }
}

// ------------------------------------------- rebind only (no folder move)
{
  const baseDir = await mkdtemp(join(tmpdir(), 'wsm-rebind-'))
  try {
    const from = join(baseDir, 'old')
    const target = join(baseDir, 'new')
    const extra = join(baseDir, 'extra')
    await mkdir(from, { recursive: true })
    await mkdir(target, { recursive: true })
    await mkdir(extra, { recursive: true })
    const host = makeHost({
      resources: [
        { kind: 'dir', path: from },
        { kind: 'dir', path: extra },
      ],
      sessionIds: [],
    })
    const result = await relocateWorkspace(host.ctx, () => {}, {
      workspaceId: 'w1',
      targetPath: target,
      moveDir: false,
      carry: true,
      confirm: true,
    })
    assert.equal(result.ok, true)
    assert.equal(result.moved, false)
    assert.equal(result.to, target)
    assert.equal(result.from, from)
    assert.equal(result.oldWorkspaceId, 'w1')
    assert.equal(result.newWorkspaceId, 'w1', 'the workspace id stays the same')
    assert.equal(result.environmentId, 'env1')
    assert.equal(result.archived, 0)
    assert.equal(result.orderKept, true)
    assert.equal(host.calls.setResources.length, 1)
    assert.deepEqual(host.calls.setResources[0], {
      id: 'env1',
      resources: [
        { kind: 'dir', path: target },
        { kind: 'dir', path: extra },
      ],
    })
    assert.equal(host.calls.createdFromData.length, 0)
    // No sessions left: a fresh placeholder session opens at the target and joins the same workspace.
    assert.equal(result.createdPlainSessionId, 'session-plain-1')
    assert.deepEqual(host.calls.created, [{ cwd: target }])
    assert.deepEqual(host.calls.attached, ['session-plain-1'])
    assert.deepEqual(host.workspace.sessionIds, ['session-plain-1'])
  } finally {
    await rm(baseDir, { recursive: true, force: true })
  }
}

// ------------------------------------- move folder + carry conversations
{
  const baseDir = await mkdtemp(join(tmpdir(), 'wsm-move-carry-'))
  try {
    const from = join(baseDir, 'old')
    const target = join(baseDir, 'new')
    await mkdir(from, { recursive: true })
    await writeFile(join(from, 'hello.txt'), 'hi', 'utf8')
    const host = makeHost({
      resources: [{ kind: 'dir', path: from }],
      sessionIds: ['session-old'],
      sessionsLive: ['session-old'],
      observe: {
        'session-old': {
          headerCwd: from,
          events: [
            { type: 'turn/start', seq: 0 },
            { type: 'user/message', seq: 1 },
            { type: 'turn/end', seq: 2 },
          ],
          projections: { values: { agentPreset: 'standard' } },
        },
      },
    })
    const result = await relocateWorkspace(host.ctx, () => {}, {
      workspaceId: 'w1',
      targetPath: target,
      moveDir: true,
      carry: true,
      confirm: true,
    })
    assert.equal(result.ok, true)
    assert.equal(result.moved, 'rename')
    assert.equal(result.to, target)
    assert.equal(result.oldWorkspaceId, 'w1')
    assert.equal(result.newWorkspaceId, 'w1')
    assert.equal(result.canceled, 1)
    assert.deepEqual(host.calls.canceled, ['session-old'])
    // The folder really moved; the default environment now points at the target.
    await assert.doesNotReject(stat(join(target, 'hello.txt')))
    await assert.rejects(stat(from), (error) => error.code === 'ENOENT')
    assert.deepEqual(host.calls.setResources[0].resources, [{ kind: 'dir', path: target }])
    // Conversation forked through the official data.fork + createFromData path.
    assert.equal(host.calls.forks.length, 1)
    assert.equal(host.calls.forks[0].options.at, 2)
    assert.equal(host.calls.forks[0].options.meta.cwd, target)
    assert.equal(host.calls.forks[0].options.meta.agentPreset, 'standard')
    assert.equal(host.calls.createdFromData.length, 1)
    assert.equal(host.calls.createdFromData[0].data.childId, host.calls.forks[0].childId)
    const options = host.calls.createdFromData[0].options
    assert.deepEqual(options.agentOptions, {
      provider: 'deepseek',
      model: 'deepseek-chat',
      reasoningEffort: 'high',
    })
    assert.equal(typeof options.setup, 'function')
    assert.equal(result.carried.length, 1)
    assert.equal(result.carried[0].sourceSessionId, 'session-old')
    const childId = result.carried[0].sessionId
    assert.match(childId, /^session-/)
    assert.notEqual(childId, 'session-old')
    // Child joins the same workspace; the old session is archived and detached.
    assert.deepEqual(host.calls.attached, [childId])
    assert.equal(host.workspace.sessionIds.includes(childId), true)
    assert.equal(host.workspace.sessionIds.includes('session-old'), false)
    assert.deepEqual(host.calls.archived, [{ sessionId: 'session-old', options: { stopActivity: true } }])
    assert.deepEqual(host.calls.detached, ['session-old'])
    assert.equal(result.archived, 1)
    assert.equal(result.attached.length, 0)
    assert.equal(result.orderKept, true)
    assert.deepEqual(host.calls.disposed, ['session-old'], 'the observation lease is released')
    assert.equal(host.calls.created.length, 0, 'no placeholder is needed when a conversation was carried')
  } finally {
    await rm(baseDir, { recursive: true, force: true })
  }
}

// ------------------------------------ session already at target is kept as-is
{
  const baseDir = await mkdtemp(join(tmpdir(), 'wsm-keep-'))
  try {
    const from = join(baseDir, 'old')
    const target = join(baseDir, 'new')
    await mkdir(from, { recursive: true })
    await mkdir(target, { recursive: true })
    const host = makeHost({
      resources: [{ kind: 'dir', path: from }],
      sessionIds: ['session-here'],
      observe: {
        'session-here': {
          headerCwd: target,
          events: [
            { type: 'turn/start', seq: 0 },
            { type: 'turn/end', seq: 1 },
          ],
        },
      },
    })
    const result = await relocateWorkspace(host.ctx, () => {}, {
      workspaceId: 'w1',
      targetPath: target,
      moveDir: false,
      carry: true,
      confirm: true,
    })
    assert.equal(result.ok, true)
    assert.deepEqual(result.attached, ['session-here'])
    assert.equal(result.carried.length, 0)
    assert.equal(host.calls.forks.length, 0, 'a session already at the target needs no fork')
    assert.equal(host.calls.createdFromData.length, 0)
    assert.equal(host.calls.created.length, 0, 'the kept session means no placeholder is opened')
    assert.equal(result.archived, 0)
    assert.equal(host.calls.archived.length, 0)
    assert.deepEqual(host.workspace.sessionIds, ['session-here'])
  } finally {
    await rm(baseDir, { recursive: true, force: true })
  }
}

// ----------------------------------------- carry=false archives old sessions
{
  const baseDir = await mkdtemp(join(tmpdir(), 'wsm-nocarry-'))
  try {
    const from = join(baseDir, 'old')
    const target = join(baseDir, 'new')
    await mkdir(from, { recursive: true })
    await mkdir(target, { recursive: true })
    const host = makeHost({
      resources: [{ kind: 'dir', path: from }],
      sessionIds: ['session-old'],
      observe: {
        'session-old': {
          headerCwd: from,
          events: [
            { type: 'turn/start', seq: 0 },
            { type: 'turn/end', seq: 1 },
          ],
        },
      },
    })
    const result = await relocateWorkspace(host.ctx, () => {}, {
      workspaceId: 'w1',
      targetPath: target,
      moveDir: false,
      carry: false,
      confirm: true,
    })
    assert.equal(result.ok, true)
    assert.equal(host.calls.forks.length, 0, 'carry=false does not fork history')
    assert.equal(result.carried.length, 0)
    assert.equal(result.archived, 1)
    assert.deepEqual(host.calls.detached, ['session-old'])
    assert.equal(result.createdPlainSessionId, 'session-plain-1')
    assert.deepEqual(host.workspace.sessionIds, ['session-plain-1'])
  } finally {
    await rm(baseDir, { recursive: true, force: true })
  }
}

// --------------------------- environment write failure rolls the folder back
{
  const baseDir = await mkdtemp(join(tmpdir(), 'wsm-rollback-'))
  try {
    const from = join(baseDir, 'old')
    const target = join(baseDir, 'new')
    await mkdir(from, { recursive: true })
    await writeFile(join(from, 'keep.txt'), 'keep', 'utf8')
    const host = makeHost({
      resources: [{ kind: 'dir', path: from }],
      sessionIds: [],
      failures: { setResources: true },
    })
    const result = await relocateWorkspace(host.ctx, () => {}, {
      workspaceId: 'w1',
      targetPath: target,
      moveDir: true,
      carry: true,
      confirm: true,
    })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'fs')
    await assert.doesNotReject(stat(join(from, 'keep.txt')), 'directory is back at its original path')
    await assert.rejects(stat(target), (error) => error.code === 'ENOENT')
    assert.equal(host.envStore.mainDirectory('env1'), from, 'environment still points at the original path')
    assert.equal(host.calls.created.length, 0)
  } finally {
    await rm(baseDir, { recursive: true, force: true })
  }
}

console.log('relocate core: ok')
