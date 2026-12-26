# Changelog

本项目所有值得记录的变更都记录在这个文件中。

格式基于 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，本项目遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [Unreleased]

## [2.12.0] - 2026-12-26

### Removed

- **右键直接粘贴**：删除设置项 `rightClickPaste` 与设置卡「剪贴板」分组；删除 `InputHistory.tsx` 中的
  `useRightClickPaste` 右键监听、`src/client/paste.ts` 增量插入模块、相关词典键
  （`settings.group.clipboard*`、`settings.row.paste*`、`pill.*`）、`test/paste.test.ts` 与对应文档守卫。
  右键恢复浏览器原生菜单，Ctrl+C / Ctrl+V 等宿主原生行为不受影响。`rightClickPaste` 从 Host Schema、
  默认配置与偏好模型移除；旧 profile 或旧 localStorage 中残留的 `rightClickPaste` 会被忽略，不阻断加载、
  其余字段写入与一次性旧配置迁移。
- **剪贴板反馈模块收缩**：`feedback.ts` 只保留历史交互使用的 `flashHint(text)` 提示 pill 与
  `disposeFeedback()` 清理；移除复制/粘贴相关的 `urgent` 分级、位置参数与全部 `pill.*` 文案键。

### Changed

- 设置卡仅保留历史回溯、历史搜索两个分组与「高级设置」折叠区；默认与自愈配置从 9 字段减为 8 字段；
  插件元信息、GitHub 仓库描述、双语 README、兼容性文档与测试同步。

## [2.11.0] - 2026-12-26

### Removed

- **设置卡预设档位**：删除「常用配置一键套用」的极简 / 标准 / 增强三档预设及其匹配与差量写入逻辑；
  保留逐项设置与「恢复默认」。
- **划词复制与引用**：删除设置项 `copyMode` 及其 `toolbar`（复制 / 引用浮动工具栏）与 `auto`（选中即复制）
  两种行为，包括选区监听、工具栏 DOM 与样式、引用插入、相关词典键和测试。选中文字不再触发插件动作，
  手动 Ctrl+C 与右键直接粘贴保持不变。`copyMode` 从 Host Schema、默认配置与偏好模型移除；旧 profile 或
  旧 localStorage 中残留的 `copyMode` / `copyOnSelect` 会被忽略，不阻断加载与其余字段写入，也不影响
  一次性旧配置迁移。

### Changed

- 「复制与剪贴板」分组改为「剪贴板」，仅保留右键直接粘贴；插件元信息、双语文档与测试同步。

## [2.10.0] - 2026-12-26

### Changed

- **DSH 依赖与兼容区间对齐 0.4.0-alpha.1**：`engines.dsh` 改为 `>=0.4.0-alpha.1 <=0.4.99`，移除旧 0.3 线支持；
  peerDependencies 的 cordis / schemastery 对齐宿主随带的 `^4.2.2-alpha.4` / `^3.20.2-alpha.4`，DSH 系 peer 收窄为
  `>=0.4.0-alpha.1 <=0.4.99`。devDependencies 升到 `0.4.0-alpha.1` 这一代（cordis `4.2.2-alpha.4`、
  schemastery `~3.20.2-alpha.4`）。

- **依赖单实例**：`pnpm-workspace.yaml` 增加 cordis / schemastery 的 `overrides`，消除 DSH 传递依赖
  （`cordis-plugin-loader` 等）把 schemastery 解析成 alpha.3 时与根声明 alpha.4 并存的双实例，避免 TS2742。

- **文档与门禁**：`upgrade-contract.test.ts` U1/U2/U3/U5/U6 迁到 0.4 版本表；README 两版徽章显示 0.4.x，
  聊天快照读取面改述为 `order` + `nodes.get(key)`；CLAUDE.md 顶部基线更新。

### Removed

- **旧宿主兼容分支**：移除 `src/client/editor.ts` 与 `history-overlay.ts` 对原生 `textarea` 编辑器的兼容
  （0.4.0-alpha.1 固定为 Lexical contenteditable `[data-composer-input]`）；移除 `InputHistory.tsx` 对旧宿主
  `legacy.nodes` 的回退（新版 `ChatSnapshot` 只有 `order/nodes/locations/navigation/timeline`）。
  测试桩与 `test/editor.test.ts` 同步迁移。

## [2.9.0] - 2026-12-22

### Added

- **上下键历史三态作用域（`historyScope`）**：新增 `session`（仅当前会话）、
  `workspace`（同一工作区，**默认**）与 `global`（所有会话）。工作区身份来自宿主
  `workspaces` 快照的稳定 UUID 与成员 `sessionIds`，只按宿主记账解析；快照未就绪、
  会话尚未归属或旧宿主无工作区服务时保守退回当前会话日志，不按目录路径猜测。
  设置卡原来二态开关替换为三选一 `ChoiceRow`，预设档位不改变历史范围。
- **`@deepseek-ai/dsh-api-workspace-controller` 兼容接线**：客户端入口以可逆
  `ctx.inject(['workspaces'])` 订阅 `workspaces.list`，`workspace-context.ts` 提供
  `workspaceMembershipOf()`（工作区 UUID + 成员列表）、`workspaceIdOf()` 与可清理
  的绑定/订阅，不引入新的运行时包依赖。

### Changed

- **历史存储改为会话日志唯一真源**：每个会话只写自己的
  `dsh-prompt-history.session:<id>`；工作区视图聚合该工作区成员会话日志，全局视图
  聚合全部会话日志并在显式选择全局时兼容读入旧版 `dsh-prompt-history.global`。
  切换范围只换派生视图，不复制、不改写、不删除任何会话日志；新版本不写、不覆盖
  旧全局键。旧全局记录带 `sourceSessionId` 时，仅在显式进入全局范围后幂等补回各自
  会话日志，来源未知的记录只留在全局视图。`StorageDriver` 增加可选
  `listSessions()` 供全局聚合枚举，旧自定义驱动仍可只实现原三方法。
- **默认行为从严格会话隔离改为同一工作区共享**：未配置的新用户使用工作区范围；
  `globalHistory: true` 的旧配置按兼容别名迁移为 `historyScope: 'global'`；
  `globalHistory: false`（含旧默认值）迁移为 `historyScope: 'workspace'`。显式
  `historyScope: 'session'` 优先于旧镜像字段。`PluginPrefs`/Host Schema 新增
  `historyScope`，旧 `globalHistory` 保留为等于 `historyScope === 'global'` 的
  兼容镜像。
- **双击 Esc 与 Ctrl+R 历史搜索永久锁定当前会话**：无论上下键处于工作区还是全局
  范围，搜索浮层的数据只取当前会话日志，上下键才使用所选共享视图；当前会话没有
  自己的历史时双击 Esc 不打开空列表。
- **参考 Claude Code 机制后的设计取舍**：查阅官方变更日志、GitHub issue 与本机
  Claude Code 2.1.353 的历史文件结构——`~/.claude/history.jsonl` 每条记录同时带
  `project`、`sessionId`、`timestamp` 等字段，Ctrl+R 历史搜索提供“本会话 / 本项目 /
  所有项目”范围并可切换。本插件据此采用三态范围；但 Claude Code 的 Esc Esc 是
  rewind/检查点菜单而非历史选择器，本插件的双击 Esc 历史列表是自身功能，按明确
  产品要求固定为仅当前会话。

## [2.8.10] - 2026-12-22

### Added

