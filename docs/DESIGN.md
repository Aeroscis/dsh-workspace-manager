# 工作区管理 内部设计

面向维护者。功能、安装、用法在 [README](../README.md)，这里只写结构、规则和改动时需要注意的地方。

## 运行位置与加载方式

包分两半。宿主半边 `index.js` 挂 HTTP 路由（路径迁移与打开工作区目录），功能本体在 `lib/`；浏览器半边 `client.js` 是一个自包含的 bundle，用 `window.__ModuleLoader__.load` 注册，React 由宿主传入。`package.json` 的 `dsh.bundle.patch` 负责插入 Loader 行，`dsh.client` 负责把 bundle 投送给 Web GUI，两处都指向同一个包名。

## 面板入口

DSH 0.2.1-rc.3 的侧栏标题栏里，官方按钮组（`headerActions`）宽度固定为 60px 且溢出裁掉，正好放两个按钮；再往这个容器里塞第三个，官方的「添加工作区」就看不见了。但标题行的其它位置是空着的：`sectionHeader` 是 `display:flex; justify-content:flex-end`，标题标签最多占 45%，搜索槽 `searchSlot` 用一个 `margin-left:auto` 吃掉剩余空白。所以入口按钮插在 `sectionHeader` 里、`searchSlot` 之前，成为这一行的普通 flex 元素；同时把 `searchSlot` 的 `margin-left` 临时改成 `0`，让按钮来吃那段空白——官方按钮的位置和容器宽度都不动，按钮却和它们在同一条布局里。

按钮是普通 DOM 节点，不是 React 元素：官方标题行由 React 管理，随时可能重建。`syncLauncher()` 由 body 的 `MutationObserver`（childList）、标题行自身的 `MutationObserver`（class，用来抓搜索框展开/收起）、`ResizeObserver`（栏宽）和 `panel` 订阅驱动，做的是幂等同步——节点不在正确位置就 `insertBefore`，搜索框展开（`searchSlotExpanded`）或侧栏收成窄条（没有 `searchSlot`）就移除。标题行 `overflow:hidden` 又是 `justify-content:flex-end`，放不下时内容从**左边**溢出，`scrollWidth` 不会变大，所以插入后用几何量判断：搜索槽被挤到 28px 以下，或标题标签的左边被推到标题行左边之外，就撤掉按钮并记住当时的栏宽；只有栏宽变化才重新尝试。

这些类名由 CSS Modules 生成，属于 DSH 未公开的结构。DSH 改版后 `syncLauncher()` 找不到 `sectionHeader` / `searchSlot`，按钮就不出现——这是已知限制，不是本插件的缺陷。改动这块时先在目标 DSH 版本上确认类名仍然存在。

面板挂在按钮上，不贴侧栏列：点按钮时把它的矩形存进 `panel.anchor`，`measure(anchorRect)` 据此给出 `left = 按钮左边缘 - 6`、`top = 按钮下边缘 + 8`，再夹进视口。面板打开期间用 `requestAnimationFrame` 每帧读按钮矩形并只在数值变化时更新位置，因此侧栏滚动、收拢时卡片跟着按钮走，不会停在点击时的位置。面板宽度仍按侧栏列宽计算，所以它会盖住一段对话区——这是有意的，和 dsh-temptask 的弹层一致；不要改回「对齐侧栏左边缘」。

面板打开期间按钮保持可见并显示激活态，再点一次就是收起。这里不用全屏遮罩：遮罩在 overlay 层（z-index 20），会盖住标题行里的按钮，点不到。改为在 `pointerdown` 捕获阶段判断点击目标——落在卡片或按钮之外就关闭并把这一下吃掉（`stopPropagation`），所以收起面板的那一下不会顺带点到下面的东西。

## 顺序写入

只用客户端 API：`ctx.workspaces.insertBefore(id, beforeId)` 写顺序，`ctx.workspaces.delete(id)` 移除注册项。没有「只改本页」的路径，`insertBefore` 会写 Host 保存的 `workspaceIds`，所有窗口同步。

`applyOrder()` 按目标顺序逐位调用 `insertBefore`，每次用当前顺序里该位置上的 id 作锚点；锚点为空时 `insertBefore` 追加到末尾。写之前先比对当前顺序，相同就整体跳过，避免无意义的 Host 写入。

