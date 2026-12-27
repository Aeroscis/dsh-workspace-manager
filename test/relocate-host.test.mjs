/**
 * Host-side relocation orchestration against fake registries.
 *
 * Covers both workspace storage shapes:
 *   - DSH 0.4 v3: Workspace has no `.path`; the directory lives on the default
 *     environment, updates go through `environments.setResources`, sessions are
 *     attached by explicit accounting, and historical forks go through
 *     `ReadonlySessionData.fork` + `agents.createFromData`.
 *   - older hosts: Workspace.path / registry.create / delete / insertBefore and
 *     `agents.create` with a seed still work as before.
 */
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, stat, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { probeWorkspace, relocateWorkspace } from '../lib/relocate.js'

async function tempBase(label) {
  return realpath(await mkdtemp(join(tmpdir(), `wsm-${label}-`)))
}

// ------------------------------------------------------------ fake v3 host
function makeV3Host({
  workspaces,
  sessionQuery,
  agents,
  sessionController,
  presets,
  defaultModel,
  liveSessions = new Set(),
  failSetResources = false,
}) {
  const calls = []
  const archived = new Set()
  const envs = new Map()
  const records = new Map()
  const entities = new Map()
  const order = []
  let seq = 0

  for (const ws of workspaces) {
    const envId = ws.environmentId ?? `env-${++seq}`
    const resources = ws.resources ?? [{ kind: 'dir', path: ws.path }]
    envs.set(envId, {
      id: envId,
      resources: resources.map((resource) => ({ ...resource })),
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    })
    const record = {
      id: ws.id,
      title: ws.title ?? basename(ws.path ?? resources[0].path),
      environmentId: envId,
      sessionIds: [...(ws.sessionIds ?? [])],
    }
    records.set(record.id, record)
    order.push(record.id)
  }

  const entityFor = (record) => {
    if (entities.has(record.id)) return entities.get(record.id)
    const entity = {
      get id() { return record.id },
      get title() { return record.title },
      get defaultEnvironmentId() { return record.environmentId },
      get sessionIds() { return [...record.sessionIds] },
      async setTitle(title) {
        record.title = title
        calls.push({ op: 'setTitle', workspaceId: record.id, title })
      },
      async attachSession(sessionId) {
        for (const other of records.values()) {
          if (other.id !== record.id && other.sessionIds.includes(sessionId)) {
            const error = new Error(`cannot attach session '${sessionId}': workspace '${other.id}' already accounts it`)
            error.code = 'WORKSPACE_SESSION_OWNED'
            throw error
          }
        }
        if (!record.sessionIds.includes(sessionId)) {
          record.sessionIds = [sessionId, ...record.sessionIds]
        }
        calls.push({ op: 'attach', workspaceId: record.id, sessionId })
      },
      async detachSession(sessionId) {
        record.sessionIds = record.sessionIds.filter((id) => id !== sessionId)
        calls.push({ op: 'detach', workspaceId: record.id, sessionId })
      },
    }
    entities.set(record.id, entity)
    return entity
  }

  const registry = {
    environments: {
      mainDirectory(id) {
        const environment = envs.get(id)
        if (environment === undefined) throw new Error(`unknown environment ${id}`)
        return environment.resources[0].path
      },
      get(id) {
        const environment = envs.get(id)
        return environment === undefined
          ? undefined
          : { ...environment, resources: environment.resources.map((resource) => ({ ...resource })) }
      },
      async setResources(id, resources) {
        calls.push({
          op: 'setResources',
          id,
          resources: resources.map((resource) => ({ ...resource })),
        })
        if (failSetResources) throw new Error('disk full')
        const environment = envs.get(id)
        if (environment === undefined) throw new Error(`unknown environment ${id}`)
        if (resources.length === 0) throw new Error('empty resources')
        const paths = resources.map((resource) => resource.path)
        if (new Set(paths).size !== paths.length) throw new Error('duplicate resources')
        const normalized = []
        for (const resource of resources) {
          const info = await stat(resource.path)
          if (!info.isDirectory()) throw new Error(`not a directory: ${resource.path}`)
          normalized.push({ kind: 'dir', path: await realpath(resource.path) })
        }
        environment.resources = normalized
        environment.updatedAt = '2026-01-02T00:00:00.000Z'
        return { ...environment, resources: environment.resources.map((resource) => ({ ...resource })) }
      },
    },
    get(id) {
      const record = records.get(id)
      return record === undefined ? undefined : entityFor(record)
    },
    list() { return order.map((id) => entityFor(records.get(id))) },
    async create(path) {
      const canonical = await realpath(path)
      for (const id of order) {
        const record = records.get(id)
        if (envs.get(record.environmentId).resources[0].path === canonical) return entityFor(record)
      }
      const id = `ws-${++seq}`
      const envId = `env-${++seq}`
      const record = { id, title: basename(canonical) || canonical, environmentId: envId, sessionIds: [] }
      records.set(id, record)
      envs.set(envId, {
        id: envId,
        resources: [{ kind: 'dir', path: canonical }],
        createdAt: '2026-01-02T00:00:00.000Z',
        updatedAt: '2026-01-02T00:00:00.000Z',
      })
      order.unshift(id)
      calls.push({ op: 'create', workspaceId: id, path: canonical })
      return entityFor(record)
    },
    async delete(id) {
      calls.push({ op: 'delete', workspaceId: id })
      const record = records.get(id)
      if (record === undefined) return false
      records.delete(id)
      envs.delete(record.environmentId)
      const at = order.indexOf(id)
      if (at >= 0) order.splice(at, 1)
      return true
    },
    async insertBefore(id, beforeId) {
      calls.push({ op: 'insertBefore', workspaceId: id, beforeId })
      const from = order.indexOf(id)
      if (from < 0) throw new Error(`unknown workspace ${id}`)
      order.splice(from, 1)
      if (beforeId === undefined) {
        order.push(id)
      } else {
        const at = order.indexOf(beforeId)
        if (at < 0) throw new Error(`unknown workspace anchor ${beforeId}`)
        order.splice(at, 0, id)
      }
    },
    async resolveByPath(path) {
      const canonical = await realpath(path)
      for (const id of order) {
        const record = records.get(id)
        if (envs.get(record.environmentId).resources[0].path === canonical) return entityFor(record)
      }
      return undefined
    },
    async archiveSession(sessionId) {
      archived.add(sessionId)
      calls.push({ op: 'archive', sessionId })
    },
  }

  const services = {
    workspaceRegistry: registry,
    sessions: { get: (id) => (liveSessions.has(id) ? { id } : undefined) },
    sessionQuery,
    agents,
    sessionController,
    agentPresets: presets,
    agentDefaultModel: defaultModel,
  }
  return {
    ctx: { get: (name) => services[name] },
    registry,
    calls,
    archived,
    records,
    envs,
    order,
    log: () => {},
  }
}