- **主题令牌门禁**：新增 `scripts/verify-theme-tokens.mjs` 与 `test/theme-tokens.test.ts`，
  `package.json` 增加 `verify:tokens` 脚本，并把 rc.4 ui-theme 的全部 453 个
  `--dsw-*` 定义固化为仓库内固定快照 `test/fixtures/ui-theme-rc4/`。CI 的 Theme
  token gate 无条件对照该快照，不再因缺少宿主源码检出而静默跳过；`verify-theme-tokens.mjs`
  导出递归收集 helper，离线测试与脚本同一口径。守的是「设计令牌改名或删除不会报错，
  只会让样式静默退化」：`src/client/**/*.{ts,tsx}` 引用的每个 `--dsw-*` 都必须在
  固定快照里真实定义，本轮已据此移除三个宿主不存在的旧令牌引用。
- 新增 `./cordis.patch.yml` 子路径导出，供 profile 组合 patch 时直接引用。

### Changed

- **默认会话隔离加固（跨会话共享只能显式开启）**：设置卡预设不再写入
  `globalHistory: true`，原「全功能 / Full」档更名为「增强 / Extended」，仅保留
  「忽略前导空格」等体验项；三档预设都不再改变会话隔离。删除历史引擎的旧版全局历史
  自动继承接口 `inheritLegacyGlobalIfEligible` 与输入框挂载调用：默认模式下只读写当前
  会话键，不读取、不复制、不删除旧版 `dsh-prompt-history.global`；旧全局记录原样留在
  原键，只有用户手动打开「跨会话记忆」后才合并读取。设置卡开关说明、双语 README
  第 8 节与 `docs/compatibility.md` 同步写明默认隔离、旧键保留与并发上限。
- **对齐 DSH 0.3.0-rc.4 宿主基线**：`devDependencies` 的 `@deepseek-ai/dsh-*` 统一为
  `0.3.0-rc.4`，`@deepseek-ai/cordis` 为 `4.2.1`，`@deepseek-ai/schemastery` 为
  `~3.20.1`。`engines.dsh` 区间 `>=0.3.0-0 <=0.3.99` 不变。
- **`engines.node` 对齐宿主 rc.4**：`>=20` → `^24.22.3 || >=26.13.1`（README Node 徽章同源）。
  旧声明放行的 Node 20/22/25 不在宿主 rc.4 的支持区间内，本仓依赖的
  `--experimental-strip-types` 等工具链在旧运行时上无法保证可用。
- **`schemastery` 改为 peer 依赖**：`peerDependencies` 新增
  `@deepseek-ai/schemastery: ^3.20.0`（与 dsh-ctxlift/dsh-ponytail/dsh-superpower 的
  同族声明一致），`devDependencies` 保持 `~3.20.1`。此前只在 devDependencies 声明，
  tsdown 把 schemastery 整份实现内联进 `lib/index.js`，运行期插件与宿主各有一份实例；
  外部化后产物改为 `import ... from "@deepseek-ai/schemastery"`，复用宿主实例，
  包体积同步变小。U3 门禁新增该 peer 断言。
- **build 前置清理 `lib/types`**：`build` 脚本先 `rmSync('lib/types')` 再跑 `tsc`，
  防止已删除的源码文件在声明目录里留下孤儿 `.d.ts` 与 `.d.ts.map`。
- **构建只发声明**：`tsconfig.build.json` 改为 `emitDeclarationOnly: true`，不再在
  `lib/types` 下产出 `.js` 中间产物（发布白名单本来只收 `.d.ts`）；`client-manifest`
  门禁新增「lib/types 下不得有 .js」断言，防止白名单与真实产物再次分叉。
- **发布包纳入 CONTRIBUTING.md**：`files` 白名单新增 `CONTRIBUTING.md`。
- **构建指纹对齐真实输入**：客户端指纹改为纳入 tsdown 实际读取的根 `tsconfig.json`，
  不再纳入只影响声明生成的 `tsconfig.build.json`；新增 Host 指纹 `hostSrcHash` 并写入
  `lib/index.js` 的 `src-hash` banner，由 manifest 测试重算比对（mtime 仅作辅助）。
- **Pack manifest gate 抽为共享脚本**：新增 `scripts/verify-pack-manifest.mjs`（零第三方
  依赖），同时校验缺项、禁止入包类别（test/scripts/docs/.github/.claude/.superpowers/
  node_modules、CLAUDE.md、pack.json、.env*、.map、.tgz）、files 白名单未声明的额外
  文件与未知通配导出前缀；`src/*` 通配按仓库真实源码展开。`ci.yml` 与 `release.yml`
  都改为 `npm pack --dry-run --json --ignore-scripts` 后调用该脚本。
- **工作流注入门禁改用真实 YAML 解析**：显式声明测试期 devDependency `yaml@2.9.1`
  （离线从已有传递依赖显式化，不进发布包），`runScripts` 改为解析 `jobs.*.steps[].run`，
  覆盖带引号 `run` 键与 flow mapping，并按文件断言至少收集到一段脚本防门禁空转。
- **工作流权限最小化与凭据隔离**：`ci.yml` 顶层声明 `contents: read` 且 checkout 关闭
  `persist-credentials`；`release.yml` 顶层只读并拆为只读 `verify` job（checkout 关闭
  凭据、构建/类型检查/测试/打包并上传 `npm-package.tgz` artifact）与独立 `publish`
  job（仅此 job 持 `contents: write`，不重新 install/build/test，只下载已校验的 tgz
  发布并创建 Release）；`NPM_TOKEN` 与 `GH_TOKEN` 仍各限单个发布步骤注入。

### Docs

- **划词工具栏的生效范围写清楚**：工具栏模式只对输入框卡片内的选区弹出「复制 / 引用」，
  页面其余位置（会话消息正文、代码块等）的选区不弹工具栏、也不复制，只有 Auto 模式
  才复制页面任意选区。此前双语 README 承诺「页面任意选区」，与 `InputHistory.tsx`
  的归属判定不符；本次只对齐文档（代码不变，跨实例的页面级引用入口另立产品决策）。
- **文档与实现对齐**：README 不再宣称跨标签页实时同步（实际写入前会与盘上已有记录
  合并，但读-改-写不是原子锁，极端并发仍可能丢更新），相对时间示例改为本地化文案
  「5分钟前 / 5 min ago」；`docs/history-picker-plan.md` 标明为历史方案快照并就地
  标注过时字段与结论；双语 README 的核心特性编号重排为连续的 1..8。
- **门禁与隐私说明同步**：双语 README 与 `CONTRIBUTING.md` 的发布包清单门禁改为
  `npm pack --dry-run --json --ignore-scripts` + `verify-pack-manifest.mjs`，主题令牌
  门禁改为无条件对照仓库内 rc.4 快照；§8 与配置表补充「忽略前导空格」的持久回声护栏
  只保存非加密等值指纹（不抗字典攻击）与事件身份、不保存被忽略正文；`docs/compatibility.md` 补充
  `controller.track` 补丁前自有描述符还原，并随最终构建同步 gzip 权威区间与 README
  约数；`CLAUDE.md` 同步客户端拓扑、门禁序列与发布白名单。

### Fixed

- **多会话并存时「引用」写入错误会话的输入框**：划词工具栏是模块级单例，每个
  InputHistory 实例都监听 selectionchange，最后挂载实例的 onQuote 会覆盖前者。
  现在 `useSelectionCopyToolbar` 接收 `getOwnCard`，弹工具栏前用新增的
  `ownsRange()` 判定选区是否属于本实例卡片，点击「引用」时再判定一次（防 150ms
  防抖期间选区移走），不匹配就隐藏且不插入。
