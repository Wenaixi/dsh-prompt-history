# 宿主版本兼容性（Compatibility）

## 兼容范围

- 当前仅支持 DSH 0.4 线：`package.json` 的 `engines.dsh` 声明为 `>=0.4.0-alpha.1 <=0.4.99`，宿主以 `semver.satisfies(runtimeVersion, range, { includePrerelease: true })` 判定。
- 0.3 线（含 0.3.0-rc.4 等预发布版）已不再支持；0.5.0 及以上不在本版本承诺范围内。

## 一、本插件依赖的宿主契约

| 契约 | 由谁提供 | 用途 | 风险 |
| --- | --- | --- | --- |
| `ctx.slots.inject('conversation.input.right')` | `@deepseek-ai/dsh-client-ui-renderer` | 输入框右侧的历史入口 | 槽名是字符串常量，宿主改名即消失 |
| `ctx.configForms.whileServed([ns])` | `@deepseek-ai/dsh-client-ui-settings` | 设置卡片的存活判定 | 命名空间名必须与 `cordis.patch.yml` 的 `id` 一致 |
| `inputTriggers.sessionOf` 方法替换 | `@deepseek-ai/dsh-client-ui-input-trigger` | 放宽认领态的行内斜杠拦截 | **唯一改写宿主实例方法的地方**，见第二节 |
| `InputState.draft`（= `clipboardText`） | `@deepseek-ai/dsh-client-ui-conversation` | 取草稿全文 | chip 已展开为剪贴板投影，**不要再二次拼接** |
| `[data-composer-card]` DOM 属性 | 同上 | 定位输入框容器 | 取不到时软降级（返回 null），不报错 |

### 单复数与命名对齐

- cordis 层真 inject 只有 `['slots', 'locale']`；`configForms` 与 `inputTriggers` 走
  `ctx.inject([...])` 软等待（服务缺失时优雅降级，而不是整个插件不激活）。
- `package.json` 的 `dsh.client.inject` 里列了 9 个包（数量以 `package.json` 的
  `dsh.client.inject` 为准），它声明浏览器模块图的**到达顺序与保留关系**：宿主先加载
  列出的依赖再加载本插件，裁剪模块时也沿它保留依赖（`dsh-client-modules` 的
  `arriveGraphRow` 与 `prune`）。因此某个依赖包加载失败会级联让本插件 client 半侧失败；
  而缺包时宿主直接跳过、不报错（`parseDshClient` 只校验它是字符串数组）。它不产生
  npm 依赖边、也不替代 `package.json` 的依赖声明。真正的 import 只有 `react` 与
  `dsh-client-ui-primitives`。

## 二、`sessionOf` 方法替换（本插件唯一的逆向依赖）

```ts
service.sessionOf = (scope) => {
  const controller = resolve.call(service, scope)
  // 给 controller 的 track 包一层：认领态 + 行内斜杠 → 降级为 plain
  controller.track = (draft, caret, guard, draftRev) => { ... }
  return controller
}
```

**为什么必须持有 disposer**：卸载时若不还原，宿主会留下被改写的实例方法。
当前实现用 `ctx.effect` 包裹，清理函数里同时做三件事：

1. `active = false`（让包装里的降级逻辑立刻失效）
2. 恢复补丁前的自有属性描述符：`sessionOf` 有则 `defineProperty` 原样还原、无则 `delete`；`controller.track` 同样还原补丁前的自有描述符，原本无自有则删除自有属性，让读取回落到原型上的方法
3. 遍历 `live`（`Set<WeakRef<controller>>`）逐个还原 `track` 并删掉 `ORIG_TRACK` 符号

**幂等靠全局符号**：`Symbol.for('dsh.ph.origTrack')`。同一 controller 被包第二次时
看到符号已存在就跳过，避免双重包装。

**宿主重构会怎样**：`sessionOf` 若被改成箭头函数类字段、或被 `#private` 化，
替换会静默失效——退回裸宿主行为（认领态的行内斜杠补全消失），**不报错**。
这正是本插件需要隔离实例验收的原因：Node 侧的真实 Context 测不到浏览器侧
的 `slots` 与 `inputTriggers`。

## 三、草稿的 chip 语义（踩过的坑）

宿主有两套 chip 属性，语义不同：

| 属性 | 含义 | 出处 |
| --- | --- | --- |
| `data-composer-chip` | **引用来源名**（`insert.source`，如 `reference`） | `chip-node.tsx` |
| `data-composer-command` | 斜杠命令名（`__claim.name`） | `command-chip-node.tsx` |

同时 `InputState.draft` 发布的是 `clipboardText`，官方注释明确
「chips expand to their clipboard projection」——**命令原型已经在里面了**。

所以从 DOM 读 `data-composer-chip` 再拼 `/<cmd> <draft>` 是**双重错误**：
取错了属性、且本来就多余。2.8.1 已全部删除，直接用 `live.draft`。

## 四、升级宿主后的核验清单