// -------------------------------------------------------- fake legacy host
function makeLegacyHost({ workspaces, sessionQuery, agents, sessionController }) {
  const calls = []
  const archived = new Set()
  const records = new Map()
  const entities = new Map()
  const order = []

  for (const ws of workspaces) {
    const record = {
      id: ws.id,
      title: ws.title ?? basename(ws.path),
      path: ws.path,
      sessionIds: [...(ws.sessionIds ?? [])],
    }
    records.set(record.id, record)
    order.push(record.id)
  }

  const entityFor = (record) => {
    if (entities.has(record.id)) return entities.get(record.id)
    const entity = {
      get id() { return record.id },
      get title() { return record.title },
      get path() { return record.path },
      get sessionIds() { return [...record.sessionIds] },
      async attachSession(sessionId) {
        if (!record.sessionIds.includes(sessionId)) {
          record.sessionIds = [sessionId, ...record.sessionIds]
        }
        calls.push({ op: 'attach', workspaceId: record.id, sessionId })
      },
    }
    entities.set(record.id, entity)
    return entity
  }

  const registry = {
    get(id) {
      const record = records.get(id)
      return record === undefined ? undefined : entityFor(record)
    },
    list() { return order.map((id) => entityFor(records.get(id))) },
    async resolveByPath(path) {
      const canonical = await realpath(path)
      for (const id of order) {
        if (records.get(id).path === canonical) return entityFor(records.get(id))
      }
      return undefined
    },
    async create(path) {
      const canonical = await realpath(path)
      for (const id of order) {
        if (records.get(id).path === canonical) return entityFor(records.get(id))
      }
      const record = { id: 'fresh', title: basename(canonical) || canonical, path: canonical, sessionIds: [] }
      records.set(record.id, record)
      order.unshift(record.id)
      calls.push({ op: 'create', workspaceId: record.id, path: canonical })
      return entityFor(record)
    },
    async delete(id) {
      calls.push({ op: 'delete', workspaceId: id })
      if (!records.has(id)) return false
      records.delete(id)
      const at = order.indexOf(id)
      if (at >= 0) order.splice(at, 1)
      return true
    },
    async insertBefore(id, beforeId) {
      calls.push({ op: 'insertBefore', workspaceId: id, beforeId })
      const from = order.indexOf(id)
      if (from < 0) throw new Error(`unknown workspace ${id}`)
      order.splice(from, 1)
      if (beforeId === undefined) {
        order.push(id)
      } else {
        const at = order.indexOf(beforeId)
        if (at < 0) throw new Error(`unknown workspace anchor ${beforeId}`)
        order.splice(at, 0, id)
      }
    },
    async archiveSession(sessionId) {
      archived.add(sessionId)
      calls.push({ op: 'archive', sessionId })
    },
  }

  const services = {
    workspaceRegistry: registry,
    sessions: { get: () => undefined },
    sessionQuery,
    agents,
    sessionController,
  }
  return {
    ctx: { get: (name) => services[name] },
    calls,
    archived,
    records,
    order,
    log: () => {},
  }
}

