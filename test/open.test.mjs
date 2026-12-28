/**
 * Host actions: open a workspace directory in the desktop file manager.
 *
 * Everything is exercised with a fake Context — the real services only exist
 * inside a running DSH, and the interesting behaviour is which service wins
 * (0.3.x `desktopFiles` first, 0.2.x `sessionController` as the fallback), the
 * optional-service degradation, and the "signal is mandatory" contract both
 * openers share.
 */
import assert from 'node:assert/strict'
import { canOpenPath, openPathInFileManager, openWorkspaceDirectory } from '../lib/actions.js'

function fakeCtx({ controller, files, workspace, environments } = {}) {
  return {
    get(name) {
      if (name === 'desktopFiles') return files
      if (name === 'sessionController') return controller
      if (name === 'workspaceRegistry') {
        if (workspace === undefined && environments === undefined) return undefined
        return {
          get: (id) => (id === workspace?.id ? workspace : undefined),
          ...(environments === undefined ? {} : { environments }),
        }
      }
      return undefined
    },
  }
}

// ---------------------------------------------------------------- capability
assert.equal(canOpenPath(fakeCtx()), false, 'no service at all → cannot open')
assert.equal(canOpenPath(fakeCtx({ controller: {} })), false, 'missing method → cannot open')
assert.equal(
  canOpenPath({
    get: () => ({
      canOpenWorkspacePath() {
        throw new Error('boom')
      },
    }),
  }),
  false,
  'a throwing probe is "cannot open", not a crash',
)
assert.equal(canOpenPath(fakeCtx({ controller: { canOpenWorkspacePath: () => true } })), true)
assert.equal(canOpenPath(fakeCtx({ controller: { canOpenWorkspacePath: () => false } })), false)

// 0.3.x：desktopFiles.canOpen() 说了算，且优先于旧的 sessionController。
assert.equal(canOpenPath(fakeCtx({ files: { canOpen: () => true, open: async () => ({ opened: true }) } })), true)
assert.equal(
  canOpenPath(fakeCtx({
    files: { canOpen: () => false, open: async () => ({ opened: true }) },
    controller: { canOpenWorkspacePath: () => true },
  })),
  false,
  'desktopFiles 存在时不会退回旧接口',
)
assert.equal(
  canOpenPath({
    get: (name) => (name === 'desktopFiles'
      ? { canOpen() { throw new Error('boom') }, open: async () => ({ opened: true }) }
      : { canOpenWorkspacePath: () => true }),
  }),
  false,
  'desktopFiles 抛错就是"打不开"，不猜旧接口',
)
assert.equal(
  canOpenPath(fakeCtx({ files: { canOpen: () => true }, controller: { canOpenWorkspacePath: () => true } })),
  true,
  '缺 open() 的半套服务当旧宿主处理，退回 sessionController',
)

// ------------------------------------------------------------- open a path
assert.deepEqual(await openPathInFileManager(fakeCtx(), '   '), { opened: false, message: '路径为空' })
assert.equal((await openPathInFileManager(fakeCtx(), 'D:/proj')).opened, false, 'no service → not opened')

// 0.3.x：desktopFiles.open({ path }, signal)。
{
  const calls = []
  const ctx = fakeCtx({
    files: {
      canOpen: () => true,
      async open(request, signal) {
        calls.push({ request, hasSignal: signal !== undefined && typeof signal.throwIfAborted === 'function' })
        return { opened: true }
      },
    },
  })
  assert.deepEqual(await openPathInFileManager(ctx, ' D:/proj '), { opened: true })
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].request, { path: 'D:/proj' }, 'path is trimmed before use')
  assert.equal(calls[0].hasSignal, true, 'the real implementation calls signal.throwIfAborted()')
}

{
  const ctx = fakeCtx({
    files: {
      canOpen: () => true,
      async open() {
        throw new Error('Path has no verified Host path')
      },
    },
  })
  assert.deepEqual(await openPathInFileManager(ctx, 'D:/proj'), {
    opened: false,
    message: 'Path has no verified Host path',
  })
}

{
  const ctx = fakeCtx({
    files: { canOpen: () => true, async open() { return {} } },
  })
  const result = await openPathInFileManager(ctx, 'D:/proj')
  assert.equal(result.opened, false)
  assert.match(result.message, /没有打开/)
}

