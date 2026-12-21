import test from 'node:test'
import assert from 'node:assert/strict'
import {
  PromptHistoryEngine,
  SEARCH_VIEW_LIMIT,
  DEFAULT_STORAGE,
  evictOldSessions,
  type EngineClock,
  type HistoryRecord,
  type PromptHistoryConfig,
  type StorageDriver,
} from '../src/client/history-engine.ts'
import { promptMessage } from '../src/client/nodes.ts'

class MockStorage implements StorageDriver {
  records: HistoryRecord[] = []
  /** 最后一次 save 的实参：protectScope 是「写全局键时保住当前会话键」的唯一观测点。 */
  lastSave: { scope: string | undefined; protectScope: string | undefined } | null = null
  private stores: Map<string, HistoryRecord[]> = new Map()

  load(scope?: string): readonly HistoryRecord[] {
    // 与真实 DEFAULT_STORAGE.load 一致：每次都经 JSON 往返返回新数组。
    // 直接交出内部数组会让「产品代码原地改 load() 结果」的缺陷在测试里不可见。
    if (!scope) return [...this.records]
    return [...(this.stores.get(scope) ?? [])]
  }

  save(records: readonly HistoryRecord[], scope?: string, protectScope?: string): boolean {
    this.lastSave = { scope, protectScope }
    if (!scope) {
      this.records = [...records]
    } else {
      this.stores.set(scope, [...records])
    }
    return true
  }

  remove(scope: string): void {
    // 与真实的 DEFAULT_STORAGE.remove 保持一致：storageKey('') 与
    // storageKey(undefined) 都是全局键，所以传空 scope 应当清空全局记录。
    // 早期版本只删 stores，导致「关→开时清全局键」这条行为在测试里不可见。
    if (!scope) {
      this.records = []
      return
    }
    this.stores.delete(scope)
  }

  /** 与 DEFAULT_STORAGE.listSessions 同语义：枚举全部会话日志，供全局视图聚合。 */
  listSessions(): ReadonlyArray<{ readonly sessionId: string; readonly records: readonly HistoryRecord[] }> {
    return [...this.stores.entries()].map(([sessionId, records]) => ({
      sessionId,
      records: [...records],
    }))
  }
}

/** 可模拟 localStorage 配额失败的存储：failNextSave 只影响下一次写入。 */
class FlakyStorage extends MockStorage {
  failNextSave = false
  override save(records: readonly HistoryRecord[], scope?: string, protectScope?: string): boolean {
    if (this.failNextSave) {
      this.failNextSave = false
      return false
    }
    return super.save(records, scope, protectScope)
  }
}

/** 记录 save 调用次数：钉住「周期巡检不得反复整环重写存储」。 */
class CountingStorage extends MockStorage {
  saveCalls = 0
  override save(records: readonly HistoryRecord[], scope?: string, protectScope?: string): boolean {
    this.saveCalls += 1
    return super.save(records, scope, protectScope)
  }
}

class MockClock implements EngineClock {
  private mono: number = 1000
  private wall: number = 1700000000000

  monotonicNow(): number {
    return this.mono
  }
  wallClockNow(): number {
    return this.wall
  }
  advance(ms: number): void {
    this.mono += ms
    this.wall += ms
  }
}

const baseConfig: PromptHistoryConfig = {
  historyEnabled: true,
  globalHistory: false,
  maxHistoryItems: 5,
  doubleEsc: true,
  fuzzyMatch: true,
  ignoreLeadingSpace: true,
}

test('1. 双击 Esc 800ms 临界点判定：799ms 触发清空，801ms 退化为重新提示', () => {
  const clock = new MockClock()
  const storage = new MockStorage()
  const engine = new PromptHistoryEngine(baseConfig, storage, clock)

  // 第一次 Esc：非空草稿，应提示 esc.again，不消费事件
  const first = engine.onKeyDown({
    key: 'Escape',
    currentDraft: 'my prompt',
    isCaretOnFirstLine: true,
    isCaretOnLastLine: true,
  })
  assert.equal(first.handled, false)
  assert.deepEqual(first.action, { type: 'flash-hint', hintKey: 'esc.again' })

  // 步进 799ms (在 800ms 内)：第二次 Esc，应消费事件并清空草稿
  clock.advance(799)
  const second = engine.onKeyDown({
    key: 'Escape',
    currentDraft: 'my prompt',
    isCaretOnFirstLine: true,
    isCaretOnLastLine: true,
  })
  assert.equal(second.handled, true)
  assert.deepEqual(second.action, { type: 'set-draft', text: '', caret: 'start' })
  // 并且被清空的草稿存入了历史
  assert.equal(engine.getHistory().length, 1)
  assert.equal(engine.getHistory()[0]!.text, 'my prompt')

  // 超时测试：再次输入，第一次 Esc 后等待 801ms
  engine.onKeyDown({
    key: 'Escape',
    currentDraft: 'another prompt',
    isCaretOnFirstLine: true,
    isCaretOnLastLine: true,
  })
  clock.advance(801)
  const timeoutEsc = engine.onKeyDown({
    key: 'Escape',
    currentDraft: 'another prompt',
    isCaretOnFirstLine: true,
    isCaretOnLastLine: true,
  })
  // 801ms 已超时，退化为重新提示初次按键
  assert.equal(timeoutEsc.handled, false)
  assert.deepEqual(timeoutEsc.action, { type: 'flash-hint', hintKey: 'esc.again' })
})

test('2. 任意非 Esc 键打断待定状态（Primed Reset）', () => {
  const clock = new MockClock()
  const engine = new PromptHistoryEngine(baseConfig, new MockStorage(), clock)

  // 第一次 Esc
  engine.onKeyDown({
    key: 'Escape',
    currentDraft: 'hello',
    isCaretOnFirstLine: true,
    isCaretOnLastLine: true,
  })

  // 用户按下了普通字符 'a'
  clock.advance(100)
  const keyA = engine.onKeyDown({
    key: 'a',
    currentDraft: 'helloa',
    isCaretOnFirstLine: true,
    isCaretOnLastLine: true,
  })
  assert.equal(keyA.handled, false)

  // 紧接着在 800ms 内再次按 Esc：由于被打断，依然只能算作第一次按键！
  clock.advance(100)
  const nextEsc = engine.onKeyDown({
    key: 'Escape',
    currentDraft: 'helloa',
    isCaretOnFirstLine: true,
    isCaretOnLastLine: true,
  })
  assert.equal(nextEsc.handled, false)
  assert.deepEqual(nextEsc.action, { type: 'flash-hint', hintKey: 'esc.again' })
})

test('3. 多行光标边界穿透：光标不在首行时 Up 键不拦截', () => {
  const engine = new PromptHistoryEngine(baseConfig, new MockStorage(), new MockClock())
  engine.ingestMessages([{ seq: 1, text: 'old cmd', time: 100 }])

  const res = engine.onKeyDown({
    key: 'ArrowUp',
    currentDraft: 'line1\nline2',
    isCaretOnFirstLine: false, // 光标在第二行
    isCaretOnLastLine: true,
  })
  assert.equal(res.handled, false, '多行光标不在首行时必须放行给宿主移动光标')
})

test('4. Claude Code 风格上下键浏览与到底不环绕', () => {
  const engine = new PromptHistoryEngine(baseConfig, new MockStorage(), new MockClock())
  engine.ingestMessages([
    { seq: 1, text: 'cmd 1 (oldest)', time: 100 },
    { seq: 2, text: 'cmd 2', time: 200 },
    { seq: 3, text: 'cmd 3 (newest)', time: 300 },
  ])

  // 初始草稿为 'typing...'
  // 第 1 次 Up：展示最新一条 cmd 3
  const up1 = engine.onKeyDown({
    key: 'ArrowUp',
    currentDraft: 'typing...',
    isCaretOnFirstLine: true,
    isCaretOnLastLine: true,
  })
  assert.equal(up1.handled, true)
  assert.deepEqual(up1.action, { type: 'set-draft', text: 'cmd 3 (newest)', caret: 'start' })

  // 第 2 次 Up：展示 cmd 2
  const up2 = engine.onKeyDown({
    key: 'ArrowUp',
    currentDraft: 'cmd 3 (newest)',
    isCaretOnFirstLine: true,
    isCaretOnLastLine: true,
  })
  assert.equal(up2.handled, true)
  assert.deepEqual(up2.action, { type: 'set-draft', text: 'cmd 2', caret: 'start' })

  // 第 3 次 Up：展示最旧一条 cmd 1
  const up3 = engine.onKeyDown({
    key: 'ArrowUp',
    currentDraft: 'cmd 2',
    isCaretOnFirstLine: true,
    isCaretOnLastLine: true,
  })
  assert.equal(up3.handled, true)
  assert.deepEqual(up3.action, { type: 'set-draft', text: 'cmd 1 (oldest)', caret: 'start' })

  // 第 4 次 Up：已到最旧一条，不环绕，保持原样
  const up4 = engine.onKeyDown({
    key: 'ArrowUp',
    currentDraft: 'cmd 1 (oldest)',
    isCaretOnFirstLine: true,
    isCaretOnLastLine: true,
  })
  assert.equal(up4.handled, true)
  assert.deepEqual(up4.action, { type: 'none' })

  // 5. Down 键逐步退回，最终恢复原始草稿
  const down1 = engine.onKeyDown({
    key: 'ArrowDown',
    currentDraft: 'cmd 1 (oldest)',
    isCaretOnFirstLine: true,
    isCaretOnLastLine: true,
  })
  assert.equal(down1.handled, true)
  assert.deepEqual(down1.action, { type: 'set-draft', text: 'cmd 2', caret: 'end' })

  const down2 = engine.onKeyDown({
    key: 'ArrowDown',
    currentDraft: 'cmd 2',
    isCaretOnFirstLine: true,
    isCaretOnLastLine: true,
  })
  assert.equal(down2.handled, true)
  assert.deepEqual(down2.action, { type: 'set-draft', text: 'cmd 3 (newest)', caret: 'end' })

  // 归零：恢复最初保存的 'typing...'
  const down3 = engine.onKeyDown({
    key: 'ArrowDown',
    currentDraft: 'cmd 3 (newest)',
    isCaretOnFirstLine: true,
    isCaretOnLastLine: true,
  })
  assert.equal(down3.handled, true)
  assert.deepEqual(down3.action, { type: 'set-draft', text: 'typing...', caret: 'end' })
  assert.equal(engine.getMode(), 'idle')
})

test('6. 用户手动编辑草稿丢弃浏览态', () => {
  const engine = new PromptHistoryEngine(baseConfig, new MockStorage(), new MockClock())
  engine.ingestMessages([{ seq: 1, text: 'recalled text', time: 100 }])

  // 按 Up 召回
  engine.onKeyDown({
    key: 'ArrowUp',
    currentDraft: 'draft',
    isCaretOnFirstLine: true,
    isCaretOnLastLine: true,
  })
  assert.equal(engine.getMode(), 'browsing')

  // 回填后草稿同步变化
  engine.onDraftChange('recalled text')
  assert.equal(engine.getMode(), 'browsing')

  // 用户修改了文字
  engine.onDraftChange('recalled text with my edits')
  assert.equal(engine.getMode(), 'idle', '用户手动编辑后必须脱离浏览态')
})

test('7b. 空草稿双击 Esc 只在历史非空时打开列表', () => {
  // onKeyDown 的空草稿分支是 `else if (this.history.length > 0)`：
  // 没有历史时连按 Esc 不得打开一个空面板，README 与提示文案与此一致。
  const clock = new MockClock()
  const engine = new PromptHistoryEngine(baseConfig, new MockStorage(), clock)
  engine.switchSession('sess-empty-esc')

  engine.onKeyDown({ key: 'Escape', currentDraft: '', isCaretOnFirstLine: true, isCaretOnLastLine: true })
  clock.advance(100)
  const empty = engine.onKeyDown({ key: 'Escape', currentDraft: '', isCaretOnFirstLine: true, isCaretOnLastLine: true })
  assert.equal(empty.action.type, 'none', '没有历史时双击 Esc 不得打开空面板')
  assert.equal(engine.getMode(), 'idle')

  engine.recordPrompt('now there is history', 1000)
  engine.onKeyDown({ key: 'Escape', currentDraft: '', isCaretOnFirstLine: true, isCaretOnLastLine: true })
  clock.advance(100)
  const opened = engine.onKeyDown({ key: 'Escape', currentDraft: '', isCaretOnFirstLine: true, isCaretOnLastLine: true })
  assert.equal(opened.action.type, 'show-panel', '有历史时双击 Esc 打开列表')
})

test('7. 空输入框双击 Esc 唤起搜索面板、输入法差量搜索与 Esc 还原', () => {
  const clock = new MockClock()
  const engine = new PromptHistoryEngine(baseConfig, new MockStorage(), clock)
  engine.ingestMessages([
    { seq: 1, text: 'deploy production', time: 100 },
    { seq: 2, text: 'build package', time: 200 },
  ])

  // 空草稿第一次 Esc
  engine.onKeyDown({
    key: 'Escape',
    currentDraft: '',
    isCaretOnFirstLine: true,
    isCaretOnLastLine: true,
  })
  clock.advance(200)

  // 空草稿第二次 Esc：唤起搜索面板
  const openRes = engine.onKeyDown({
    key: 'Escape',
    currentDraft: '',
    isCaretOnFirstLine: true,
    isCaretOnLastLine: true,
  })
  assert.equal(openRes.handled, true)
  assert.equal(openRes.action.type, 'show-panel')
  assert.equal(engine.getMode(), 'searching')

  // 差量搜索：输入 'dpl' 模糊匹配
  const searchAction = engine.onDraftChange('dpl')
  assert.equal(searchAction.type, 'show-panel')
  if (searchAction.type === 'show-panel') {
    assert.equal(searchAction.snapshot.query, 'dpl')
    // 模糊匹配命中 'deploy production'
    assert.equal(searchAction.snapshot.total, 1)
  }

  // 取消搜索：恢复原始草稿
  const cancelRes = engine.onKeyDown({
    key: 'Escape',
    currentDraft: 'dpl',
    isCaretOnFirstLine: true,
    isCaretOnLastLine: true,
  })
  assert.equal(cancelRes.handled, true)
  assert.deepEqual(cancelRes.action, { type: 'set-draft', text: '', caret: 'end' })
  assert.equal(engine.getMode(), 'idle')
})

test('8. 跨会话容量 FIFO 截断与消息流去重', () => {
  const storage = new MockStorage()
  const engine = new PromptHistoryEngine(
    { ...baseConfig, maxHistoryItems: 3, globalHistory: true },
    storage,
    new MockClock()
  )
  engine.switchSession('sess-8')

  // 灌入 4 条消息（超出 cap=3）
  engine.ingestMessages([
    { seq: 1, text: 'm1', time: 10 },
    { seq: 2, text: 'm2', time: 20 },
    { seq: 3, text: 'm3', time: 30 },
    { seq: 4, text: 'm4', time: 40 },
  ])

  const history = engine.getHistory()
  assert.equal(history.length, 3)
  assert.deepEqual(history.map(h => h.text), ['m2', 'm3', 'm4'], '最旧的 m1 应被 FIFO 丢弃')
  // 唯一真源是该会话的日志；不写额外的全局缓存副本。
  assert.equal(storage.load('sess-8').length, 3)
  assert.equal(storage.load().length, 0)
})