## 自动上浮

`step()` 做两趟：

1. 把置顶项提到最前，置顶之间按偏好里记录的勾选顺序；
2. 开关打开时，如果活动工作区不在置顶里，把它插到「第一个既不是置顶、也不在运行」的行之前。

第二趟的边界必须同时跳过置顶与运行中。只跳过运行中时，活动行会先越过置顶行，下一趟置顶又把顺序推回来，两趟来回改写。`test/sort-rule.test.mjs` 用反复执行到稳定的方式锁住这条性质。

触发方式：订阅 `workspaces.list` 与 `sessions.list` 两个 store，150 毫秒去抖后进入 `pump()`；`pump()` 串行执行，最多 8 趟，或到顺序不再变化为止。指针拖动期间 `pointerDragging` 为真，`step()` 直接返回 false，避免写入改到指针下面那一行。

## 活动的定义

活动指该工作区里最新的「人类 prompt 时间」。`sessions.list` 的 `updatedAt` 就是持久化的最后一条人类 prompt 时间；打开会话只改 `retainedBy`，不动 `updatedAt`。`blank` 占位会话与 `origin` 为 `subagent` 的子会话被排除，fork 出来的会话按普通会话计算。这条规则只有一个实现：`sessionActivity()`。

## 拖动

用指针事件，不用 HTML5 draggable。按下时量一遍各行矩形，`restTops()` 算出各行的静止位置，`dropIndexFor()` 把指针位移换算成落点索引，`previewOffsets()` 算出其余行要让出的位移；松手后先按目标顺序重排 DOM，再用两帧把拖动行的补偿位移归零。指针进入列表上下边缘 26 像素内时每帧滚动 10 像素。

## 路径迁移

DSH 官方注册表没有 setPath/move（记录以 realpath 相等为唯一性），所以「把工作区指到另一个目录」只能是编排：搬目录（可选）→ 删旧记录 → 新路径建记录 → 安顿会话 → 归档 + 保排序位。编排移植自 `@aeroscis/dsh-temptask` 的 `promote.ts`——马山那份是「临时任务 → 正式工作区」，绑定任务账本；这里去掉任务模型，操作任意正式工作区，且多一条「目录已死、会话早已在新路径」的直接挂回路径。三条路线里明确排除中间那条：`table().update(id)` 直改登记 path 绕过实体快照，重启前其他工作区写入会用旧快照把迁移覆盖回去（temptask DESIGN 与 Liqiuheaven 的 dsh-workspace-manager README 各自记录过同款坑）。

**settler（lib/relocate.js `settleSessions()`）对每条旧会话的判定顺序**：

1. `sessionQuery.observeSession()` 读 header.cwd，realpath 已等于新路径 → **直接 `attachSession`**：id 不变、日志零复制，服务「用户手动搬过目录再重绑」的场景；
2. 否则若有已完成回合（`buildSeed()` 的 `completedPrefixBoundary`）→ 用事件前缀种子 `agents.create` 复刻一条新 cwd 的会话再挂回；
3. 都不行 → 跳过，稍后归档。

一条都没安顿成时开一条空会话占住节点——否则刚迁完的工作区立刻变成「空工作区」，会被面板自己的清理按钮认领。旧会话中除「直接挂回」外的全部归档（删旧记录后它们会掉「未分组」）。

**失败语义的次序很关键**：搬目录是唯一破坏性动作且最早发生（失败则什么都没变）；建记录失败会回滚搬移（目录搬回去）；复刻是尽力而为，缺口随结果返回。Windows 下 `rename` 的 EBUSY/EPERM 指向「目录被活进程锁住」，如实翻译成 dirBusy 提示而不是笼统的 fs 错误。

**client 对话框（RelocateDialog）**：行内展开替换该行；probe 结果驱动形态——登记目录存在时「把文件夹一起搬过去」默认勾选、可关；目录不存在时开关置灰、对话框降级为纯重绑。「把对话带过去」开关默认随 probe 的 sessionCount。执行走 `POST /dsh-workspace-manager/api/relocate`（confirm 门在宿主侧再拦一层）；成功后把 pinned 偏好里的旧 id 换成新 id（记录换了 id，置顶偏好要跟着工作区走），结果卡按 `orderKept`/`moved` 分行显示。

