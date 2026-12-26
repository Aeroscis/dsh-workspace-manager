/**
 * Sidebar actions that need the Host.
 *
 * Only one action lives here: opening a Workspace's directory in the desktop
 * file manager. Rename is deliberately absent — DSH already registers
 * `workspace.rename` (and `workspace.delete`) in the sidebar row menu, with its
 * own duplicate-title check, so a second dialog only risks diverging from it.
 *
 * 打开目录使用 DSH 0.4 的 `ctx.desktopFiles`（`@deepseek-ai/dsh-api-workspace-files`）：
 * `canOpen()` / `open({ path }, signal)`。路径先经宿主文件系统核对，桌面不可用时抛错。
 * 更早宿主的 `sessionController.canOpenWorkspacePath/openWorkspacePath` 作为旧版兜底保留；
 * 两样都缺时降级成「这个宿主打不开文件夹」，不抛。
 *
 * 工作区目录从 0.4 的默认环境读取：`workspaceRegistry.environments.mainDirectory(defaultEnvironmentId)`。
 */
import { messageOf, workspaceMainDirectory } from './relocate.js';

/** 新宿主的桌面文件服务；缺任何一个方法就当没有（当作旧宿主）。 */
function desktopFilesOf(ctx) {
    const files = ctx.get('desktopFiles');
    if (files === undefined)
        return undefined;
    if (typeof files.canOpen !== 'function' || typeof files.open !== 'function')
        return undefined;
    return files;
}

/** 宿主桌面能不能打开文件夹；UI 据此决定是否渲染那个按钮。 */
export function canOpenPath(ctx) {
    const files = desktopFilesOf(ctx);
    if (files !== undefined) {
        try {
            return files.canOpen() === true;
        }
        catch {
            return false;
        }
    }
    const controller = ctx.get('sessionController');
    if (controller === undefined || typeof controller.canOpenWorkspacePath !== 'function')
        return false;
    try {
        return controller.canOpenWorkspacePath() === true;
    }
    catch {
        return false;
    }
}

/**
 * 在宿主的文件管理器里打开一个目录。
 *
 * 两个实现的第二个参数都是**必需的** AbortSignal：真实现第一行就
 * `signal.throwIfAborted()`，少传会抛 "Cannot read properties of undefined"。
 * 本次调用没有取消需求，给一次性 AbortController。`action` 留空 = 按默认程序打开，
 * 对目录就是文件管理器。
 */
export async function openPathInFileManager(ctx, path) {
    const target = typeof path === 'string' ? path.trim() : '';
    if (target.length === 0)
        return { opened: false, message: '路径为空' };
    const files = desktopFilesOf(ctx);
    if (files !== undefined) {
        try {
            const result = await files.open({ path: target }, new AbortController().signal);
            if (result?.opened === true)
                return { opened: true };
            return { opened: false, message: '宿主没有打开这个路径（可能没有桌面环境）' };
        }
        catch (error) {
            return { opened: false, message: messageOf(error) };
        }
    }
    const controller = ctx.get('sessionController');
    if (controller === undefined || typeof controller.openWorkspacePath !== 'function') {
        return { opened: false, message: '当前宿主既不提供 desktopFiles 也不提供 openWorkspacePath' };
    }
    try {
        const result = await controller.openWorkspacePath({ path: target }, new AbortController().signal);
        if (result?.opened === true)
            return { opened: true };
        return { opened: false, message: '宿主没有打开这个路径（可能没有桌面环境）' };
    }
    catch (error) {
        return { opened: false, message: messageOf(error) };
    }
}

/** 按 id 打开工作区目录：路径从注册表取，客户端传不了任意路径。 */
export async function openWorkspaceDirectory(ctx, workspaceId) {
    const id = typeof workspaceId === 'string' ? workspaceId.trim() : '';
    if (id.length === 0)
        return { ok: false, code: 'badRequest', message: '缺少 workspaceId' };
    const registry = ctx.get('workspaceRegistry');
    if (registry === undefined)
        return { ok: false, code: 'fs', message: '宿主未提供 workspaceRegistry' };
    const workspace = registry.get(id);
    if (workspace === undefined)
        return { ok: false, code: 'notFound', message: '工作区不存在，可能已被移除' };
    let path;
    try {
        path = workspaceMainDirectory(registry, workspace);
    }
    catch (error) {
        return { ok: false, code: 'fs', message: messageOf(error) };
    }
    const result = await openPathInFileManager(ctx, path);
    if (result.opened !== true)
        return { ok: false, code: 'fs', message: result.message };
    return { ok: true, opened: true, path };
}