test('9. ignoreLeadingSpace 隐私特性：前导空格提示词不记录入历史', () => {  const engine = new PromptHistoryEngine(
    { ...baseConfig, ignoreLeadingSpace: true },
    new MockStorage(),
    new MockClock()
  )

  // 消息流包含敏感 prompt（前导空格）
  engine.ingestMessages([
    { seq: 1, text: ' sk-secret-token-12345', time: 100 },
    { seq: 2, text: 'public prompt', time: 200 },
  ])

  assert.equal(engine.getHistory().length, 1)
  assert.equal(engine.getHistory()[0]!.text, 'public prompt', '带前导空格的敏感词绝不进入历史')

  // 双击 Esc 清空带前导空格的草稿时，也不录入历史
  const clock = new MockClock()
  const cleanEngine = new PromptHistoryEngine(
    { ...baseConfig, ignoreLeadingSpace: true },
    new MockStorage(),
    clock
  )
  cleanEngine.onKeyDown({
    key: 'Escape',
    currentDraft: ' temp-secret',
    isCaretOnFirstLine: true,
    isCaretOnLastLine: true,
  })
  clock.advance(100)
  cleanEngine.onKeyDown({
    key: 'Escape',
    currentDraft: ' temp-secret',
    isCaretOnFirstLine: true,
    isCaretOnLastLine: true,
  })
  assert.equal(cleanEngine.getHistory().length, 0, '双击清空的前导空格草稿同样不入历史')
})

test('9b. ignoreLeadingSpace 经过 promptMessage 真实链路仍然生效', () => {
  // 上面第 9 条直接给 ingestMessages 喂带空格的原文本，等于绕开了真实链路：
  // 会话回填时文本先经过 promptMessage 的 trim，前导空格在那一步就没了，
  // 于是 startsWith(' ') 恒为 false，隐私约定静默失效。
  // 这里必须从 promptMessage 出发走同一条路。
  const node = {
    kind: 'user',
    seq: 77,
    content: [{ type: 'text', text: ' sk-secret-via-session-path' }],
  }
  const parsed = promptMessage(node)
  assert.ok(parsed, 'promptMessage 应解析出消息')
  assert.equal(parsed.leadingSpace, true, '原始文本的前导空格必须被记录下来')
  assert.equal(parsed.text, 'sk-secret-via-session-path', '正文仍然是 trim 后的文本')

  const engine = new PromptHistoryEngine(
    { ...baseConfig, ignoreLeadingSpace: true },
    new MockStorage(),
    new MockClock()
  )
  engine.ingestMessages([parsed])
  engine.supplementMessages([parsed])
  assert.equal(engine.getHistory().length, 0, '经真实链路回填也不得进入历史')

  // 反证：没有前导空格的消息必须正常入库，避免守卫过度拦截
  const normal = promptMessage({
    kind: 'user',
    seq: 78,
    content: [{ type: 'text', text: 'normal prompt' }],
  })
  assert.ok(normal)
  assert.equal(normal.leadingSpace, false)
  engine.ingestMessages([normal])
  assert.equal(engine.getHistory().length, 1, '普通消息仍然正常入库')
})

test('9c. 单会话模式下双击 Esc 存的草稿必须落盘', () => {
  // 默认配置 globalHistory: false。早先 appendManualDraft 只在 globalOn 时
  // 写盘，于是用户主动按快捷键保存的草稿只活在内存里——刷新页面或切走
  // 会话再切回来就永久消失，而且界面有反馈、不报错。
  const storage = new MockStorage()
  const engine = new PromptHistoryEngine(
    { ...baseConfig, globalHistory: false },
    storage,
    new MockClock()
  )
  engine.switchSession('sess-draft')
  engine.onKeyDown({
    key: 'Escape',
    currentDraft: 'manual-draft-text',
    isCaretOnFirstLine: true,
    isCaretOnLastLine: true,
  })
  // 双击 Esc：第一次清空，第二次落库
  engine.onKeyDown({
    key: 'Escape',
    currentDraft: 'manual-draft-text',
    isCaretOnFirstLine: true,
    isCaretOnLastLine: true,
  })

  assert.equal(engine.getHistory()[0]?.text, 'manual-draft-text', '内存里有这条')

  // 核心断言：必须真的写进该会话的存储，而不只是内存
  const persisted = storage.load('sess-draft')
  assert.ok(
    persisted.some((r) => r.text === 'manual-draft-text'),
    '草稿必须落盘到会话键，否则刷新即丢失',
  )
})

test('9d. ignoreLeadingSpace 在宿主回声路径上生效：回声已 trim、leadingSpace 为 false 也不入库', () => {
  // 宿主发送前会对首段文本 trimStart（ui-conversation 的 prompt.ts），
  // 所以回声文本没有前导空格、leadingSpace 恒为 false。提交路径拦下之后，
  // 必须靠「短窗口文本指纹 + 事件身份」阻止回声经消息 effect / 巡检入库。
  const clock = new MockClock()
  const storage = new CountingStorage()
  const engine = new PromptHistoryEngine(
    { ...baseConfig, ignoreLeadingSpace: true, globalHistory: false },
    storage,
    clock,
  )
  engine.switchSession('sess-echo')

  // 1. 提交带前导空格的敏感提示词：当场拦截，不入库不写盘。
  engine.recordPrompt(' sk-secret')
  assert.equal(engine.getHistory().length, 0, '前导空格提示词不得入库')
  assert.equal(storage.saveCalls, 0, '被拦截的提示词不得写盘')

  // 2. 宿主回声：文本已被 trim，leadingSpace 为 false。
  const echo = { seq: 1, text: 'sk-secret', time: clock.wallClockNow() + 300, leadingSpace: false }
  engine.supplementMessages([echo])
  assert.equal(engine.getHistory().length, 0, '窗口内的宿主回声必须被抑制')
  assert.equal(storage.saveCalls, 0, '被抑制的回声不得触发写盘')

  // 3. 1.5 秒巡检会反复回放同一条消息：仍不得入库。
  clock.advance(1500)
  engine.supplementMessages([echo])
  assert.equal(engine.getHistory().length, 0, '巡检回放同一条回声仍必须被抑制')
  assert.equal(storage.saveCalls, 0)

  // 4. 反证：守卫不得过度拦截，普通提示词照常入库。
  engine.supplementMessages([{ seq: 3, text: 'normal prompt', time: clock.wallClockNow(), leadingSpace: false }])
  assert.equal(engine.getHistory().length, 1, '普通提示词必须正常入库')

  // 5. 窗口过期后，用户主动再发一次同名提示词（新事件、新 seq）必须正常入库。
  clock.advance(10_000)
  engine.supplementMessages([{ seq: 2, text: 'sk-secret', time: clock.wallClockNow(), leadingSpace: false }])
  assert.equal(engine.getHistory().length, 2, '窗口外的新提示词必须正常入库')
  assert.ok(engine.getHistory().some((h) => h.text === 'sk-secret'))
})

test('10. switchSession 会话切换重置所有瞬态状态', () => {
  const engine = new PromptHistoryEngine(baseConfig, new MockStorage(), new MockClock())
  engine.ingestMessages([{ seq: 1, text: 'msg', time: 100 }])

  // 进入浏览态
  engine.onKeyDown({
    key: 'ArrowUp',
    currentDraft: 'typing',
    isCaretOnFirstLine: true,
    isCaretOnLastLine: true,
  })
  assert.equal(engine.getMode(), 'browsing')

  // 切换会话到新会话
  engine.switchSession('sess-new')
  assert.equal(engine.getMode(), 'idle')
  // 新会话历史为空
  assert.equal(engine.getHistory().length, 0)
})

test('11. 会话记忆隔离：多会话间历史互不干扰，切回历史会话完整恢复历史环', () => {
  const storage = new MockStorage()
  const clock = new MockClock()
  const engine = new PromptHistoryEngine(baseConfig, storage, clock)

  // 会话 A 初始化并输入两条提示词
  engine.switchSession('sess-a')
  engine.recordPrompt('prompt in session A - 1')
  engine.recordPrompt('prompt in session A - 2')
  assert.equal(engine.getHistory().length, 2)

  // 切换到会话 B
  engine.switchSession('sess-b')
  assert.equal(engine.getHistory().length, 0, '会话 B 初始历史应为空')
  engine.recordPrompt('prompt in session B - 1')
  assert.equal(engine.getHistory().length, 1)

  // 再次切回会话 A：历史记录应完整恢复
  engine.switchSession('sess-a')
  assert.equal(engine.getHistory().length, 2, '切回会话 A 应恢复历史')
  assert.equal(engine.getHistory()[0]!.text, 'prompt in session A - 1')
  assert.equal(engine.getHistory()[1]!.text, 'prompt in session A - 2')

  // 模拟页面刷新（全新 engine 挂载同一 storage）
  const restoredEngine = new PromptHistoryEngine(baseConfig, storage, clock)
  restoredEngine.switchSession('sess-a')
  assert.equal(restoredEngine.getHistory().length, 2, '刷新重载后切入会话 A 应从 Storage 还原历史')
  assert.equal(restoredEngine.getHistory()[1]!.text, 'prompt in session A - 2')
})

test('12. 主动提交录入 recordPrompt：多行换行与长代码块 100% 原始保真', () => {
  const engine = new PromptHistoryEngine(baseConfig, new MockStorage(), new MockClock())
  engine.switchSession('sess-code')

  const multilineCode = `SELECT * FROM users
WHERE created_at >= '2026-01-01'
  AND status = 'active'
ORDER BY id DESC;`

  engine.recordPrompt(multilineCode)
  assert.equal(engine.getHistory().length, 1)
  assert.equal(engine.getHistory()[0]!.text, multilineCode, '多行 SQL 提示词绝无截断且换行符完整保全')

  // 测试前导空格阅后即焚
  engine.recordPrompt('   temporary query')
  assert.equal(engine.getHistory().length, 1, 'ignoreLeadingSpace 开启时前导空格草稿不入库')

  // 相邻完全相同提示词去重
  engine.recordPrompt(multilineCode)
  assert.equal(engine.getHistory().length, 1, '相邻重复提示词应被折叠去重')
})

test('13. 视口窗口截断防御：当消息流仅传递末尾切片时，本地完整历史不受破坏，上下键能完整回溯', () => {
  const engine = new PromptHistoryEngine(baseConfig, new MockStorage(), new MockClock())
  engine.switchSession('sess-long')

  // 用户此前在当前会话发了 5 条消息
  engine.recordPrompt('prompt 1: 早期消息')
  engine.recordPrompt('prompt 2: 架构方案')
  engine.recordPrompt('prompt 3: 代码审查')
  engine.recordPrompt('prompt 4: 性能排查')
  engine.recordPrompt('prompt 5: 最终回归')
  assert.equal(engine.getHistory().length, 5)

  // 此时宿主因为长列表窗口化裁剪，仅下发了最后 2 条消息
  engine.ingestMessages([
    { seq: 400, text: 'prompt 4: 性能排查', time: 4000 },
    { seq: 500, text: 'prompt 5: 最终回归', time: 5000 },
  ])

  // 核心断言：本地历史环没有被宿主裁剪后的短列表覆盖抹杀，依然拥有全部 5 条历史！
  assert.equal(engine.getHistory().length, 5)

  // 此时用户按 ↑ 键回溯
  const up1 = engine.onKeyDown({
    key: 'ArrowUp',
    currentDraft: '',
    isCaretOnFirstLine: true,
    isCaretOnLastLine: true,
  })
  assert.equal(up1.handled, true)
  assert.deepEqual(up1.action, { type: 'set-draft', text: 'prompt 5: 最终回归', caret: 'start' })

  // 连续按 ↑ 键回溯到被宿主视口隐藏的早先消息 prompt 1
  engine.onKeyDown({ key: 'ArrowUp', currentDraft: 'prompt 5: 最终回归', isCaretOnFirstLine: true, isCaretOnLastLine: true })
  engine.onKeyDown({ key: 'ArrowUp', currentDraft: 'prompt 4: 性能排查', isCaretOnFirstLine: true, isCaretOnLastLine: true })
  engine.onKeyDown({ key: 'ArrowUp', currentDraft: 'prompt 3: 代码审查', isCaretOnFirstLine: true, isCaretOnLastLine: true })
  const up5 = engine.onKeyDown({ key: 'ArrowUp', currentDraft: 'prompt 2: 架构方案', isCaretOnFirstLine: true, isCaretOnLastLine: true })

  assert.equal(up5.handled, true)
  assert.deepEqual(up5.action, { type: 'set-draft', text: 'prompt 1: 早期消息', caret: 'start' }, '成功顺畅回溯到已在视口上方被隐藏的早期消息')
})

test('14. 会话移除清理：cleanupSession 释放已持久化的单会话存储', () => {
  const storage = new MockStorage()
  const engine = new PromptHistoryEngine(baseConfig, storage, new MockClock())

  engine.switchSession('sess-delete')
  engine.recordPrompt('to be deleted')
  assert.equal(storage.load('sess-delete').length, 1)

  // 移除会话
  engine.cleanupSession('sess-delete')
  assert.equal(storage.load('sess-delete').length, 0, '持久化存储中的对应 session 键已清理')
  assert.equal(engine.getHistory().length, 0, '当前活跃历史也同步清空')
})

test('15. 默认按会话隔离：各会话只读写自己的键，旧版全局键原样保留且不自动导入', () => {
  const storage = new MockStorage()
  const clock = new MockClock()
  const legacy: HistoryRecord[] = [
    { text: 'legacy prompt 1', time: 1000 },
    { text: 'legacy prompt 2', time: 2000 },
    { text: 'legacy prompt 3', time: 3000 },
  ]
  storage.save(legacy)
  const engine = new PromptHistoryEngine(baseConfig, storage, clock)

  engine.switchSession('sess-a')
  engine.recordPrompt('prompt from A')
  assert.deepEqual(engine.getHistory().map((r) => r.text), ['prompt from A'])

  engine.switchSession('sess-b')
  assert.deepEqual(engine.getHistory(), [], '新会话不得看到其他会话与旧全局历史')
  engine.recordPrompt('prompt from B')
  assert.deepEqual(engine.getHistory().map((r) => r.text), ['prompt from B'])

  engine.switchSession('sess-a')
  assert.deepEqual(engine.getHistory().map((r) => r.text), ['prompt from A'], '切回旧会话只恢复它自己的历史')
  assert.deepEqual(storage.load('sess-a').map((r) => r.text), ['prompt from A'])
  assert.deepEqual(storage.load('sess-b').map((r) => r.text), ['prompt from B'])
  assert.deepEqual(storage.load(), legacy, '旧全局键必须原样保留，既不读取也不消费删除')
})

test('15b. 只有显式开启跨会话记忆后才读取旧全局键，且不删除原记录', () => {
  const storage = new MockStorage()
  const legacy: HistoryRecord[] = [
    { text: 'legacy prompt 1', time: 1000 },
    { text: 'legacy prompt 2', time: 2000 },
    { text: 'legacy prompt 3', time: 3000 },
  ]
  storage.save(legacy)

  const engine = new PromptHistoryEngine(baseConfig, storage, new MockClock())
  engine.switchSession('sess-upgrade')
  assert.deepEqual(engine.getHistory(), [], '默认隔离模式不自动继承旧全局历史')
  assert.deepEqual(storage.load(), legacy, '未显式开启前旧全局键保持不变')

  engine.updateConfig({ globalHistory: true })
  assert.deepEqual(
    engine.getHistory().map((r) => r.text),
    ['legacy prompt 1', 'legacy prompt 2', 'legacy prompt 3'],
    '用户显式开启后才合并读取旧全局历史',
  )
  assert.deepEqual(storage.load(), legacy, '旧全局记录在合并读取后仍完整保留')
})