function makeLegacyObservation(cwd, events, disposed) {
  return {
    header: { cwd },
    events,
    projections: { values: {} },
    [Symbol.dispose]() { disposed.push('s1') },
  }
}

// ------------------------------------------------------------- scenario 1
// v3 move: same workspace id and environment, updated main directory, extra
// resources preserved, history carried with sessionData.fork + createFromData.
{
  const base = await tempBase('v3-move')
  try {
    const source = join(base, 'oldproj')
    const target = join(base, 'newproj')
    const extra = join(base, 'extra')
    await mkdir(source)
    await mkdir(extra)
    await writeFile(join(source, 'hello.txt'), 'hi', 'utf8')
    const sourceReal = await realpath(source)
    const extraReal = await realpath(extra)
    const targetReal = join(base, 'newproj')

    const disposed = []
    const forkCalls = []
    const createFromDataCalls = []
    const legacyCreateCalls = []
    const canceled = []
    let presetMount
    const eventsWithSyntheticTail = [
      { type: 'session/start', seq: 0 },
      { type: 'turn/start', seq: 1 },
      { type: 'user/message', seq: 2 },
      { type: 'turn/end', seq: 3 },
      { type: 'session/title', seq: 4 },
      // Beyond persistedEventCount: a cold observation's synthetic closer.
      { type: 'step/start', seq: 5 },
    ]
    const observations = new Map([
      ['s1', {
        header: { cwd: sourceReal },
        events: eventsWithSyntheticTail,
        persistedEventCount: 5,
        projections: { values: { agentPreset: 'coder' } },
        data: {
          persistedEventCount: 5,
          async fork(childId, options) {
            forkCalls.push({ childId, options })
            return { childId, async close() {} }
          },
        },
        [Symbol.dispose]() { disposed.push('s1') },
      }],
      ['s2', {
        header: { cwd: sourceReal },
        events: [{ type: 'user/message', seq: 0 }],
        persistedEventCount: 1,
        projections: { values: {} },
        [Symbol.dispose]() { disposed.push('s2') },
      }],
    ])
    const agents = {
      async createFromData(data, options) {
        createFromDataCalls.push({ data, options })
      },
      async create(options) {
        legacyCreateCalls.push(options)
      },
    }
    const host = makeV3Host({
      workspaces: [{
        id: 'w1',
        title: 'oldproj',
        environmentId: 'env-a',
        resources: [
          { kind: 'dir', path: sourceReal },
          { kind: 'dir', path: extraReal },
        ],
        sessionIds: ['s2', 's1'],
      }],
      sessionQuery: { observeSession: async (id) => observations.get(id) },
      agents,
      sessionController: {
        async cancel({ sessionId }) { canceled.push(sessionId); return true },
        async create() { throw new Error('plain session should not be needed') },
      },
      presets: {
        async resolve(requested) { return { id: requested ?? 'default' } },
        async mount(agentCtx, id) { presetMount = { agentCtx, id } },
      },
      defaultModel: { currentSelection: () => ({ provider: 'p', model: 'm', reasoningEffort: 'high' }) },
      liveSessions: new Set(['s1']),
    })

    const probe = await probeWorkspace(host.ctx, 'w1')
    assert.equal(probe.ok, true)
    assert.equal(probe.path, sourceReal, 'probe resolves v3 path through mainDirectory')
    assert.equal(probe.title, 'oldproj')
    assert.equal(probe.sessionCount, 2)
    assert.equal(probe.dirExists, true)
    assert.equal(probe.isDirectory, true)

    const result = await relocateWorkspace(host.ctx, host.log, {
      workspaceId: 'w1',
      targetPath: target,
      moveDir: true,
      carry: true,
      confirm: true,
    })

    assert.equal(result.ok, true)
    assert.equal(result.inPlace, true)
    assert.equal(result.oldWorkspaceId, 'w1')
    assert.equal(result.newWorkspaceId, 'w1', 'v3 keeps the workspace id')
    assert.equal(result.from, sourceReal)
    assert.equal(result.to, await realpath(target))
    assert.equal(result.to, targetReal)
    assert.equal(result.moved, 'rename')
    assert.equal(result.orderKept, true)
    assert.equal(result.oldRecordRemoved, false)
    assert.deepEqual(result.attached, [])
    assert.equal(result.carried.length, 1)
    assert.equal(result.carried[0].sourceSessionId, 's1')
    const childId = result.carried[0].sessionId
    assert.match(childId, /^session-/)
    assert.equal(result.archived, 2)
    assert.equal(result.detached, 2)
    assert.equal(result.canceled, 1)
    assert.deepEqual(canceled, ['s1'])

    assert.equal(forkCalls.length, 1)
    assert.equal(forkCalls[0].childId, childId)
    assert.equal(forkCalls[0].options.at, 4, 'cut uses stored events only, including the standalone title tail')
    assert.deepEqual(forkCalls[0].options.meta, {
      cwd: await realpath(target),
      parentSession: 's1',
      agentPreset: 'coder',
    })
    assert.equal(legacyCreateCalls.length, 0, 'v3 must not call the seeded agents.create path')
    assert.equal(createFromDataCalls.length, 1)
    assert.equal(createFromDataCalls[0].data.childId, childId)
    assert.deepEqual(createFromDataCalls[0].options.agentOptions, { provider: 'p', model: 'm', reasoningEffort: 'high' })
    assert.equal(typeof createFromDataCalls[0].options.setup, 'function')
    await createFromDataCalls[0].options.setup({}, {})
    assert.deepEqual(presetMount, { agentCtx: {}, id: 'coder' })

    assert.deepEqual(host.order, ['w1'], 'order and workspace identity stay intact')
    const record = host.records.get('w1')
    assert.equal(record.title, 'newproj', 'title follows the new directory name')
    assert.deepEqual(record.sessionIds, [childId], 'only the carried child remains accounted')
    const environment = host.envs.get('env-a')
    assert.equal(environment.resources[0].path, await realpath(target))
    assert.equal(environment.resources[1].path, extraReal, 'extra environment resources are preserved')
    assert.deepEqual([...host.archived].sort(), ['s1', 's2'])
    assert.deepEqual(disposed.sort(), ['s1', 's2'], 'observations are disposed, including skipped ones')
    const setResourcesCall = host.calls.find((call) => call.op === 'setResources')
    assert.equal(setResourcesCall.id, 'env-a')
    assert.equal(setResourcesCall.resources[0].path, await realpath(target))
    assert.equal(setResourcesCall.resources[1].path, extraReal)
    await assert.rejects(stat(source), (error) => error.code === 'ENOENT')
    await stat(join(target, 'hello.txt'))

    const probeAfter = await probeWorkspace(host.ctx, 'w1')
    assert.equal(probeAfter.ok, true)
    assert.equal(probeAfter.path, await realpath(target))
    assert.equal(probeAfter.sessionCount, 1)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
}

// ------------------------------------------------------------- scenario 2
// v3 rebind: a session whose header cwd already points at the target attaches
// by id (already accounted stays accounted); no fork and no archive happen.
{
  const base = await tempBase('v3-rebind')
  try {
    const target = join(base, 'here')
    await mkdir(target)
    const targetReal = await realpath(target)
    let forkCalls = 0
    let createFromDataCalls = 0
    const host = makeV3Host({
      workspaces: [{
        id: 'w1',
        title: 'old-title',
        environmentId: 'env-a',
        resources: [{ kind: 'dir', path: join(base, 'missing-old') }],
        sessionIds: ['s-old'],
      }],
      sessionQuery: {
        observeSession: async () => ({
          header: { cwd: targetReal },
          events: [{ type: 'turn/start', seq: 0 }, { type: 'turn/end', seq: 1 }],
          data: {
            async fork() {
              forkCalls += 1
              throw new Error('fork should not be called for an already-there session')
            },
          },
          [Symbol.dispose]() {},
        }),
      },
      agents: {
        async createFromData() { createFromDataCalls += 1 },
        async create() { throw new Error('legacy create should not be used') },
      },
      sessionController: { async create() { throw new Error('plain session should not be needed') } },
    })

    const result = await relocateWorkspace(host.ctx, host.log, {
      workspaceId: 'w1',
      targetPath: target,
      moveDir: false,
      carry: true,
      confirm: true,
    })
    assert.equal(result.ok, true)
    assert.equal(result.inPlace, true)
    assert.deepEqual(result.attached, ['s-old'])
    assert.deepEqual(result.carried, [])
    assert.equal(result.archived, 0)
    assert.equal(result.detached, 0)
    assert.equal(forkCalls, 0)
    assert.equal(createFromDataCalls, 0)
    assert.deepEqual(host.records.get('w1').sessionIds, ['s-old'])
    assert.equal(host.envs.get('env-a').resources[0].path, targetReal)
    assert.equal(host.records.get('w1').title, 'here')
  } finally {
    await rm(base, { recursive: true, force: true })
  }
}

// ------------------------------------------------------------- scenario 3
// v3 move without carrying history: old sessions archive and detach; the plain
// replacement session is created through sessionController({ workspaceId })
// and actually belongs to the workspace.
{
  const base = await tempBase('v3-plain')
  try {
    const source = join(base, 'oldproj')
    const target = join(base, 'newproj')
    const targetReal = join(base, 'newproj')
    await mkdir(source)
    const sourceReal = await realpath(source)
    const createRequests = []
    const host = makeV3Host({
      workspaces: [{
        id: 'w1',
        title: 'oldproj',
        environmentId: 'env-a',
        resources: [{ kind: 'dir', path: sourceReal }],
        sessionIds: ['s1'],
      }],
      sessionQuery: undefined,
      agents: undefined,
      sessionController: {
        async create(request) {
          createRequests.push(request)
          return { sessionId: 'plain-1' }
        },
      },
    })

    const result = await relocateWorkspace(host.ctx, host.log, {
      workspaceId: 'w1',
      targetPath: target,
      moveDir: true,
      carry: false,
      confirm: true,
    })
    assert.equal(result.ok, true)
    assert.equal(result.createdPlainSessionId, 'plain-1')
    assert.deepEqual(result.carried, [])
    assert.deepEqual(createRequests, [{ workspaceId: 'w1' }], 'v3 asks the host to create in the workspace')
    assert.deepEqual(host.records.get('w1').sessionIds, ['plain-1'])
    assert.equal(host.envs.get('env-a').resources[0].path, targetReal)
    assert.equal(result.archived, 1)
    assert.equal(result.detached, 1)
    assert.deepEqual([...host.archived], ['s1'])
  } finally {
    await rm(base, { recursive: true, force: true })
  }
}

// ----------------------------------------------------------- scenario 3b
// v3 plain fallback through agents.create when sessionController is absent;
// the new session is attached to the workspace and appears in its account.
{
  const base = await tempBase('v3-agents-plain')
  try {
    const source = join(base, 'oldproj')
    const target = join(base, 'newproj')
    const targetReal = join(base, 'newproj')
    await mkdir(source)
    const sourceReal = await realpath(source)
    const created = []
    const host = makeV3Host({
      workspaces: [{
        id: 'w1',
        title: 'oldproj',
        environmentId: 'env-a',
        resources: [{ kind: 'dir', path: sourceReal }],
        sessionIds: [],
      }],
      sessionQuery: undefined,
      agents: {
        async create(options) {
          created.push(options)
          return { agent: { id: options.sessionId } }
        },
      },
      sessionController: undefined,
    })

    const result = await relocateWorkspace(host.ctx, host.log, {
      workspaceId: 'w1',
      targetPath: target,
      moveDir: true,
      carry: false,
      confirm: true,
    })
    assert.equal(result.ok, true)
    assert.equal(created.length, 1)
    assert.equal(created[0].meta.cwd, targetReal)
    assert.equal(result.createdPlainSessionId, created[0].sessionId)
    assert.deepEqual(host.records.get('w1').sessionIds, [created[0].sessionId])
  } finally {
    await rm(base, { recursive: true, force: true })
  }
}

// ------------------------------------------------------------- scenario 4
// v3 environment update failure after moving the folder rolls the folder back
// and leaves workspace accounting untouched.
{
  const base = await tempBase('v3-rollback')
  try {
    const source = join(base, 'oldproj')
    const target = join(base, 'newproj')
    await mkdir(source)
    await writeFile(join(source, 'keep.txt'), 'still here', 'utf8')
    const sourceReal = await realpath(source)
    const host = makeV3Host({
      workspaces: [{
        id: 'w1',
        title: 'oldproj',
        environmentId: 'env-a',
        resources: [{ kind: 'dir', path: sourceReal }],
        sessionIds: ['s1'],
      }],
      sessionQuery: undefined,
      agents: undefined,
      sessionController: undefined,
      failSetResources: true,
    })

    const result = await relocateWorkspace(host.ctx, host.log, {
      workspaceId: 'w1',
      targetPath: target,
      moveDir: true,
      carry: true,
      confirm: true,
    })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'fs')
    assert.match(result.message, /没能更新工作区目录/)
    await stat(join(source, 'keep.txt'))
    await assert.rejects(stat(target), (error) => error.code === 'ENOENT')
    assert.equal(host.envs.get('env-a').resources[0].path, sourceReal)
    assert.equal(host.records.get('w1').title, 'oldproj')
    assert.deepEqual(host.records.get('w1').sessionIds, ['s1'])
    assert.equal(host.archived.size, 0)
    assert.equal(host.calls.some((call) => call.op === 'archive' || call.op === 'detach'), false)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
}

// ------------------------------------------------------------- scenario 5
// Legacy host (no environments): replace-record flow still works, including
// seeded agents.create, archive, delete, and keeping the old order slot.
{
  const base = await tempBase('legacy')
  try {
    const source = join(base, 'legacy-old')
    const target = join(base, 'legacy-new')
    await mkdir(source)
    await mkdir(target)
    const sourceReal = await realpath(source)
    const targetReal = await realpath(target)
    const events = [
      { type: 'session/start', seq: 0 },
      { type: 'turn/start', seq: 1 },
      { type: 'user/message', seq: 2 },
      { type: 'turn/end', seq: 3 },
      { type: 'session/title', seq: 4 },
    ]
    const disposed = []
    const createCalls = []
    const agents = {
      async create(options) {
        createCalls.push(options)
        return { agent: { id: options.sessionId } }
      },
    }
    const host = makeLegacyHost({
      workspaces: [
        { id: 'other', path: join(base, 'other-dir'), sessionIds: [] },
        { id: 'old', title: 'legacy-old', path: sourceReal, sessionIds: ['s1'] },
        { id: 'tail', path: join(base, 'tail-dir'), sessionIds: [] },
      ],
      sessionQuery: {
        observeSession: async () => makeLegacyObservation(sourceReal, events, disposed),
      },
      agents,
      sessionController: undefined,
    })

    const result = await relocateWorkspace(host.ctx, host.log, {
      workspaceId: 'old',
      targetPath: targetReal,
      moveDir: false,
      carry: true,
      confirm: true,
    })
    assert.equal(result.ok, true)
    assert.equal(result.inPlace, undefined)
    assert.equal(result.oldWorkspaceId, 'old')
    assert.equal(result.newWorkspaceId, 'fresh')
    assert.equal(result.from, sourceReal)
    assert.equal(result.to, targetReal)
    assert.equal(result.archived, 1)
    assert.equal(result.oldRecordRemoved, true)
    assert.equal(result.orderKept, true)
    assert.equal(result.carried.length, 1)
    const childId = result.carried[0].sessionId
    assert.equal(createCalls.length, 1)
    assert.equal(createCalls[0].sessionId, childId)
    assert.equal(createCalls[0].inheritedEventCount, 5)
    assert.equal(createCalls[0].seed.at(-1).type, 'session/end-seed')
    assert.equal(createCalls[0].meta.cwd, targetReal)
    assert.equal(createCalls[0].meta.parentSession, 's1')
    assert.equal(createCalls[0].meta.isSeeded, true)
    assert.deepEqual(host.records.get('fresh').sessionIds, [childId])
    assert.deepEqual(host.order, ['other', 'fresh', 'tail'], 'fresh workspace fills the old workspace position')
    assert.equal(host.records.has('old'), false)
    assert.deepEqual([...host.archived], ['s1'])
    assert.deepEqual(disposed, ['s1'])
  } finally {
    await rm(base, { recursive: true, force: true })
  }
}

// ------------------------------------------------------------- scenario 6
// A missing directory still registered as another workspace's main directory
// claims the target just like an existing one: v3 conflict text reads it
// through mainDirectory, and nothing is moved.
{
  const base = await tempBase('dead-claim')
  try {
    const source = join(base, 'oldproj')
    const target = join(base, 'dead-target')
    await mkdir(source)
    const sourceReal = await realpath(source)
    const host = makeV3Host({
      workspaces: [
        {
          id: 'w1',
          title: 'oldproj',
          environmentId: 'env-a',
          resources: [{ kind: 'dir', path: sourceReal }],
          sessionIds: [],
        },
        {
          id: 'w2',
          title: 'ghost',
          environmentId: 'env-b',
          resources: [{ kind: 'dir', path: target }],
          sessionIds: [],
        },
      ],
      sessionQuery: undefined,
      agents: undefined,
      sessionController: undefined,
    })

    const result = await relocateWorkspace(host.ctx, host.log, {
      workspaceId: 'w1',
      targetPath: target,
      moveDir: true,
      carry: false,
      confirm: true,
    })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'targetClaimed')
    assert.match(result.message, /目标路径已被其他工作区占用/)
    assert.ok(result.message.includes(target))
    await stat(source)
    await assert.rejects(stat(target), (error) => error.code === 'ENOENT')
    assert.equal(host.calls.some((call) => call.op === 'setResources'), false)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
}

console.log('host relocation: ok')
