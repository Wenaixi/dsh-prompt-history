# dsh-prompt-history

[English](./README.md) | [中文](./README.zh.md)

[![npm](https://img.shields.io/npm/v/@wenaixi%2Fdsh-prompt-history?label=npm&color=CB3837)](https://www.npmjs.com/package/@wenaixi/dsh-prompt-history)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](./LICENSE)
[![DSH](https://img.shields.io/badge/DSH-0.4.x-7c3aed)](https://github.com/deepseek-ai/deepseek-harness)
[![Node](https://img.shields.io/badge/node-%5E24.22.3%20%7C%7C%20%3E%3D26.13.1-5FA04E)](https://nodejs.org)
[![pnpm](https://img.shields.io/badge/pnpm-%3E%3D11-F69220)](https://pnpm.io)

<p align="center">
  <img src="./assets/icon.png" alt="@wenaixi/dsh-prompt-history" width="128" height="128"><br/>
  <em>DSH Web 输入框的终端级交互：Claude Code 式提示词历史、选中文本复制引用与右键粘贴。</em>
</p>

DeepSeek Harness (DSH) Web GUI 输入框交互增强插件。完整复刻 Claude Code 的方向键历史遍历与双击 Esc 交互逻辑，提供选中文本工具栏引用/自动复制、鼠标右键直接粘贴与认领态行内斜杠智能补全。纯前端交互增强，零第三方依赖，不发起任何模型请求。

> **包名**：npm 包名是 `@wenaixi/dsh-prompt-history`；无 scope 的 `dsh-prompt-history` 是上游旧版（1.13.4），不要安装。

## 安装

需要 DSH 运行时（`npm i -g @deepseek-ai/dsh`）。本版本仅支持 DSH 0.4 线（`engines.dsh: >=0.4.0-alpha.1 <=0.4.99`，从 0.4.0-alpha.1 到 0.4.99 的 alpha、rc 与正式版均受支持），0.3 线不再支持。Node 与 pnpm 的版本要求见上方徽章。下面以 `web` profile 为例，换成你自己的 profile 名字即可。

```bash
# A — npm 官方源安装（推荐，自动获取最新版）
dsh plugin --profile <profile> add @wenaixi/dsh-prompt-history

# B — GitHub 直装（绕过镜像延迟）
dsh plugin --profile <profile> add github:Wenaixi/dsh-prompt-history

# 验证配置加载
dsh --profile <profile> --dump-config | grep -A2 "dsh-prompt-history"

# 进入会话，刷新页面即可直接使用
dsh --profile <profile>
```

要锁版本就在包名后加 `@<version>` 或 `#v<version>`（具体版本以 `npm view @wenaixi/dsh-prompt-history version` 当前发布为准）。

本地开发或离线包安装：

```bash
git clone https://github.com/Wenaixi/dsh-prompt-history && cd dsh-prompt-history
pnpm install && pnpm build && node --experimental-strip-types --test test/*.test.ts
dsh plugin --profile <profile> add ./                           # 本地目录安装
pnpm pack && dsh plugin --profile <profile> add ./wenaixi-dsh-prompt-history-*.tgz

# 更新 / 卸载
dsh plugin --profile <profile> add @wenaixi/dsh-prompt-history
dsh plugin --profile <profile> remove @wenaixi/dsh-prompt-history
```

## 是什么

一套专为 DSH 网页输入框打造的键盘优先交互增强套件。

在大模型日常编码与会话交互中，频繁手工重输前序提示词、在多行命令中上下查找、反复用鼠标选中复制粘贴，严重打断思考心流。`@wenaixi/dsh-prompt-history` 把成熟终端环境与 Claude Code 的高频操作习惯无缝移植到 DSH 浏览器半区。

纯前端行为边界：
- 零会话事件污染：不向会话产生多余系统事件，不改动 agent 执行循环；
- 零模型请求：纯 UI 交互逻辑，不消耗任何模型 Token；
- 零外部网络端点：不自建任何 HTTP 服务，所有配置严格走宿主 ConfigForm 契约；
- 安全边界：召回或引用的内容仅作为纯文本填入输入框草稿，只有用户主动敲击 Enter 才会发送给模型。

## 核心交互特性

### 1. Claude Code 式方向键与 Emacs 快捷键历史召回
- **首行往回翻（↑ 或 Ctrl+P）**：光标处于输入框首个视觉行时，按 ↑ 或 `Ctrl+P` 从最新一条提问开始逐条往前召回，回填时光标停在行首；翻到最旧一条记录时停止，不发生环绕跳变。
- **末行往前翻（↓ 或 Ctrl+N）**：处于历史浏览状态且光标位于最后一个视觉行时，按 ↓ 或 `Ctrl+N` 往更新方向翻动，回填时光标停在行尾；翻到底部时精准恢复开始浏览前正在输入的草稿（原本为空则恢复为空）。
- **编辑即退出**：浏览历史途中一旦动手键入新字符，立即退出浏览模式，保留当前编辑行。
- **视觉折行与多行智能穿透**：采用屏幕几何行高测距（`getBoundingClientRect`），无论是单行长文本因为输入框宽度限制产生的自动折行（Visual Row Wrapping），还是回车生成的真正多行，按键均优先在各个视觉行之间移动光标，只有当光标处于首行或末行边缘时才接管历史回溯，彻底根治非首行按上键误跳历史的问题。
- **连续重复提交折叠（Consecutive Deduplication）**：严格遵循 Claude Code 规范，连续多次提交完全相同的提示词自动折叠为一条，历史回溯时不出现连续重影。
- **输入法（IME）合成态保护**：宿主 `[data-composer-composing]` 标记与原生 `isComposing` 双重压制，输入法候选选词期间绝对不抢占按键。
- **上下键历史三态范围**：默认与同一工作区的成员会话共享 ↑↓ 历史，可切换为仅当前会话或所有会话；双击 Esc 与 Ctrl+R 搜索始终只限当前会话。

### 2. 反向交互历史搜索（Ctrl+R 与 双击 Esc）
- **Ctrl+R 快捷键**：对齐 Claude Code 官方终端交互，按下 `Ctrl+R` 直接唤起反向搜索面板；在搜索面板展开状态下连续按下 `Ctrl+R` 循环切换更早的历史匹配项。
- **永远只搜当前会话**：无论上下键历史处于哪一种范围，Ctrl+R 与双击 Esc 打开的历史列表始终只包含当前会话自己提交过的提示词。
- **双击 Esc 唤起**：输入框为空时，800 毫秒内连按两次 Esc 同样可打开完整历史浮层（需已有历史记录）。
- **实时过滤与高亮**：输入框保持获得焦点，继续打字即可按子串包含与字符子序列模糊匹配（`fuzzyMatch`，例如搜 `dpl` 可匹配 `deploy now`），并在列表中高亮命中字符。
- **键盘直控**：↑ 与 ↓ 移动高亮（两端夹取不环绕，不改动当前输入框），Home 与 End 直达首尾，Enter 或 Tab 回填选中条目，Esc 关闭浮层并还原打开前的输入状态。
- **相对时间与宽屏预览**：行首显示本地化的相对时间标签（「5分钟前」，英文界面为 `5 min ago`，随界面语言）；窗口宽度不小于 1000px 时，右侧区域实时展开当前高亮项的完整内容预览。底部实时显示「匹配条数 / 总条数」。

### 3. 双击 Esc 智能清空草稿
- 草稿非空时，第一次按 Esc 弹出提示微标「再按一次 Esc 清空输入」并正常透传按键；
- 800 毫秒内第二次按 Esc，将当前草稿存入历史后清空输入框（清空内容后续随时可用 ↑ 重新召回）；
- 双击 Esc 支持在设置中独立开关，关闭后 Esc 完全交还宿主；它同时受历史总开关（`historyEnabled`）约束，总开关关闭时双击 Esc 一并失效。

### 4. 全形态用户输入与长会话无损回溯
- **全形态输入深度支持**：不仅支持常规提问，更全面覆盖斜杠命令（如 `/plan`、`/help` 等，100% 还原 `/cmd args` 原始命令原型）、交互问答确认与动态命令输入。
- **聊天快照读取面**：通过宿主聊天视口的 `order` + `nodes.get(key)` 提取消息；`order` 尚未投影或为空时返回空列表（DSH 0.4 已移除旧宿主的备用全量节点回退）。长会话历史回溯的无损性由输入端本地历史环保证，不依赖宿主快照。
- **会话无缝切换与权威 seq 去重**：切换会话时毫秒级即时响应式吸收，本地即发即入库草稿与服务端真实回声精准融合，新会话绝对纯净不串味。

### 5. 选中文本复制与引用
非空文本选区按所选模式处理：
- **工具栏模式（Toolbar，默认）**：只有落在输入框卡片内的选区才会在上方浮现「复制」「引用」按钮。点击复制才写入系统剪贴板（避免 Windows 剪贴板历史被频繁污染）；点击引用把选中文本完整包裹为 Markdown `>` 块引用格式填入输入框。页面其余位置（会话消息正文、代码块等）的选区不弹工具栏，也不复制。
- **自动复制模式（Auto）**：终端风格，页面内任意选区稳定后即刻静默写入系统剪贴板。
- **关闭模式（Off）**：交还浏览器默认选区行为。

### 6. 鼠标右键直接粘贴
在输入框内单击鼠标右键直接粘贴系统剪贴板内容，不弹出右键菜单，复刻 Linux 终端体验：纯文本与草稿内已有的引用 chip 走与 Ctrl+V 相同的 insertText 管线；图片附件仅在原生粘贴命令（execCommand('paste')）可用时保留，受限而回退到异步 Clipboard API 时只插入文本。

### 7. 认领态行内斜杠补全
宿主在认领带参前导命令（如 `/plan `）后会进入 `claimed` 保护阶段，其底层 `detectTrigger` 会无差别跳过后续所有斜杠，导致在裸宿主上键入 `/plan /dsh-plugin-dev` 时完全无法唤出技能补全。本插件注入 `inputTriggers` 服务：在光标位于行内斜杠时将守卫动态放宽至 `plain`，使命令参数中的技能补全按预期弹出，同时严格抑制 URL 与 `//` 伪触发。

### 8. 三态上下键历史：仅当前会话 / 同一工作区（默认）/ 所有会话
历史以明文持久化在浏览器 localStorage 中：每个会话只有一份日志键 `dsh-prompt-history.session:<id>`，它是唯一真源，受条数上限约束。上下键回溯（↑↓、Ctrl+P/N）的范围由设置项 `historyScope` 决定，三态只改变“看哪一批会话日志”，切换范围不会复制、改写或删除任何会话日志：

- `session`（仅当前会话）：只读当前会话自己的日志；
- `workspace`（同一工作区，**默认**）：宿主工作区快照按稳定 UUID 给出成员 `sessionIds`，同工作区视图聚合全部成员会话日志；工作区尚未解析或旧宿主不提供工作区服务时保守退回当前会话日志，绝不按目录路径猜测或串入别的工作区；
- `global`（所有会话）：聚合全部会话日志，并在显式选择该范围时兼容读入旧版 `dsh-prompt-history.global` 归档（带来源会话的旧记录会幂等补回各自会话日志，来源未知的记录只留在全局视图）。

**双击 Esc 与 Ctrl+R 打开的历史搜索始终只显示当前会话的日志**，不受上面三态影响；当前会话没有自己的历史时，双击 Esc 不会打开空列表。常用预设（含「增强」档）不会改变 `historyScope`。不做实时跨标签同步：会话键是整环覆盖写，该路径不读盘合并，同一会话的两个标签页并发写入时后写者会覆盖前者（已知限制）；工作区/全局视图在载入、切换会话或吸收消息时从会话日志重新聚合。旧版全局键 `dsh-prompt-history.global` 保持只读归档，新版本不覆盖、不删除。开启「忽略前导空格」时，回声抑制护栏保存在独立键中，只含非加密指纹（FNV-1a）与事件身份，绝不保存被忽略的正文。指纹不是加密摘要：短提示词可被离线字典枚举还原，护栏只保证不存原文、不跨设备传输。

## 快捷键速查

| 按键 / 手势 | 适用场景 | 行为说明 |
|---|---|---|
| `↑` / `Ctrl+P` | 输入框首视觉行 | 逐条向后翻历史（多行时光标先在行内移动），光标签行首，最旧不环绕 |
| `↓` / `Ctrl+N` | 输入框末视觉行（浏览中） | 逐条向前翻历史，光标签行尾，翻到底还原最初草稿 |
| `Ctrl+R` | 输入框任意状态 | 唤起反向历史搜索面板，搜索态下再按循环切换下一条匹配 |
| `Esc × 2` | 草稿为空（800ms 内） | 打开历史列表选择器浮层 |
| `Esc × 2` | 草稿非空（800ms 内） | 首次提示清空，二次将草稿存入历史并清空输入框 |
| `↑` / `↓` | 历史列表浮层内 | 移动高亮选中项（两端夹取不环绕） |
| `Home` / `End` | 历史列表浮层内 | 直达历史列表最顶端 / 最底端 |
| `Enter` / `Tab` | 历史列表浮层内 | 将当前高亮历史条目回填至输入框并关闭浮层 |
| `Esc` | 历史列表浮层内 | 关闭浮层并还原打开前的输入框内容 |
| 鼠标右键 | 输入框内 | 直接粘贴剪贴板内容（免弹菜单） |
| 文本选中 | 输入框卡片内 | 弹出复制/引用工具栏（Toolbar 模式）或直接复制（Auto 模式） |
| 文本选中 | 页面其余位置 | 仅 Auto 模式直接复制；Toolbar 模式不弹工具栏 |

## 配置面板

在 DSH Web 界面点击 **插件管理 -> @wenaixi/dsh-prompt-history -> 卡片详情** 即可查看内嵌配置面板。

面板采用自绘外壳设计，遵循「操作即写、即刻生效」原则，无需保存按钮，任何开关切换或单选调整均直接通过宿主接口原子持久化到对应 profile 的 `cordis.patch.yml` 中：

预设档位（极简 / 标准 / 增强）只套用日常体验类开关，不会改动 `historyScope`；上下键历史范围始终由这一个三选一开关决定。兼容字段 `globalHistory` 仅用于旧配置迁移与旧客户端识别，等价于 `historyScope === 'global'`，界面不再展示。

| 配置项 | 键名 | 默认值 | 作用说明 |
|---|---|---|---|
| 选中文本后 | `copyMode` | `toolbar` | `toolbar`（浮出工具栏）/ `auto`（选中即复制）/ `off`（不干预） |
| 上下键历史 | `historyEnabled` | `true` | 历史总开关：关闭后 ↑/↓、Ctrl+P/N、Ctrl+R、双击 Esc 全部交还宿主，并停止记录新提示词 |
| 双击 Esc | `doubleEsc` | `true` | 关闭后 Esc 完全交还宿主（不清空也不开历史列表） |
| 历史条数上限 | `maxHistoryItems` | `100` | 历史环与列表容纳条数上限（可选 50 / 100 / 200 / 500 / 1000） |
| 显示相对时间 | `relativeTime` | `true` | 历史列表中每行显示本地化的相对时间戳（如「5分钟前」，随界面语言） |
| 模糊匹配 | `fuzzyMatch` | `true` | 历史列表过滤时允许字符子序列模糊匹配 |
| 上下键历史范围 | `historyScope` | `workspace` | `session` 仅当前会话 / `workspace` 同一工作区成员会话（默认）/ `global` 所有会话；双击 Esc 与 Ctrl+R 搜索始终只显示当前会话 |
| 右键直接粘贴 | `rightClickPaste` | `true` | 输入框内右键直接粘贴剪贴板内容，关闭则显示原生菜单 |
| 忽略前导空格 | `ignoreLeadingSpace` | `false` | 以空格开头的提示词不记录入历史（对齐 Bash ignorespace，敏感指令阅后即焚；回声抑制护栏只保存非加密指纹（FNV-1a）与事件身份，不保存被忽略正文；短提示词可被离线字典枚举还原，护栏只保证不存原文、不跨设备传输） |

配置数据流通路：
```
配置卡 UI -> SettingsCardController -> ConfigForm.mutate
          -> 宿主 SettingsController -> dsh-settings
          -> config-editor -> profile/cordis.patch.yml
```

## 目录结构

```
src/
  index.ts                 # 插件 Host 半侧入口，声明 volatile 配置 schema
  client/
    index.ts               # 客户端注入入口，注册 conversation.input.right 与配置槽位，安装 inputTriggers 补丁
    card-controller.ts     # SettingsCardController：操作即写控制器
    claim-guard.ts         # 纯函数 hasInlineSlash：认领态行内斜杠判定
    draft-submission.ts    # 提交草稿的会话归属判定：防止上一会话残留草稿写进另一会话历史
    editor.ts              # 输入框 DOM 访问、光标计算与 Lexical 行数解析
    feedback.ts            # 复制成功与清空提示 Toast 浮层
    history-engine.ts      # 无头状态机：历史环、seq 去重、上下浏览、双击 Esc 与搜索态
    history-model.ts       # 纯模型：历史环管理、过滤、高亮夹取与时间格式化
    history-overlay.ts     # 历史浮层控制器：DOM 骨架、高亮切片与视口避让定位
    i18n.ts                # 非 React 代码的模块级翻译器（T 读取当前语言）
    input-triggers.ts      # sessionOf 可逆补丁：认领态行内斜杠降级为 plain
    InputHistory.tsx       # 交互主体：方向键召回、双击 Esc 列表、复制引用与右键粘贴
    workspace-context.ts   # 宿主工作区快照订阅：解析 workspaceId 与成员 sessionIds，缺失时保守退回会话
    locales.ts             # 中英文双语本地化字典
    nodes.ts               # 会话快照消息节点解析提取
    paste.ts               # 右键粘贴的增量插入与真实结果反馈（空剪贴板 / 宿主拒绝）
    prefs.ts               # 配置领域模型：快照 Store、归一化、健康诊断与损坏自愈
    SettingsCard.tsx       # 配置卡组件：自绘外壳、官方 Switch 与单选面板
locale/                    # 插件元数据多语言文件（zh.json / en.json）
test/                      # 纯函数单元测试集
cordis.patch.yml           # 默认配置补丁声明
package.json               # 模块清单与平台规范声明
```

## 开发与门禁

项目秉持高强度工程纪律，提供完备的类型、单元测试与构建门禁：

```bash
# 1. 类型检查
node node_modules/typescript/bin/tsc --noEmit

# 2. 含 test/ 的类型检查（tsconfig.test.json 覆盖 src 与 test）
pnpm typecheck:test

# 3. 双步构建：tsc 类型输出 + tsdown 模块打包
#    先构建再测试：client-manifest 会校验 lib/ 产物比 src/ 新。
pnpm build

# 4. 纯函数单元测试（必须在构建之后跑）
node --experimental-strip-types --test test/*.test.ts

# 5. 发布包清单门禁（共享脚本双向校验缺项、禁止项与白名单外文件）
npm pack --dry-run --json --ignore-scripts > pack.json
node scripts/verify-pack-manifest.mjs pack.json   # 用后删除 pack.json（已被 .gitignore 忽略）

# 6. README 徽章必须与 engines.dsh 同源
node scripts/update-badges.mjs --check

# 7. 主题令牌门禁对照仓库内 rc.4 固定快照（CI 无条件执行；
#    开发机在线宿主对照可用 DSH_UI_THEME_DIR=... pnpm verify:tokens 可选执行）
pnpm verify:tokens test/fixtures/ui-theme-rc4
```

客户端产物输出为 DSH 规范的 `__ModuleLoader__` CJS factory 闭包，依赖全部走宿主 peer 注入，生产构建产物压缩后约 55 KB（gzip）。

## 常见问题

**升级插件后修改配置提示拒绝（settings/rejected）？**
保存被拒通常来自值不合法（例如历史条数超出 10-1000 的区间）。点击配置卡上的「立即自愈修复」，会用当前有效值重写 10 个字段并重新提交宿主。

**为什么配置卡片没有提供保存按钮？**
本插件践行现代桌面端与终端工具的设计准则：设置改动即生效。每次拨动开关或切换单选块，都会立即触发 `ConfigForm.mutate` 写回宿主配置层，连点操作由宿主写入队列与版本号栅栏机制安全保障。

**当命令建议菜单弹出时，快捷键会被截获吗？**
不会。插件设置了建议菜单避让机制（检测 `[role="listbox"]` 与 `[data-trigger-menu]`），宿主建议菜单展开时插件让出全部按键处理（不只是方向键，Ctrl+R、Esc 与 Home/End 同样跳过）；在插件自身历史列表展开时则保持稳定接管，互不抢占。

## 更新日志

详细版本沿革与逐版修复记录见 [CHANGELOG.md](./CHANGELOG.md)。

## 贡献

欢迎提交 Issue 与 Pull Request。代码修改请先参阅 [CONTRIBUTING.md](./CONTRIBUTING.md)。

## 协议与致谢

- 遵循 [MIT 开源协议](./LICENSE)。
- 键位交互语义启发自 [Anthropic Claude Code](https://docs.anthropic.com/en/docs/agents-and-tools/claude-code)。
- 底座运行架构基于 [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness)。
- 规范设计参考自 [dsh-plugin-dev](https://github.com/Wenaixi/dsh-plugin-dev) 架构规范指南。