test('16. 乱序旧消息补充与时间戳严格升序重排：旧消息无论何时到达，历史环始终按时间戳单调升序对齐', () => {
  const storage = new MockStorage()
  const clock = new MockClock()
  const engine = new PromptHistoryEngine(baseConfig, storage, clock)

  engine.switchSession('sess-order')

  // 用户先输入了较新的消息
  engine.recordPrompt('newer message', 5000)
  assert.equal(engine.getHistory().length, 1)

  // 随后宿主滚动或后台加载出更早发出的旧消息（时间戳更早：1000 与 3000）
  const added = engine.supplementMessages([
    { seq: 30, text: 'middle message', time: 3000 },
    { seq: 10, text: 'earliest message', time: 1000 },
  ])
  assert.equal(added, true, '旧消息成功增量补充')

  // 核心断言：历史记录必须按时间戳单调递增排序（earliest -> middle -> newer）！
  const history = engine.getHistory()
  assert.equal(history.length, 3)
  assert.equal(history[0]!.text, 'earliest message', '最旧的消息排在 index 0')
  assert.equal(history[1]!.text, 'middle message', '中间消息排在 index 1')
  assert.equal(history[2]!.text, 'newer message', '最新的消息排在末尾 index 2')

  // 验证按 ↑ 键时回溯顺序绝对正确：先回溯出最新的一条，再依次向上回溯
  const up1 = engine.onKeyDown({ key: 'ArrowUp', currentDraft: '', isCaretOnFirstLine: true, isCaretOnLastLine: true })
  assert.deepEqual(up1.action, { type: 'set-draft', text: 'newer message', caret: 'start' })

  const up2 = engine.onKeyDown({ key: 'ArrowUp', currentDraft: 'newer message', isCaretOnFirstLine: true, isCaretOnLastLine: true })
  assert.deepEqual(up2.action, { type: 'set-draft', text: 'middle message', caret: 'start' })

  const up3 = engine.onKeyDown({ key: 'ArrowUp', currentDraft: 'middle message', isCaretOnFirstLine: true, isCaretOnLastLine: true })
  assert.deepEqual(up3.action, { type: 'set-draft', text: 'earliest message', caret: 'start' })
})

test('17. supplementMessages 周期性补充幂等性：重复调用不产生重复项且保持容量上限', () => {
  const engine = new PromptHistoryEngine({ ...baseConfig, maxHistoryItems: 3 }, new MockStorage(), new MockClock())
  engine.switchSession('sess-periodic')

  // 第一轮补充
  const added1 = engine.supplementMessages([
    { seq: 1, text: 'msg 1', time: 100 },
    { seq: 2, text: 'msg 2', time: 200 },
  ])
  assert.equal(added1, true)
  assert.equal(engine.getHistory().length, 2)

  // 第二轮周期巡检（消息未变，重复调用）
  const added2 = engine.supplementMessages([
    { seq: 1, text: 'msg 1', time: 100 },
    { seq: 2, text: 'msg 2', time: 200 },
  ])
  assert.equal(added2, false, '未发生任何新变动，幂等跳过')
  assert.equal(engine.getHistory().length, 2)

  // 第三轮周期巡检：发现 2 条更晚的消息（超出容量 cap=3）
  const added3 = engine.supplementMessages([
    { seq: 3, text: 'msg 3', time: 300 },
    { seq: 4, text: 'msg 4', time: 400 },
  ])
  assert.equal(added3, true)
  assert.equal(engine.getHistory().length, 3, '严格裁剪至容量上限 3')
  assert.equal(engine.getHistory()[0]!.text, 'msg 2')
  assert.equal(engine.getHistory()[2]!.text, 'msg 4')
})

test('18. 允许不同时间点重复提示词（如多次说继续）按时间戳各就其位，对齐终端历史规范', () => {
  const engine = new PromptHistoryEngine(baseConfig, new MockStorage(), new MockClock())
  engine.switchSession('sess-recurring')

  // 用户在不同时间发送了相同的提示词
  engine.recordPrompt('继续', 1000)
  engine.recordPrompt('写点代码', 2000)
  engine.recordPrompt('继续', 3000)

  const history = engine.getHistory()
  assert.equal(history.length, 3, '不同时间点发出的重复提示词完整保留，绝不被全会话强制去重')
  assert.equal(history[0]!.text, '继续')
  assert.equal(history[0]!.time, 1000)
  assert.equal(history[1]!.text, '写点代码')
  assert.equal(history[1]!.time, 2000)
  assert.equal(history[2]!.text, '继续')
  assert.equal(history[2]!.time, 3000)

  // 上下键回溯：先回溯出 T=3000 的“继续”，再回溯“写点代码”，再回溯 T=1000 的“继续”
  const up1 = engine.onKeyDown({ key: 'ArrowUp', currentDraft: '', isCaretOnFirstLine: true, isCaretOnLastLine: true })
  assert.deepEqual(up1.action, { type: 'set-draft', text: '继续', caret: 'start' })

  const up2 = engine.onKeyDown({ key: 'ArrowUp', currentDraft: '继续', isCaretOnFirstLine: true, isCaretOnLastLine: true })
  assert.deepEqual(up2.action, { type: 'set-draft', text: '写点代码', caret: 'start' })

  const up3 = engine.onKeyDown({ key: 'ArrowUp', currentDraft: '写点代码', isCaretOnFirstLine: true, isCaretOnLastLine: true })
  assert.deepEqual(up3.action, { type: 'set-draft', text: '继续', caret: 'start' })
})

test('19. 权威序号 seq 优先强去重：相同 seq 保证单会话唯一，杜绝并发推入重复项', () => {
  const engine = new PromptHistoryEngine(baseConfig, new MockStorage(), new MockClock())
  engine.switchSession('sess-seq-dedup')

  // 模拟同一个节点在不同时间两次推入（例如先作为草稿事件到达，再作为落盘事件到达）
  engine.supplementMessages([{ seq: 10, text: '第一句提示词', time: 1000 }])
  engine.supplementMessages([{ seq: 10, text: '第一句提示词', time: 1005 }])

  const history = engine.getHistory()
  assert.equal(history.length, 1, '相同 seq 的节点绝对去重')
  assert.equal(history[0]!.seq, 10)
})

test('20. 本地乐观提交（无 seq）与服务端回声（带 seq）精准对齐合并', () => {
  const clock = new MockClock()
  const engine = new PromptHistoryEngine(baseConfig, new MockStorage(), clock)
  engine.switchSession('sess-optimistic-reconcile')

  // 1. 用户按下 Enter，本地立刻乐观记录（时间戳为 1700000000000，无 seq）
  engine.recordPrompt('启动自动化任务', 1700000000000)
  assert.equal(engine.getHistory().length, 1)
  assert.equal(engine.getHistory()[0]!.seq, undefined)

  // 2. 800ms 后，服务端返回正式会话事件（seq=88，真实时间戳 1700000000100）
  clock.advance(800)
  const mutated = engine.supplementMessages([
    { seq: 88, text: '启动自动化任务', time: 1700000000100 },
  ])

  // 3. 应就地合并对齐，而不是当作两条不同提示词添加
  assert.equal(mutated, true)
  const history = engine.getHistory()
  assert.equal(history.length, 1, '乐观记录与服务端回声成功合并为一条')
  assert.equal(history[0]!.seq, 88, '权威 seq 成功填充')
  assert.equal(history[0]!.time, 1700000000100, '时间戳精准校准为服务端时间')
})

test('21. 零时间戳（time=0）历史节点在反复周期巡检下严格幂等不累加', () => {
  const clock = new MockClock()
  const engine = new PromptHistoryEngine(baseConfig, new MockStorage(), clock)
  engine.switchSession('sess-zero-time')

  // 首次装入无时间戳节点
  engine.supplementMessages([{ seq: 1, text: '旧版离线会话记录', time: 0 }])
  assert.equal(engine.getHistory().length, 1)

  // 模拟定时器每 1.5 秒触发一次巡检
  clock.advance(1500)
  const mut1 = engine.supplementMessages([{ seq: 1, text: '旧版离线会话记录', time: 0 }])
  assert.equal(mut1, false, '第二次巡检不应重复添加')

  clock.advance(1500)
  const mut2 = engine.supplementMessages([{ seq: 1, text: '旧版离线会话记录', time: 0 }])
  assert.equal(mut2, false, '第三次巡检不应重复添加')

  assert.equal(engine.getHistory().length, 1, '历史长度始终保持为 1')
})
test('22. Claude Code 规范：Ctrl+P 与 Ctrl+N 历史回溯导航', () => {
  const engine = new PromptHistoryEngine(baseConfig, new MockStorage(), new MockClock())
  engine.switchSession('sess-ctrl-pn')
  engine.recordPrompt('first command')
  engine.recordPrompt('second command')

  // 首行按 Ctrl+P 回溯上一条
  const resP1 = engine.onKeyDown({
    key: 'p',
    ctrlKey: true,
    currentDraft: '',
    isCaretOnFirstLine: true,
    isCaretOnLastLine: true,
  })
  assert.equal(resP1.handled, true)
  assert.deepEqual(resP1.action, { type: 'set-draft', text: 'second command', caret: 'start' })

  // 再次按 Ctrl+P 回溯更早一条
  const resP2 = engine.onKeyDown({
    key: 'p',
    ctrlKey: true,
    currentDraft: 'second command',
    isCaretOnFirstLine: true,
    isCaretOnLastLine: true,
  })
  assert.equal(resP2.handled, true)
  assert.deepEqual(resP2.action, { type: 'set-draft', text: 'first command', caret: 'start' })

  // 末行按 Ctrl+N 往更新方向导航
  const resN1 = engine.onKeyDown({
    key: 'n',
    ctrlKey: true,
    currentDraft: 'first command',
    isCaretOnFirstLine: true,
    isCaretOnLastLine: true,
  })
  assert.equal(resN1.handled, true)
  assert.deepEqual(resN1.action, { type: 'set-draft', text: 'second command', caret: 'end' })
})

test('23. Claude Code 规范：Ctrl+R 唤起反向历史搜索并在搜索态下循环切换', () => {
  const engine = new PromptHistoryEngine(baseConfig, new MockStorage(), new MockClock())
  engine.switchSession('sess-ctrl-r')
  engine.recordPrompt('git commit -m "feat"')
  engine.recordPrompt('git status')
  engine.recordPrompt('npm test')

  // 空闲态下按 Ctrl+R：打开搜索面板
  const resR1 = engine.onKeyDown({
    key: 'r',
    ctrlKey: true,
    currentDraft: '',
    isCaretOnFirstLine: true,
    isCaretOnLastLine: true,
  })
  assert.equal(resR1.handled, true)
  assert.equal(resR1.action.type, 'show-panel')
  assert.equal(engine.getMode(), 'searching')
  if (resR1.action.type !== 'show-panel') return
  assert.equal(resR1.action.snapshot.highlight, 0, '刚打开时高亮在第一条命中')
  const hits = [...resR1.action.snapshot.hits]
  assert.equal(hits.length, 3)

  // 搜索态下再按 Ctrl+R：循环切换到下一个历史匹配。
  // 只断言 action.type 不够：完全不移动 highlight 也能通过，循环步进才是核心行为。
  const resR2 = engine.onKeyDown({
    key: 'r',
    ctrlKey: true,
    currentDraft: '',
    isCaretOnFirstLine: true,
    isCaretOnLastLine: true,
  })
  assert.equal(resR2.handled, true)
  assert.equal(resR2.action.type, 'show-panel')
  if (resR2.action.type !== 'show-panel') return
  assert.equal(resR2.action.snapshot.highlight, 1, '第二次 Ctrl+R 必须真的把高亮推进一格')
  assert.deepEqual([...resR2.action.snapshot.hits], hits, '循环步进不改变命中集合')

  // Home / End：高亮跳到首尾命中。
  const home = engine.onKeyDown({
    key: 'Home',
    currentDraft: '',
    isCaretOnFirstLine: true,
    isCaretOnLastLine: true,
  })
  assert.equal(home.action.type, 'show-panel')
  if (home.action.type !== 'show-panel') return
  assert.equal(home.action.snapshot.highlight, 0, 'Home 回到第一条命中')

  const end = engine.onKeyDown({
    key: 'End',
    currentDraft: '',
    isCaretOnFirstLine: true,
    isCaretOnLastLine: true,
  })
  assert.equal(end.action.type, 'show-panel')
  if (end.action.type !== 'show-panel') return
  assert.equal(end.action.snapshot.highlight, hits.length - 1, 'End 落在最后一条命中')

  // 到底不环绕：高亮已在最后一项时再按 Ctrl+R 必须保持不动。
  const wrap = engine.onKeyDown({
    key: 'r',
    ctrlKey: true,
    currentDraft: '',
    isCaretOnFirstLine: true,
    isCaretOnLastLine: true,
  })
  assert.equal(wrap.action.type, 'show-panel')
  if (wrap.action.type !== 'show-panel') return
  assert.equal(wrap.action.snapshot.highlight, hits.length - 1, 'Ctrl+R 在末端不环绕回 0')
})

test('24. Claude Code 规范：连续相同提示词提交折叠去重', () => {
  const clock = new MockClock()
  const engine = new PromptHistoryEngine(baseConfig, new MockStorage(), clock)
  engine.switchSession('sess-consecutive-dups')

  engine.recordPrompt('ls -la')
  clock.advance(10000) // 10秒后
  engine.recordPrompt('ls -la') // 连续提交相同提示词

  const history = engine.getHistory()
  assert.equal(history.length, 1, '连续两次相同命令只记录一次，不出现连续两个一模一样的历史项')

  // 若中间有不同提示词，则允许保留
  engine.recordPrompt('pwd')
  clock.advance(5000)
  engine.recordPrompt('ls -la')
  assert.equal(engine.getHistory().length, 3, '非连续相同提示词正常保留')
})

test('25. 多行输入非首行/非末行绝对不拦截：保留给输入框内部光标穿梭', () => {
  const engine = new PromptHistoryEngine(baseConfig, new MockStorage(), new MockClock())
  engine.switchSession('sess-multiline')
  engine.recordPrompt('historical prompt')

  // 多行输入时，光标在第二行（isCaretOnFirstLine: false）按 ArrowUp / Ctrl+P
  const resUp = engine.onKeyDown({
    key: 'ArrowUp',
    currentDraft: 'line1\nline2',
    isCaretOnFirstLine: false,
    isCaretOnLastLine: true,
  })
  assert.equal(resUp.handled, false, '非首行按 ArrowUp 绝对不拦截')

  const resCtrlP = engine.onKeyDown({
    key: 'p',
    ctrlKey: true,
    currentDraft: 'line1\nline2',
    isCaretOnFirstLine: false,
    isCaretOnLastLine: true,
  })
  assert.equal(resCtrlP.handled, false, '非首行按 Ctrl+P 绝对不拦截')
})

test('updateConfig 关掉 globalHistory：只回收本会话来源记录，会话已有记录与全局归档都不丢', () => {
  const clock = new MockClock()
  const storage = new MockStorage()
  const globalArchive: HistoryRecord[] = [
    { text: 'from A in global', time: 1, seq: 1, sourceSessionId: 'session-a' },
    { text: 'from B in global', time: 2, seq: 1, sourceSessionId: 'session-b' },
  ]
  storage.save(globalArchive)
  storage.save([{ text: 'session only', time: 3, seq: 2 }], 'session-a')

  const engine = new PromptHistoryEngine({ ...baseConfig, globalHistory: true }, storage, clock)
  engine.switchSession('session-a')

  // 关闭跨会话记忆：合并会话私环与全局里本会话来源的记录；别的会话与未知来源不搬进来。
  engine.updateConfig({ globalHistory: false })

  const texts = engine.getHistory().map((r) => r.text)
  assert.ok(texts.includes('from A in global'), '全局里属于当前会话的记录必须回收')
  assert.ok(texts.includes('session only'), '会话键原有记录不能被全局列表覆盖')
  assert.equal(texts.includes('from B in global'), false, '其他会话的记录不得混入当前会话私环')
  const archiveAfter = storage.load()
  assert.ok(archiveAfter.some((r) => r.text === 'from A in global' && r.sourceSessionId === 'session-a'))
  assert.ok(archiveAfter.some((r) => r.text === 'from B in global' && r.sourceSessionId === 'session-b'),
    '旧共享作用域保留为归档，其他会话记录不得被关闭操作删除')
  assert.deepEqual(storage.load('session-a').map((r) => r.text), ['from A in global', 'session only'],
    '当前会话原有记录与旧全局里归属它的记录都在会话日志中')
})