- **Release 工作流的 tag 名命令注入**：`Create GitHub Release` 步骤不再把
  `github.ref_name` 内联进 `run` 脚本（git ref 允许 `$`、括号、反引号与分号，
  双引号挡不住 `$(...)`），改用 `$GITHUB_REF_NAME` 环境变量；新增
  `test/workflow-injection.test.ts` 扫描全部工作流的 `run` 正文，禁止内联
  Actions 表达式。
- **「恢复默认」绕过一次性旧配置迁移**：`SettingsCardController.write` 现在返回宿主的
  真实回执（被拒、异常与卸载后的迟到回执都是 `false`），`resetAll` 只在写入被接受后
  才置迁移标记并删除旧 localStorage 载荷。否则 user 层被清空而旧载荷仍在，下一次
  任意操作会把整批旧配置迁移写回，刚恢复的默认值又被覆盖。
- **瞬时反馈 pill 没有 live region**：`flashCopied` 生成的提示（复制、引用、拒绝粘贴、
  「再按一次 Esc」）现在带 `role="status"` / `aria-live="polite"`，错误类
  （`pill.copyFailed`、`pill.pasteDenied`）带 `role="alert"` / `aria-live="assertive"`，
  800ms 即逝的唯一反馈也能被读屏用户听到。
- **历史浮层使用文档全局 id 与视口居中定位**：list/row 的 id 与 `aria-controls` /
  `aria-activedescendant` 改为按控制器实例加前缀，同一页面多个会话同时打开浮层时
  ARIA 不再指向别的实例；水平位置改为与实例 anchor 中心对齐并夹在视口内。
- **右键粘贴忽略宿主拒绝插入的回执**：`insertText` 返回 `false`（草稿在异步读剪贴板
  期间被改动等）时给出失败提示，空剪贴板提示「没有可粘贴的内容」，不再完全静默。
  粘贴的判定下沉到 `src/client/paste.ts`，以便在无 JSX 的纯 Node 测试里真实驱动。
- **全局历史跨会话同文静默丢失**：`HistoryRecord` 新增持久化的来源会话标识
  `sourceSessionId`（仅全局记录写入，`DEFAULT_STORAGE.load` 校验保留）。全局模式下
  相邻同文折叠、`supplementMessages` 的幂等短路/seq 匹配/文本对齐、`sortAndClamp` 的
  同刻与 5 秒对齐、`mergeGlobalRecords` 的盘面合并、开→关迁移全部改为「仅同来源才按
  事件合并」；不同来源或来源未知的记录绝不按裸 seq/时间邻近合并。跨会话同文、同 seq、
  同毫秒都不再吞并或丢盘。
- **`ignoreLeadingSpace` 回声抑制跨刷新失效**：隐私护栏持久化到独立键
  `dsh-prompt-history.echo-guard`（不占 session 前缀、不进历史数组），只保存待匹配
  指纹 `{sessionId, digest, submittedAt}` 与已确认忽略的 `会话:seq` 身份，摘要为同步
  双路 FNV-1a 加长度、绝不含被忽略正文。待匹配指纹绑定来源会话与宿主消息时间
  （±10 秒；`msg.time<=0` 才退回本地墙钟窗口），去掉 16 条指纹 / 200 条身份的固定
  FIFO 淘汰；刷新、新实例、已挂载第二实例与多标签页仍能抑制，TTL 过期后同文新 seq
  正常入库；`ignoreLeadingSpace` 任一方向翻转清空未消费 pending、保留已确认 suppressed；
  `cleanupSession`（内部防御接口，当前产品路径不调用）清理该会话的护栏条目。
- **折叠重复提交后 >5 秒的旧回声复活**：单会话中双方都是正式回声、序号不同且消息
  时间不晚于已有条目时，视为已消费旧事件的回放直接忽略（不更新 seq/time、不写盘），
  不受 5 秒窗口限制；全局模式不启用该规则，乐观条目方向规则保持不变。
- **`cleanupSession` 解绑闸门（内部防御接口，当前产品路径不调用）**：提供接口但未接线，
  清理当前会话后 `supplementMessages` 返回 `false`，`ingestMessages`（返回类型为 `void`）
  不写入内存或盘面，`recordPrompt` 与双击 Esc 草稿不再写入，`persistCurrent` 如实报告未落盘；
  清理非当前会话不受影响，重新 `switchSession` 绑定同会话即恢复。宿主快照的 `removed` 是
  可翻回 false 的瞬时状态、不是永久删除信号（InputHistory 明确禁止据此清理），等宿主给出
  永久删除信号后再接。
- **自愈绕过一次性旧配置迁移**：`SettingsCardController` 抽取共享出口
  `settleMigration()`，`enqueue` 与 `healAndRegenerate` 都先结算迁移；自愈在迁移后
  重读宿主快照生成 heal ops，成功后置 `migrated=true` 并删除旧键。`migrationOps`
  判定无需迁移时也清理旧键，避免 user 层变空后远古偏好被整批迁回。
- **设置卡写入在飞时持焦控件失焦**：`SettingsCard` 区分 `controlsDisabled`（仅只读/
  自愈）与 `actionDisabled`（含 pending），配置开关、单选与预设不再因 pending 被原生
  `disabled`；仅自愈与恢复默认按钮与写入在飞互斥。预设档位改用已有 `ChoiceRow` 单选组
  渲染三个真实预设，移除 `custom` 伪 tab 与悬空的 `dsh-ph-preset-*-panel` ARIA 引用。
- **编辑器回填尾随空段与归属卡片歧义**：`setEditorCaret` 不再用 DOM `textContent`
  长度钳制草稿投影偏移，遍历未命中时统一落到末块（末块有文本取文本末尾，空段取块内
  偏移 0），取消搜索回填带尾随换行的草稿时光标落入尾随空段；`editorHost(null)` 返回
  `null` 不再回落全局第一张卡片（`editorFocused(null)` 为 `false`）。
- **历史浮层不跟随窗口缩放/滚动且配置翻转后残留孤儿面板**：浮层打开时注册 window
  resize 与 document 捕获 scroll，用 rAF 合并后调用统一布局出口重算 top/left 与宽屏
  预览显隐；关闭时解绑并取消待执行帧。偏好订阅更新引擎后调用
  `overlay.syncWithMode(engine.getMode())`，`historyEnabled` 翻转清空 picker 时收起
  残留浮层，正常搜索态不受影响。
- **输入触发补丁热重载残留自有 `track`**：`input-triggers.ts` 安装时记录 `track`
  补丁前的函数值与自有描述符，还原时有自有描述符则 `defineProperty` 原样恢复、原本
  无自有则 `delete`，不再把包装函数写回成自有属性逐轮累积。
- **读剪贴板被拒提示未用 assertive**：右键粘贴回退到 `clipboard.readText()` 被拒时
  `pill.pasteDenied` 改传 `urgent=true`，以 `role="alert"` / `aria-live="assertive"`
  播报，普通提示保持 polite。
- **构建后处理在特殊检出路径下 ENOENT**：`scripts/fix-dts-ext.mjs` 改用标准库
  `fileURLToPath` 解析 `lib/types`，检出路径含空格、中文或 `#` 时仍能改写 `.d.ts`
  相对说明符。
- **补记已修复项留痕**：关闭跨会话记忆时先合并盘面与内存再迁移，写失败保留全局键、
  成功才清空（测试 52/34/35）；真实宿主 `manual-compaction` 视图节点无 `data.time`
  时回退读取 `data.command.time`，`/compact` 历史不再被当成当前时间挤掉最旧记录。

