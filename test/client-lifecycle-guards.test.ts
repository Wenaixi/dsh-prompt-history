/**
 * 客户端生命周期守卫（源码级回归门禁）。
 *
 * 为什么是源码级而不是行为级：客户端入口与组件都是 .tsx，Node 的类型剥离
 * 不支持 JSX（实测 `ERR_UNKNOWN_FILE_EXTENSION`），纯 Node 测试无法导入它们，
 * 本仓库也没有 DOM 夹具。这三处缺陷又都属于「不崩溃、只静默泄漏或串写」的
 * 形态，所以用文本断言守住修复点本身：断言在修复前的源码上必须失败。
 *
 * 真正的行为验证仍需隔离 web 实例手工复现（见 CHANGELOG 或交付说明）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const rootDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

/**
 * 剥掉 JS/TS 源码中的行注释与块注释，换行结构保留，字符串与模板字面量原样保留。
 *
 * 源码级门禁断言的是「真实代码」：不剥注释时，`// alive = false` 这种被注释掉
 * 的代码同样能让 assert.match 通过。删掉清理逻辑、只留解释注释，门禁仍然全绿，
 * 正是这类守卫最该防的静默失效。字符串原样保留，避免把 URL 或模板里的 // 误删。
 */
function stripComments(source: string): string {
  let out = ''
  let mode: 'code' | 'line' | 'block' | 'single' | 'double' | 'template' = 'code'
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i]!
    const next = source[i + 1]
    if (mode === 'code') {
      if (char === '/' && next === '/') {
        mode = 'line'
        i += 1
        continue
      }
      if (char === '/' && next === '*') {
        mode = 'block'
        out += ' '
        i += 1
        continue
      }
      if (char === "'") mode = 'single'
      else if (char === '"') mode = 'double'
      else if (char === '`') mode = 'template'
      out += char
      continue
    }
    if (mode === 'line') {
      if (char === '\n') {
        mode = 'code'
        out += char
      }
      continue
    }
    if (mode === 'block') {
      if (char === '*' && next === '/') {
        mode = 'code'
        i += 1
        continue
      }
      if (char === '\n') out += char
      continue
    }
    // 字符串/模板字面量内部：原样保留，处理转义，遇到配对的引号回到代码态。
    out += char
    if (char === '\\') {
      if (next !== undefined) {
        out += next
        i += 1
      }
      continue
    }
    if ((mode === 'single' && char === "'")
      || (mode === 'double' && char === '"')
      || (mode === 'template' && char === '`')) {
      mode = 'code'
    }
  }
  return out
}

/**
 * 源码读取：统一剥注释，门禁只对真实代码生效。
 * 同时把 CRLF 归一为 LF，断言里写多行片段时不被换行符干扰。
 */
const readLf = (rel: string): string =>
  stripComments(fs.readFileSync(path.join(rootDir, rel), 'utf-8').replace(/\r\n/g, '\n'))
const read = readLf

/**
 * 截出 marker 之后紧跟的 `{ ... }` 块（按花括号配对）。
 * 用于证明某段调用确实位于指定分支内部，而不仅仅是出现在它后面。
 */
function braceBlockAfter(source: string, marker: string): string {
  const at = source.indexOf(marker)
  assert.ok(at >= 0, `必须能找到 ${marker}`)
  const open = source.indexOf('{', at)
  assert.ok(open >= 0, `${marker} 之后必须有块`)
  let depth = 0
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1
    else if (source[i] === '}') {
      depth -= 1
      if (depth === 0) return source.slice(open, i + 1)
    }
  }
  assert.fail(`${marker} 的块没有闭合`)
}

/**
 * 截出某个顶层函数从声明到下一个顶层函数之前的完整源码。
 * 按函数切片后再找监听器，避免同一个监听器名字在别的 hook 里也出现。
 */