test('26. S1 跨会话 seq 串台：globalHistory 下不同会话的同 seq 记录必须都保留', () => {
  const storage = new MockStorage()
  const engine = new PromptHistoryEngine(
    { ...baseConfig, globalHistory: true, ignoreLeadingSpace: false },
    storage,
    new MockClock(),
  )
  // 宿主 seq 是「单个会话日志的偏移量」：两个会话各自从 1 起算。
  engine.switchSession('sess-A')
  engine.supplementMessages([{ seq: 1, text: 'A prompt', time: 1000 }])
  engine.switchSession('sess-B')
  engine.supplementMessages([{ seq: 1, text: 'B prompt', time: 9000 }])

  const texts = engine.getHistory().map((r) => r.text)
  assert.equal(texts.length, 2, 'A 的 seq=1 不得把 B 的 seq=1 当重复吞掉')
  assert.ok(texts.includes('A prompt'))
  assert.ok(texts.includes('B prompt'))
})

test('27. S2-4 乐观 draft 与 trim 回声融合：同一提示词不得留下带换行的一条', () => {
  const clock = new MockClock()
  const engine = new PromptHistoryEngine(
    { ...baseConfig, globalHistory: false, ignoreLeadingSpace: false },
    new MockStorage(),
    clock,
  )
  engine.switchSession('sess-trim')
  // 键盘 Enter 乐观入库：原始草稿带尾随换行
  engine.recordPrompt('fix the bug\n')
  clock.advance(300)
  // 宿主回声：nodes.ts 已 trim，且带真实 seq
  engine.supplementMessages([{ seq: 7, text: 'fix the bug', time: clock.wallClockNow() }])

  const rows = engine.getHistory()
  assert.equal(rows.length, 1, '带换行与不带换行不能并存')
  assert.equal(rows[0]?.text, 'fix the bug')
  assert.equal(rows[0]?.seq, 7, '回声必须把 seq 补到乐观条目上')
})

test('28. S2-3 historyEnabled 关→开：关闭期间绑定过会话后重开必须重新载入', () => {
  const storage = new MockStorage()
  storage.save([{ text: 'p1', time: 100 }, { text: 'p2', time: 200 }], 'sess-toggle')
  const engine = new PromptHistoryEngine(
    { ...baseConfig, historyEnabled: false },
    storage,
    new MockClock(),
  )
  engine.switchSession('sess-toggle')
  assert.deepEqual(engine.getHistory(), [], '关闭态绑定应清空历史环')

  engine.updateConfig({ historyEnabled: true })
  assert.deepEqual(
    engine.getHistory().map((r) => r.text),
    ['p1', 'p2'],
    '重新打开必须从会话键读回历史',
  )
})

test('29. S2-6 globalHistory 翻转早于会话绑定：绑定后必须读出全局键', () => {
  const storage = new MockStorage()
  storage.save([{ text: 'global record 1', time: 100 }])
  const engine = new PromptHistoryEngine(
    { ...baseConfig, globalHistory: false },
    storage,
    new MockClock(),
  )
  // 翻转发生在 currentSessionId === null 时
  engine.updateConfig({ globalHistory: true })
  engine.switchSession('sess-late')

  assert.deepEqual(
    engine.getHistory().map((r) => r.text),
    ['global record 1'],
    'global 分支必须真的读盘，不能只设 currentSessionId',
  )
})

test('30. 关闭跨会话记忆：只回收本会话来源，同 seq 的其他会话记录不串入也不丢失', () => {
  const storage = new MockStorage()
  // 全局环里两条来自不同会话的记录，各自的 seq 都从 1 起算。
  const archive: HistoryRecord[] = [
    { text: 'A prompt', time: 1000, seq: 1, sourceSessionId: 'sess-A' },
    { text: 'B prompt', time: 2000, seq: 1, sourceSessionId: 'sess-B' },
  ]
  storage.save(archive)
  const engine = new PromptHistoryEngine({ ...baseConfig, globalHistory: true }, storage, new MockClock())
  engine.switchSession('sess-A')

  engine.updateConfig({ globalHistory: false })

  assert.deepEqual(storage.load('sess-A').map((r) => r.text), ['A prompt'], '只回收 A 的来源记录且保留 seq 语义')
  assert.deepEqual(storage.load(), archive, '全局归档完整保留，不能被当重复吞掉')
})

test('31. historyEnabled 关闭时翻转作用域：不读取或搬迁共享归档，重新开启全局仍可见', () => {
  const storage = new MockStorage()
  storage.save([{ text: 'precious global', time: 1000 }])
  const engine = new PromptHistoryEngine(
    { ...baseConfig, historyEnabled: false, globalHistory: true },
    storage,
    new MockClock(),
  )
  engine.switchSession('sess-off')

  engine.updateConfig({ globalHistory: false })

  assert.deepEqual(storage.load('sess-off'), [], '关闭期间作用域切换不向会话键抄写共享历史')
  assert.deepEqual(storage.load().map((r) => r.text), ['precious global'], '全局归档保持原样')
  assert.equal(engine.getHistory().length, 0, '关闭期间历史环保持空，不被迁移填回')

  engine.updateConfig({ historyEnabled: true })
  assert.deepEqual(engine.getHistory(), [], '重新开启时处于会话范围，只读会话私环')

  engine.updateConfig({ globalHistory: true })
  assert.ok(engine.getHistory().some((r) => r.text === 'precious global'), '切回全局范围仍能读到归档')
})

test('31b. 同一次补丁同时打开 globalHistory 与 historyEnabled：会话日志必须载入并出现在全局聚合视图', () => {
  const storage = new MockStorage()
  storage.save([{ text: 'session prompt', time: 1000, seq: 3 }], 'sess-both')
  const engine = new PromptHistoryEngine(
    { ...baseConfig, historyEnabled: false, globalHistory: false },
    storage,
    new MockClock(),
  )
  engine.switchSession('sess-both')
  assert.deepEqual(engine.getHistory(), [], '关闭态绑定应清空历史环')

  // 设置卡预设一次性写 9 个字段：两个开关会在同一次 updateConfig 里翻转。
  engine.updateConfig({ historyEnabled: true, globalHistory: true })

  assert.deepEqual(
    engine.getHistory().map((r) => r.text),
    ['session prompt'],
    '同时打开两者必须载入会话历史（迁移分支提前 return 时会丢）',
  )
  assert.deepEqual(storage.load('sess-both').map((r) => r.text), ['session prompt'], '唯一真源仍是会话日志')
  assert.equal(engine.getHistory()[0]?.sourceSessionId, 'sess-both',
    '全局聚合视图里的记录必须归属当前会话')
  assert.deepEqual(storage.load(), [], '不另写会漂移的全局缓存副本')
})

test('31c. 反向同补丁翻转：关闭 historyEnabled 时必须复位 picker，不卡在 searching', () => {
  const engine = new PromptHistoryEngine(baseConfig, new MockStorage(), new MockClock())
  engine.switchSession('sess-reverse')
  engine.recordPrompt('one', 1000)
  assert.equal(engine.openSearch('draft').type, 'show-panel')
  assert.equal(engine.getMode(), 'searching')

  engine.updateConfig({ historyEnabled: false, globalHistory: true })

  assert.equal(engine.getMode(), 'idle',
    '总开关关闭后 picker 必须复位：onKeyDown 已直接放行，浮层否则永远关不掉')
  assert.deepEqual(engine.getHistory(), [])
})

test('32. 会话删除后迟到的消息回声不得把已清理的会话历史重新写回', () => {
  const storage = new MockStorage()
  const engine = new PromptHistoryEngine(baseConfig, storage, new MockClock())
  engine.switchSession('sess-removed')
  engine.supplementMessages([{ seq: 1, text: 'before removal', time: 1000 }])
  assert.equal(storage.load('sess-removed').length, 1)

  engine.cleanupSession('sess-removed')
  // 模拟删除之后 1.5 秒巡检/迟到回声继续把同一批消息喂给引擎。
  engine.supplementMessages([{ seq: 1, text: 'before removal', time: 1000 }])

  assert.equal(storage.load('sess-removed').length, 0, '删除后不得被巡检重新写回')

  // PH-A-F04：解绑后迟到消息与本地提交都不得只改内存或假成功。
  const late = { seq: 1, text: 'before removal', time: 1000 }
  assert.equal(engine.supplementMessages([late]), false)
  assert.equal(engine.getHistory().length, 0)
  assert.equal(storage.load('sess-removed').length, 0)
  engine.ingestMessages([{ seq: 2, text: 'late ingest', time: 1100 }])
  assert.equal(engine.getHistory().length, 0, 'ingestMessages 同样不得复活')
  engine.recordPrompt('late local', 2000)
  assert.equal(engine.getHistory().length, 0, '解绑后本地迟到提交不得只留内存')
  // 解绑不是永久 tombstone：重新绑定同会话后正常写入恢复
  engine.switchSession('sess-removed')
  assert.equal(engine.supplementMessages([late]), true)
  assert.equal(engine.getHistory().length, 1)
})

test('33. 命中超过 SEARCH_VIEW_LIMIT：End 后高亮落在可见最后一行，Enter 采纳同一条', () => {
  // 浮层最多渲染 SEARCH_VIEW_LIMIT 行。高亮若不被夹住，End 会把它推到
  // 没渲染的下标：屏幕上看不见选中项，Enter 却采纳那一条（所见非所得）。
  const total = SEARCH_VIEW_LIMIT + 50
  const engine = new PromptHistoryEngine(
    { ...baseConfig, maxHistoryItems: 1000, fuzzyMatch: false },
    new MockStorage(),
    new MockClock(),
  )
  engine.switchSession('sess-view-limit')
  for (let i = 0; i < total; i += 1) {
    engine.recordPrompt(`prompt-${i}`, i + 1)
  }
  assert.equal(engine.getHistory().length, total)

  const opened = engine.openSearch('')
  assert.equal(opened.type, 'show-panel')
  if (opened.type !== 'show-panel') return
  assert.equal(opened.snapshot.hits.length, total)

  // End：高亮必须停在最后一行可见项，而不是命中全集最后一项。
  const end = engine.onKeyDown({
    key: 'End', currentDraft: '', isCaretOnFirstLine: true, isCaretOnLastLine: true,
  })
  assert.equal(end.handled, true)
  assert.equal(end.action.type, 'show-panel')
  if (end.action.type !== 'show-panel') return
  assert.equal(end.action.snapshot.highlight, SEARCH_VIEW_LIMIT - 1,
    'End 必须夹在可见范围内')

  // 再按 Down 也不得越过可见范围。
  const down = engine.onKeyDown({
    key: 'ArrowDown', currentDraft: '', isCaretOnFirstLine: true, isCaretOnLastLine: true,
  })
  assert.equal(down.action.type, 'show-panel')
  if (down.action.type !== 'show-panel') return
  assert.equal(down.action.snapshot.highlight, SEARCH_VIEW_LIMIT - 1,
    '可见范围之外没有可导航的行')

  // Enter 采纳的必须就是可见的最后一行。独立真值来自第 33 条的种子生成规则：
  // 历史是 prompt-0..prompt-(total-1)，命中最新优先，可见第 SEARCH_VIEW_LIMIT 行
  // 即倒数第 SEARCH_VIEW_LIMIT 条 = prompt-(total - SEARCH_VIEW_LIMIT)。
  // 不能从 snapshot 自身推导（hits[highlight] 与 hits[visibleIndex] 恒等，任何实现都会通过）。
  const expected = `prompt-${total - SEARCH_VIEW_LIMIT}`
  const snapshot = end.action.snapshot
  const highlightedIdx = snapshot.hits[SEARCH_VIEW_LIMIT - 1]
  const highlighted = highlightedIdx === undefined ? undefined : snapshot.entries[highlightedIdx]?.text
  assert.equal(highlighted, expected, '可见最后一行必须是种子里倒数第 SEARCH_VIEW_LIMIT 条')

  const accepted = engine.onKeyDown({
    key: 'Enter', currentDraft: '', isCaretOnFirstLine: true, isCaretOnLastLine: true,
  })
  assert.deepEqual(accepted.action, { type: 'set-draft', text: expected, caret: 'end' },
    'Enter 回填的必须是可见的最后一行')
})

test('34. 会话日志写入失败：保留内存与本会话旧存储并给出可见提示', () => {
  const storage = new FlakyStorage()
  storage.save([{ text: 'precious existing', time: 1000 }], 'sess-quota')

  const engine = new PromptHistoryEngine(baseConfig, storage, new MockClock())
  engine.switchSession('sess-quota')
  storage.failNextSave = true

  const warns: unknown[][] = []
  const originalWarn = console.warn
  console.warn = (...args: unknown[]) => { warns.push(args) }
  try {
    engine.recordPrompt('new prompt', 2000)
  } finally {
    console.warn = originalWarn
  }

  assert.equal(warns.length, 1, '写入失败必须给出可见提示，而不是静默丢失')
  assert.deepEqual(engine.getHistory().map((r) => r.text), ['precious existing', 'new prompt'],
    '失败时内存保留新记录，不丢失已加载历史')
  assert.deepEqual(storage.load('sess-quota').map((r) => r.text), ['precious existing'],
    '旧会话日志必须保持原样直到一次成功写入')
})

test('35. 关闭跨会话记忆：本会话来源写入会话键，全局归档不被清空', () => {
  const storage = new FlakyStorage()
  const archive: HistoryRecord[] = [
    { text: 'precious global', time: 1000, sourceSessionId: 'sess-quota-ok' },
    { text: 'other session', time: 2000, sourceSessionId: 'sess-other' },
  ]
  storage.save(archive)

  const engine = new PromptHistoryEngine({ ...baseConfig, globalHistory: true }, storage, new MockClock())
  engine.switchSession('sess-quota-ok')
  engine.updateConfig({ globalHistory: false })

  assert.deepEqual(storage.load(), archive, '全局键保留为无损归档，其他会话记录不为关闭操作陪葬')
  assert.deepEqual(
    storage.load('sess-quota-ok').map((r) => r.text),
    ['precious global'],
    '本会话来源记录落到会话私环',
  )
})

test('36. historyEnabled 关闭再打开：浏览位置与搜索面板必须复位', () => {
  const storage = new MockStorage()
  const engine = new PromptHistoryEngine(baseConfig, storage, new MockClock())
  engine.switchSession('sess-toggle-reset')
  engine.recordPrompt('oldest', 100)
  engine.recordPrompt('middle', 200)
  engine.recordPrompt('newest', 300)

  // 进入浏览态并往回两步：保存旧草稿，停在 middle。
  engine.onKeyDown({ key: 'ArrowUp', currentDraft: 'old draft', isCaretOnFirstLine: true, isCaretOnLastLine: true })
  engine.onKeyDown({ key: 'ArrowUp', currentDraft: 'newest', isCaretOnFirstLine: true, isCaretOnLastLine: true })
  // 再打开搜索面板，制造「picker 非空」的旧状态。
  engine.onKeyDown({ key: 'r', ctrlKey: true, currentDraft: 'middle', isCaretOnFirstLine: true, isCaretOnLastLine: true })
  assert.equal(engine.getMode(), 'searching')

  engine.updateConfig({ historyEnabled: false })
  engine.updateConfig({ historyEnabled: true })

  // 复位后的第一步 ↑ 必须从最新条目开始，而不是接着旧 step 往回跳。
  const up = engine.onKeyDown({
    key: 'ArrowUp', currentDraft: 'current input', isCaretOnFirstLine: true, isCaretOnLastLine: true,
  })
  assert.deepEqual(up.action, { type: 'set-draft', text: 'newest', caret: 'start' })

  // ↓ 回到 step 0 时恢复的是本次浏览前的输入，而不是关闭前的旧草稿。
  const down = engine.onKeyDown({
    key: 'ArrowDown', currentDraft: 'newest', isCaretOnFirstLine: true, isCaretOnLastLine: true,
  })
  assert.deepEqual(down.action, { type: 'set-draft', text: 'current input', caret: 'end' })
})