## [2.8.9] - 2026-12-15

### Changed

- **`engines.dsh` 统一为 `>=0.3.0-0 <=0.3.99`**：由 `>=0.2.2-rc.1 <=0.3.0-rc.3` 换为
  新区间。弃 `<0.3.0` 支持（低于 0.3.0 一律拒绝）；下界带 `-0` 放行 0.3.0 整条预发布线
  （alpha/rc/正式版）——实测（宿主 `includePrerelease: true` 判定）裸 `>=0.3.0` 会拒掉
  当前官方最新发布的 `0.3.0-rc.2`，而 `>=0.3.0-0` 放行它。必过：`0.3.0-alpha.1`、
  `0.3.0-rc.1`、`0.3.0-rc.2`、`0.3.0`、`0.3.99`；必拒：`0.2.3-alpha.4`、`0.2.2-rc.5`、
  `0.3.100`、`0.4.0`。上界 `<=0.3.99` 是整条 0.3 线的人工哨兵，拒绝 0.3.100 与 0.4.0。
- **peer 下限同步抬到 `>=0.3.0-0`**：七个 `@deepseek-ai/dsh-*` peer 由
  `>=0.2.2-rc.1` 改为 `>=0.3.0-0`，保持原有开放上界（不加 `<=0.3.99`，上界门禁由
  `engines.dsh` 独占）。cordis peer 保持 `^4.2.0`；react peer 保持 `^19.3.1` 不动。
- **README 徽章归约改为 `0.3.x`**：`scripts/update-badges.mjs` 的 `badgeText` 对
  `<=X.Y.99` 哨兵上界归约成 `X.Y.x`（承诺整条 0.3 线，而非更个具体补丁号）；其余归约
  对照（精确闭区间原样、`<0.3.0-0` → `0.2.x`、`<0.3.0` → `0.3.x`、无上限写 `下界+`）
  保留。U5 门禁同步更新，并保留旧精确上界 `<=0.3.0-rc.3` 原样显示的对照断言。
- **开发依赖对齐未完成（2.8.9 发布时的状态，后续已在 [Unreleased] 段对齐）**：
  `devDependencies` 的 `@deepseek-ai/dsh-*` 当时仍为 `0.3.0-rc.1`。本轮尝试用 npm
  刷到 `0.3.0-rc.2` 时 arborist 在去重阶段崩溃
  （`Cannot read properties of null (reading 'matches')`，与上轮同一故障），
  已 `git checkout` 还原 `package.json` 与 `pnpm-lock.yaml`，未留半截改动。
  本机无 pnpm/corepack 可用，故当时未强行刷版；U2 门禁保持 rc.1 真值。

### Added

- **`test/upgrade-contract.test.ts` 的 U1/U3/U5 跟进新区间语义**：U1 必过/必拒名单按
  新区间重写，并新增反例守卫——旧区间 `<=0.3.0-rc.3` 会错误拒绝 `0.3.0` 正式版、
  裸下界 `>=0.3.0` 会误拒 `0.3.0-rc.2`，两条都必须让 U1 变红（已做可失败检验）。

## [2.8.8] - 2026-12-13

### Changed

- **`engines.dsh` 上界改为精确的 `<=0.3.0-rc.1`**：由 `>=0.2.2-rc.1 <0.3.0` 收紧为
  `>=0.2.2-rc.1 <=0.3.0-rc.1`。宽松上界会放行 0.3.0 的整条预发布线（未来的 rc.2、rc.3
  同样被判兼容），而本插件只在 rc.1 上验证过。精确上界明确表态「最高支持到 rc.1」。
  实测（宿主 `evaluatePluginCompatibility` + `includePrerelease: true`）：接受
  `0.2.2-rc.1`、`0.2.2-rc.5`、`0.2.3-alpha.4`、`0.3.0-alpha.1`、`0.3.0-alpha.2`、
  `0.3.0-rc.1`；拒绝 `0.3.0-rc.2`、`0.3.0`、`0.3.1-alpha.1`、`0.4.0-alpha.1`。
  注意不要写成裸 `0.3.0-rc.1`（无比较符会被当成等值区间，连 alpha 线一起拒掉）。
  代价是宿主每发一个新 rc 或正式版都要同步抬这个上界。
- **对齐 DSH 0.3.0-rc.1 宿主基线**：`devDependencies` 的 `@deepseek-ai/*` 全家族由
  `0.3.0-alpha.1` 升到 `0.3.0-rc.1`；`@deepseek-ai/cordis` 由 `4.2.0-alpha.4` 升到正式版
  `4.2.0`；`@deepseek-ai/schemastery` 由 `~3.20.0-alpha.4` 回到正式版 `~3.20.0`。
  peer 的 cordis 由 `^4.2.0-alpha.4` 改为 `^4.2.0`；其余 `@deepseek-ai/dsh-*` peer 的
  「宿主代下界」`>=0.2.2-rc.1` 保持不变。
- **客户端运行时升到 React 19**：rc.1 由 `@deepseek-ai/dsh-client-ui-react` 这一行向浏览器
  模块表供给 React，其 `devDependencies` 声明 `react ^19.3.1`，且官方升级指引明确
  「DSH 不再支持 React 18」。因此 peer 与 devDependency 的 `react`/`react-dom` 由
  `^18.2.0` 改为 `^19.3.1`，`@types/react`/`@types/react-dom` 由 `~18.3` 改为 `~19.3`。
  插件自带的 React 副本不进页面，只服务类型检查与单测，所以它与模块表必须同代。
- **README 徽章改为如实显示精确上界 `0.3.0-rc.1`**：徽章由 `engines.dsh` 推导，闭区间上限
  按规则原样显示。既然已经拒绝 rc.2，就不能继续对外承诺整条 0.3 线。

### Fixed

- **`src/client/SettingsCard.tsx` 的 `JSX.Element` 改为 `React.JSX.Element`**：
  React 19 的类型移除了全局 `JSX` 命名空间，四处标注在 `@types/react` 19.3 下无法编译。
  已逐处核对上下文后替换，未改动任何渲染逻辑。

### Added

- **`test/upgrade-contract.test.ts` 的 U1 升级为精确上界门禁**：正向覆盖 `0.2.2-rc.1`、
  `0.2.3-alpha.4`、`0.3.0-alpha.1`、`0.3.0-rc.1`；负向覆盖 `0.3.0-rc.2`、`0.3.0`、
  `0.3.1-alpha.1`、`0.4.0-alpha.1`。并新增反向守护：宽松写法 `<0.3.0` 会错误接受
  `0.3.0-rc.2`，裸版本号会连 `0.3.0-alpha.1` 都拒掉——两种错写法都必须让 U1 变红。
- **U3 增加 React 声明门禁**：断言 peer 与 devDependency 的 `react`/`react-dom` 都在
  `^19.3.1`、类型包都在 `~19.3`。这条守卫的是本轮实测出的真实破坏点——宿主模块表给的是
  React 19，声明若停在 18 线，类型与运行时会静默错代。
- **U5 徽章门禁跟随精确上界**：断言徽章为 `0.3.0-rc.1`，并保留 `<0.3.0-0` → `0.2.x`、
  `<0.3.0` → `0.3.x`、闭区间原样显示、无上限写 `下界+` 四种归约对照，
  确保三种上界写法不会被压成同一个标签。