**宿主路由信任模型**沿用同源检查（loopback / connection.trustedHosts + 同源 Origin + 拒绝 sec-fetch-site: cross-site），两个接口永远返回 JSON。

## 样式

CSS 写在 `#wsm-styles` 这一个 style 元素里。每次加载都覆盖它的 `textContent`，而不是发现元素已存在就跳过，否则热替换后页面留着旧样式。

## 测试

浏览器半边不能被 Node 直接 import：它走 `__ModuleLoader__` 注册，并且依赖宿主提供的 `react`。三个测试改为从 `client.js` 里按边界注释切出纯函数块，放进空的 VM 上下文执行，切块由 `test/client-helpers.mjs` 的 `loadHelpers()` 完成。

因此边界注释是测试契约：移动或改名 `sessionActivity`、`restTops`、`moveInOrder`、`dropIndexFor`、`previewOffsets`，或者改动 `// ---- icons` 这条分隔注释，测试会直接失败，而不会静默地测一份拷贝。

`test/row-pin.test.mjs` 是例外：它测的是 DOM 操作（侧栏行的图钉按钮），所以自带一份最小 DOM 桩（`createElement`、`querySelector(All)`、`appendChild`、`closest`、属性读写），把 `client.js` 里真实的 `// ---- row pin button` 块切出来跑。桩只实现那段代码真正用到的方法；要给那段代码加新的 DOM 调用时，先看桩有没有，没有就补——否则测试会在 `undefined is not a function` 上失败，而不是静默跳过。

## 置顶按钮（官方侧栏行）

官方项目行带着稳定锚点 `data-row-key="workspace:<id>"`（Ungrouped 桶的 key 为空，跳过），行的尾部控件都在一个 `rowActions` 组里。这组控件的显示完全由官方 CSS 决定——`display:none`，只有悬停该行、行菜单打开时才出现（触屏下展开的行常显，折叠行被裁掉）。插件往每一行挂**两个**节点，分工是「悬停时能点」和「不悬停也能看见」：

**1. 悬停控件**：一枚图钉按钮，作为 `rowActions` 的**第一个**子元素。因此它出现在官方 ⋮ 菜单与新建会话按钮的**左边**，悬停该行时一起现身，度量沿用官方（24×24、`margin:-4px` 抵消到 20px 的盒子、吃官方的 `gap:13px`）。未置顶的行也有这枚按钮——它是不开面板就能置顶的唯一入口。空心=未置顶（`label-tertiary`）、实心=已置顶（`state-warn-primary`），`aria-pressed` / `data-on` 同步状态。

**2. 常显状态标记**：已置顶的行额外有一枚 16×20 的小图钉，插在 `rowActions` **之前**、作为行本身的直接子元素——官方会话行的 `PinnedIndicator` 也是这么摆的。它在悬停组外面，所以鼠标不在行上时也一直显示，置顶状态扫一眼就能看出来。它和官方那个一样是装饰（`role="img"` + label，无 click 监听），不做成按钮：一旦悬停就消失的可点目标会变成陷阱。插件的 CSS 在**悬停该行或行菜单打开**时把它藏起来——那正是悬停组出现、图钉按钮接手报告状态的时刻；两者不并排，行右端也不会同时出现两个同样的图标。触屏没有 hover，展开行的悬停组本来就常显并带着图钉，所以只在折叠行保留这枚标记。

两个控件都双向可点、都走同一个 `togglePin`：未置顶点它置顶，已置顶点它取消置顶，都不必打开管理面板。

官方行是带 `onClick`（展开/折叠）的 `div`，本身还是拖动把手，所以悬停控件上对 `pointerdown` / `mousedown` / `click` 都做 `stopPropagation`：按图钉不展开、不折叠、不开始拖动、不开行菜单。

节点会被 React 重建丢掉，所以 `syncRowPins()` 由 body 的 `MutationObserver`（childList）加 prefs / workspaces 订阅驱动，做幂等同步：悬停控件不在组里就接回组首（不是组尾——位置本身就是需求）、常显标记缺失就插到组前、`data-state` 与偏好不符就重画图标与文案、行不再置顶就摘掉标记。行整体被重建时旧节点随旧行一起消失，新行由下一轮补挂——不必（也不该）主动去删脱离 DOM 的节点，那需要额外一次全域扫描却换不到什么。显隐本身是纯 CSS，所以不需要监听 `class` 属性；只有结构性重建才需要补挂，而那是 childList。选择器一律用属性前缀匹配（`[class*="rowActions"]`），不碰官方 CSS Modules 的 hash 类名，生产构建下依然成立。