/** 最小 localStorage 替身：只实现 DEFAULT_STORAGE 与会话淘汰用到的成员。 */
class MemoryLocalStorage {
  private readonly map = new Map<string, string>()
  get length(): number { return this.map.size }
  key(index: number): string | null { return [...this.map.keys()][index] ?? null }
  getItem(key: string): string | null { return this.map.get(key) ?? null }
  setItem(key: string, value: string): void { this.map.set(key, String(value)) }
  removeItem(key: string): void { this.map.delete(key) }
  clear(): void { this.map.clear() }
}

/** 临时装/卸 globalThis.localStorage，避免污染同进程的其它测试。 */
function withLocalStorage<T>(storage: MemoryLocalStorage, run: () => T): T {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true, writable: true })
  try {
    return run()
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'localStorage', descriptor)
    else delete (globalThis as { localStorage?: unknown }).localStorage
  }
}

test('37. DEFAULT_STORAGE：旧格式字符串项归一化为 {text, time:0}，坏项被过滤', () => {
  const backing = new MemoryLocalStorage()
  withLocalStorage(backing, () => {
    backing.setItem('dsh-prompt-history.global', JSON.stringify([
      'legacy string prompt',
      { text: 'with time', time: 42 },
      { text: 'no time' },
      { bogus: true },
      123,
    ]))
    assert.deepEqual(DEFAULT_STORAGE.load(), [
      { text: 'legacy string prompt', time: 0 },
      { text: 'with time', time: 42 },
      { text: 'no time', time: 0 },
    ])
  })
})

test('38. DEFAULT_STORAGE：坏 JSON 与非数组载荷返回空列表', () => {
  const backing = new MemoryLocalStorage()
  withLocalStorage(backing, () => {
    backing.setItem('dsh-prompt-history.global', '{ not json')
    assert.deepEqual(DEFAULT_STORAGE.load(), [])
    backing.setItem('dsh-prompt-history.global', JSON.stringify({ text: 'not an array' }))
    assert.deepEqual(DEFAULT_STORAGE.load(), [])
  })
})

test('39. DEFAULT_STORAGE：setItem 配额异常时 save 返回 false 并留日志', () => {
  const backing = new MemoryLocalStorage()
  backing.setItem = () => { throw new Error('QuotaExceededError') }
  const logs: unknown[][] = []
  const originalDebug = console.debug
  console.debug = (...args: unknown[]) => { logs.push(args) }
  try {
    withLocalStorage(backing, () => {
      assert.equal(DEFAULT_STORAGE.save([{ text: 'x', time: 1 }]), false)
    })
  } finally {
    console.debug = originalDebug
  }
  assert.equal(logs.length, 1, '写入失败必须留一条可排查的痕迹')
})

test('40. evictOldSessions：会话键超过 50 个时淘汰最旧的，当前会话与 global 键保留', () => {
  const backing = new MemoryLocalStorage()
  withLocalStorage(backing, () => {
    backing.setItem('dsh-prompt-history.global', '[]')
    for (let index = 0; index < 55; index += 1) {
      backing.setItem(`dsh-prompt-history.session:s${index}`, '[]')
    }
    backing.setItem('dsh-prompt-history.session:current', '[]')

    evictOldSessions('current')

    assert.equal(backing.getItem('dsh-prompt-history.session:s0'), null, '最旧的会话键必须被淘汰')
    assert.equal(backing.getItem('dsh-prompt-history.session:s4'), null)
    assert.notEqual(backing.getItem('dsh-prompt-history.session:s5'), null, '容量内的会话键必须保留')
    assert.notEqual(backing.getItem('dsh-prompt-history.session:current'), null, '当前会话键不得被淘汰')
    assert.notEqual(backing.getItem('dsh-prompt-history.global'), null, 'global 键不属于会话键')
    const kept = [...Array(55).keys()].filter((index) => backing.getItem(`dsh-prompt-history.session:s${index}`) !== null)
    assert.equal(kept.length, 50, '其它会话键恰好保留上限 50 个')
  })
})

test('40b. evictOldSessions：写全局键时 protectScope 仍保住当前会话键', () => {
  const backing = new MemoryLocalStorage()
  withLocalStorage(backing, () => {
    for (let index = 0; index < 55; index += 1) {
      backing.setItem(`dsh-prompt-history.session:s${index}`, '[]')
    }
    backing.setItem('dsh-prompt-history.session:current', '[]')

    // 全局模式写入的是 global 键（currentScope 为 undefined），
    // 但当前会话键必须被 protectScope 保住。
    evictOldSessions(undefined, 'current')

    assert.notEqual(backing.getItem('dsh-prompt-history.session:current'), null, '全局模式下当前会话键不得被淘汰')
    assert.equal(backing.getItem('dsh-prompt-history.session:s0'), null, '其它最旧会话键照常淘汰')
    const kept = [...Array(55).keys()].filter((index) => backing.getItem(`dsh-prompt-history.session:s${index}`) !== null)
    assert.equal(kept.length, 50, '其它会话键恰好保留上限 50 个')
  })
})

test('41. 搜索面板按最新优先渲染：默认高亮与 Enter 采纳最新一条', () => {
  const engine = new PromptHistoryEngine(baseConfig, new MockStorage(), new MockClock())
  engine.switchSession('sess-search-order')
  engine.recordPrompt('oldest', 1000)
  engine.recordPrompt('middle', 2000)
  engine.recordPrompt('newest', 3000)

  const opened = engine.openSearch('')
  assert.equal(opened.type, 'show-panel')
  if (opened.type !== 'show-panel') return

  // matchesOf 的约定：从数组末尾向前扫描，返回 history 下标且最新优先。
  assert.deepEqual([...opened.snapshot.hits], [2, 1, 0], '命中必须最新优先')
  assert.equal(
    opened.snapshot.entries[opened.snapshot.hits[opened.snapshot.highlight] ?? -1]?.text,
    'newest',
    '默认高亮必须指向最新一条',
  )

  const accepted = engine.onKeyDown({
    key: 'Enter', currentDraft: '', isCaretOnFirstLine: true, isCaretOnLastLine: true,
  })
  assert.deepEqual(accepted.action, { type: 'set-draft', text: 'newest', caret: 'end' },
    'Enter 必须采纳最新一条')
})

test('42. 连续重复提交折叠后：迟到回声不另立条目，旧巡检不回退时间也不覆盖新 seq', () => {
  const clock = new MockClock()
  const engine = new PromptHistoryEngine(baseConfig, new MockStorage(), clock)
  engine.switchSession('sess-echo-fold')

  // 第一次提交（乐观入库），宿主回声补上 seq=1。
  engine.recordPrompt('重复的提示词', 1000)
  engine.supplementMessages([{ seq: 1, text: '重复的提示词', time: 1000 }])
  assert.equal(engine.getHistory()[0]?.seq, 1)

  // 连续重复提交：折叠条目保留旧 seq，只把时间推进到 2000。
  engine.recordPrompt('重复的提示词', 2000)
  assert.equal(engine.getHistory().length, 1)
  assert.equal(engine.getHistory()[0]?.time, 2000)

  // 新回声带着新 seq 迟到：不得另立一条。
  engine.supplementMessages([{ seq: 2, text: '重复的提示词', time: 2003 }])
  assert.equal(engine.getHistory().length, 1, '同文本回声不得另立新条目')

  // 巡检又回放旧回声 seq=1@1000：既不能新增条目，也不能把时间改回 1000。
  engine.supplementMessages([{ seq: 1, text: '重复的提示词', time: 1000 }])
  const history = engine.getHistory()
  assert.equal(history.length, 1)
  assert.equal(history[0]?.time, 2003, '时间只前进，绝不回退')
  assert.equal(history[0]?.seq, 2, '采纳更新回声的权威序号')
})

test('43. globalHistory 下周期巡检幂等：同一批消息不反复整环重写存储', () => {
  const storage = new CountingStorage()
  const engine = new PromptHistoryEngine({ ...baseConfig, globalHistory: true }, storage, new MockClock())
  engine.switchSession('session-43')
  const batch = [
    { seq: 1, text: 'global one', time: 100 },
    { seq: 2, text: 'global two', time: 200 },
  ]

  assert.equal(engine.supplementMessages(batch), true)
  assert.equal(storage.saveCalls, 1, '首次吸收只写一次')

  for (let round = 0; round < 3; round += 1) {
    assert.equal(engine.supplementMessages(batch), false, '重复巡检必须幂等')
  }
  assert.equal(storage.saveCalls, 1, '后续巡检不得再整环重写 localStorage')
})

test('43b. globalHistory 也只写当前会话日志，不写全局缓存或伪造 protectScope', () => {
  const storage = new MockStorage()
  const engine = new PromptHistoryEngine({ ...baseConfig, globalHistory: true }, storage, new MockClock())
  engine.switchSession('sess-protect')
  engine.recordPrompt('global mode prompt', 1000)

  assert.ok(storage.lastSave !== null, '必须真的发生过一次写入')
  assert.equal(storage.lastSave.scope, 'sess-protect', '全局模式仍把提示词落到所属会话日志')
  assert.equal(storage.lastSave.protectScope, undefined, '写会话键不需要额外保护其他键')
  assert.deepEqual(storage.load('sess-protect').map((r) => r.text), ['global mode prompt'])
  assert.deepEqual(storage.load(), [], '全局视图从会话日志派生，不写全局键')
})

test('44. DEFAULT_STORAGE：seq 随记录往返，坏 seq 被丢弃', () => {
  const backing = new MemoryLocalStorage()
  withLocalStorage(backing, () => {
    assert.equal(DEFAULT_STORAGE.save([
      { text: 'with seq', time: 10, seq: 3 },
      { text: 'no seq', time: 20 },
    ]), true)
    assert.deepEqual(DEFAULT_STORAGE.load(), [
      { text: 'with seq', time: 10, seq: 3 },
      { text: 'no seq', time: 20 },
    ], '合法 seq 必须跨存取往返')

    // 坏 seq（JSON 里 NaN 变 null、字符串原样）必须丢弃，不能污染强去重。
    backing.setItem('dsh-prompt-history.global', JSON.stringify([
      { text: 'nan seq', time: 1, seq: Number.NaN },
      { text: 'string seq', time: 2, seq: '7' },
    ]))
    assert.deepEqual(DEFAULT_STORAGE.load(), [
      { text: 'nan seq', time: 1 },
      { text: 'string seq', time: 2 },
    ])
  })
})

test('45. sessionHistories 有界：超过 50 个会话后淘汰最旧，切回时从存储恢复', () => {
  const storage = new MockStorage()
  const engine = new PromptHistoryEngine(baseConfig, storage, new MockClock())
  const memory = engine as unknown as { sessionHistories: Map<string, HistoryRecord[]> }

  for (let index = 0; index < 60; index += 1) {
    engine.switchSession(`sess-mem-${index}`)
    engine.recordPrompt(`prompt-${index}`, index + 1)
  }

  assert.ok(memory.sessionHistories.size <= 50, `内存表必须有界，实际 ${memory.sessionHistories.size}`)
  assert.ok(memory.sessionHistories.has('sess-mem-59'), '当前会话不得被淘汰')
  assert.equal(memory.sessionHistories.has('sess-mem-0'), false, '最旧的会话应被淘汰')

  // 被淘汰的会话数据仍在存储里，切回时按需重读。
  engine.switchSession('sess-mem-0')
  assert.deepEqual(engine.getHistory().map((record) => record.text), ['prompt-0'])
})

test('46. 缩容后浏览步进越界：↓ 不得清空正在浏览的草稿', () => {
  const engine = new PromptHistoryEngine(
    { ...baseConfig, maxHistoryItems: 20 },
    new MockStorage(),
    new MockClock(),
  )
  engine.switchSession('sess-shrink')
  for (let index = 0; index < 20; index += 1) {
    engine.recordPrompt(`entry-${index}`, index + 1)
  }

  // 一路 ↑ 到最旧一条（step = 20），浏览前草稿是 'my draft'。
  let current = ''
  for (let index = 0; index < 20; index += 1) {
    const res = engine.onKeyDown({
      key: 'ArrowUp',
      currentDraft: index === 0 ? 'my draft' : current,
      isCaretOnFirstLine: true,
      isCaretOnLastLine: true,
    })
    if (res.action.type === 'set-draft') current = res.action.text
  }
  assert.equal(current, 'entry-0')

  // 运行中缩容：旧实现只裁历史不动 browse.step。
  engine.updateConfig({ maxHistoryItems: 10 })

  const first = engine.onKeyDown({
    key: 'ArrowDown', currentDraft: current, isCaretOnFirstLine: true, isCaretOnLastLine: true,
  })
  assert.equal(first.handled, true)
  assert.equal(first.action.type, 'set-draft')
  if (first.action.type !== 'set-draft') return
  assert.notEqual(first.action.text, '', '缩容后的第一次 ↓ 绝不能把草稿清空')

  // 继续 ↓ 回到起点，最终恢复浏览前草稿。
  let last = first.action.text
  for (let index = 0; index < 12 && last !== 'my draft'; index += 1) {
    const res = engine.onKeyDown({
      key: 'ArrowDown', currentDraft: last, isCaretOnFirstLine: true, isCaretOnLastLine: true,
    })
    if (res.action.type !== 'set-draft') break
    last = res.action.text
  }
  assert.equal(last, 'my draft', '退出浏览时必须恢复原始草稿')
})

test('47. 开启跨会话记忆写入失败：保留内存数据并告警', () => {
  const storage = new FlakyStorage()
  const engine = new PromptHistoryEngine({ ...baseConfig, globalHistory: false }, storage, new MockClock())
  engine.switchSession('sess-enable-global')
  engine.recordPrompt('keep me', 1000)
  assert.deepEqual(storage.load('sess-enable-global').map((record) => record.text), ['keep me'])

  engine.updateConfig({ globalHistory: true })
  storage.failNextSave = true
  const warns: unknown[][] = []
  const originalWarn = console.warn
  console.warn = (...args: unknown[]) => { warns.push(args) }
  try {
    engine.recordPrompt('memory only', 2000)
  } finally {
    console.warn = originalWarn
  }

  assert.equal(warns.length, 1, '写入失败必须有可见告警，而不是静默丢弃')
  assert.deepEqual(engine.getHistory().map((record) => record.text), ['keep me', 'memory only'], '失败时内存数据不得回滚')
  assert.deepEqual(
    storage.load('sess-enable-global').map((record) => record.text),
    ['keep me'],
    '本会话旧日志必须原样保留，等待成功重试',
  )
})

test('48. DEFAULT_STORAGE：写入失败时绝不淘汰任何会话键', () => {
  const backing = new MemoryLocalStorage()
  for (let index = 0; index < 55; index += 1) {
    backing.setItem(`dsh-prompt-history.session:s${index}`, '[]')
  }
  const removed: string[] = []
  backing.setItem = () => { throw new Error('QuotaExceededError') }
  const realRemove = backing.removeItem.bind(backing)
  backing.removeItem = (key: string) => { removed.push(key); realRemove(key) }

  const originalDebug = console.debug
  console.debug = () => {}
  try {
    withLocalStorage(backing, () => {
      assert.equal(DEFAULT_STORAGE.save([{ text: 'x', time: 1 }]), false)
    })
  } finally {
    console.debug = originalDebug
  }

  assert.deepEqual(removed, [], '写入失败时一个会话键都不能删，旧数据必须保留')
  assert.notEqual(backing.getItem('dsh-prompt-history.session:s0'), null, '旧会话历史必须原样保留')
})