- **U2/U3 的基线常量跟进到 rc.1 线**：`dsh` 家族由 `0.3.0-alpha.1` 改为 `0.3.0-rc.1`，
  cordis 由 `4.2.0-alpha.4` 改为 `4.2.0`，schemastery 由 `~3.20.0-alpha.4` 改为 `~3.20.0`。
  断言本意（精确同代、peer 锁 4.2 线）原样保留，只更新记录的基线值。

## [2.8.7] - 2026-12-12

### Changed

- **对齐 DSH 0.3.0-alpha.1 宿主基线**：`devDependencies` 的 `@deepseek-ai/*` 全家族由
  `0.2.3-alpha.4` 升到 `0.3.0-alpha.1`（含 `dsh-settings`、`dsh-client-store`、
  `dsh-client-ui-slots` 等）；`@deepseek-ai/cordis` 由 `4.2.0-alpha.3` 升到 `4.2.0-alpha.4`；
  `@deepseek-ai/schemastery` 由 `~3.20.0` 升到 `~3.20.0-alpha.4`。补入
  `@deepseek-ai/dsh-client-ui-input-trigger` 的 devDependency：`dsh.client.inject` 早已声明它，
  devDep 一直缺失，本地改动那段猴补逻辑时无法类型检查。
- **`engines.dsh` 上界由 `<0.3.0-0` 改为 `<0.3.0`**：这是「精确的最高支持版本」的正确写法。
  宿主闸门是 `semver.satisfies(v, range, { includePrerelease: true })`，预发布比较里
  `0.3.0-0` 小于 `0.3.0-alpha.1`，写成 `-0` 会把当前版本判为不兼容、整包被静默跳过。
  `<0.3.0` 放行 0.3.0 的整个预发布线（alpha、rc），在正式版前停住。
- **`@deepseek-ai/cordis` peer 由 `>=4.1.0-0 <5.0.0-0` 改为 `^4.2.0-alpha.4`**：cordis 4.1 到 4.2
  删除了字符串属性 `ctx.root`（改为 `Symbol.for('cordis.root')`），因此 peer 必须同代。
  其余 `@deepseek-ai/dsh-*` peer 的下界 `>=0.2.2-rc.1` 是「宿主代下界」，保持不动。
- **README 徽章改按开区间上限显示 `<0.3.0`**：`scripts/update-badges.mjs` 原先无法区分
  `<0.3.0-0` 与 `<0.3.0`，两者都归约成 `0.2.x`，会让读者以为 0.3.0 预发布不被支持。
  同时把 `<` 做 URL 编码（`%3C`），徽章在 shields.io 上才可渲染。
- **文档去精确测试计数**：`CLAUDE.md` 门禁序列、`CONTRIBUTING.md` 门禁 2、`docs/compatibility.md`
  的升级核验清单、`docs/history-picker-plan.md` 的阶段验证，都把「N 项」改成定性表述。
  计数每加一条用例就漂移，写进当前基线必然变成过时的假信息。带版本号的历史条目
  （v2.6.2 / v2.7.0 等发布快照里的计数）保留，那是史书。

### Added

- **`test/upgrade-contract.test.ts`**：把版本基线与模块表钉成可执行断言。
  U1 用宿主同款 `includePrerelease` 判定引擎区间（含两个反例守卫），U2 校验 dsh 家族同代，
  U3 校验 cordis peer 与 devDep 同代，U4 校验 client 值导入全在 `inject` 内声明，
  U5 校验徽章推导规则与两个 README 的实际内容。已做可失败检验：改回旧值 U1/U2/U3 立即变红。

### Docs

- `CLAUDE.md` 的宿主硬契约表基线由 `0.2.1-rc.4` 改为 `0.3.0-alpha.1`，并补入
  「cordis root 符号化」一行；`engines.dsh` 的文本值与 `package.json` 同值。

### Fixed

- **`npm test` 的门禁顺序在 CI 里失真**（上一轮已修，此处备案）：CI 原先在 typecheck 之前
  没有 build，而 `test/client-manifest.test.ts` 读的是 `lib/client.js` 产物。现在 CI 先 build。

## [2.8.6] - 2026-12-06

### Changed

- **`engines.dsh` 补上版本上限 `<0.3.0-0`**：此前只有下限 `>=0.2.2-rc.1`，宿主升到
  0.3 系列时包管理器仍会判定为兼容，装上不兼容的版本却没有明确拒绝。现在区间为
  `>=0.2.2-rc.1 <=0.2.3-alpha.4`，与宿主闸门的 `includePrerelease` 判定一致。
- **README 安装命令改用 profile 占位符**：此前写死 `--profile web`，等于把所有人
  都当成 web profile 用户。现在写成 `--profile <profile>`，并说明可替换为 `web`、
  `tui`、`headless` 或 `$DSH_HOME/profiles` 下任意自定义名。
- **DSH 徽章改为自动提取**：新增 `scripts/update-badges.mjs`，徽章文本由
  `engines.dsh` 推导（当前显示 `0.2.x`），避免手写徽章随版本漂移。支持 `--check`
  模式供 CI 校验。

### Fixed

- **2.8.5 的 tag 推了但没发到 npm**：远程 `v2.8.5` 指向 `f388f83`，但 GitHub Actions
  只跑了 CI、没触发 Release，npm 上仍是 2.8.4。本版把同一批修复连同上述文档改动
  重新发一次，`2.8.5` 视为未发布版本。

## [2.8.5] - 2026-12-05

### Fixed

- **前导空格隐私约定在会话回填路径上失效**：`ignoreLeadingSpace` 承诺「提示词前
  加一个空格就不进历史」。实时输入路径读的是原始文本，守卫有效；但会话消息回填
  路径不同——`promptMessage()` 先 trim 再产出 `text`，`supplementMessages` 随后
  对 `msg.text.startsWith(' ')` 判空，而该文本已被 trim，恒不命中。
  后果是安装插件前就存在的、别端发来的、或从旧会话恢复的消息，会被以明文写入
  localStorage——用户明确不想留下的文本静默落盘。
  原有测试直接向 `ingestMessages` 喂带空格的原文本，等于自己绕过真实链路，
  属假阳性覆盖。
  现在 `PromptMessage` 新增 `leadingSpace` 字段（在 trim 之前判定原始文本），
  `supplementMessages` 改读该标志，同时保留对旧形态（调用方直接传带空格的 text）
  的识别。

- **单会话模式下双击 Esc 存的草稿永不落盘**：`appendManualDraft` 的收尾只在
  `if (globalOn)` 分支调 `storage.save`。默认配置 `globalHistory: false`，于是
  用户在输入框双击 Esc 存下的草稿只活在内存里——刷新页面或切走会话再切回来就
  永久丢失。这是用户主动按快捷键保存的内容，界面有反馈、不报错，属静默数据丢失。
  同文件的 `recordPrompt` 与 `supplementMessages` 都走 `persistCurrent()`，
  它已按 `globalHistory` 正确分流，只有这条路径漏了。

## [2.8.4] - 2026-12-04

### Fixed

- **流式输出时历史浮层消失且不再重绘**：`InputHistory.tsx` 的 `applyAction` 与
  `renderSnapshot` 每次渲染都是新函数引用，导致 `usePromptHistoryHotkeys` 的 effect
  反复重挂，cleanup 每次都调用 `overlay.hide()`。非 draft 驱动的渲染（如流式输出）
  会让浮层消失且不再出现，引擎仍停在 searching 态，连带抑制 Enter 入库与菜单。
  两个函数改为 `useCallback` 固定引用（互引用处用 ref 打破循环依赖），并把
  `overlay.hide()` 从 effect cleanup 中移除。