function functionRegion(source: string, name: string): string {
  const start = source.search(new RegExp(`^(?:export )?function ${name}\\b`, 'm'))
  assert.ok(start >= 0, `必须能找到 function ${name}`)
  const next = source.slice(start + 1).search(/^(?:export )?function /m)
  return next < 0 ? source.slice(start) : source.slice(start, start + 1 + next)
}

/**
 * 某个带标签的 effect 调用挂在谁身上：'ctx'（外层插件 fiber）还是 'raw'（注入作用域）。
 *
 * 取标签前最近的一个 `.effect(`，再取它前面的完整标识符，与 'ctx' 精确比较。
 * 注入作用域的变量名不硬编码：从最近的 ctx.inject(...) 回调参数名解析，
 * 于是把 raw 改名成 sctx 后角色判定仍然成立（旧实现按 3 字符后缀会把 sctx 误判成 ctx）。
 */
function effectOwnerOf(source: string, label: string): 'ctx' | 'raw' | 'missing' {
  const at = source.indexOf(label)
  if (at < 0) return 'missing'
  const call = source.lastIndexOf('.effect(', at)
  if (call < 0) return 'missing'
  const owner = /([A-Za-z_$][\w$]*)$/.exec(source.slice(0, call))?.[1]
  if (owner === undefined) return 'missing'
  if (owner === 'ctx') return 'ctx'
  const injectAt = source.lastIndexOf('ctx.inject(', call)
  const injected = injectAt < 0
    ? undefined
    : /ctx\.inject\([\s\S]*?,\s*\(?([A-Za-z_$][\w$]*)\)?\s*=>/.exec(source.slice(injectAt, call))?.[1]
  return owner === injected ? 'raw' : 'missing'
}

test('effectOwnerOf：注入作用域改名后仍按角色判定，不再按 3 字符后缀误判', () => {
  // 旧实现取 `.effect(` 前 3 个字符：sctx.effect( 的 'ctx' 后缀会被当成外层 ctx。
  // 新实现解析 ctx.inject 回调参数名，改名不改变角色。
  const synthetic = [
    "ctx.inject(['svc'], (sctx) => {",
    "  sctx.effect(() => {}, 'inner')",
    '})',
    "ctx.effect(() => {}, 'outer')",
  ].join('\n')
  assert.equal(effectOwnerOf(synthetic, 'inner'), 'raw')
  assert.equal(effectOwnerOf(synthetic, 'outer'), 'ctx')
})

test('客户端入口：ctx.inject 回调内的 effect 必须挂在注入作用域 raw 上', () => {
  const source = read('src/client/index.ts')
  // 这两处的回调由 ctx.inject 激活，服务每次重载都会重跑；挂在外层 ctx 上会
  // 让 whileServed 订阅与 inputTriggers 补丁层层叠加，旧实例永不回收。
  assert.equal(effectOwnerOf(source, 'dsh-prompt-history: plugin config card'), 'raw',
    '配置卡 effect 必须挂注入作用域')
  assert.equal(effectOwnerOf(source, 'dsh-prompt-history: input triggers patch'), 'raw',
    '触发器补丁 effect 必须挂注入作用域')
  // 反向守卫：模块级 effect（不属于任何注入回调）继续挂外层 ctx，别改错方向。
  for (const label of [
    'dsh-prompt-history: settings styles',
    'dsh-prompt-history: dictionaries',
    'dsh-prompt-history: composer input slot',
  ]) {
    assert.equal(effectOwnerOf(source, label), 'ctx', `${label} 属于模块级 effect，应挂外层 ctx`)
  }
})

test('客户端入口：inputTriggers 补丁的行内斜杠判定来自 claim-guard 的 hasInlineSlash', () => {
  const entry = readLf('src/client/index.ts')
  // 生产接线只有 src/client/index.ts 这一处。input-triggers 的单测各自传入
  // 测试自造的 inlineSlash，接线退化（例如改成 () => true）时两套单测都仍绿，
  // 所以用一条正则同时钉住 import 与第三个实参。
  assert.match(entry,
    /import \{ hasInlineSlash \} from '\.\/claim-guard\.ts'[\s\S]*installInputTriggerPatch\(service, resolve, hasInlineSlash\)/,
    'index.ts 必须从 claim-guard 导入 hasInlineSlash，并作为第三个实参交给 installInputTriggerPatch')
})

test('InputHistory：右键粘贴的异步回调带卸载代次守卫，粘贴走宿主增量插入', () => {
  const source = readLf('src/client/InputHistory.tsx')
  // 剪贴板 Promise 回调首行判存活与实时上下文，避免写到别的会话草稿。
  assert.match(source, /\(text\) => \{\s*if \(!alive \|\| liveRef\.current === null\) return/,
    '剪贴板回调必须先判 alive 与 liveRef')
  // 粘贴改用宿主的 captureInsertion + insertText：整段 setDraft 会抹掉内联引用芯片。
  // 判定逻辑已下沉到 paste.ts（.tsx 无法在纯 Node 测试里导入），回调只负责委托。
  const paste = readLf('src/client/paste.ts')
  assert.match(source, /pasteTextInto\(text, live\.inputActions\)/, '粘贴回调必须委托给 paste.ts')
  assert.match(paste, /const span = actions\.captureInsertion\(\)/, '粘贴必须先捕获带版本的选区')
  assert.match(paste, /actions\.insertText\(text, span\)/, '粘贴必须走宿主增量插入')
  assert.match(source, /alive = false/, 'cleanup 必须把 alive 置 false')
  // 组件顶层：卸载后置 false，并取消 set-draft 后的定位 rAF。
  assert.match(source, /const aliveRef = useRef\(true\)/, '组件顶层必须有 aliveRef')
  assert.match(source, /aliveRef\.current = false/, '卸载时必须把 aliveRef 置 false')
  // 守卫必须紧贴 rAF 回调开头：只断言字符串在文件任意位置出现，会把
  // 「守卫被移到 rAF 之外」的回归放过去。
  assert.match(source,
    /caretRafRef\.current = requestAnimationFrame\(\(\) => \{\n\s*if \(!aliveRef\.current\) return/,
    '迟到的 rAF 回调必须在回调首行早退')
  assert.match(source, /cancelAnimationFrame\(caretRafRef\.current\)/, '卸载必须取消定位 rAF')
})

test('InputHistory：document 级监听只处理本实例卡片的事件，浮层绑定实例 anchor', () => {
  const source = readLf('src/client/InputHistory.tsx')
  // 键盘与右键两条 document 级监听都必须先解析「事件发生在哪张卡片」，
  // 再和本实例自己的卡片比对；多会话并存时否则会跨会话记录/改写草稿。
  // 按真实监听器边界切分后逐段断言：两处守卫都挪进同一个监听器时，
  // 全文计数仍是 2，但右键那段会立刻变红。
  const keydown = braceBlockAfter(
    functionRegion(source, 'usePromptHistoryHotkeys'),
    'const onKeyDown = (e: KeyboardEvent): void => {',
  )
  assert.match(keydown, /const card = composerCardOf\(target\)/, '键盘监听必须解析事件所属卡片')
  assert.match(keydown, /card !== getOwnCard\(\)/, '键盘监听必须与自己的卡片比对')
  assert.match(keydown, /const host = editorHost\(card\)/, '视觉行首末行判定必须使用事件所属卡片')

  const contextMenu = braceBlockAfter(
    functionRegion(source, 'useRightClickPaste'),
    'const onContextMenu = (e: MouseEvent): void => {',
  )
  assert.match(contextMenu, /const card = composerCardOf\(target\)/, '右键监听必须解析事件所属卡片')
  assert.match(contextMenu, /card !== getOwnCard\(\)/, '右键监听必须与自己的卡片比对')
  assert.match(contextMenu, /const host = editorHost\(card\)/, '右键粘贴落点必须使用事件所属卡片')

  // 两条监听器必须是各自的独立闭包，不得共用一个。
  assert.notEqual(keydown, contextMenu, '键盘与右键必须是两个独立监听器')
  // 历史回填后的光标定位与浮层仍绑定本实例卡片。
  assert.match(source, /const host = editorHost\(getOwnCard\(\)\)/,
    '历史回填后的光标定位必须使用本实例卡片')
  assert.match(source, /overlay\.setAnchor\(getOwnCard\(\)\)/,
    '浮层必须绑定本实例卡片')
})

test('InputHistory：Chat 快照类型只在本地声明，不合并进宿主公开接口', () => {
  const source = read('src/client/InputHistory.tsx')
  assert.doesNotMatch(source, /declare module ['"]@deepseek-ai/,
    '不得用 module augmentation 改写宿主接口（会与真实 ChatSnapshot 冲突并随类型产物发布）')
  assert.match(source, /interface ChatSnapshotLike/,
    '必须保留本地最小读取面')
  assert.match(source, /as unknown as ChatViewsLike/,
    '读取点必须做局部断言')
})

test('HistoryOverlay：定位与外部点击以实例 anchor 为界，不读全局第一个卡片', () => {
  const source = read('src/client/history-overlay.ts')
  assert.doesNotMatch(source, /document\.querySelector\('\[data-composer-card\]'\)/,
    '不得再查询全局第一个 composer 卡片')
  assert.match(source, /public setAnchor\(/, '必须提供实例 anchor 注入面')
  assert.match(source, /this\.anchor\?\.getBoundingClientRect\(\)/, '定位必须用实例 anchor')
  assert.match(source, /this\.anchor\.contains\(e\.target\)/, '外部点击判定必须用实例 anchor')
})

test('SettingsCard：自愈提示定时器被保存、连续成功只留最后一个、卸载清理', () => {
  const source = read('src/client/SettingsCard.tsx')
  assert.match(source, /const healTimer = useRef<ReturnType<typeof setTimeout> \| null>\(null\)/,
    '定时器句柄必须存进 ref')
  assert.match(source, /clearTimeout\(healTimer\.current\)/, '开始新一轮或卸载时必须清旧定时器')
  assert.match(source, /healTimer\.current = setTimeout\(/, '成功后必须保存新定时器')
  assert.match(source, /healTimer\.current = null\s*\n\s*setHealNotice\(null\)/,
    '定时器回调必须先置空再清提示，避免清掉更新的提示')
})

test('InputHistory：右键粘贴走增量插入，不用整段 setDraft 抹掉内联引用芯片', () => {
  const source = read('src/client/InputHistory.tsx')
  const paste = read('src/client/paste.ts')
  // 实时上下文的类型面必须声明宿主两个增量动作（引用功能已删除）。
  assert.match(source, /captureInsertion: \(\) =>/, '必须声明 captureInsertion')
  assert.match(source, /insertText: \(/, '必须声明 insertText')
  // 粘贴分支走 captureInsertion + insertText（实现下沉在 paste.ts）。
  assert.match(source, /pasteTextInto\(text, live\.inputActions\)/, '粘贴必须委托给 paste.ts')
  assert.match(paste, /const span = actions\.captureInsertion\(\)/)
  assert.match(paste, /actions\.insertText\(text, span\)/)
  // 整段回写只允许出现在历史回填的 applyAction 里：先切片再计数，
  // 否则同一处被复制到别的回调时总数仍是 1 之外的形态难以察觉。
  const applyAt = source.indexOf('const applyAction = useCallback(')
  assert.ok(applyAt >= 0, '必须能找到 applyAction')
  const applyAction = braceBlockAfter(source.slice(applyAt), 'const applyAction = useCallback(')
  assert.equal((applyAction.match(/inputActions\.setDraft\(/g) ?? []).length, 1,
    '历史回填的整段回写必须在 applyAction 内恰好一处')
  assert.equal((source.match(/inputActions\.setDraft\(/g) ?? []).length, 1,
    '除历史回填外不得再整段回写草稿')
})

test('InputHistory：剪贴板读取被拒与宿主拒绝插入分别给可见提示，execCommand 失败被捕获', () => {
  const source = readLf('src/client/InputHistory.tsx')
  const paste = readLf('src/client/paste.ts')
  // 读剪贴板本身被拒（非安全上下文 / 用户未授权）→ pasteDenied，提示改用 Ctrl+V。
  assert.match(source, /flashCopied\(null, T\('pill\.pasteDenied'\), true\)/,
    '剪贴板读取被拒必须提示用户改用 Ctrl+V（错误提示用 assertive），而不是静默吞掉')
  // 读到了但宿主拒绝插入（草稿在异步读取期间被改动）→ insertDenied，提示位置失效。
  assert.match(paste, /flashCopied\(null, T\('pill\.insertDenied'\), true\)/,
    '宿主拒绝插入必须提示粘贴位置已变化（错误提示用 assertive）')
  assert.match(source, /try \{\n\s*nativePaste = document\.execCommand\('paste'\)\n\s*\} catch \{\n\s*nativePaste = false\n\s*\}/,
    'execCommand 在网页里通常直接抛错，必须包 try/catch')
})

test('InputHistory：Enter 不在宿主裁决前入库，提交由相位跃迁统一记录且只认本会话草稿', () => {
  const source = readLf('src/client/InputHistory.tsx')
  assert.doesNotMatch(source, /engine\.recordPrompt\(live\.draft\)/,
    '键盘监听不得在宿主裁决前把草稿记入历史（locked 时会被拒绝）')
  assert.match(source, /const text = draftForSubmission\(lastNonEmptyDraftRef\.current, sessionId\)/,
    '提交文本必须经过会话归属判定（纯附件提交不得写上一会话的提示词）')
  assert.match(source, /if \(text\.trim\(\) !== ''\) \{\n\s*engine\.recordPrompt\(text\)/,
    '相位跃迁 effect 必须覆盖键盘与鼠标两条真实提交路径')
})

test('InputHistory：ref 只在 effect 里同步，不在渲染期赋值', () => {
  const source = readLf('src/client/InputHistory.tsx')
  // 渲染体赋值（2 空格缩进）必须消失，改为 effect 内（4 空格缩进）同步。
  assert.doesNotMatch(source, /\n  liveRef\.current = \{ draft, phase, removed, inputActions \}\n/,
    'liveRef 不得在渲染期写入')
  assert.match(source,
    /useEffect\(\(\) => \{\n\s*liveRef\.current = \{ draft, phase, removed, inputActions \}\n\s*\}, \[draft, phase, removed, inputActions\]\)/,
    'liveRef 必须在 effect 中同步')
  assert.doesNotMatch(source, /\n  messagesRef\.current = messages\n/, 'messagesRef 不得在渲染期写入')
  assert.match(source,
    /useEffect\(\(\) => \{\n\s*messagesRef\.current = messages\n\s*\}, \[messages\]\)/,
    'messagesRef 必须在 effect 中同步')
  assert.doesNotMatch(source, /\n  if \(draft\.trim\(\) !== ''\) \{\n    lastNonEmptyDraftRef\.current = /,
    'lastNonEmptyDraftRef 不得在渲染期写入')
  assert.match(source,
    /lastNonEmptyDraftRef\.current = nextLastNonEmptyDraft\(draft, sessionId\)/,
    'lastNonEmptyDraftRef 必须在 effect 中同步文本与归属')
  assert.match(source, /\}, \[draft, sessionId\]\)/,
    '草稿记录 effect 必须随会话变化重跑：同值草稿在切换后重新归属新会话')
})

test('InputHistory：会话变化先作废旧草稿归属，纯附件提交不写旧提示词', () => {
  const source = readLf('src/client/InputHistory.tsx')
  assert.match(source,
    /useEffect\(\(\) => \{\n\s*lastNonEmptyDraftRef\.current = \{ sessionId, text: '' \}\n\s*\}, \[sessionId\]\)/,
    'sessionId 变化 effect 必须重置草稿归属')
  // 重置 effect 必须声明在记录 effect 之前：同一提交里先清后记，
  // 新会话自己的草稿不会被误清。
  const resetAt = source.indexOf("lastNonEmptyDraftRef.current = { sessionId, text: '' }")
  const recordAt = source.indexOf('nextLastNonEmptyDraft(draft, sessionId)')
  assert.ok(resetAt >= 0 && recordAt > resetAt, '重置必须先于记录执行')
})

test('SettingsCard：自愈 await 之后先判挂载，再 setState 与创建定时器', () => {
  const source = readLf('src/client/SettingsCard.tsx')
  const awaitAt = source.indexOf('await props.healAndRegenerate()')
  const guardAt = source.indexOf('if (!mountedRef.current) return')
  const noticeAt = source.indexOf("setHealNotice(t('settings.health.healed'))")
  assert.ok(awaitAt >= 0, '必须 await 自愈结果')
  assert.ok(guardAt > awaitAt, 'await 之后必须先判挂载')
  assert.ok(noticeAt > guardAt, '挂载判定必须在 setState 与定时器之前')
  assert.match(source, /const mountedRef = useRef\(true\)/, '必须有挂载标记 ref')
  assert.match(source, /mountedRef\.current = false/, '卸载清理必须把标记置 false')
})

test('SettingsCard：非档位上限补「自定义」项，单选组有 roving tabindex 与方向键', () => {
  const source = readLf('src/client/SettingsCard.tsx')
  // 发现 #30：当前值不在预设档位时必须补一项，否则单选组全不选中。
  assert.match(source, /historyLimitChoices\(/, '上限档位必须合并当前值')
  assert.match(source, /settings\.maxHistory\.custom/, '自定义档位必须有标签')
  // 发现 #31：roving tabindex + 完整方向键。
  assert.match(source, /tabIndex=\{index === tabStop \? 0 : -1\}/, '单选组必须是 roving tabindex')
  for (const key of ['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp', 'Home', 'End']) {
    assert.ok(source.includes(`case '${key}':`), `单选组必须处理 ${key}`)
  }
})

test('设置卡样式：展开箭头是合法 CSS，不得再出现 \\u25be 字面量', () => {
  const source = read('src/client/index.ts')
  assert.doesNotMatch(source, /\\u25be/,
    'CSS 转义只接受十六进制位：反斜杠 u25be 会显示字面量 u25be')
  assert.match(source, /content:"▾"/, '箭头必须写成 Unicode 字符（或 \\25be 十六进制转义）')
})

test('InputHistory：removed 只暂停吸收与巡检，不清理历史；翻回 false 时重新绑定会话', () => {
  const source = readLf('src/client/InputHistory.tsx')
  // SessionSnapshot.removed 是可翻回 false 的瞬时状态，不是永久删除信号：
  // 据此 cleanupSession 会删掉 localStorage 并解绑引擎，翻回 false 也无法恢复。
  assert.doesNotMatch(source, /engine\.cleanupSession\(/,
    'removed 不得触发 cleanupSession（会永久丢失历史）')
  assert.match(source,
    /if \(prev\.sessionId === sessionId && prev\.removed && !removed\) \{\n\s*engine\.switchSession\(sessionId, workspaceId, workspaceMembers\)/,
    'removed 从 true 翻回 false 时必须重新绑定会话（switchSession 负责 hydrate）')

  // 吸收与 1500ms 巡检在 removed 期间继续早退。两处守卫必须分别落在
  // 各自的 effect 里：同一 effect 里写两遍同样满足旧计数断言，
  // 而另一条通路会在 removed 期间继续跑。
  const effectBlocks = [...source.matchAll(/useEffect\(\(\) => \{/g)]
    .map((m) => braceBlockAfter(source.slice(m.index), 'useEffect(() => {'))
  const guarded = effectBlocks.filter((block) => block.includes('if (removed) return'))
  assert.equal(guarded.length, 2, '吸收与巡检两处都必须在 removed 期间暂停')
  assert.ok(guarded.some((block) => block.includes('engine.supplementMessages(messages)')),
    '消息吸收 effect 必须受 removed 守卫')
  assert.ok(guarded.some((block) => block.includes('window.setInterval(')),
    '1500ms 巡检 effect 必须受 removed 守卫')
})

test('InputHistory：卸载只销毁本实例浮层，插件入口卸载时清理瞬时反馈', () => {
  const input = readLf('src/client/InputHistory.tsx')
  assert.doesNotMatch(input, /useSelectionCopyToolbar|retainFeedback|releaseFeedback/,
    '选区与共享工具栏持有机制必须已删除')
  assert.match(input, /useEffect\(\(\) => \(\) => \{\n\s*overlay\.destroy\(\)\n\s*\}, \[overlay\]\)/,
    '组件卸载必须只销毁本实例的浮层控制器')

  const entry = readLf('src/client/index.ts')
  assert.match(entry,
    /ctx\.effect\(\(\) => \(\) => \{ disposeFeedback\(\) \}, 'dsh-prompt-history: transient feedback'\)/,
    '插件入口卸载 effect 必须清理瞬时提示 pill')
})

test('InputHistory：剪贴板 API 缺失时先判能力再读，无粘贴手段时放行原生菜单', () => {
  const source = readLf('src/client/InputHistory.tsx')
  // 非安全上下文里 navigator.clipboard 是 undefined：裸读 .readText
  // 会同步抛 TypeError，拒绝提示永远跑不到。
  // 守卫之后的直接调用是合法的；关键是任何直接调用都必须发生在能力判定之后。
  // 守卫可以是 `!== 'function'` 早退，也可以是 `=== 'function'` 正向判定。
  const guard = source.search(/typeof navigator\.clipboard\?\.readText (?:===|!==) 'function'/)
  const bare = source.indexOf('navigator.clipboard.readText(')
  assert.ok(guard >= 0, '调用 readText 前必须判它是否存在')
  assert.ok(bare > guard, 'readText 只能在能力判定之后直接调用')

  // 无任何粘贴手段时不得接管右键：先确认 pasteInto 已接管，再 preventDefault。
  const contextMenuStart = source.indexOf('const onContextMenu')
  const contextMenuEnd = source.indexOf("document.addEventListener('contextmenu'", contextMenuStart)
  assert.ok(contextMenuStart >= 0 && contextMenuEnd > contextMenuStart, '必须能找到右键监听器')
  const contextMenu = source.slice(contextMenuStart, contextMenuEnd)
  assert.match(contextMenu, /if \(!pasteInto\(host\)\) return/,
    '既无 execCommand paste 也无 clipboard.readText 时必须放行原生菜单')
  const pasteAt = contextMenu.indexOf('pasteInto(host)')
  const preventAt = contextMenu.indexOf('e.preventDefault()')
  assert.ok(pasteAt >= 0 && preventAt > pasteAt, 'preventDefault 必须在确认接管之后')
})

test('SettingsCard：view 早退在全部 hooks 之后，同一实例切换 view 不改变 hooks 数量', () => {
  const source = readLf('src/client/SettingsCard.tsx')
  const start = source.indexOf('export function SettingsCardSlot')
  assert.ok(start >= 0, '必须能找到 SettingsCardSlot')
  const end = source.indexOf('\n}', start)
  assert.ok(end > start, '必须能截出组件函数体')
  const body = source.slice(start, end)
  const guard = body.indexOf("if (props.view !== 'page') return null")
  assert.ok(guard >= 0, '必须保留 view 早退')

  // 宿主契约 view 是 summary | page；同一实例先 summary 再 page 时，
  // 早退在 hooks 之前会让 hooks 数量从 0 变成 4，React 直接抛错。
  const hooks = [...body.matchAll(/\buse(?:PrefsCard|State|Ref|Effect)\b/g)]
  assert.ok(hooks.length >= 4, '必须真的找到全部 hooks')
  for (const hook of hooks) {
    assert.ok(hook.index !== undefined && hook.index < guard,
      `${hook[0]} 必须在 view 早退之前无条件调用`)
  }
  const afterGuard = body.slice(guard)
  assert.deepEqual(
    [...afterGuard.matchAll(/\buse(?:PrefsCard|State|Ref|Effect)\b/g)].map((m) => m[0]),
    [],
    '早退之后不得再出现任何 hook',
  )
})

test('InputHistory：applyAction 的 set-draft 分支统一判 removed / BUSY_PHASES，丢弃时收起浮层', () => {
  const source = readLf('src/client/InputHistory.tsx')
  // 浮层的鼠标采纳/取消也走 applyAction：发送中写 setDraft 会改写正在发送
  // 的文档，随后被 commit-draft 清掉。键盘与右键路径早已判 BUSY_PHASES，
  // 这里必须补齐最后一条入口。纯 Node 无法导入 .tsx，沿用本文件源码级约定。
  const applyAt = source.indexOf('const applyAction = useCallback(')
  assert.ok(applyAt >= 0, '必须能找到 applyAction')
  const applyAction = braceBlockAfter(source.slice(applyAt), 'const applyAction = useCallback(')
  assert.match(applyAction,
    /if \(action\.type === 'set-draft'\) \{\n(?:\s*\/\/[^\n]*\n)*\s*const live = liveRef\.current\n\s*if \(live\.removed \|\| BUSY_PHASES\.has\(live\.phase\)\) \{ overlay\.hide\(\); return \}/,
    'set-draft 必须在 setDraft 之前统一判 removed 与 BUSY_PHASES')
  const guardAt = applyAction.indexOf('BUSY_PHASES.has(live.phase)')
  const setAt = applyAction.indexOf('live.inputActions.setDraft(')
  assert.ok(guardAt >= 0 && setAt > guardAt, '守卫必须紧贴 setDraft 之前')
  // 发现 #16：cancelSearch/acceptSearch 返回 set-draft 前已把 picker 置空。
  // 守卫若只 return 不 hide，浮层会永久停在打开状态，而 Esc 又会被
  // BUSY_PHASES 吞掉，面板再也关不掉、残留搜索词还会被 Enter 发出。
  const guardBranch = braceBlockAfter(applyAction,
    'if (live.removed || BUSY_PHASES.has(live.phase))')
  assert.match(guardBranch, /overlay\.hide\(\)/,
    '守卫命中时必须收起浮层（hide 幂等，picker 已空）')
  assert.doesNotMatch(guardBranch, /setDraft\(/,
    '守卫命中时不得写草稿')
  // 别的动作（如 hide-panel）不能被守卫连带吞掉。
  assert.match(applyAction, /else if \(action\.type === 'hide-panel'\) \{\n\s*overlay\.hide\(\)/,
    'hide-panel 等其它动作必须保留')
})

test('InputHistory：偏好订阅更新引擎后按模式对齐并收起孤儿浮层', () => {
  const source = readLf('src/client/InputHistory.tsx')
  assert.match(source, /engine\.updateConfig\(getPrefs\(\)\)\n\s*overlay\.syncWithMode\(engine\.getMode\(\)\)/,
    '偏好订阅更新引擎后必须按引擎模式收起残留浮层')
  assert.match(source, /\}, \[engine, overlay\]\)/, '订阅 effect 依赖必须包含稳定的 overlay 实例')
})