## 面板筛选框

面板顶部是筛选输入框，按行上显示的标题做大小写不敏感的子串匹配（标题为空时退回路径——那正是该行显示的内容）。**不匹配完整路径**：同一父目录下的工作区共享整段前缀，任何片段都会把它们全部命中，等于没有筛选。筛选生效期间禁用拖拽排序：落点顺序是按可见子集算出来的，写回 Host 会只重排一部分行、把隐藏行的相对位置弄乱；清空筛选后恢复。

## 发布形态自检

`scripts/check-release.mjs` 校验打包看不出来的部分：包名与版本格式、`publishConfig`、必备元数据、`engines`、许可证文件、更新日志里是否有当前版本、`files` 与 `exports` 指向的路径是否存在、bundle 是否按包名注册、双语词典能否解析。`npm run check` 会在它之后跑测试与 `npm pack --dry-run`。

## 自动送审

`.github/workflows/publish.yml` 在推 `vX.Y.Z` 标签时跑「自检 → `npm stage publish`」，用 OIDC 换短时 token，仓库里不放 `NPM_TOKEN`。

启用前必须先在 npmjs.com 的包设置里加一条 Trusted Publisher（GitHub Actions）：组织/用户名 `Aeroscis`、仓库 `dsh-workspace-manager`、workflow 文件名 `publish.yml`、environment 留空——**workflow 里没有 `environment:`**，两处不一致时认证会失败。要加 environment 就同时改 job。

几个约束：npm CLI 需 ≥ 11.15（workflow 里低于此版本会自动 `npm install -g npm@11`）；`id-token: write` 不能省，否则拿不到 OIDC token；标签与 `package.json` 版本不一致时 workflow 直接失败。

`npm stage publish` 只把包送进 stage 队列，维护者用 2FA 批准后才对外可见——这是 npm 现在的默认设计，不是配置没生效。批准入口在 npmjs.com 的包页面，或本地 `npm stage approve`。

npm 现在把直接 `npm publish` 标为不推荐：Trusted Publisher 配置提供了 **stage-only** 选项，勾上后该 workflow 的 `npm publish` 会被拒绝，只接受 `npm stage publish`。本地手动发版也走同一套——`npm stage publish` 再批准，不要再用裸 `npm publish`。

## 行内按钮的可见性

图钉常显、其余三个动作淡显（`.wsm-reveal{opacity:.45}`，悬停行或 `:focus-within` 时 1）：图钉是**状态**（空心=未置顶、实心=已置顶），藏着就没法扫一眼看出哪些置顶；打开目录 / 修改路径 / 删除是**动作**，不带状态，但完全隐藏会让人不知道有这些操作（实测用户问过「为什么只有图钉是常显的」），所以常驻淡显而不是悬停才出现。禁用态再降到 .25。

## 面板宽度

宽度走三个纯函数（`client.js` 的 `// ---- panel width` 块，`test/panel-width.test.mjs` 直接切片测）：

- `clampPanelWidth(value, viewport)`：下限 300，上限取 `760` 与 `视口 - 24` 的较小值；非数字退回下限。
- `preferredPanelWidth(titleWidth, viewport)`：`titleWidth + ROW_CHROME_WIDTH`（150 = 把手 + 四个图标按钮 + 间距 + 内边距 + 边框）再过一次 clamp。面板打开时用 canvas 按行标题的实际字体量最长名字，`measureTitleWidth()` 不往 DOM 里插节点。
- 用户的拖动结果存 `panelWidth`（localStorage 偏好），双击右边界写回 `null` 表示跟随内容。

拖动时**不走 React**：`pointermove` 里直接改卡片节点的 `width` / `left`（`left` 要跟着宽度往左收，否则会顶出视口），并置 `resizingRef` 让每帧的位置跟踪循环让位；松手才 `setPos()` + 落盘。否则一次拖动会在每一帧重建整个行列表。

## 宿主侧动作