- **`globalHistory` 开关翻转时丢数据**：关到开时用会话列表覆盖全局键，开到关时用
  全局列表覆盖会话键，点一下设置开关就丢一边的历史。改为检测翻转时先合并两侧再
  排序截断。
- **历史存储无会话数上限**：单会话有 `maxHistoryItems` 限制，但会话总数没有上限，
  配额超限后的异常被 catch 完全吞掉。新增全局 50 会话上限并淘汰最旧会话；配额
  失败改为 `console.debug` 留痕。
- **`dsh.client.inject` 缺 `@deepseek-ai/dsh-client-ui-primitives`**：`lib/client.js`
  依赖它但未声明，宿主收窄模块表后整个配置面板会静默消失。已补齐，并新增
  `test/client-manifest.test.ts` 静态门禁（`require` 目标必须全在
  inject ∪ peer ∪ deps）。

### Changed

- `history-engine.ts` 删除 `updateConfig` 里从未被读取的 `prevCap` 变量。
- `InputHistory.tsx` 的 ref 赋值从渲染期移入 `useEffect`，不再违反 React 的渲染期
  不可写 ref 约定。

### Tests

- `MockStorage.remove('')` 改为与真实 `DEFAULT_STORAGE.remove('')` 同语义（清全局键），
  此前该行为在测试中完全不可见。
- 新增迁移与清空断言，覆盖 `globalHistory` 翻转的两个方向。

## [2.8.3] - 2026-11-25

### Changed

- **cordis 4.2 兼容**：`@deepseek-ai/cordis` peer 区间由 `~4.1.0` 放宽为
  `>=4.1.0 <5.0.0`。`~` 前缀不跨 minor，DSH 0.2.3 系列携带 cordis 4.2 时该声明
  直接失效；新区间同时覆盖 4.1 与 4.2 两代。`engines.dsh` 保持无上界（本项目既有契约：对宿主开放）。

## [2.8.2] - 2026-11-21

### Fixed

- 发布链路：workflow 只写 `$HOME/.npmrc`，而 setup-node 把 npm 实际读取的
  路径放在 `NPM_CONFIG_USERCONFIG`，于是 token 从未生效、每次发布都 404。
  现在两个路径都写。

## [2.8.1] - 2026-11-21

### Fixed

- **历史记录会写出错误的斜杠命令**：`InputHistory.tsx` 三处读取
  `[data-composer-chip]` 的 `data-composer-chip` 属性当命令名。那是**引用 chip 的
  来源名**（宿主 `chip-node.tsx` 写的是 `insert.source`），命令 chip 用的是另一个
  属性 `data-composer-command`。用户在草稿里插过文件引用 chip 后按 Enter，
  历史会被记成 `/reference <正文>`；该条被上下键回填并回车时会真的发出一个
  不存在的 `/reference` 命令——属于把用户输入改写成另一条命令。
  根因是多余的二次拼接：`draft` 是 `clipboardText`，宿主已让 chip 展开为
  其剪贴板投影（`projection.ts` 注释「chips expand to their clipboard projection」），
  命令原型本来就在里面。三处拼接全部删除，直接用 `live.draft`。

### Removed

- `patched` WeakSet：只有声明没有引用（幂等实际由 `ORIG_TRACK` 符号承担）。
- 13 组从未被任何组件使用的样式类（`dsh-ph-health-*` 对应健康度面板、
  `dsh-ph-import-box`/`dsh-ph-textarea` 对应导入框、`dsh-ph-heal-btn` 对应
  自愈按钮、`dsh-ph-adv-pane/toggle/actions/container` 对应折叠面板）。
  健康度诊断与导入导出在 UI 上本就不可达，样式是残留。
  保留 `dsh-ph-advanced`/`advancedSummary`——它们在 `SettingsCard` 的
  `details` 元素上真实使用。

### Test

- 新增 `test/host-context.test.ts`：用真实 cordis `Context` 验证
  `ctx.inject(['settings'])` 的服务就位/缺失两种状态、effect disposer 真实执行、
  以及 Config 九个字段全部 volatile。其中「服务缺失」一条断言 `fiber.state === 0`
  与 `getEffects().length === 0`，是可失败的（此前写成 `assert.ok(true)` 属
  结构性不可失败）。

## [2.8.0] - 2026-11-14

### Added

- 设置面板顶部新增预设档位：极简 / 标准 / 全功能 / 自定义。点选后一次性写入所有相关字段。「自定义」段常驻，当前组合不匹配任何预设时高亮它。
- 少用的「忽略空格开头的输入」收进可折叠的高级设置区。

### Changed

- 设置分组按使用意图重排：找回之前说过的话 / 快速翻找 / 复制与粘贴。原分组按字段类型划分。

### Fixed

- 相对时间的中文显示为 `5m` 而非「5分钟前」。`relativeAgeText` 原先在 `InputHistory.tsx` 内拼硬编码的 `m/h/d` 后缀，`locales.ts` 里备好的四条词条从未被调用。现下沉为 `history-model.ts` 的纯函数并注入翻译函数，词条缺失时仍回退到紧凑后缀。
- 删除零消费的死导出：`feedback.ts` 的 `defaultOverlay` 模块级单例与 `showHistoryPanel` / `hideHistoryPanel` 包装、`prefs.ts` 的 `KNOWN_FIELDS`。

## [2.7.1] - 2026-11-04

### Fixed

- 修复多行输入非首行按 Up 误跳历史：用 `getBoundingClientRect()` 测量首行与末行的折叠 Range 位置，解决单行长文本 CSS 自动折行被误判为首行的问题。
- 修复多段落切换时 `anchorNode === host` 且 `anchorOffset > 0` 被误判为第一行的假阳性。
- 接入实时草稿字符串换行符与光标字符偏移的互锁校验。
- 输入法合成态保护：接入宿主 `[data-composer-composing]` 标记与原生 `isComposing` 双重压制，选词期间不抢占按键。

### Added

- 支持 Readline 与 Emacs 快捷键 `Ctrl+P` 上一条与 `Ctrl+N` 下一条，与方向键保持对称的边缘步进逻辑。
- 交互式反向历史搜索：空闲态按 `Ctrl+R` 唤起搜索面板，搜索态连续按 `Ctrl+R` 循环切换更早匹配项。
- 连续重复提交折叠：连续提交相同提示词自动折叠为一条，回溯时不出现连续重影。

## [2.7.0] - 2026-10-31

### Added

- 全形态用户输入无损解析：支持斜杠命令还原完整 `kind: 'command'` 的 `/cmd args` 命令原型，支持 `question-reply`、`user-question-reply` 问答回复与 `command-input` 命令输入。
- 双数据源降级提取：优先经 `chat.order + chat.nodes.get(key)` 提取，自动回退到 `chat.legacy.nodes`，保障长会话与视口裁切场景下的历史完整性。
- 权威序号 `seq` 优先强去重与乐观回声融合：消除网络回声重复项，本地即发入库与服务端真实节点按毫秒级校准融合。

### Fixed

- 修复宿主 Chat 节点数据包裹在 `node.data` 导致 `content` 读取失败被整条丢弃的问题。
- 修复会话切换异步时序脱节：重建会话切换与消息监听为正交响应式 Effect，异步消息到达即刻入库与继承，消除 1.5 秒空窗期。
- 修复 `time === 0` 的旧会话记录在周期性巡检中反复累加重复条目的问题。