test('49. DEFAULT_STORAGE：先写入成功，再淘汰最旧的会话键', () => {
  const backing = new MemoryLocalStorage()
  const log: string[] = []
  for (let index = 0; index < 51; index += 1) {
    backing.setItem(`dsh-prompt-history.session:s${index}`, '[]')
  }
  const realSet = backing.setItem.bind(backing)
  const realRemove = backing.removeItem.bind(backing)
  backing.setItem = (key: string, value: string) => { log.push(`set:${key}`); realSet(key, value) }
  backing.removeItem = (key: string) => { log.push(`remove:${key}`); realRemove(key) }

  withLocalStorage(backing, () => {
    assert.equal(DEFAULT_STORAGE.save([{ text: 'new', time: 1 }], 'current'), true)
  })

  assert.equal(log[0], 'set:dsh-prompt-history.session:current', '写入必须最先发生')
  assert.ok(log.slice(1).every((entry) => entry.startsWith('remove:')), '淘汰只能发生在写入成功之后')
  assert.equal(backing.getItem('dsh-prompt-history.session:s0'), null, '最旧的会话键被淘汰')
  assert.notEqual(backing.getItem('dsh-prompt-history.session:s1'), null)
  assert.notEqual(backing.getItem('dsh-prompt-history.session:current'), null, '本次写入的键必须保留')
})

test('50. 多实例全局视图：各自写自己的会话日志，聚合时两条都在且回声按事件融合', () => {
  const storage = new MockStorage()
  const clock = new MockClock()
  const config: PromptHistoryConfig = {
    ...baseConfig, globalHistory: true, ignoreLeadingSpace: false, maxHistoryItems: 10,
  }
  // 多会话并存时每个 InputHistory 各 new 一个引擎，全部指向同一个全局键。
  const first = new PromptHistoryEngine(config, storage, clock)
  const second = new PromptHistoryEngine(config, storage, clock)
  first.switchSession('sess-first')
  second.switchSession('sess-second')

  // 两个实例都在 hydrate 之后才各自记录：内存环互相看不见对方的新增。
  first.recordPrompt('from first', 1000)
  second.recordPrompt('from second', 2000)

  // 旧实现：second 整环覆盖，first 的记录从存储里消失。
  assert.deepEqual(second.getHistory().map((r) => r.text), ['from first', 'from second'],
    '全局聚合视图从各会话日志读到两个实例的记录')
  assert.deepEqual(storage.load('sess-first').map((r) => r.text), ['from first'])
  assert.deepEqual(storage.load('sess-second').map((r) => r.text), ['from second'])

  // 回声把 seq 补到 first 的内存条目上：合并按同一事件对齐，不产生重复。
  first.supplementMessages([{ seq: 7, text: 'from first', time: 1000 }])
  const persisted = storage.load('sess-first')
  assert.equal(persisted.filter((r) => r.text === 'from first').length, 1, '同一条目的 seq 回声不得与盘上副本并存')
  assert.equal(persisted.find((r) => r.text === 'from first')?.seq, 7, '合并时采纳权威 seq')

  // 刷新后（新实例 hydrate）双方记录仍可读回。
  const restored = new PromptHistoryEngine(config, storage, clock)
  assert.deepEqual(restored.getHistory().map((r) => r.text), ['from first', 'from second'])
})

test('51. 双击 Esc 存的草稿先 trim：随后提交同文不得留下两条', () => {
  const clock = new MockClock()
  const engine = new PromptHistoryEngine(
    { ...baseConfig, globalHistory: false, ignoreLeadingSpace: false },
    new MockStorage(),
    clock,
  )
  engine.switchSession('sess-draft-trim')

  // 双击 Esc：第一次记时，第二次把带尾随换行的原始草稿存入历史。
  engine.onKeyDown({ key: 'Escape', currentDraft: 'fix the bug\n', isCaretOnFirstLine: true, isCaretOnLastLine: true })
  clock.advance(100)
  engine.onKeyDown({ key: 'Escape', currentDraft: 'fix the bug\n', isCaretOnFirstLine: true, isCaretOnLastLine: true })
  assert.deepEqual(engine.getHistory().map((r) => r.text), ['fix the bug'], '入库必须是 trim 后的文本')

  // 随后正常提交同一段提示词：相邻折叠，不得因换行差异变成两条。
  engine.recordPrompt('fix the bug')
  assert.equal(engine.getHistory().length, 1, '同一条提示词不得因换行差异重复')
})

test('52. 关闭跨会话记忆：多实例共享后只回收本实例会话来源，不搬运其他实例会话记录', () => {
  const storage = new MockStorage()
  const clock = new MockClock()
  const globalConfig = { ...baseConfig, globalHistory: true, ignoreLeadingSpace: false }
  // 多窗口并存：两个引擎共享同一个全局键。
  const first = new PromptHistoryEngine(globalConfig, storage, clock)
  const second = new PromptHistoryEngine(globalConfig, storage, clock)
  first.switchSession('sess-A')
  second.switchSession('sess-B')

  first.recordPrompt('written by A', 1000)
  // second 在 first 之后写入：first 的内存环里没有这条记录。
  second.recordPrompt('written by B', 2000)
  assert.deepEqual(second.getHistory().map((r) => r.text), ['written by A', 'written by B'])

  first.updateConfig({ globalHistory: false })

  const session = storage.load('sess-A').map((r) => r.text)
  assert.deepEqual(session, ['written by A'], '会话 A 只回收 A 的来源记录')
  assert.deepEqual(storage.load('sess-A').map((r) => r.text), ['written by A'], 'A 的会话日志保留 A 自己的记录')
  assert.deepEqual(storage.load('sess-B').map((r) => r.text), ['written by B'], 'B 的会话日志保留 B 自己的记录')
  assert.deepEqual(second.getHistory().map((r) => r.text), ['written by A', 'written by B'], '全局视图仍聚合双方历史')
})

test('53. 搜索面板打开期间历史变化：Enter 采纳屏幕高亮过的条目，不现算新快照', () => {
  const engine = new PromptHistoryEngine(baseConfig, new MockStorage(), new MockClock())
  engine.switchSession('sess-stale-search')
  engine.recordPrompt('a', 1000)
  engine.recordPrompt('b', 2000)
  engine.recordPrompt('c', 3000)

  const opened = engine.openSearch('')
  assert.equal(opened.type, 'show-panel')
  if (opened.type !== 'show-panel') return
  // 浮层渲染 c,b,a，高亮 0 指向 c。
  assert.equal(opened.snapshot.entries[opened.snapshot.hits[opened.snapshot.highlight] ?? -1]?.text, 'c')

  // 面板打开期间吸收新消息：只更新历史，不重绘浮层。
  engine.supplementMessages([{ seq: 9, text: 'd', time: 4000 }])

  assert.deepEqual(engine.acceptSearch(), { type: 'set-draft', text: 'c', caret: 'end' },
    '采纳的必须是屏幕上高亮的 c；现算快照会错误返回最新的 d')

  // 身份已不存在（面板打开期间容量缩容把显示过的条目挤掉）：恢复 origin 草稿，不静默无动作。
  const reopened = engine.openSearch('')
  assert.equal(reopened.type, 'show-panel')
  engine.supplementMessages([{ seq: 10, text: 'e', time: 5000 }])
  engine.updateConfig({ maxHistoryItems: 1 })
  assert.deepEqual(engine.acceptSearch(), { type: 'set-draft', text: '', caret: 'end' },
    '屏幕上显示过的条目已消失时不得改采纳新快照里的条目，必须恢复 origin 草稿')
  assert.equal(engine.getMode(), 'idle')
})

test('53b. 搜索面板打开期间条目被回声融合改写 time/seq：Enter 仍采纳同文本条目', () => {
  const engine = new PromptHistoryEngine(baseConfig, new MockStorage(), new MockClock())
  engine.switchSession('sess-accept-echo')
  engine.recordPrompt('echo target', 1000)

  const opened = engine.openSearch('origin text')
  assert.equal(opened.type, 'show-panel')
  // 面板打开期间吸收宿主回声：同一条目被重建并回填 seq/time，
  // 原先发布的 text/time/seq 三元组身份随即过期。
  engine.supplementMessages([{ seq: 7, text: 'echo target', time: 2000 }])

  assert.deepEqual(engine.acceptSearch(), { type: 'set-draft', text: 'echo target', caret: 'end' },
    '三元组身份过期后必须按 seq/文本回查到同一条目，不能静默 hide-panel')
})

test('54. Ctrl+R 搜索往返清除双击 Esc 待定态：取消后一次 Esc 不清空草稿', () => {
  const clock = new MockClock()
  const engine = new PromptHistoryEngine(baseConfig, new MockStorage(), clock)
  engine.switchSession('sess-escape-reset')
  engine.recordPrompt('earlier prompt', 1000)

  // 第一次 Esc（非空草稿）：只记时并提示，不清空。
  const first = engine.onKeyDown({ key: 'Escape', currentDraft: 'my draft', isCaretOnFirstLine: true, isCaretOnLastLine: true })
  assert.equal(first.handled, false)
  assert.deepEqual(first.action, { type: 'flash-hint', hintKey: 'esc.again' })

  // Ctrl+R 打开搜索，再 Esc 取消：往返期间待定计时必须被清除。
  const opened = engine.onKeyDown({ key: 'r', ctrlKey: true, currentDraft: 'my draft', isCaretOnFirstLine: true, isCaretOnLastLine: true })
  assert.equal(opened.action.type, 'show-panel')
  const cancelled = engine.onKeyDown({ key: 'Escape', currentDraft: '', isCaretOnFirstLine: true, isCaretOnLastLine: true })
  assert.deepEqual(cancelled.action, { type: 'set-draft', text: 'my draft', caret: 'end' })

  // 300ms 内再按 Esc：旧实现把第一次 Esc 计入窗口，直接判双击清空草稿。
  clock.advance(300)
  const next = engine.onKeyDown({ key: 'Escape', currentDraft: 'my draft', isCaretOnFirstLine: true, isCaretOnLastLine: true })
  assert.notDeepEqual(next.action, { type: 'set-draft', text: '', caret: 'start' },
    '搜索往返后的第一次 Esc 绝不能被判成双击')
  assert.deepEqual(next.action, { type: 'flash-hint', hintKey: 'esc.again' })
})

test('55. 回声对齐有方向且取最近候选：两次不同时刻的同文本提交不得被合并', () => {
  const engine = new PromptHistoryEngine(baseConfig, new MockStorage(), new MockClock())
  engine.switchSession('sess-echo-direction')

  engine.recordPrompt('继续', 1000, 1)
  engine.recordPrompt('其他', 2000)
  engine.recordPrompt('继续', 3000)

  const history = engine.getHistory()
  assert.equal(history.filter((r) => r.text === '继续').length, 2,
    '两次不同时刻的真实提交必须都保留')
  assert.deepEqual(history.map((r) => r.text), ['继续', '其他', '继续'])
  assert.equal(history[0]?.seq, 1, '先提交的那条保留自己的 seq')
  assert.equal(history[0]?.time, 1000, '旧条目的时间戳不得被后来的提交改掉')
  assert.equal(history[2]?.time, 3000)
})

test('56. supplementMessages 回声对齐同规则：更早的回声不得吞掉更晚的乐观条目', () => {
  const engine = new PromptHistoryEngine(baseConfig, new MockStorage(), new MockClock())
  engine.switchSession('sess-supp-echo-direction')
  engine.recordPrompt('继续', 3000)
  assert.equal(engine.getHistory()[0]?.seq, undefined)

  // 回放的旧回声（seq=2，时间 1000）早于乐观条目：不得对齐并改写它的 seq。
  engine.supplementMessages([{ seq: 2, text: '继续', time: 1000 }])
  assert.equal(engine.getHistory().length, 2, '更早的回声必须另立条目')
  assert.ok(engine.getHistory().some((r) => r.seq === 2 && r.time === 1000))

  // 真正的回声（seq=3，时间 3000）不早于乐观条目：对齐到它。
  engine.supplementMessages([{ seq: 3, text: '继续', time: 3000 }])
  const target = engine.getHistory().find((r) => r.time === 3000)
  assert.equal(target?.seq, 3, '同时间的回声必须对齐到乐观条目')
})

test('57. 引号块回声：宿主插入 Markdown 分隔空行后仍必须对齐同一条草稿', () => {
  const clock = new MockClock()
  const engine = new PromptHistoryEngine(
    { ...baseConfig, ignoreLeadingSpace: false },
    new MockStorage(),
    clock,
  )
  engine.switchSession('sess-quote-echo')

  // 草稿投影：引号节点的 getTextContent 只给 formatQuoteText，不带分隔空行。
  engine.recordPrompt('> qanswer', clock.wallClockNow())
  // 宿主回声：serializeDraftPrompt 在引号块后插入 QUOTE_SEPARATOR（两个换行）。
  engine.supplementMessages([{ seq: 1, text: '> q\n\nanswer', time: clock.wallClockNow() }])

  const history = engine.getHistory()
  assert.equal(history.length, 1, '同一条提示词不得因引号分隔空行留下两条')
  assert.equal(history[0]?.seq, 1, '回声的权威 seq 必须采纳到草稿条目上')
})

test('57b. ignoreLeadingSpace 的回声指纹：引号被重排后仍能识别并抑制', () => {
  const clock = new MockClock()
  const engine = new PromptHistoryEngine(
    { ...baseConfig, ignoreLeadingSpace: true },
    new MockStorage(),
    clock,
  )
  engine.switchSession('sess-quote-ignored')

  // 带前导空格的敏感提示词：草稿原文留给指纹，回声已被宿主 trim。
  engine.recordPrompt(' > qanswer')
  assert.equal(engine.getHistory().length, 0, '提交时当场拦截')

  engine.supplementMessages([{ seq: 1, text: '> q\n\nanswer', time: clock.wallClockNow() + 300 }])
  assert.equal(engine.getHistory().length, 0, '重排后的回声不得绕过前导空格隐私约定')
})

// ---------------------------------------------------------------------------
// PH-A-F01（PH-A-02/04/05）：隐私回声抑制护栏必须跨刷新、按会话/时间绑定且无固定容量漏放
// ---------------------------------------------------------------------------

test('9e. ignoreLeadingSpace 刷新/新实例后敏感回声仍不入库且 localStorage 无明文', () => {
  const backing = new MemoryLocalStorage()
  withLocalStorage(backing, () => {
    const clock = new MockClock()
    const cfg = { ...baseConfig, ignoreLeadingSpace: true, globalHistory: false }
    const e1 = new PromptHistoryEngine(cfg, DEFAULT_STORAGE, clock)
    e1.switchSession('s')
    e1.recordPrompt(' sk-secret')
    assert.equal(e1.getHistory().length, 0)
    const e2 = new PromptHistoryEngine(cfg, DEFAULT_STORAGE, clock)
    e2.switchSession('s')
    const echo = { seq: 1, text: 'sk-secret', time: clock.wallClockNow() + 300, leadingSpace: false }
    assert.equal(e2.supplementMessages([echo]), false, '新实例必须仍能抑制被忽略回声')
    assert.equal(e2.getHistory().length, 0)
    assert.equal(DEFAULT_STORAGE.load('s').length, 0)
    for (let i = 0; i < backing.length; i += 1) {
      const key = backing.key(i)
      assert.ok(key !== null)
      assert.equal(backing.getItem(key)?.includes('sk-secret') ?? false, false, `localStorage 键 ${key} 不得含被忽略正文`)
    }
  })
})

test('9f. 已挂载第二实例/另一标签页也能抑制同一忽略回声', () => {
  const backing = new MemoryLocalStorage()
  withLocalStorage(backing, () => {
    const clock = new MockClock()
    const cfg = { ...baseConfig, ignoreLeadingSpace: true, globalHistory: false }
    const e1 = new PromptHistoryEngine(cfg, DEFAULT_STORAGE, clock)
    const e2 = new PromptHistoryEngine(cfg, DEFAULT_STORAGE, clock)
    e1.switchSession('tab')
    e2.switchSession('tab')
    e1.recordPrompt(' sk-tab')
    assert.equal(e2.supplementMessages([{ seq: 1, text: 'sk-tab', time: clock.wallClockNow() + 200, leadingSpace: false }]), false)
    assert.equal(e2.getHistory().length, 0)
    assert.equal(DEFAULT_STORAGE.load('tab').length, 0)
  })
})