`lib/actions.js` 只有一件事：在系统文件管理器里打开工作区目录。走官方 `ctx.desktopFiles.open({ path }, signal)`（`@deepseek-ai/dsh-api-workspace-files` 提供，DSH 0.2.3-alpha.3 起）——参数里不传 `action` 时按默认程序打开，对目录就是文件管理器。更早的宿主没有这个服务，退回 `sessionController.openWorkspacePath`，代码里两条都留着。

两条约束：

- **路径只能来自注册表**：`POST /capabilities` 之外新增 `POST /open`，客户端只传 `workspaceId`，宿主用 `workspaceRegistry.get(id).path` 取路径。让客户端直接传路径等于把它变成任意路径打开器。
- **signal 不能省**：两条实现第一行都是 `signal.throwIfAborted()`，少传第二个参数会抛 "Cannot read properties of undefined"。用一个新建的 `AbortController` 的 signal 即可。

宿主没有桌面环境时 `desktopFiles.canOpen()` 返回 false，`GET /capabilities` 如实带回，面板据此不渲染那个按钮——不要做成「按钮在、点了报错」。

工作区重命名**没有**放进本插件：DSH 已经把 `workspace.rename` / `workspace.delete` 注册到侧栏行的右键菜单里（带同名检查与错误展示），再实现一份只会和官方行为分叉。

## 上架插件市场

市场的目录数据不在 dshmarket 仓库里，而在 [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin) 的 `data/plugins/*.yml`：一个插件一个文件，两个 README 由脚本从这些 YAML 生成，手改 README 会被覆盖。上架 = 往那个仓库提一个 PR，只加一个文件。

条目形状（本仓库 `market/Aeroscis__dsh-workspace-manager.yml` 是副本，市场那边只读对方仓库，改描述要两边同步）：

```yaml
url: https://github.com/Aeroscis/dsh-workspace-manager
name: Aeroscis/dsh-workspace-manager
category: ui
description:
  en: '…'
  zh: '…'
icon: https://raw.githubusercontent.com/Aeroscis/dsh-workspace-manager/main/assets/icon-180.png
```

几条硬规则，错了 CI 直接拒：

- 文件名必须等于 `slugFor(url)`，即 `Aeroscis__dsh-workspace-manager.yml`；monorepo 子包是 `owner__repo--packages-x.yml`。
- 只允许 `url` / `name` / `category` / `description` / `icon` / `tarball` 六个字段，多写一个都会被指出；npm 包不由条目声明，市场按仓库的 `package.json.repository` 自动解析。
- `description.en` 必填、单行；含 `: `（冒号加空格）必须加引号。`zh` 可选，缺了维护者会补。
- `icon` 必须是 GitHub 托管的**位图**（`.png/.jpg/.webp`），SVG 不行；`assets/icon-180.png` 由 `icon.svg` 转换而来：`npm exec --package=sharp-cli -- sharp -i icon.svg -o assets/icon-180.png resize 180 180`。
- 仓库前置条件：`package.json` 声明 `dsh.bundle`（本仓库已有）；仓库创建满 1 天；仓库带 `dsh-plugin` topic。
- 描述会被审核者拿去和代码核对，夸大会被打回；分类选不准则不会，维护者会直接改。

详情页截图声明在本仓库的 `screenshots.json` 里（相对路径，1–8 张，不能以 `/` 开头、不能含 `..`），图片就放 `assets/screenshots/`。不声明也能收录，市场会从 README 里抽图；声明只是为了控制展示哪几张、什么顺序，换图时推自己的仓库即可。`screenshots.json` 与截图目录都不进 npm 包——市场是从 GitHub 仓库读的，打进包里只会让 tarball 白白变大。

`peerDependencies` 与 `engines.dsh` 的对应关系容易被写错：宿主清单里只要出现 `engines.dsh`，就只按它判断兼容性、完全忽略 peer 范围；两个都写时必须是同一个范围。范围要带显式的预发布分支（`^0.2.1-0 || ^0.2.2-0 || ^0.3.0-0`），因为 node-semver 只让预发布版本被「同一 `major.minor.patch` 元组上带预发布标签」的比较符放行——`^0.2.1-rc.3` 看起来覆盖 0.2.x，实际把 `0.2.2-rc.1` 排除在外。peer 全部标 `optional`：这些包由宿主提供，不标的话装进 profile 会多出一份运行时。

条目通过只代表形状合格，合并前维护者会读代码。合并后通常在一天内出现在市场与站点上。