## [2.6.2] - 2026-10-18

### Fixed

- 修复 `switchSession` 无脑继承旧版全局历史的边界缺陷：新创建的空白会话保持空白，仅当会话在宿主侧已有历史消息且本地无记录时，才触发旧版全局数据继承。
- 重构排序逻辑：仅同毫秒时间戳下的完全同一事件合并去重，允许用户在不同时间多次发送相同提示词并按时间戳各就其位；严格先比较时间戳再比较 `seq`，消灭时序倒挂。
- 清理孤儿死字段 `private seen: Set<number>`、双语字典未引用词条与临时路测脚本。

### Added

- 全渠道提交零延迟捕获：协调器层监听 `submitting` 与 `adjudicating` 状态跃迁并结合键盘监听，覆盖鼠标点击发送按钮、纯 Enter、Ctrl/Cmd+Enter，草稿发出瞬间无损入库。

## [2.6.1] - 2026-10-18

### Added

- 旧版全局存储平滑迁移：会话本地无历史时自动从旧版单点存储 `dsh-prompt-history.global` 无损继承数据并沉淀到该会话，升级后历史记录不丢失。
- 增量旧消息周期巡检：挂载 1500ms 轻量巡检定时器，与会话切换生命周期绑定，自动补充视口向上滚动新加载的旧轮次与异步就绪节点。

### Changed

- 提炼排序中枢 `sortAndClamp()`：无论消息来自即发即入库、旧版继承还是逆向滚动加载，全量按 `time` 与 `seq` 严格单调升序排列，最早在前最新在末尾，修复旧消息前置加载导致的历史乱序与时间轴倒挂。

## [2.6.0] - 2026-10-18

### Added

- 长会话输入端本地无损记忆：提交草稿瞬间无损入库，保留原始多行换行、代码缩进与全部标点，不受宿主消息窗口裁剪影响。
- 会话级隔离持久化存储：`StorageDriver` 扩展 `scope` 命名空间，按 `dsh-prompt-history.session:<id>` 实现各会话历史完全隔离与持久化备份。
- 会话切换与刷新毫秒级还原：`PromptHistoryEngine` 增加 `sessionHistories` 内存缓存与 `switchSession` 记忆切换，切走暂存、切回秒级还原。
- 会话清理：监听 `useSession` 的 `removed` 状态，会话归档删除时调用 `cleanupSession` 释放存储空间。

### Removed

- 从设置页中移除「配置健康与自愈维护」和「高级维护与配置提取」两个 UI 区域，设置页回归复制剪贴板、历史回溯与快捷手势、历史搜索面板三大核心功能区。
- 清理双语字典中不再使用的词条与无用状态，客户端产物体积进一步精简。

## [2.5.1] - 2026-10-17

### Removed

- 移除已退役的 invariant 诊断机制：删除 `src/invariant.ts`，从 `exports` 移除 `./invariant`，从发布白名单移除 `lib/invariant.js`，清除 `@deepseek-ai/dsh-invariants` 依赖，简化打包入口。

### Changed

- `package.json` 的 `engines` 添加 `"dsh": ">=0.2.0-rc.2"`，让 0.2.1-rc.2 宿主的新发现中心和插件管理器优先判定兼容。
- 所有 `@deepseek-ai/dsh-*` peer 依赖范围拓宽为 `">=0.2.0-rc.2"`，支持 0.2.0-rc.2 与 0.2.1-rc.2 全系安装。

## [2.5.0] - 2026-10-17

### Removed

- 移除 ≤0.1.1、0.1.2-rc 及 2.0.x 旧版兼容分支，清除 `legacy.nodes`、`anchorSeq`、`data.seq`、`data.time`、`data.content` 等多代容错探测代码。

### Changed

- 会话节点解析器直接对齐 DSH 0.2.0-rc.2 `records.d.ts` 的 `UserMessageNode` 与 `SteeringMessageNode` 官方契约，直接提取 `seq`、`time` 与 `content` 纯文本，精简 AST 解析链路并提升性能。
- 移除 `InputHistory.tsx` 中的 `(props as any).useChat` 探针与 `rawNodesOf` 四阶容错探测，改经标准会话 Props `useConversation` 消费官方 `ChatSnapshot`，`order` 键序列加 `nodes.get` 强类型存取。
- `src/client/index.ts` 补齐 `export default { apply, inject }` 与具名 `export const inject` 双导出，修复隔离新实例冷启动时因隐式依赖导致的未就绪报错。

## [2.4.1] - 2026-10-10

### Fixed

- 插件图标按高保真 Lanczos 抗锯齿重采样压缩为 256×256，体积从 987 KiB 降至 77.63 KiB，满足宿主对插件元信息 256 KiB 上限的要求，修复启动扫描插件时抛出 `icon exceeds 256 KiB` 异常的问题。

## [2.4.0] - 2026-10-10

### Added

- 前导空格隐私提示词：以空格开头的提示词不入库不持久化，对齐 Bash `ignorespace` 规范。
- 工业级配置健康自愈系统：提供 `extractValidConfig` 容灾提取器与 `analyzeConfigHealth` 诊断器，配置残缺、类型错误或混入未知脏键时提取完好字段并自动补齐默认值；`generateHealingOps` 精准清除历史废弃脏键并生成标准字段，支持一键自愈。
- 设置卡重构为四大功能区：复制剪贴板、历史手势、历史搜索、健康维护，支持实时健康徽标。
- 编辑器换行模型加固：适配 Lexical 编辑器的兄弟段落 `<p>` 换行与软换行 `<br>`，修复多行文本首末行误吞。

### Changed

- 全生命周期可逆化：宿主 `inputTriggers` 服务注入 `Symbol.for('dsh.ph.origTrack')` 原方法固化加 `WeakRef` 会话追踪集合，插件卸载或热重载时恢复全局 `sessionOf` 与所有活跃会话的原 `track` 方法，修复闭包与内存常驻泄漏。
- 样式标签注入与 `ctx.slots.inject` 统一包裹进 `ctx.effect` 响应式副作用通道，插件禁用或卸载时自动从 `document.head` 移除样式标签与插槽监听器。
- 浮层深模块化：抽离 `HistoryOverlayController`，封装 180 余行命令式 DOM 浮层逻辑，消灭 5 个模块级全局指针与双向状态穿透；提炼 `splitHighlighted` 文本切片、`formatPreview` 多行截断与 `calculatePanelTop` 视口避让为无副作用纯函数。
- 输入外壳重构：`InputHistory.tsx` 解耦为 `useSelectionCopyToolbar`、`useRightClickPaste`、`usePromptHistoryHotkeys` 三个正交自定义 Hooks，主组件精简至约 90 行。
- 配置域与控制器清晰分层：维持 `prefs.ts` 纯领域模型与 `card-controller.ts` UI 插槽控制器分层，复用并重导出单一真源类型 `PrefField`。

## [2.2.2] - 2026-10-06

### Fixed

- 解除前导命令认领态下对行内斜杠技能补全的压制：`/plan` 这类带参命令按空格后被宿主认领，输入框进入 `claimed` 阶段后后续斜杠一律被当作命令参数文本，`/plan /dsh-plugin-dev` 之类的行内斜杠敲不出补全；插件包装每会话控制器的 `track`，光标位于段前有正文的行内斜杠时把守卫降级回 `plain`，判定收敛在 `claim-guard.ts` 的 `hasInlineSlash`。
- 建议菜单让位选择器增强：`OPEN_MENU` 扩为 `[role="listbox"], [data-trigger-menu]`，宿主菜单骨架屏未挂载 listbox 的加载窗口期同样让位，消除按键抢占。

