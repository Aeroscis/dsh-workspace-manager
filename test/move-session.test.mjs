/**
 * Moving one Session between Workspaces, without a live DSH host.
 *
 * DSH 0.4 offers no cross-workspace move API, so the orchestration is detach
 * from the source then attach to the target, with a best-effort rollback. The
 * fake registry here mirrors the real ownership rule: a Session can be
 * accounted by at most one Workspace, and attach prepends it to the target.
 */
import assert from 'node:assert/strict'
import { moveSessionToWorkspace, supportsSessionMove } from '../lib/move-session.js'

function makeHost({ sourceIds = [], targetIds = [], known, hooks = {} } = {}) {
  const allKnown = new Set(known ?? [...sourceIds, ...targetIds])
  const workspaces = new Map()
  const make = (id, initial, hook = {}) => {
    const workspace = {
      id,
      sessionIds: [...initial],
      async detachSession(sessionId) {
        if (hook.failDetach) throw new Error('detach failed')
        workspace.sessionIds = workspace.sessionIds.filter((candidate) => candidate !== sessionId)
      },
      async attachSession(sessionId) {
        if (hook.failAttach || hook.failAttachRollback) throw new Error('attach failed')
        if (!allKnown.has(sessionId)) throw new Error('unknown session')
        for (const other of workspaces.values()) {
          if (other.id !== id && other.sessionIds.includes(sessionId)) {
            throw new Error(`session is owned by ${other.id}`)
          }
        }
        workspace.sessionIds = [sessionId, ...workspace.sessionIds.filter((candidate) => candidate !== sessionId)]
        if (hook.failAttachAfterCommit) throw new Error('attach reported an error after committing')
      },
    }
    workspaces.set(id, workspace)
    return workspace
  }
  const source = make('w1', sourceIds, hooks.source)
  const target = make('w2', targetIds, hooks.target)
  const registry = {
    get: (id) => workspaces.get(id),
  }
  const ctx = {
    get(name) {
      return name === 'workspaceRegistry' ? registry : undefined
    },
  }
  return { ctx, source, target, workspaces }
}

const noopLog = () => {}

// ----------------------------------------------------------- validation
{
  const host = makeHost({ sourceIds: ['s1'], targetIds: ['s2'], known: ['s1', 's2', 's9'] })
  assert.equal((await moveSessionToWorkspace(host.ctx, noopLog, {})).code, 'badRequest')
  assert.equal(
    (await moveSessionToWorkspace(host.ctx, noopLog, { workspaceId: 'w1', sessionId: 's1', targetWorkspaceId: 'w1' })).code,
    'badRequest',
  )
  assert.equal(
    (await moveSessionToWorkspace(host.ctx, noopLog, { workspaceId: 'missing', sessionId: 's1', targetWorkspaceId: 'w2' })).code,
    'notFound',
  )
  assert.equal(
    (await moveSessionToWorkspace(host.ctx, noopLog, { workspaceId: 'w1', sessionId: 's9', targetWorkspaceId: 'w2' })).code,
    'notFound',
    'a session accounted by neither workspace is not moved',
  )
  assert.deepEqual(host.source.sessionIds, ['s1'])
  assert.deepEqual(host.target.sessionIds, ['s2'])
}

// ------------------------------------------------- missing host service
{
  const result = await moveSessionToWorkspace(
    { get: () => undefined },
    noopLog,
    { workspaceId: 'w1', sessionId: 's1', targetWorkspaceId: 'w2' },
  )
  assert.equal(result.ok, false)
  assert.equal(result.code, 'fs')
}

// --------------------------------------------------------- happy path
{
  const host = makeHost({ sourceIds: ['s1', 's2'], targetIds: ['s3'] })
  const result = await moveSessionToWorkspace(host.ctx, noopLog, {
    workspaceId: 'w1',
    sessionId: 's2',
    targetWorkspaceId: 'w2',
  })
  assert.equal(result.ok, true)
  assert.equal(result.moved, true)
  assert.equal(result.sessionId, 's2')
  assert.equal(result.fromWorkspaceId, 'w1')
  assert.equal(result.toWorkspaceId, 'w2')
  assert.deepEqual(host.source.sessionIds, ['s1'], 'the session leaves the source account')
  assert.deepEqual(host.target.sessionIds, ['s2', 's3'], 'the session is prepended to the target account')
}