test('9g. 刷新后重放已忽略 seq 仍抑制，TTL 后同文新 seq 正常入库', () => {
  const backing = new MemoryLocalStorage()
  withLocalStorage(backing, () => {
    const clock = new MockClock()
    const cfg = { ...baseConfig, ignoreLeadingSpace: true, globalHistory: false }
    const e1 = new PromptHistoryEngine(cfg, DEFAULT_STORAGE, clock)
    e1.switchSession('s')
    e1.recordPrompt(' sk-refresh')
    e1.supplementMessages([{ seq: 1, text: 'sk-refresh', time: clock.wallClockNow() + 300, leadingSpace: false }])
    assert.equal(e1.getHistory().length, 0)
    clock.advance(10_500)
    const e2 = new PromptHistoryEngine(cfg, DEFAULT_STORAGE, clock)
    e2.switchSession('s')
    assert.equal(e2.supplementMessages([{ seq: 1, text: 'sk-refresh', time: clock.wallClockNow(), leadingSpace: false }]), false, '已确认忽略的事件身份不随 TTL 过期')
    assert.equal(e2.getHistory().length, 0)
    assert.equal(e2.supplementMessages([{ seq: 2, text: 'sk-refresh', time: clock.wallClockNow() + 1000, leadingSpace: false }]), true)
    assert.equal(e2.getHistory().length, 1)
    assert.equal(DEFAULT_STORAGE.load('s').length, 1)
  })
})

test('9h. 跨会话指纹隔离且同会话旧消息时间不匹配', () => {
  const backing = new MemoryLocalStorage()
  withLocalStorage(backing, () => {
    const clock = new MockClock()
    const cfg = { ...baseConfig, ignoreLeadingSpace: true, globalHistory: false }
    const engine = new PromptHistoryEngine(cfg, DEFAULT_STORAGE, clock)
    engine.switchSession('A')
    engine.recordPrompt(' secret')
    clock.advance(100)
    engine.switchSession('B')
    assert.equal(engine.supplementMessages([{ seq: 9, text: 'secret', time: clock.wallClockNow() - 60_000, leadingSpace: false }]), true)
    assert.deepEqual(engine.getHistory().map((r) => r.text), ['secret'])
    assert.equal(DEFAULT_STORAGE.load('B')[0]?.text, 'secret')
    engine.switchSession('A')
    assert.equal(engine.supplementMessages([{ seq: 9, text: 'secret', time: clock.wallClockNow() - 60_000, leadingSpace: false }]), true)
    assert.deepEqual(engine.getHistory().map((r) => r.text), ['secret'])
  })
})

test('9i. 201 轮忽略+回声后重放第一条仍抑制且不写盘', () => {
  const backing = new MemoryLocalStorage()
  withLocalStorage(backing, () => {
    const clock = new MockClock()
    const cfg = { ...baseConfig, ignoreLeadingSpace: true, globalHistory: false }
    const engine = new PromptHistoryEngine(cfg, DEFAULT_STORAGE, clock)
    engine.switchSession('s')
    let firstEchoTime = 0
    for (let i = 1; i <= 201; i += 1) {
      clock.advance(1)
      engine.recordPrompt(` secret-${i}`)
      const t = clock.wallClockNow()
      if (i === 1) firstEchoTime = t
      engine.supplementMessages([{ seq: i, text: `secret-${i}`, time: t, leadingSpace: false }])
      assert.equal(engine.getHistory().length, 0)
    }
    assert.equal(engine.supplementMessages([{ seq: 1, text: 'secret-1', time: firstEchoTime, leadingSpace: false }]), false)
    assert.equal(engine.getHistory().length, 0)
    assert.equal(DEFAULT_STORAGE.load('s').length, 0)
    assert.equal(backing.getItem('dsh-prompt-history.session:s'), null)
    const e2 = new PromptHistoryEngine(cfg, DEFAULT_STORAGE, clock)
    e2.switchSession('s')
    assert.equal(e2.supplementMessages([{ seq: 1, text: 'secret-1', time: firstEchoTime, leadingSpace: false }]), false)
    assert.equal(e2.getHistory().length, 0)
    clock.advance(20_000)
    assert.equal(e2.supplementMessages([{ seq: 202, text: 'fresh', time: clock.wallClockNow(), leadingSpace: false }]), true)
    assert.equal(e2.getHistory().length, 1)
  })
})

test('9j. 17 条未回显忽略提交后 s0 指纹不被淘汰', () => {
  const backing = new MemoryLocalStorage()
  withLocalStorage(backing, () => {
    const clock = new MockClock()
    const cfg = { ...baseConfig, ignoreLeadingSpace: true, globalHistory: false }
    const engine = new PromptHistoryEngine(cfg, DEFAULT_STORAGE, clock)
    engine.switchSession('s')
    for (let i = 0; i < 17; i += 1) engine.recordPrompt(` s${i}`)
    assert.equal(engine.getHistory().length, 0)
    assert.equal(engine.supplementMessages([{ seq: 1, text: 's0', time: clock.wallClockNow() + 300, leadingSpace: false }]), false)
    assert.equal(engine.getHistory().length, 0)
    assert.equal(engine.supplementMessages([{ seq: 17, text: 's16', time: clock.wallClockNow() + 400, leadingSpace: false }]), false)
    assert.equal(engine.getHistory().length, 0)
    assert.equal(backing.getItem('dsh-prompt-history.session:s'), null)
    clock.advance(20_000)
    assert.equal(engine.supplementMessages([{ seq: 18, text: 's0', time: clock.wallClockNow(), leadingSpace: false }]), true)
    assert.equal(engine.getHistory().length, 1)
  })
})

test('9k. 引号归一指纹跨刷新仍匹配且关闭再开不复用过期 pending', () => {
  const backing = new MemoryLocalStorage()
  withLocalStorage(backing, () => {
    const clock = new MockClock()
    const cfg = { ...baseConfig, ignoreLeadingSpace: true, globalHistory: false }
    const e1 = new PromptHistoryEngine(cfg, DEFAULT_STORAGE, clock)
    e1.switchSession('s')
    e1.recordPrompt(' > qanswer')
    const e2 = new PromptHistoryEngine(cfg, DEFAULT_STORAGE, clock)
    e2.switchSession('s')
    assert.equal(e2.supplementMessages([{ seq: 1, text: '> q\n\nanswer', time: clock.wallClockNow() + 300, leadingSpace: false }]), false)
    assert.equal(e2.getHistory().length, 0)
    const e3 = new PromptHistoryEngine(cfg, DEFAULT_STORAGE, clock)
    e3.switchSession('t')
    e3.recordPrompt(' sx')
    e3.updateConfig({ ignoreLeadingSpace: false })
    e3.updateConfig({ ignoreLeadingSpace: true })
    const e4 = new PromptHistoryEngine(cfg, DEFAULT_STORAGE, clock)
    e4.switchSession('t')
    assert.equal(e4.supplementMessages([{ seq: 1, text: 'sx', time: clock.wallClockNow() + 100, leadingSpace: false }]), true)
    assert.equal(e4.getHistory().length, 1)
  })
})

test('9l. 提交 20 秒后重开：迟到的旧回声回放仍被抑制且不落明文', () => {
  // 旧实现每次巡检按墙钟 TTL 丢弃 10 秒前的 pending：「提交后立刻关页、
  // 10 秒后重开」会让刷新后重读的旧消息以明文重新入库。
  const backing = new MemoryLocalStorage()
  withLocalStorage(backing, () => {
    const clock = new MockClock()
    const cfg = { ...baseConfig, ignoreLeadingSpace: true, globalHistory: false }
    const e1 = new PromptHistoryEngine(cfg, DEFAULT_STORAGE, clock)
    e1.switchSession('s')
    const submittedAt = clock.wallClockNow()
    e1.recordPrompt(' sk-secret')
    assert.equal(e1.getHistory().length, 0)

    clock.advance(20_000)
    const e2 = new PromptHistoryEngine(cfg, DEFAULT_STORAGE, clock)
    e2.switchSession('s')
    assert.equal(
      e2.supplementMessages([{ seq: 1, text: 'sk-secret', time: submittedAt, leadingSpace: false }]),
      false,
      '迟到回放的旧回声携带原始消息时间，仍必须命中提交时留下的指纹',
    )
    assert.equal(e2.getHistory().length, 0)
    assert.equal(DEFAULT_STORAGE.load('s').length, 0)
    for (let i = 0; i < backing.length; i += 1) {
      const key = backing.key(i)
      assert.ok(key !== null)
      assert.equal(backing.getItem(key)?.includes('sk-secret') ?? false, false, `localStorage 键 ${key} 不得含被忽略正文`)
    }
  })
})

test('9m. 无正 seq 的回声连续回放两次都被抑制且不写盘', () => {
  // 旧实现在第一次命中后无论 seq 多少都消费 pending；seq=0 又登记不了
  // suppressed 身份，于是巡检的第二次回放直接入库。
  const clock = new MockClock()
  const storage = new CountingStorage()
  const engine = new PromptHistoryEngine(
    { ...baseConfig, ignoreLeadingSpace: true, globalHistory: false },
    storage,
    clock,
  )
  engine.switchSession('s')
  engine.recordPrompt(' sk-zero')
  const echo = { seq: 0, text: 'sk-zero', time: clock.wallClockNow() + 100, leadingSpace: false }
  assert.equal(engine.supplementMessages([echo]), false, '第一次回放必须被抑制')
  assert.equal(engine.getHistory().length, 0)
  assert.equal(engine.supplementMessages([echo]), false, '同一回放的第二次仍必须被抑制')
  assert.equal(engine.getHistory().length, 0)
  assert.equal(storage.saveCalls, 0, '被抑制的回声不得写盘')
})

// ---------------------------------------------------------------------------
// PH-A-F02（PH-A-01）：全局历史按来源会话隔离去重，跨会话同文不得吞并
// ---------------------------------------------------------------------------

test('PH-A-01a 全局跨会话同文同 seq 都保留', () => {
  const storage = new MockStorage()
  const engine = new PromptHistoryEngine({ ...baseConfig, globalHistory: true }, storage, new MockClock())
  engine.switchSession('A')
  engine.supplementMessages([{ seq: 1, text: '继续', time: 1000 }])
  engine.switchSession('B')
  const mutated = engine.supplementMessages([{ seq: 1, text: '继续', time: 9000 }])
  assert.equal(mutated, true)
  const same = engine.getHistory().filter((r) => r.text === '继续')
  assert.equal(same.length, 2)
  assert.deepEqual(same.map((r) => r.time).sort((a, b) => a - b), [1000, 9000])
  assert.equal(storage.load('A').filter((r) => r.text === '继续').length, 1)
  assert.equal(storage.load('B').filter((r) => r.text === '继续').length, 1)
})

test('PH-A-01b 全局同文不同 seq 5 秒内不融合', () => {
  const engine = new PromptHistoryEngine({ ...baseConfig, globalHistory: true }, new MockStorage(), new MockClock())
  engine.switchSession('A')
  engine.supplementMessages([{ seq: 1, text: 'ok', time: 1000 }])
  engine.switchSession('B')
  engine.supplementMessages([{ seq: 2, text: 'ok', time: 1500 }])
  const same = engine.getHistory().filter((r) => r.text === 'ok')
  assert.equal(same.length, 2)
  assert.deepEqual(same.map((r) => r.time).sort((a, b) => a - b), [1000, 1500])
})

test('PH-A-01c 两引擎预 hydrate 写盘同文同 seq 保留两条', () => {
  const storage = new MockStorage()
  const cfg = { ...baseConfig, globalHistory: true }
  const a = new PromptHistoryEngine(cfg, storage, new MockClock())
  const b = new PromptHistoryEngine(cfg, storage, new MockClock())
  a.switchSession('A')
  b.switchSession('B')
  a.recordPrompt('继续', 1000, 1)
  b.recordPrompt('继续', 9000, 1)
  const disk = [...storage.load('A'), ...storage.load('B')].filter((r) => r.text === '继续')
  assert.equal(disk.length, 2)
  assert.deepEqual(disk.map((r) => r.time).sort((x, y) => x - y), [1000, 9000])
  assert.equal(a.getHistory().find((r) => r.text === '继续')?.time, 1000)
  const c = new PromptHistoryEngine(cfg, storage, new MockClock())
  c.switchSession('C')
  assert.equal(c.getHistory().filter((r) => r.text === '继续').length, 2)
})

test('PH-A-01d 全局跨会话同毫秒同文保留两条', () => {
  const engine = new PromptHistoryEngine({ ...baseConfig, globalHistory: true }, new MockStorage(), new MockClock())
  engine.switchSession('A')
  engine.supplementMessages([{ seq: 1, text: 'same', time: 1000 }])
  engine.switchSession('B')
  engine.supplementMessages([{ seq: 2, text: 'same', time: 1000 }])
  assert.equal(engine.getHistory().filter((r) => r.text === 'same').length, 2)
})

test('PH-A-01e recordPrompt 全局跨会话同文不折叠', () => {
  const storage = new MockStorage()
  const engine = new PromptHistoryEngine({ ...baseConfig, globalHistory: true }, storage, new MockClock())
  engine.switchSession('A')
  engine.recordPrompt('继续', 1000, 1)
  engine.switchSession('B')
  engine.recordPrompt('继续', 9000)
  assert.equal(engine.getHistory().filter((r) => r.text === '继续').length, 2)
  assert.equal(storage.load('A').filter((r) => r.text === '继续').length, 1)
  assert.equal(storage.load('B').filter((r) => r.text === '继续').length, 1)
  engine.recordPrompt('继续', 9500)
  const same = engine.getHistory().filter((r) => r.text === '继续')
  assert.equal(same.length, 2)
  assert.deepEqual(same.map((r) => r.time).sort((a, b) => a - b), [1000, 9500])
  assert.equal(storage.load('B').filter((r) => r.text === '继续').length, 1)
  assert.equal(storage.load('B').find((r) => r.text === '继续')?.time, 9500)
})

test('PH-A-01f 全局同会话乐观回声仍融合且相邻同文仍折叠', () => {
  const storage = new MockStorage()
  const engine = new PromptHistoryEngine({ ...baseConfig, globalHistory: true }, storage, new MockClock())
  engine.switchSession('A')
  engine.recordPrompt('x', 1000)
  engine.supplementMessages([{ seq: 5, text: 'x', time: 1300 }])
  const same = engine.getHistory().filter((r) => r.text === 'x')
  assert.equal(same.length, 1)
  assert.equal(same[0]?.seq, 5)
  engine.recordPrompt('x', 1500)
  assert.equal(engine.getHistory().filter((r) => r.text === 'x').length, 1)
  assert.equal(storage.load('A').filter((r) => r.text === 'x').length, 1)
})

test('PH-A-01g 旧无来源全局记录与新来源记录不同源不合并', () => {
  const storage = new MockStorage()
  storage.save([{ text: 'old', time: 1000, seq: 1 }])
  const engine = new PromptHistoryEngine({ ...baseConfig, globalHistory: true }, storage, new MockClock())
  engine.switchSession('A')
  assert.equal(engine.getHistory().length, 1)
  engine.recordPrompt('old', 9000, 1)
  assert.equal(engine.getHistory().filter((r) => r.text === 'old').length, 2)
  const sessionDisk = storage.load('A').filter((r) => r.text === 'old')
  assert.equal(sessionDisk.length, 1)
  assert.equal(sessionDisk[0]?.time, 9000)
  assert.deepEqual(storage.load().filter((r) => r.text === 'old').map((r) => r.time), [1000],
    '旧无来源全局归档保持原样，不与新会话日志合并或删除')
})