## [2.2.1] - 2026-10-06

### Fixed

- 双击 Esc 关闭时让位宿主：`doubleEsc=false` 时连按 Esc 不再被插件消费，宿主自行关闭其浮层或菜单。
- 宽屏历史面板右侧完整预览：窗口 ≥1000px 时在列表右侧显示高亮条目的完整内容，最多 6 行，超出显示省略计数。

## [2.2.0] - 2026-10-06

### Removed

- 移除 Ctrl+R 手势：历史列表入口仅剩「输入框为空时双击 Esc」，Ctrl+R 交还浏览器恢复原生刷新；删除 `historyGesture` 字段与相关文案。已有用户升级需在 `cordis.patch.yml` 里删除 `historyGesture` 行，否则配置写入会被宿主以未知键拒绝。

### Added

- 双击 Esc 独立开关 `doubleEsc`，默认开：非空草稿双击清空并存入历史，空草稿双击打开历史列表；关时 Esc 完全交还宿主。
- 历史条数上限可调：新增 `maxHistoryItems`，默认 100，档位 50 / 100 / 200 / 500 / 1000，历史环与列表统一按此裁剪。

### Changed

- 历史面板对齐 Claude Code：行首相对时间，过滤支持包含与子序列模糊匹配，高亮两端夹取不环绕，宽窗口右侧显示选中条目完整内容预览，列表最新在顶。
- 历史条目从纯字符串改为 `{ text, time }`：跨会话 localStorage 环保留时间戳，旧纯字符串条目兼容显示为无相对时间。
- 相对时间格式化为 `5m / 3h / 2d` 短格式。

## [2.1.0] - 2026-10-06

### Changed

- 复刻 Claude Code 的上下键历史与双击 Esc 语义：上键从最新一条逐条回退、到底不环绕，下键恢复草稿，光标回填行首与行尾；多行输入只在光标处于首或末行时才接管方向键，行号按 Lexical 的 `<br>` 结构计算。双击 Esc 改为草稿非空时第一次提示、第二次存入历史后清空输入框。
- 去掉设置保存按钮，改动自动保存：配置卡不再使用官方 `SettingsForm` 外壳与 staged 草稿，开关、单选与「恢复默认」点击即写入宿主；失败时显示提示并回落到宿主真值；删除 `save`、`saving`、`conflict`、`draftHint` 文案键。
- README 精简为双语文档：主 README 改为英文，新增 `README.zh.md` 中文版；移除 `README.en.md`、`README.es.md`、`README.pt.md` 并同步 `package.json` 的 `files` 清单。

### Fixed

- 修正 Lexical 多行输入的首末行判定：Lexical 的换行是 `<br>` 而非 `\n`，旧实现按换行符判断会把多行草稿误判成单行，光标停在第二行按上键也直接进历史；改为按 host 开头到光标锚点的 `<br>` 数计算行号，空输入框的占位 `<br>` 不计为第二行。

## [2.0.2] - 2026-10-06

### Changed

- 设置界面迁移到官方 `SettingsForm` 体系：`plugins.bundle.config` 配置卡改用官方外壳，含不可用提示、只读横幅、保存失败提示与草稿管理，保存语义改为 staged 草稿加一次保存。新增 `SettingsCardController`：用快照 `revision` 做冲突栅栏，保存后回读逐字段比对确认落盘。

### Fixed

- 修复 2.0.1 客户端从未加载成功：tsdown 产物注册 id 仍是旧名 `dsh-prompt-history`，与改名后的包名 `@wenaixi/dsh-prompt-history` 不一致，client-modules 报 `loaded without registering` 导致整条 client bundle 无法激活；产物 id 与配置插槽 key 一并修正为包名。
- `cordis.patch.yml` 与 schema 默认值逐字段对齐，消除 config-editor 深比较判定差异。

[Unreleased]: https://github.com/Wenaixi/dsh-prompt-history/compare/v2.12.0...HEAD
[2.12.0]: https://github.com/Wenaixi/dsh-prompt-history/compare/v2.11.0...v2.12.0
[2.11.0]: https://github.com/Wenaixi/dsh-prompt-history/compare/v2.10.0...v2.11.0
[2.10.0]: https://github.com/Wenaixi/dsh-prompt-history/compare/v2.9.0...v2.10.0
[2.9.0]: https://github.com/Wenaixi/dsh-prompt-history/compare/v2.8.10...v2.9.0
[2.8.10]: https://github.com/Wenaixi/dsh-prompt-history/compare/v2.8.9...v2.8.10
[2.8.9]: https://github.com/Wenaixi/dsh-prompt-history/compare/v2.8.8...v2.8.9
[2.8.8]: https://github.com/Wenaixi/dsh-prompt-history/compare/v2.8.7...v2.8.8
[2.8.7]: https://github.com/Wenaixi/dsh-prompt-history/compare/v2.8.6...v2.8.7
[2.8.6]: https://github.com/Wenaixi/dsh-prompt-history/compare/v2.8.5...v2.8.6
[2.8.5]: https://github.com/Wenaixi/dsh-prompt-history/compare/v2.8.4...v2.8.5
[2.8.4]: https://github.com/Wenaixi/dsh-prompt-history/compare/v2.8.3...v2.8.4
[2.8.3]: https://github.com/Wenaixi/dsh-prompt-history/compare/v2.8.2...v2.8.3
[2.8.2]: https://github.com/Wenaixi/dsh-prompt-history/compare/v2.8.1...v2.8.2
[2.8.1]: https://github.com/Wenaixi/dsh-prompt-history/compare/v2.8.0...v2.8.1
[2.8.0]: https://github.com/Wenaixi/dsh-prompt-history/compare/v2.7.1...v2.8.0
[2.7.1]: https://github.com/Wenaixi/dsh-prompt-history/compare/v2.7.0...v2.7.1
[2.7.0]: https://github.com/Wenaixi/dsh-prompt-history/compare/v2.6.2...v2.7.0
[2.6.2]: https://github.com/Wenaixi/dsh-prompt-history/compare/v2.6.1...v2.6.2
[2.6.1]: https://github.com/Wenaixi/dsh-prompt-history/compare/v2.6.0...v2.6.1
[2.6.0]: https://github.com/Wenaixi/dsh-prompt-history/compare/v2.5.1...v2.6.0
[2.5.1]: https://github.com/Wenaixi/dsh-prompt-history/compare/v2.5.0...v2.5.1
[2.5.0]: https://github.com/Wenaixi/dsh-prompt-history/compare/v2.4.1...v2.5.0
[2.4.1]: https://github.com/Wenaixi/dsh-prompt-history/compare/v2.4.0...v2.4.1
[2.4.0]: https://github.com/Wenaixi/dsh-prompt-history/compare/v2.2.2...v2.4.0
[2.2.2]: https://github.com/Wenaixi/dsh-prompt-history/compare/v2.2.1...v2.2.2
[2.2.1]: https://github.com/Wenaixi/dsh-prompt-history/compare/v2.2.0...v2.2.1
[2.2.0]: https://github.com/Wenaixi/dsh-prompt-history/compare/v2.1.0...v2.2.0
[2.1.0]: https://github.com/Wenaixi/dsh-prompt-history/compare/v2.0.2...v2.1.0
[2.0.2]: https://github.com/Wenaixi/dsh-prompt-history/releases/tag/v2.0.2