1. `npm test` —— 脱机单测全绿（含 `host-context.test.ts` 的真实 Context 断言）
2. 真启动 web profile，确认无 `skipping profile bundle` / `disabling plugin`
3. **手动验收三条 DOM 路径**（Node 侧测试覆盖不到）：
   - 草稿里插一个文件引用 chip → 按 Enter → 历史里那条**不应**带 `/reference` 前缀
   - 输入 `/plan /ds` → 确认行内技能补全能弹出
   - 双击 Esc 打开历史面板 → 上下键回填
4. 设置卡片各配置项改动后，刷新页面确认值还在

## 五、真实 Context 测试能测什么、测不到什么

`test/host-context.test.ts` 用 `new Context()` 起真实 cordis 根，能验证：

- `ctx.inject(['settings'])` 在服务缺失时让 fiber 停在 `PENDING`（`state === 0`）
- 服务就位后 `apply` 执行一次，`settings.configure({auto:false}, fiber)` 被调用
- 卸载时 `configure` 返回的 disposer 真的执行

**测不到**：`slots` 注册、`configForms` 订阅、`sessionOf` 替换的浏览器行为——
那些只在真实 web 实例里发生。

## 六、历史存储的安全边界

历史记录以**明文**写在 `localStorage` 的会话日志键 `dsh-prompt-history.session:<id>`
中，它是唯一真源；`maxHistoryItems` 上限 1000 条，但**单条无长度上限**。草稿里的
长文本（可能含密钥、内部文档）会原样留存。旧版 `dsh-prompt-history.global` 仅作
只读兼容归档：默认工作区/会话范围完全不读它；只有显式选择 `historyScope: 'global'`
时才读入视图，并把带来源会话的旧记录幂等补回各自会话日志，来源未知的记录不猜归属。
新版本不写、不覆盖、不删除该旧键。

上下键视图由 `historyScope` 决定：`session` 只读当前会话日志；`workspace`（默认）按
宿主 `workspaces` 快照的稳定 UUID 与成员 `sessionIds` 聚合同工作区成员日志；`global`
聚合全部会话日志。切换范围只是切换派生视图，不复制、不改写、不删除任何会话日志；
工作区未解析或宿主没有工作区服务时保守退回当前会话。**双击 Esc 与 Ctrl+R 打开的
历史搜索始终只读当前会话日志**，不受上下键作用域影响。

配额异常不再静默：`save` 捕获（典型是 `QuotaExceededError`）后先 `console.debug`
留痕并返回失败，调用方保留内存记录与旧键、不覆盖旧数据；`persistCurrent` 同时
`console.warn` 一次。排查时打开控制台即可看到。

仍然没有「清空历史」入口。使用敏感内容时请自行清理浏览器存储。

**会话键是整环覆盖写（已知限制）**：`dsh-prompt-history.session:<id>` 的写入路径
不读盘合并，是整环覆盖；同一会话在多个标签页同时写入时，后写者会覆盖先写者的记录。
工作区/全局视图在载入、切换会话或吸收消息时从会话日志重新聚合，但浏览器没有实时
跨标签同步，另一标签页的新提交要等本页下一次刷新视图才能看到。若要为会话键补并发
合并，必须先定义清空、折叠与并发窗口语义。

## 七、客户端产物体积声明

`lib/client.js` 的 gzip 体积（`zlib.gzipSync(data, { level: 9 })`）**权威区间：约 45-50 KB**。
README 对外宣称约 46 KB（±5% 容差内），CLAUDE.md 只作镜像记录。

区间会随每次构建漂移：声明必须覆盖实测值，`test/docs-consistency.test.ts` 的 D6
直接量产物并对照本节。本文件是被 git 跟踪的，所以这条检查在 CI 里同样生效；
写进本地记忆库 CLAUDE.md 的区间则永远进不了 CI。

## 八、2.11.0 / 2.12.0 移除功能与旧配置兼容

- 2.11.0 删除设置卡的「常用配置一键套用」预设（极简 / 标准 / 增强）与「选中文本后」
  的弹出工具栏、选中即复制和引用插入（`copyMode` 的 `toolbar` / `auto`）；2.12.0 进一步
  删除右键直接粘贴与整个「剪贴板」分组。设置卡只保留历史回溯、历史搜索相关设置与
  「高级设置」折叠区。选中文字与右键点击不再触发插件动作，浏览器原生右键菜单与
  Ctrl+C / Ctrl+V 照常可用。
- `copyMode` 与 `rightClickPaste` 已从 Host Schema、`cordis.patch.yml`、客户端
  `PluginPrefs` 与设置卡移除；旧 profile 的 `cordis.patch.yml` 或旧 localStorage 中若仍带
  `copyMode` / `copyOnSelect` / `rightClickPaste`，加载与写入时会被忽略，不会报
  `settings/rejected`，也不影响其它字段。一次性旧配置迁移只写当前 8 个字段；这里是
  兼容忽略而非主动迁移删除旧键。
- 历史回溯、三态 `historyScope`、Ctrl+R 与双击 Esc 保持不变。