// ------------------------------- a stale source view does not detach anything
{
  const host = makeHost({ sourceIds: [], targetIds: ['s1'], known: ['s1'] })
  const result = await moveSessionToWorkspace(host.ctx, noopLog, {
    workspaceId: 'w1',
    sessionId: 's1',
    targetWorkspaceId: 'w2',
  })
  assert.equal(result.ok, true)
  assert.equal(result.moved, false)
  assert.equal(result.alreadyThere, true)
  assert.deepEqual(host.source.sessionIds, [])
  assert.deepEqual(host.target.sessionIds, ['s1'])
}

// ------------------------------------------------- detach failure is clean
{
  const host = makeHost({
    sourceIds: ['s1', 's2'],
    targetIds: ['s3'],
    hooks: { source: { failDetach: true } },
  })
  const result = await moveSessionToWorkspace(host.ctx, noopLog, {
    workspaceId: 'w1',
    sessionId: 's2',
    targetWorkspaceId: 'w2',
  })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'fs')
  assert.match(result.message, /移出原工作区失败/)
  assert.deepEqual(host.source.sessionIds, ['s1', 's2'], 'nothing changes when detach fails')
  assert.deepEqual(host.target.sessionIds, ['s3'])
}

// ------------------------------------- attach failure rolls the detach back
{
  const host = makeHost({
    sourceIds: ['s1', 's2'],
    targetIds: ['s3'],
    hooks: { target: { failAttach: true } },
  })
  const result = await moveSessionToWorkspace(host.ctx, noopLog, {
    workspaceId: 'w1',
    sessionId: 's2',
    targetWorkspaceId: 'w2',
  })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'fs')
  assert.equal(result.rolledBack, true)
  assert.match(result.message, /已恢复原归属/)
  assert.equal(host.source.sessionIds.includes('s2'), true, 'the session is restored to the source')
  assert.deepEqual(host.target.sessionIds, ['s3'])
}

// ------------------------- rollback failure is reported instead of hidden
{
  const host = makeHost({
    sourceIds: ['s1', 's2'],
    targetIds: ['s3'],
    hooks: { target: { failAttach: true }, source: { failAttachRollback: true } },
  })
  const result = await moveSessionToWorkspace(host.ctx, noopLog, {
    workspaceId: 'w1',
    sessionId: 's2',
    targetWorkspaceId: 'w2',
  })
  assert.equal(result.ok, false)
  assert.equal(result.rolledBack, false)
  assert.match(result.message, /原归属也未能恢复/)
  assert.equal(host.source.sessionIds.includes('s2'), false)
  assert.deepEqual(host.target.sessionIds, ['s3'])
}

// ---------------- host capability: old hosts without detachSession say no
{
  const host = makeHost({ sourceIds: ['s1'], targetIds: ['s2'], known: ['s1', 's2'] })
  const modern = { get: (name) => (name === 'workspaceRegistry' ? { list: () => [host.source], environments: { mainDirectory: () => '/tmp' } } : undefined) }
  assert.equal(supportsSessionMove(modern), true, '0.4 workspace entities expose detachSession')
  const legacyWorkspace = { id: 'w1', path: '/old', sessionIds: [], async attachSession() {} }
  const legacy = { get: (name) => (name === 'workspaceRegistry' ? { list: () => [legacyWorkspace] } : undefined) }
  assert.equal(supportsSessionMove(legacy), false, 'old host workspace has only attachSession')
  assert.equal(supportsSessionMove({ get: () => undefined }), false, 'missing registry is unsupported')
  delete host.source.detachSession
  const result = await moveSessionToWorkspace(host.ctx, noopLog, {
    workspaceId: 'w1', sessionId: 's1', targetWorkspaceId: 'w2',
  })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'badRequest')
  assert.match(result.message, /DSH 0\.4/)
  assert.deepEqual(host.source.sessionIds, ['s1'], 'a refused move changes nothing')
}

// -------- an attach that committed before surfacing an error counts as moved
{
  const host = makeHost({
    sourceIds: ['s1', 's2'],
    targetIds: ['s3'],
    hooks: { target: { failAttachAfterCommit: true } },
  })
  const result = await moveSessionToWorkspace(host.ctx, noopLog, {
    workspaceId: 'w1',
    sessionId: 's2',
    targetWorkspaceId: 'w2',
  })
  assert.equal(result.ok, true)
  assert.equal(result.moved, true)
  assert.deepEqual(host.source.sessionIds, ['s1'])
  assert.deepEqual(host.target.sessionIds, ['s2', 's3'], 'the committed target membership is kept')
}

console.log('move session: ok')
