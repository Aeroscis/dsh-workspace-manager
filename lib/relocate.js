/**
 * Workspace Manager — host half core: workspace path relocation.
 *
 * DSH 0.4 起工作区不再自己记一个目录：工作区记录里是 `defaultEnvironmentId`，
 * 目录在 `environments` 表的资源列表里（第一项是主目录，新会话从这里开始）。
 * 因此「把工作区指到另一个目录」在 0.4 上是原地更新默认环境的资源：
 *
 *   `ctx.workspaceRegistry.environments.setResources(defaultEnvironmentId, resources)`
 *
 * 工作区的 id、标题、会话账目和排序位全部保持不变，不需要删旧记录、建新记录。
 *
 * 会话的「起始目录」（Session header 的 `cwd`）不会随环境更新而移动，环境只决定
 * 新会话从哪里开始，以及会话额外的可写目录。所以本插件仍保留两条安顿路径：
 *
 *   1. 会话 cwd 已经（realpath 后）等于新路径 → 原会话直接保留，id 与日志不变；
 *   2. 其余需要「把对话带过去」的会话 → 用官方 `ReadonlySessionData.fork()` 在
 *      最新已完成回合处复刻历史，子会话 `cwd` 指向新路径，经
 *      `ctx.agents.createFromData()` 发布后挂进同一个工作区；
 *   3. 都不行（没有已完成回合 / 宿主缺服务 / 用户选择不带对话）→ 旧会话归档并从
 *      工作区账目移除；一条会话都没留下时在新路径开一条空会话占位。
 *
 * 三处必须知道的失败语义：
 *   - 搬目录是唯一的破坏性动作，且最早：它失败时环境与会话都没动过。
 *     Windows 上活着的会话/终端握着 cwd 时 `rename` 会 EBUSY/EPERM，如实翻译成
 *     `dirBusy` + 「先关掉该工作区的会话/终端再试」。
 *   - 更新默认环境失败会把目录搬回去（best-effort），避免「目录走了、登记还在原地」。
 *   - 会话安顿是尽力而为：带不上历史不影响路径本身更新，缺口随结果返回给 UI。
 */
