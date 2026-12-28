/**
 * Workspace Manager — move one Session between Workspaces.
 *
 * DSH 0.4 has no cross-Workspace session-move call: a Session is accounted by
 * at most one Workspace, `attachSession` refuses an id another Workspace still
 * accounts, and there is no setter for that ownership. The move is therefore
 * two serialized registry writes:
 *
 *   1. `source.detachSession(sessionId)` — drop the source account;
 *   2. `target.attachSession(sessionId)` — prepend it to the target account.
 *
 * `attachSession` rejects unknown sessions and ids still owned elsewhere. If
 * step 2 fails, the source membership is restored (best-effort) so a refused
 * move leaves the Session where it was. Only workspace accounting changes: the
 * Session log, its cwd, its followed environment, its pin and its archive state
 * are untouched.
 */
import { ERROR_CODES, messageOf } from './relocate.js';

/**
 * Whether this Host's workspace entities support moving a session out of a
 * workspace. DSH 0.4+ has `detachSession`; earlier hosts only have
 * `attachSession`, so the client hides the move action when this is false.
 */
export function supportsSessionMove(ctx) {
    let registry;
    try {
        registry = ctx.get('workspaceRegistry');
    }
    catch {
        return false;
    }
    if (registry === undefined || typeof registry.list !== 'function')
        return false;
    let items;
    try {
        items = registry.list();
    }
    catch {
        return false;
    }
    if (!Array.isArray(items))
        return false;
    if (items.length > 0)
        return typeof items[0]?.detachSession === 'function';
    // No workspace yet: use the 0.4 environment store as the version marker.
    return typeof registry.environments?.mainDirectory === 'function';
}

/**
 * Move one Session from one Workspace to another. Never throws: every failure
 * is returned as `{ ok:false, code, message, hint? }`.
 *
 * @param request `workspaceId` (source) / `sessionId` / `targetWorkspaceId`.
 */
export async function moveSessionToWorkspace(ctx, log, request) {
    const fromId = typeof request.workspaceId === 'string' ? request.workspaceId.trim() : '';
    const sessionId = typeof request.sessionId === 'string' ? request.sessionId.trim() : '';
    const toId = typeof request.targetWorkspaceId === 'string' ? request.targetWorkspaceId.trim() : '';
    const badRequest = (message) => ({ ok: false, code: ERROR_CODES.badRequest, message });
    if (fromId.length === 0 || sessionId.length === 0 || toId.length === 0)
        return badRequest('缺少 workspaceId、sessionId 或 targetWorkspaceId');
    if (fromId === toId)
        return badRequest('目标工作区和原工作区相同');
    let registry;
    try {
        registry = ctx.get('workspaceRegistry');
    }
    catch {
        registry = undefined;
    }
    if (registry === undefined)
        return { ok: false, code: ERROR_CODES.fs, message: '宿主未提供 workspaceRegistry，无法移动会话' };
    const source = registry.get(fromId);
    if (source === undefined)
        return { ok: false, code: ERROR_CODES.notFound, message: `工作区 ${fromId} 不存在（可能已被删除）` };
    const target = registry.get(toId);
    if (target === undefined)
        return { ok: false, code: ERROR_CODES.notFound, message: `目标工作区 ${toId} 不存在（可能已被删除）` };
    if (typeof source.detachSession !== 'function' || typeof target.attachSession !== 'function') {
        return { ok: false, code: ERROR_CODES.badRequest, message: '当前宿主版本不支持移动会话（需要 DSH 0.4 或更新版本）' };
    }
    /* The Session must be accounted by the source; a stale client view must
       not detach it from wherever it actually belongs now. */
    if (!source.sessionIds.includes(sessionId)) {
        if (target.sessionIds.includes(sessionId)) {
            return { ok: true, sessionId, fromWorkspaceId: fromId, toWorkspaceId: toId, moved: false, alreadyThere: true };
        }
        return { ok: false, code: ERROR_CODES.notFound, message: `会话 ${sessionId} 不在工作区 ${fromId} 中（可能已被移动或删除）` };
    }
    if (target.sessionIds.includes(sessionId)) {
        // Same id in two accounts should be impossible in a valid registry, but
        // the target already owns it: only drop the stale source slot.
        try {
            await source.detachSession(sessionId);
            return { ok: true, sessionId, fromWorkspaceId: fromId, toWorkspaceId: toId, moved: true };
        }
        catch (error) {
            return { ok: false, code: ERROR_CODES.fs, message: `清理原工作区归属失败：${messageOf(error)}` };
        }
    }
    /* Step 1: drop the source account. */
    try {
        await source.detachSession(sessionId);
    }
    catch (error) {
        return { ok: false, code: ERROR_CODES.fs, message: `移出原工作区失败：${messageOf(error)}` };
    }
    /* Step 2: add the target account; roll the detach back if it is refused. */
    try {
        await target.attachSession(sessionId);
    }
    catch (error) {
        // If the write actually committed before surfacing an error, the Session
        // is already in its requested place: report success instead of moving it back.
        if (target.sessionIds.includes(sessionId)) {
            log('warn', `move ${sessionId}: attach reported an error but the target already accounts it (${messageOf(error)})`);
            return { ok: true, sessionId, fromWorkspaceId: fromId, toWorkspaceId: toId, moved: true };
        }
        let restored = false;
        try {
            await source.attachSession(sessionId);
            restored = true;
        }
        catch (rollbackError) {
            log('warn', `move ${sessionId}: restoring workspace ${fromId} failed (${messageOf(rollbackError)})`);
        }
        return {
            ok: false,
            code: ERROR_CODES.fs,
            message: `移入目标工作区失败：${messageOf(error)}${restored ? '；已恢复原归属' : '；原归属也未能恢复，请刷新后重试或手动处理'}`,
            rolledBack: restored,
        };
    }
    log('info', `moved session ${sessionId}: ${fromId} → ${toId}`);
    return { ok: true, sessionId, fromWorkspaceId: fromId, toWorkspaceId: toId, moved: true };
}