{
  const legacy = []
  const ctx = fakeCtx({
    files: { canOpen: () => true, async open() { return { opened: true } } },
    controller: { async openWorkspacePath(request) { legacy.push(request) } },
  })
  assert.deepEqual(await openPathInFileManager(ctx, 'D:/proj'), { opened: true })
  assert.deepEqual(legacy, [], 'desktopFiles 成功时不该再走旧接口')
}

{
  const calls = []
  const ctx = fakeCtx({
    controller: {
      async openWorkspacePath(request, signal) {
        calls.push({ request, hasSignal: signal !== undefined && typeof signal.throwIfAborted === 'function' })
        return { opened: true }
      },
    },
  })
  assert.deepEqual(await openPathInFileManager(ctx, ' D:/proj '), { opened: true })
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].request, { path: 'D:/proj' }, 'path is trimmed before use')
  assert.equal(calls[0].hasSignal, true, 'the real implementation calls signal.throwIfAborted()')
}

{
  const ctx = fakeCtx({
    controller: {
      async openWorkspacePath() {
        return { opened: false }
      },
    },
  })
  const result = await openPathInFileManager(ctx, 'D:/proj')
  assert.equal(result.opened, false)
  assert.match(result.message, /没有打开/)
}

{
  const ctx = fakeCtx({
    controller: {
      async openWorkspacePath() {
        throw new Error('no desktop')
      },
    },
  })
  assert.deepEqual(await openPathInFileManager(ctx, 'D:/proj'), { opened: false, message: 'no desktop' })
}

// -------------------------------------------------------- open by workspace
assert.equal((await openWorkspaceDirectory(fakeCtx(), '  ')).code, 'badRequest')
assert.equal((await openWorkspaceDirectory(fakeCtx(), 'w1')).code, 'fs', 'no registry → fs error')
assert.equal((await openWorkspaceDirectory(fakeCtx({ workspace: { id: 'w1', path: '/p' } }), 'w2')).code, 'notFound')

{
  const opened = []
  const ctx = fakeCtx({
    workspace: { id: 'w1', path: 'D:/projects/app' },
    controller: {
      async openWorkspacePath(request) {
        opened.push(request.path)
        return { opened: true }
      },
    },
  })
  assert.deepEqual(await openWorkspaceDirectory(ctx, 'w1'), {
    ok: true,
    opened: true,
    path: 'D:/projects/app',
  })
  assert.deepEqual(opened, ['D:/projects/app'], 'the path comes from the registry, never from the client')
}

{
  const ctx = fakeCtx({
    workspace: { id: 'w1', path: 'D:/projects/app' },
    controller: {
      async openWorkspacePath() {
        throw new Error('desktop unavailable')
      },
    },
  })
  assert.deepEqual(await openWorkspaceDirectory(ctx, 'w1'), {
    ok: false,
    code: 'fs',
    message: 'desktop unavailable',
  })
}

// DSH 0.4: Workspace entities have no `.path`; the directory comes from the
// default environment of the registry.
{
  const opened = []
  const ctx = fakeCtx({
    workspace: { id: 'w1', defaultEnvironmentId: 'env-1', title: 'app', sessionIds: [] },
    environments: {
      mainDirectory(id) {
        assert.equal(id, 'env-1')
        return 'D:/moved/app'
      },
    },
    controller: {
      async openWorkspacePath(request) {
        opened.push(request.path)
        return { opened: true }
      },
    },
  })
  assert.deepEqual(await openWorkspaceDirectory(ctx, 'w1'), {
    ok: true,
    opened: true,
    path: 'D:/moved/app',
  })
  assert.deepEqual(opened, ['D:/moved/app'], 'v3 resolves through environments.mainDirectory')
}

{
  const ctx = fakeCtx({
    workspace: { id: 'w1', defaultEnvironmentId: 'env-missing', title: 'app' },
    environments: {
      mainDirectory() {
        throw new Error('no environment has the id')
      },
    },
    controller: { async openWorkspacePath() { return { opened: true } } },
  })
  const result = await openWorkspaceDirectory(ctx, 'w1')
  assert.equal(result.ok, false)
  assert.equal(result.code, 'fs')
  assert.match(result.message, /environment/)
}

console.log('host actions: ok')