import { existsSync } from 'node:fs';
import { cp, rename, rm, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';

/** 机器可读错误码（client 据此只显示 message/hint）。 */
export const ERROR_CODES = {
    badRequest: 'badRequest',
    fs: 'fs',
    dirBusy: 'dirBusy',
    notFound: 'notFound',
    targetExists: 'targetExists',
    targetClaimed: 'targetClaimed',
    confirm: 'confirm',
};

/** 内部错误：带机器可读错误码；对外统一收敛成 ApiError（本模块不抛错出去）。 */
export class RelocateError extends Error {
    code;
    hint;
    constructor(code, message, hint) {
        super(message);
        this.code = code;
        this.hint = hint;
        this.name = 'RelocateError';
    }
}

/** 统一的错误信息提取。 */
export function messageOf(error) {
    if (error instanceof Error)
        return error.message;
    if (typeof error === 'string')
        return error;
    try {
        return JSON.stringify(error);
    }
    catch {
        return String(error);
    }
}

/* ─────────────────────────── 名字与落点校验 ─────────────────────────── */

/** Windows 上非法的文件名字符（`:` 只在盘符位置合法，作为目录名一律拒绝）。 */
const INVALID_NAME_CHARS = /[<>:"|?*\u0000-\u001f]/u;
/** Windows 保留设备名（大小写无关；带扩展名也算，例如 `con.txt`）。 */
const RESERVED_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/iu;

/**
 * 校验「新目录名」。搬移模式下名字同时是新节点标题，所以这里的要求就是文件系统的要求：
 * 单段、非空、不含分隔符/穿越、不是 `.`/`..`、Windows 上还要避开非法字符与保留名。
 */
export function validateName(name) {
    const candidate = name.trim();
    if (candidate.length === 0)
        return '目录名不能为空';
    if (basename(candidate) !== candidate)
        return '目录名只能是单段路径，不能含路径分隔符';
    if (candidate === '.' || candidate === '..')
        return '目录名不能是 . 或 ..';
    if (process.platform === 'win32') {
        if (INVALID_NAME_CHARS.test(candidate))
            return '目录名含 Windows 不允许的字符（< > : " | ? *）';
        if (RESERVED_NAMES.test(candidate))
            return `「${candidate}」是 Windows 保留名`;
        if (/[. ]$/u.test(candidate))
            return '目录名不能以空格或点结尾（Windows 会静默去掉它们）';
    }
    return undefined;
}

/** Windows 保留名/非法字符的检查只对「搬出来的新名字」有意义；沿用 promote 的语义。 */
export function validateParentDir(parentDir) {
    const absolute = resolve(parentDir.trim());
    if (!isAbsolute(absolute))
        throw new RelocateError(ERROR_CODES.badRequest, '目标父目录必须是绝对路径');
    return absolute;
}

/** 目标是否被占用（目录或文件都算占用——绝不覆盖任何东西）。 */
export function occupied(path) {
    return existsSync(path);
}

/** 两个路径是否指同一处（win32 上大小写不敏感；两侧都应是 resolve 归一化后的绝对路径）。 */
export function pathsEqual(left, right) {
    if (left === right)
        return true;
    if (process.platform !== 'win32')
        return false;
    return left.toLowerCase() === right.toLowerCase();
}

/** 目标是否落在某个目录内部（`.inner` 收尾也算内部）。 */
export function isInsideRoot(root, candidate) {
    // 分隔符跟平台走：Windows 上是 `\`，POSIX 上是 `/`。写死 `\` 会让 Linux 上的
    // 判断恒为 false（`/a/b` 不以 `/a\` 开头），CI 上就是这么炸的。
    const rooted = root.endsWith('\\') || root.endsWith('/') ? root : `${root}${sep}`;
    const normalized = resolve(candidate);
    const probe = process.platform === 'win32' ? normalized.toLowerCase() : normalized;
    const rootProbe = process.platform === 'win32' ? rooted.toLowerCase() : rooted;
    return probe.startsWith(rootProbe);
}

/** 工作区的默认环境与主目录（0.4 的目录模型）。 */
function defaultEnvironmentOf(registry, workspace) {
    const environments = registry.environments;
    if (environments === undefined || typeof environments.get !== 'function')
        throw new Error('宿主未提供 workspaceRegistry.environments，无法读取工作区目录');
    if (typeof workspace.defaultEnvironmentId !== 'string' || workspace.defaultEnvironmentId.length === 0)
        throw new Error(`工作区 ${workspace.id} 没有 defaultEnvironmentId`);
    const environment = environments.get(workspace.defaultEnvironmentId);
    if (environment === undefined)
        throw new Error(`工作区 ${workspace.id} 的默认环境 ${workspace.defaultEnvironmentId} 不存在`);
    if (!Array.isArray(environment.resources) || environment.resources.length === 0)
        throw new Error(`工作区 ${workspace.id} 的默认环境没有目录资源`);
    const main = environment.resources[0];
    if (main === null || typeof main !== 'object' || typeof main.path !== 'string')
        throw new Error(`工作区 ${workspace.id} 的默认环境主目录无效`);
    return { environment, resources: [...environment.resources], path: main.path };
}

/** 读取工作区默认环境的主目录（导出供 actions.js 使用）。 */
export function workspaceMainDirectory(registry, workspace) {
    const environments = registry.environments;
    if (environments === undefined || typeof environments.mainDirectory !== 'function')
        throw new Error('宿主未提供 workspaceRegistry.environments，无法读取工作区目录');
    if (typeof workspace.defaultEnvironmentId !== 'string' || workspace.defaultEnvironmentId.length === 0)
        throw new Error(`工作区 ${workspace.id} 没有 defaultEnvironmentId`);
    return environments.mainDirectory(workspace.defaultEnvironmentId);
}

/* ─────────────────────────── 搬目录 ─────────────────────────── */

/** Windows 上「目录被占用」的一族 errno：活着的会话/终端握着 cwd，或权限不足。 */
function isBusyError(error) {
    const code = error.code;
    return code === 'EBUSY' || code === 'EPERM' || code === 'EACCES' || code === 'ENOTEMPTY';
}

/**
 * 把目录搬到新位置。
 *
 * `rename` 是首选（原地、原子、瞬时）；跨卷时 Node 会抛 `EXDEV`，
 * 这时退化成「递归复制 + 删除源」，并如实返回 `copy` 让 UI 能解释耗时。
 *
 * @returns `'rename' | 'copy'`
 */
export async function moveDirectory(from, to) {
    try {
        await rename(from, to);
        return 'rename';
    }
    catch (error) {
        const code = error.code;
        if (code === 'EXDEV') {
            try {
                // errorOnExist + force:false：目标已经被上层查过不存在，这里再兜一层。
                await cp(from, to, { recursive: true, errorOnExist: true, force: false });
            }
            catch (copyError) {
                throw new RelocateError(ERROR_CODES.fs, `跨卷复制失败：${from} → ${to}`, messageOf(copyError));
            }
            try {
                await rm(from, { recursive: true, force: true });
            }
            catch (removeError) {
                // 新家已经就位，旧目录删不掉只是留个副本——不算失败，但必须说清楚。
                throw new RelocateError(ERROR_CODES.fs, `已复制到 ${to}，但旧目录删不掉：${from}`, `${messageOf(removeError)}\n新旧两份都在磁盘上；确认新家内容无误后手动删除旧目录即可。`);
            }
            return 'copy';
        }
        if (isBusyError(error)) {
            throw new RelocateError(ERROR_CODES.dirBusy, `搬不动这个目录（被占用）：${from}`, 'Windows 上目录会被「正在使用它的进程」锁住：先关掉该工作区的会话与终端（或先结束它正在跑的回合），再重试。');
        }
        throw new RelocateError(ERROR_CODES.fs, `搬目录失败：${from} → ${to}`, messageOf(error));
    }
}

/** 建记录/更新环境失败时的回滚：把目录搬回去（best-effort，失败只返回 false 由调用方提示）。 */
export async function rollbackMove(from, to) {
    try {
        await rename(to, from);
        return true;
    }
    catch {
        try {
            await cp(to, from, { recursive: true, errorOnExist: true, force: false });
            await rm(to, { recursive: true, force: true });
            return true;
        }
        catch {
            return false;
        }
    }
}

/* ─────────────────────────── fork 边界（官方 fork 语义的最小实现） ─────────────────────────── */

/**
 * 官方 `buildForkSeed()` 取「已完成前缀」的边界：最后一个 `turn/end`，再加上
 * 它之后、下一轮开始之前的收尾事件（标题、记账等），返回该边界在事件数组中的下标。
 *
 * 为什么不 import 官方模块：profile 里解析不到 `@deepseek-ai/dsh-session`，
 * 这里只做边界判定，实际 fork 交给宿主的 `ReadonlySessionData.fork()`。
 */
export function completedPrefixBoundary(events) {
    if (!Array.isArray(events))
        return undefined;
    let end = -1;
    for (let index = 0; index < events.length; index += 1) {
        if (events[index]?.type === 'turn/end')
            end = index;
    }
    if (end < 0)
        return undefined;
    let boundary = end;
    for (let index = end + 1; index < events.length; index += 1) {
        const next = events[index];
        if (next === undefined)
            break;
        if (next.type === 'turn/start' ||
            (next.type === 'user/message' && next.surfaceOp === 'append') ||
            next.type === 'agent/inbox/spliced') {
            break;
        }
        boundary = index;
    }
    return boundary;
}

/* ─────────────────────────── 会话原语（host 侧） ─────────────────────────── */

/** 生成符合 DSH 习惯的会话 ID。 */
export function mintSessionId() {
    return `session-${randomUUID()}`;
}

/** 会话是否仍活在 host 内存里。 */
export function isSessionLive(ctx, sessionId) {
    if (sessionId === undefined || sessionId.length === 0)
        return false;
    const sessions = ctx.get('sessions');
    if (sessions === undefined || typeof sessions.get !== 'function')
        return false;
    try {
        return sessions.get(sessionId) !== undefined;
    }
    catch {
        return false;
    }
}

/**
 * 中止会话正在进行的回合（best-effort，UI「停止」的同一入口）。
 * 只停当轮、不销毁会话——生命周期归创建它的 agent 工厂所有。
 */
export async function cancelSession(ctx, sessionId) {
    if (sessionId.length === 0)
        return false;
    const controller = ctx.get('sessionController');
    if (controller === undefined || typeof controller.cancel !== 'function')
        return false;
    try {
        await controller.cancel({ sessionId });
        return true;
    }
    catch {
        return false;
    }
}

/** 在指定工作目录创建一条不绑定工作区的会话（sessionController 优先，agents 兜底）。 */
export async function createSessionForDir(ctx, cwd) {
    const controller = ctx.get('sessionController');
    if (controller !== undefined && typeof controller.create === 'function') {
        try {
            const created = await controller.create({ cwd });
            const sessionId = created !== null && typeof created === 'object' ? String(created.sessionId ?? '') : '';
            if (sessionId.length > 0)
                return { sessionId, via: 'sessionController' };
            return { sessionId: undefined, via: 'none', reason: 'sessionController 未返回 sessionId' };
        }
        catch (error) {
            const fallback = await createViaAgents(ctx, cwd);
            if (fallback.sessionId !== undefined)
                return fallback;
            return {
                sessionId: undefined,
                via: 'none',
                reason: `sessionController 创建失败：${messageOf(error)}`,
            };
        }
    }
    const fallback = await createViaAgents(ctx, cwd);
    if (fallback.sessionId !== undefined)
        return fallback;
    return {
        sessionId: undefined,
        via: 'none',
        reason: fallback.reason ?? '当前 DSH 未提供 sessionController / agents 服务',
    };
}

/** 降级：直接用 agents 工厂建空会话（自带 cwd）。 */
async function createViaAgents(ctx, cwd) {
    const agents = ctx.get('agents');
    if (agents === undefined || typeof agents.create !== 'function') {
        return { sessionId: undefined, via: 'none', reason: '当前 DSH 未提供 agents 服务' };
    }
    try {
        const sessionId = mintSessionId();
        await agents.create({ sessionId, meta: { cwd } });
        return { sessionId, via: 'agents' };
    }
    catch (error) {
        return { sessionId: undefined, via: 'none', reason: `agents 创建会话失败：${messageOf(error)}` };
    }
}

/** 把会话挂进工作区（0.4 不再比对 cwd；已被其他工作区记账的会话会被宿主拒绝）。 */
export async function attachSessionToWorkspace(ctx, workspaceId, sessionId) {
    if (workspaceId === undefined || workspaceId.length === 0) {
        return { attached: false, reason: '工作区 id 缺失' };
    }
    const registry = ctx.get('workspaceRegistry');
    if (registry === undefined)
        return { attached: false, reason: '宿主未提供 workspaceRegistry' };
    const workspace = registry.get(workspaceId);
    if (workspace === undefined)
        return { attached: false, reason: `工作区 ${workspaceId} 不存在` };
    try {
        await workspace.attachSession(sessionId);
        return { attached: true };
    }
    catch (error) {
        return { attached: false, reason: messageOf(error) };
    }
}

/** 从工作区账目移除会话（只改归属记录，不删日志）。返回是否成功。 */
export async function detachSessionQuietly(ctx, workspaceId, sessionId) {
    if (sessionId === undefined || sessionId.length === 0)
        return false;
    const registry = ctx.get('workspaceRegistry');
    if (registry === undefined)
        return false;
    const workspace = registry.get(workspaceId);
    if (workspace === undefined || typeof workspace.detachSession !== 'function')
        return false;
    try {
        await workspace.detachSession(sessionId);
        return true;
    }
    catch {
        return false;
    }
}

/** 归档会话（旧记录移出可见分组前收账）。返回是否成功。 */
export async function archiveSessionQuietly(ctx, sessionId) {
    if (sessionId === undefined || sessionId.length === 0)
        return false;
    const registry = ctx.get('workspaceRegistry');
    if (registry === undefined || typeof registry.archiveSession !== 'function')
        return false;
    try {
        // 0.4：带 stopActivity 的归档会先落账，再请提供方停掉该会话仍在跑的工作
        // （回合、子代理、任务、定时任务），避免刚归档完又活动起来。
        await registry.archiveSession(sessionId, { stopActivity: true });
        return true;
    }
    catch {
        /* 归档失败不影响迁移本身 */
        return false;
    }
}

/* ─────────────────────────── probe（对话框初始化用） ─────────────────────────── */

/**
 * 读取一个工作区的迁移前置信息：登记路径、目录是否还在、会话账目。
 * 不做任何写动作；运行中的会话数由 client 自己算（它有 status 通道）。
 */
export async function probeWorkspace(ctx, workspaceId) {
    const registry = ctx.get('workspaceRegistry');
    if (registry === undefined) {
        return { ok: false, code: ERROR_CODES.fs, message: '宿主未提供 workspaceRegistry，无法执行路径迁移' };
    }
    const workspace = registry.get(workspaceId);
    if (workspace === undefined) {
        return { ok: false, code: ERROR_CODES.notFound, message: `工作区 ${workspaceId} 不存在（可能已被删除或迁移）` };
    }
    let environment;
    let to;
    try {
        const resolved = defaultEnvironmentOf(registry, workspace);
        environment = resolved.environment;
        to = resolved.path;
    }
    catch (error) {
        return { ok: false, code: ERROR_CODES.fs, message: messageOf(error) };
    }
    let dirExists = false;
    let isDirectory = false;
    try {
        const info = await stat(to);
        dirExists = true;
        isDirectory = info.isDirectory();
    }
    catch {
        /* 目录不存在 = 死路径，probe 的正常结果之一 */
    }
    return {
        ok: true,
        workspaceId,
        environmentId: environment.id,
        path: to,
        title: workspace.title,
        sessionCount: workspace.sessionIds.length,
        dirExists,
        isDirectory,
    };
}

/* ─────────────────────────── 会话安顿 ─────────────────────────── */

/**
 * 把旧工作区名下的会话安顿到新路径。
 *
 * 对**每一条**旧会话（entity 账目顺序）做 decide：
 *   1. `header.cwd` realpath 已等于新路径 → 原会话直接保留（id 与日志不变）；
 *   2. 其余且 `withHistory`：用 0.4 的 `ReadonlySessionData.fork()` 在最新已完成
 *      回合处复刻历史，子会话 cwd 换成新路径，经 `agents.createFromData()` 发布后
 *      挂进同一个工作区；
 *   3. 两样都不行（空会话 / 没有完整回合 / 服务缺失 / 用户选择不带对话）→ 跳过，
 *      稍后归档并移出工作区账目。
 *
 * 一条都没留下（复刻为 0、保留为 0）时开一条空会话，免得新节点瞬间变「空工作区」。
 */
async function settleSessions(deps, account, workspace, to, toReal, withHistory) {
    const { ctx, log } = deps;
    const attached = [];
    const carried = [];
    const skipped = [];
    let query;
    try {
        query = ctx.get('sessionQuery');
    }
    catch {
        query = undefined;
    }
    const canSeed = withHistory && query !== undefined && typeof query.observeSession === 'function';
    const agents = ctx.get('agents');
    const canForkAgent = agents !== undefined && typeof agents.createFromData === 'function';
    let missingReason;
    if (withHistory) {
        if (query === undefined || typeof query.observeSession !== 'function')
            missingReason = '宿主未提供 sessionQuery.observeSession，无法读取旧会话历史';
        else if (!canForkAgent)
            missingReason = '宿主未提供 agents.createFromData，无法用种子重建会话';
    }
    if (missingReason !== undefined)
        skipped.push(`（${missingReason}）`);
    for (const sessionId of account) {
        if (!canSeed || !canForkAgent) {
            skipped.push(sessionId);
            continue;
        }
        let observed;
        try {
            // 不传 projectionMode：默认投影才有 agentPreset（官方 fork 也是这么读来源会话的）。
            observed = await query.observeSession(sessionId);
            const headerCwd = typeof observed?.header?.cwd === 'string' ? observed.header.cwd : undefined;
            /* 1) cwd 已经在新路径上 → 原会话保留，id 不变。 */
            let alreadyThere = false;
            if (headerCwd !== undefined && isAbsolute(resolve(headerCwd))) {
                try {
                    alreadyThere = pathsEqual(await realpath(resolve(headerCwd)), toReal);
                }
                catch {
                    alreadyThere = false;
                }
            }
            if (alreadyThere) {
                attached.push(sessionId);
                continue;
            }
            /* 2) 复刻：取已存储事件的最新已完成前缀，官方 data.fork 造子数据。 */
            const data = observed?.data;
            if (data === undefined || typeof data.fork !== 'function') {
                skipped.push(`${sessionId}（观察结果没有可用的会话数据）`);
                continue;
            }
            const storedEnd = observed.persistedEventCount ?? observed.cursor + 1;
            let events;
            if (typeof data.readEvents === 'function')
                events = await data.readEvents(0, storedEnd);
            else if (Array.isArray(observed.events))
                events = observed.events.slice(0, storedEnd);
            else {
                skipped.push(`${sessionId}（读不到事件流）`);
                continue;
            }
            const boundary = completedPrefixBoundary(events);
            if (boundary === undefined) {
                skipped.push(`${sessionId}（没有已完成的回合可继承）`);
                continue;
            }
            /* 装配顺序逐条对齐官方 ApiSessionAgentController.create()：
               agentOptions ← agentDefaultModel、setup/agentPreset ← agentPresets。 */
            const presets = ctx.get('agentPresets');
            let agentPreset;
            let setup;
            if (presets !== undefined && typeof presets.resolve === 'function') {
                try {
                    const requested = observed.projections?.values?.agentPreset;
                    const resolved = await presets.resolve(requested);
                    agentPreset = resolved.id;
                    if (typeof presets.mount === 'function') {
                        const presetId = resolved.id;
                        setup = async (agentCtx) => {
                            await presets.mount(agentCtx, presetId);
                        };
                    }
                }
                catch (error) {
                    log('warn', `解析 Agent 预设失败，按默认装配建会话（${messageOf(error)}）`);
                }
            }
            const defaultModel = ctx.get('agentDefaultModel');
            let agentOptions;
            if (defaultModel !== undefined && typeof defaultModel.currentSelection === 'function') {
                try {
                    const selection = defaultModel.currentSelection();
                    agentOptions = {
                        provider: selection.provider,
                        model: selection.model,
                        ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
                    };
                }
                catch {
                    /* 拿不到就用宿主默认 */
                }
            }
            const childId = mintSessionId();
            const childData = await data.fork(childId, {
                at: boundary,
                meta: {
                    cwd: to,
                    ...(agentPreset === undefined ? {} : { agentPreset }),
                },
            });
            await agents.createFromData(childData, {
                ...(agentOptions === undefined ? {} : { agentOptions }),
                ...(setup === undefined ? {} : { setup }),
            });
            const attach = await attachSessionToWorkspace(ctx, workspace.id, childId);
            if (!attach.attached) {
                log('warn', `复刻的会话 ${childId} 未能挂进工作区 ${workspace.id}（${attach.reason ?? ''}）`);
            }
            carried.push({ sourceSessionId: sessionId, sessionId: childId });
        }
        catch (error) {
            skipped.push(`${sessionId}（${messageOf(error)}）`);
        }
        finally {
            try {
                if (observed !== undefined && typeof observed[Symbol.dispose] === 'function')
                    observed[Symbol.dispose]();
                else if (observed !== undefined && typeof observed.dispose === 'function')
                    observed.dispose();
            }
            catch {
                /* 观察句柄释放失败不影响迁移 */
            }
        }
    }
    /* 3) 一条都没留下 → 开一条空会话占住节点。 */
    let createdPlainSessionId;
    if (attached.length === 0 && carried.length === 0) {
        const plain = await createSessionForDir(ctx, to);
        if (plain.sessionId !== undefined) {
            const attach = await attachSessionToWorkspace(ctx, workspace.id, plain.sessionId);
            if (!attach.attached) {
                log('warn', `新会话 ${plain.sessionId} 未能挂进工作区 ${workspace.id}（${attach.reason ?? ''}）`);
            }
            createdPlainSessionId = plain.sessionId;
        }
        else {
            skipped.push(`（降级会话也没能创建：${plain.reason ?? '未知原因'}）`);
        }
    }
    return { attached, carried, skipped, createdPlainSessionId };
}

/* ─────────────────────────── probe 之外的主流程 ─────────────────────────── */

/**
 * 执行路径迁移。**不抛错**：所有失败都收敛成 `{ ok:false, ... }`。
 *
 * @param request `workspaceId` / `targetPath`（完整绝对路径）/ `moveDir`（是否连目录一起搬）
 *                / `carry`（是否复刻对话历史）/ `confirm`（二次确认门）。
 */
export async function relocateWorkspace(ctx, log, request) {
    const workspaceId = typeof request.workspaceId === 'string' ? request.workspaceId.trim() : '';
    const targetPath = typeof request.targetPath === 'string' ? request.targetPath.trim() : '';
    const moveDir = request.moveDir === true;
    const carry = request.carry !== false;
    const fail = (error) => {
        if (error instanceof RelocateError) {
            const payload = { ok: false, code: error.code, message: error.message };
            if (error.hint !== undefined)
                payload.hint = error.hint;
            return payload;
        }
        return { ok: false, code: ERROR_CODES.fs, message: messageOf(error) };
    };
    if (request.confirm !== true) {
        return {
            ok: false,
            code: ERROR_CODES.confirm,
            message: '路径迁移包含搬目录/改登记等持久动作，需要二次确认',
            hint: '客户端应弹出确认框后带 confirm: true 重试。',
        };
    }
    let registry;
    try {
        registry = ctx.get('workspaceRegistry');
    }
    catch {
        registry = undefined;
    }
    if (registry === undefined) {
        return { ok: false, code: ERROR_CODES.fs, message: '宿主未提供 workspaceRegistry，无法执行路径迁移' };
    }
    try {
        /* 1) 找工作区 + 读默认环境与会话账目（必须在任何写动作之前读）。 */
        const workspace = registry.get(workspaceId);
        if (workspace === undefined) {
            return fail(new RelocateError(ERROR_CODES.notFound, `工作区 ${workspaceId} 不存在（可能已被删除或迁移）`));
        }
        const environments = registry.environments;
        if (environments === undefined
            || typeof environments.setResources !== 'function'
            || typeof environments.get !== 'function') {
            return fail(new RelocateError(ERROR_CODES.fs, '当前宿主没有 workspaceRegistry.environments 接口，无法修改工作区路径'));
        }
        const resolvedEnvironment = defaultEnvironmentOf(registry, workspace);
        const environment = resolvedEnvironment.environment;
        const environmentId = environment.id;
        const resources = resolvedEnvironment.resources;
        const from = resolvedEnvironment.path;
        const account = [...workspace.sessionIds];
        /* 2) 目标路径的静态校验。0.4 起多个工作区可以共用同一个主目录，
              所以不再检查「目标路径已被其他工作区占用」——工作区身份是 id，不是目录。 */
        if (targetPath.length === 0)
            return fail(new RelocateError(ERROR_CODES.badRequest, '请填写新路径'));
        const target = resolve(targetPath);
        if (!isAbsolute(target))
            return fail(new RelocateError(ERROR_CODES.badRequest, '新路径必须是绝对路径'));
        if (pathsEqual(target, from))
            return fail(new RelocateError(ERROR_CODES.badRequest, '新路径和当前路径相同'));
        /* 3) 目录状态决定走「搬移」还是「重绑」。 */
        let dirInfo;
        try {
            dirInfo = await stat(from);
        }
        catch {
            dirInfo = undefined;
        }
        const dirExists = dirInfo !== undefined && dirInfo.isDirectory();
        const moving = moveDir && dirExists;
        let targetReal;
        if (moving) {
            const name = basename(target);
            const nameIssue = validateName(name);
            if (nameIssue !== undefined)
                return fail(new RelocateError(ERROR_CODES.badRequest, nameIssue));
            if (isInsideRoot(from, target))
                return fail(new RelocateError(ERROR_CODES.badRequest, '目标不能放在原目录内部'));
            if (isInsideRoot(target, from))
                return fail(new RelocateError(ERROR_CODES.badRequest, '原目录不能放在目标内部'));
            if (occupied(target)) {
                return fail(new RelocateError(ERROR_CODES.targetExists, `目标已存在：${target}`, '绝不覆盖已有内容；换个名字或换个父目录。'));
            }
            try {
                const parent = validateParentDir(dirname(target));
                const parentInfo = await stat(parent);
                if (!parentInfo.isDirectory()) {
                    return fail(new RelocateError(ERROR_CODES.badRequest, `目标父目录不是一个目录：${parent}`, '换一个目录，或把这一项清空后重新填写。'));
                }
            }
            catch (error) {
                if (error instanceof RelocateError)
                    return fail(error);
                if (error.code === 'ENOENT') {
                    return fail(new RelocateError(ERROR_CODES.badRequest, `目标父目录不存在：${dirname(target)}`, '先用「浏览…」在目标位置新建文件夹（或先在文件管理器里建好），再回来迁移。'));
                }
                return fail(new RelocateError(ERROR_CODES.fs, `无法访问目标父目录：${dirname(target)}`, messageOf(error)));
            }
        }
        else {
            /* 重绑语义：目标必须已经存在（「绑定到另一个文件夹」）。 */
            try {
                const info = await stat(target);
                if (!info.isDirectory()) {
                    return fail(new RelocateError(ERROR_CODES.badRequest, `目标不是一个目录：${target}`));
                }
            }
            catch (error) {
                if (error.code === 'ENOENT') {
                    return fail(new RelocateError(ERROR_CODES.badRequest, `目标目录不存在：${target}`, dirExists
                        ? '只改登记时要求目标已存在；想连目录一起搬，请勾选「把文件夹一起搬走」。'
                        : '原目录就不在了，重绑要求新文件夹已经存在（到文件管理器里建好或先搬好再回来）。'));
                }
                return fail(new RelocateError(ERROR_CODES.fs, `无法访问目标目录：${target}`, messageOf(error)));
            }
            try {
                targetReal = await realpath(target);
            }
            catch (error) {
                return fail(new RelocateError(ERROR_CODES.fs, `目标目录无法解析：${target}`, messageOf(error)));
            }
            if (pathsEqual(targetReal, from)) {
                return fail(new RelocateError(ERROR_CODES.badRequest, '新路径和当前路径相同'));
            }
        }
        /* 4) 中止活着的回合（best-effort）。 */
        let canceled = 0;
        for (const sessionId of account) {
            if (!isSessionLive(ctx, sessionId))
                continue;
            if (await cancelSession(ctx, sessionId))
                canceled += 1;
        }
        /* 5) 搬目录（唯一的破坏性动作，且最早：失败则什么都没变）。 */
        let moved = false;
        if (moving) {
            moved = await moveDirectory(from, target);
            try {
                targetReal = await realpath(target);
            }
            catch (error) {
                const rolledBack = await rollbackMove(from, target);
                return fail(new RelocateError(ERROR_CODES.fs, `目录已搬到 ${target}，但无法解析它（${messageOf(error)}）${rolledBack ? '；目录已搬回原位' : ''}`, rolledBack ? undefined : `目录现在在 ${target}；可在侧边栏手动把该目录添加为工作区。`));
            }
        }
        /* 6) 原地更新工作区默认环境的资源：主目录换成新路径，其余目录保留。
              工作区 id、标题、会话账目与排序位都不变。 */
        try {
            const rest = resources.slice(1).filter((resource) => !(
                resource !== null
                && typeof resource === 'object'
                && typeof resource.path === 'string'
                && (pathsEqual(resource.path, targetReal) || pathsEqual(resource.path, target))
            ));
            const nextResources = [{ kind: 'dir', path: targetReal }, ...rest];
            await environments.setResources(environmentId, nextResources);
        }
        catch (error) {
            if (moving) {
                const rolledBack = await rollbackMove(from, target);
                return fail(new RelocateError(
                    ERROR_CODES.fs,
                    `${moved === 'copy' ? '目录已复制到' : '目录已搬到'} ${target}，但没能更新工作区默认环境：${messageOf(error)}${rolledBack ? '（目录已搬回原位）' : ''}`,
                    rolledBack
                        ? undefined
                        : `目录现在在 ${target}；环境仍指向原路径，可在侧边栏重新添加该目录为工作区。`,
                ));
            }
            return fail(new RelocateError(ERROR_CODES.fs, `无法更新工作区默认环境：${messageOf(error)}`));
        }
        /* 7) 安顿会话（尽力而为，不影响路径本身更新）。 */
        const settled = await settleSessions({ ctx, log }, account, workspace, targetReal, targetReal, carry);
        /* 8) 不再保留的旧会话：归档（隐藏）并移出工作区账目。直接保留的会话不动。 */
        const attachedSet = new Set(settled.attached);
        let archived = 0;
        for (const sessionId of account) {
            if (attachedSet.has(sessionId))
                continue;
            if (await archiveSessionQuietly(ctx, sessionId))
                archived += 1;
            await detachSessionQuietly(ctx, workspace.id, sessionId);
        }
        log('info', `relocated ${workspaceId}: ${from} → ${targetReal} (moved: ${moved === false ? 'no' : moved}, kept: ${settled.attached.length}, carried: ${settled.carried.length}, archived: ${archived}, canceled: ${canceled})`);
        return {
            ok: true,
            from,
            to: targetReal,
            oldWorkspaceId: workspaceId,
            newWorkspaceId: workspaceId,
            environmentId,
            moved,
            attached: settled.attached,
            carried: settled.carried,
            createdPlainSessionId: settled.createdPlainSessionId,
            skipped: settled.skipped,
            archived,
            canceled,
            oldRecordRemoved: false,
            orderKept: true,
        };
    }
    catch (error) {
        return fail(error);
    }
}