test('PH-A-01h 显式开启跨会话记忆才读取旧全局记录，重复 seq 不丢', () => {
  const storage = new MockStorage()
  const legacy: HistoryRecord[] = [
    { text: 'legacy-A', time: 1000, seq: 1 },
    { text: 'legacy-B', time: 2000, seq: 1 },
  ]
  storage.save(legacy)
  const engine = new PromptHistoryEngine({ ...baseConfig, globalHistory: false }, storage, new MockClock())
  engine.switchSession('fresh')
  assert.deepEqual(engine.getHistory(), [], '默认模式不读取旧全局键')
  assert.deepEqual(storage.load(), legacy, '默认模式不消费旧全局键')

  engine.updateConfig({ globalHistory: true })
  assert.deepEqual(engine.getHistory().map((r) => r.text), ['legacy-A', 'legacy-B'])
  assert.deepEqual(storage.load(), legacy, '显式开启后重复 seq 的旧记录仍完整保留')
})

test('PH-A-01i 开→关只回收本会话同文同 seq 记录，其他会话保留在全局归档', () => {
  const storage = new MockStorage()
  const cfg = { ...baseConfig, globalHistory: true }
  const a = new PromptHistoryEngine(cfg, storage, new MockClock())
  const b = new PromptHistoryEngine(cfg, storage, new MockClock())
  a.switchSession('sess-A')
  b.switchSession('sess-B')
  a.recordPrompt('same', 1000, 1)
  b.recordPrompt('same', 9000, 1)
  a.updateConfig({ globalHistory: false })
  const migrated = storage.load('sess-A')
  assert.equal(migrated.filter((r) => r.text === 'same').length, 1, '会话 A 只保留自己的同 seq 记录')
  assert.equal(storage.load('sess-B').filter((r) => r.text === 'same').length, 1, '会话 B 的日志也完整保留')
  assert.deepEqual(storage.load(), [], '新版本不把会话记录写到全局键')
  assert.equal(migrated.some((r) => r.sourceSessionId !== undefined || r.sourceWorkspaceId !== undefined), false)
  assert.equal(migrated[0]?.seq, 1, '本会话私环保留权威 seq 用于后续去重')
})

// ---------------------------------------------------------------------------
// PH-A-F03（PH-A-03）：折叠重复提交后，旧回声视为已消费，不因 >5 秒复活
// ---------------------------------------------------------------------------

test('PH-A-03a >5 秒折叠后旧回声不复活', () => {
  const storage = new MockStorage()
  const engine = new PromptHistoryEngine({ ...baseConfig, ignoreLeadingSpace: false }, storage, new MockClock())
  engine.switchSession('s')
  engine.recordPrompt('same', 1000)
  engine.supplementMessages([{ seq: 1, text: 'same', time: 1000 }])
  engine.recordPrompt('same', 11000)
  engine.supplementMessages([{ seq: 2, text: 'same', time: 11001 }])
  const mutated = engine.supplementMessages([{ seq: 1, text: 'same', time: 1000 }])
  assert.equal(mutated, false)
  const hist = engine.getHistory()
  assert.equal(hist.length, 1)
  assert.equal(hist[0]?.seq, 2)
  assert.equal(hist[0]?.time, 11001)
  assert.equal(storage.load('s').length, 1)
})

test('PH-A-03b 连续多次折叠旧回声都不复活', () => {
  const storage = new MockStorage()
  const engine = new PromptHistoryEngine({ ...baseConfig, ignoreLeadingSpace: false }, storage, new MockClock())
  engine.switchSession('s')
  engine.recordPrompt('same', 1000)
  engine.supplementMessages([{ seq: 1, text: 'same', time: 1000 }])
  engine.recordPrompt('same', 11000)
  engine.supplementMessages([{ seq: 2, text: 'same', time: 11001 }])
  engine.recordPrompt('same', 20000)
  engine.supplementMessages([{ seq: 3, text: 'same', time: 20001 }])
  assert.equal(engine.supplementMessages([{ seq: 1, text: 'same', time: 1000 }]), false)
  assert.equal(engine.supplementMessages([{ seq: 2, text: 'same', time: 11001 }]), false)
  const hist = engine.getHistory()
  assert.equal(hist.length, 1)
  assert.equal(hist[0]?.seq, 3)
  assert.equal(hist[0]?.time, 20001)
  assert.equal(storage.load('s').length, 1)
})

test('PH-A-03c 刷新后重放旧回声仍不复活', () => {
  const storage = new MockStorage()
  const cfg = { ...baseConfig, ignoreLeadingSpace: false }
  const engine = new PromptHistoryEngine(cfg, storage, new MockClock())
  engine.switchSession('s')
  engine.recordPrompt('same', 1000)
  engine.supplementMessages([{ seq: 1, text: 'same', time: 1000 }])
  engine.recordPrompt('same', 11000)
  engine.supplementMessages([{ seq: 2, text: 'same', time: 11001 }])
  const refreshed = new PromptHistoryEngine(cfg, storage, new MockClock())
  refreshed.switchSession('s')
  assert.equal(refreshed.supplementMessages([{ seq: 1, text: 'same', time: 1000 }]), false)
  const hist = refreshed.getHistory()
  assert.equal(hist.length, 1)
  assert.equal(hist[0]?.seq, 2)
  assert.equal(hist[0]?.time, 11001)
  assert.equal(storage.load('s').length, 1)
})

// ---------------------------------------------------------------------------
// 复验跟进（task-93）：全局历史关→开迁移必须给当前会话旧记录补来源
// ---------------------------------------------------------------------------

test('PH-A-01j 单会话旧记录关→开迁移后同会话回声融合且刷新无重复', () => {
  const backing = new MemoryLocalStorage()
  withLocalStorage(backing, () => {
    const clock = new MockClock()
    const cfg = { ...baseConfig, ignoreLeadingSpace: false, globalHistory: false }
    const engine = new PromptHistoryEngine(cfg, DEFAULT_STORAGE, clock)
    engine.switchSession('A')
    engine.recordPrompt('x', 1000)
    assert.equal(engine.getHistory().length, 1)

    engine.updateConfig({ globalHistory: true })
    assert.equal(engine.getHistory().length, 1)
    assert.equal(engine.getHistory()[0]?.sourceSessionId, 'A', '当前会话旧记录迁移到全局时必须归属当前会话来源')

    assert.equal(engine.supplementMessages([{ seq: 1, text: 'x', time: 1100 }]), true)
    assert.equal(engine.getHistory().length, 1, '同会话回声必须与迁移后的旧条目融合为一条')
    assert.equal(engine.getHistory()[0]?.seq, 1)
    assert.equal(engine.getHistory()[0]?.time, 1100)
    assert.equal(engine.getHistory()[0]?.sourceSessionId, 'A')
    assert.equal(DEFAULT_STORAGE.load('A').length, 1)
    assert.equal(DEFAULT_STORAGE.load('A')[0]?.time, 1100)
    assert.equal(DEFAULT_STORAGE.load('A')[0]?.seq, 1)
    assert.equal(DEFAULT_STORAGE.load().length, 0, '新版本不写全局缓存键')

    engine.recordPrompt('x', 2000)
    assert.equal(engine.getHistory().length, 1, '同会话相邻同文提交必须折叠为一条')
    assert.equal(engine.getHistory()[0]?.time, 2000)
    assert.equal(DEFAULT_STORAGE.load('A').length, 1)
    assert.equal(DEFAULT_STORAGE.load('A')[0]?.time, 2000)

    const refreshed = new PromptHistoryEngine({ ...cfg, globalHistory: true }, DEFAULT_STORAGE, clock)
    refreshed.switchSession('A')
    assert.equal(refreshed.getHistory().length, 1, '刷新后不得残留重复条目')
    assert.equal(refreshed.getHistory()[0]?.text, 'x')
    assert.equal(refreshed.getHistory()[0]?.time, 2000)
    assert.equal(refreshed.getHistory()[0]?.sourceSessionId, 'A')
  })
})

test('PH-A-01k 单会话旧记录关→开迁移后相邻同文直接折叠，跨会话同文仍独立', () => {
  const backing = new MemoryLocalStorage()
  withLocalStorage(backing, () => {
    const clock = new MockClock()
    const cfg = { ...baseConfig, ignoreLeadingSpace: false, globalHistory: false }
    const engine = new PromptHistoryEngine(cfg, DEFAULT_STORAGE, clock)
    engine.switchSession('A')
    engine.recordPrompt('same', 1000)
    engine.updateConfig({ globalHistory: true })
    engine.recordPrompt('same', 1500)
    assert.equal(engine.getHistory().filter((r) => r.text === 'same').length, 1)
    assert.equal(engine.getHistory()[0]?.time, 1500)
    assert.equal(engine.getHistory()[0]?.sourceSessionId, 'A')
    assert.equal(DEFAULT_STORAGE.load('A').filter((r) => r.text === 'same').length, 1)
    assert.equal(DEFAULT_STORAGE.load('A')[0]?.time, 1500)

    // 另一会话的同文仍是独立事件，不得因迁移来源归属而被吞并。
    engine.switchSession('B')
    engine.recordPrompt('same', 9000)
    const same = engine.getHistory().filter((r) => r.text === 'same')
    assert.equal(same.length, 2)
    assert.deepEqual(same.map((r) => r.time).sort((a, b) => a - b), [1500, 9000])
    assert.equal(DEFAULT_STORAGE.load('A').filter((r) => r.text === 'same').length, 1)
    assert.equal(DEFAULT_STORAGE.load('B').filter((r) => r.text === 'same').length, 1)
    assert.equal(DEFAULT_STORAGE.load().length, 0, '新版本不把跨会话记录写到全局键')
  })
})


test('R39-15a. 载入存储时 seq 强去重真的执行：同 seq 不同 time 合并为一条，保留较新时间与权威 seq', () => {
  // 第 19 条的第二次 supplementMessages 会被幂等短路提前 continue，永远到不了
  // sortAndClamp 的 seq 分支；这里用存储预置直接进入载入路径（switchSession → hydrate → sortAndClamp）。
  const storage = new MockStorage()
  storage.save([
    { text: '同一个事件', time: 1000, seq: 7 },
    { text: '同一个事件', time: 1500, seq: 7 },
  ], 'sess-seq-ring')
  const engine = new PromptHistoryEngine(baseConfig, storage, new MockClock())
  engine.switchSession('sess-seq-ring')

  const history = engine.getHistory()
  assert.equal(history.length, 1, '相同 seq 必须合并为一条')
  assert.equal(history[0]!.seq, 7, '合并后保留权威 seq')
  assert.equal(history[0]!.time, 1500, '合并后保留较新的时间戳')
})

test('R39-15b. 载入存储时无 seq 的同文本同时间戳记录按同一事件合并', () => {
  const storage = new MockStorage()
  storage.save([
    { text: '重复事件', time: 2000 },
    { text: '重复事件', time: 2000 },
  ], 'sess-text-ring')
  const engine = new PromptHistoryEngine(baseConfig, storage, new MockClock())
  engine.switchSession('sess-text-ring')

  assert.equal(engine.getHistory().length, 1, '同文本同时间戳必须合并为一条')
})

test('R39-16. 浏览中变更作用域与容量：退出浏览态，随后 ↓ 不得写回空串', () => {
  const engine = new PromptHistoryEngine(
    { ...baseConfig, maxHistoryItems: 20 },
    new MockStorage(),
    new MockClock(),
  )
  engine.switchSession('sess-browse-shrink')
  for (let index = 0; index < 5; index += 1) {
    engine.recordPrompt(`entry-${index}`, index + 1)
  }

  let current = ''
  for (let index = 0; index < 4; index += 1) {
    const res = engine.onKeyDown({
      key: 'ArrowUp',
      currentDraft: index === 0 ? 'my draft' : current,
      isCaretOnFirstLine: true,
      isCaretOnLastLine: true,
    })
    if (res.action.type === 'set-draft') current = res.action.text
  }
  assert.equal(current, 'entry-1', '已浏览到 step=4')

  engine.updateConfig({ globalHistory: true, maxHistoryItems: 2 })
  assert.equal(engine.getHistory().length, 2, '迁移分支内按新容量裁剪')

  const down = engine.onKeyDown({
    key: 'ArrowDown', currentDraft: current, isCaretOnFirstLine: true, isCaretOnLastLine: true,
  })
  assert.equal(engine.getMode(), 'idle', '作用域切换后主动退出浏览态，旧步进不再指向新共享环')
  assert.deepEqual(down, { handled: false, action: { type: 'none' } },
    '↓ 交还宿主且绝不写入空草稿')
})

test('R39-18. doubleEsc=false：Esc 完全交还宿主，不记待定态、不改历史', () => {
  const clock = new MockClock()
  const engine = new PromptHistoryEngine({ ...baseConfig, doubleEsc: false }, new MockStorage(), clock)
  engine.switchSession('sess-double-esc-off')
  engine.recordPrompt('existing prompt', 1000)

  // 非空草稿：一次、两次 Esc 都必须放行，不得提示也不得清空。
  for (let index = 0; index < 2; index += 1) {
    const res = engine.onKeyDown({
      key: 'Escape', currentDraft: 'my draft', isCaretOnFirstLine: true, isCaretOnLastLine: true,
    })
    assert.equal(res.handled, false)
    assert.deepEqual(res.action, { type: 'none' })
  }
  // 空草稿：两次 Esc 也不得打开搜索面板。
  for (let index = 0; index < 2; index += 1) {
    const res = engine.onKeyDown({
      key: 'Escape', currentDraft: '', isCaretOnFirstLine: true, isCaretOnLastLine: true,
    })
    assert.equal(res.handled, false)
    assert.deepEqual(res.action, { type: 'none' })
  }
  assert.equal(engine.getHistory().length, 1, '历史条数不变')
  assert.equal(engine.getMode(), 'idle', '不得打开搜索面板')

  // 待定态没有被写入：重新开启后第一次 Esc 仍是「第一次」，不会被误判成双击的第二次。
  engine.updateConfig({ doubleEsc: true })
  const first = engine.onKeyDown({
    key: 'Escape', currentDraft: 'my draft', isCaretOnFirstLine: true, isCaretOnLastLine: true,
  })
  assert.equal(first.handled, false)
  assert.deepEqual(first.action, { type: 'flash-hint', hintKey: 'esc.again' })

  // 对照组：doubleEsc=true 时空草稿双击确实会打开搜索。
  clock.advance(801)
  const emptyFirst = engine.onKeyDown({
    key: 'Escape', currentDraft: '', isCaretOnFirstLine: true, isCaretOnLastLine: true,
  })
  const emptySecond = engine.onKeyDown({
    key: 'Escape', currentDraft: '', isCaretOnFirstLine: true, isCaretOnLastLine: true,
  })
  assert.equal(emptyFirst.handled, false)
  assert.equal(emptySecond.handled, true)
  assert.equal(emptySecond.action.type, 'show-panel', '开启时空草稿双击打开搜索')
})

test('R39-20. MockStorage.load 与真实存储一致：每次返回新数组，外部改写不污染内部记录', () => {
  const storage = new MockStorage()
  storage.save([{ text: 'a', time: 1 }], 'sess-mock-load')

  const first = storage.load('sess-mock-load')
  const second = storage.load('sess-mock-load')
  assert.notEqual(first, second, '两次 load 不得是同一引用')
  ;(first as HistoryRecord[]).push({ text: 'polluted', time: 2 })
  assert.deepEqual(storage.load('sess-mock-load').map((r) => r.text), ['a'], '外部改写不得污染内部记录')

  const globalFirst = storage.load()
  const globalSecond = storage.load()
  assert.notEqual(globalFirst, globalSecond, '全局键同样每次返回新数组')
})
