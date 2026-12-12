import test from 'node:test'
import assert from 'node:assert/strict'
import {
  PromptHistoryEngine,
  type EngineClock,
  type HistoryRecord,
  type PromptHistoryConfig,
  type StorageDriver,
} from '../src/client/history-engine.ts'
import { promptMessage } from '../src/client/nodes.ts'

class MockStorage implements StorageDriver {
  records: HistoryRecord[] = []
  private stores: Map<string, HistoryRecord[]> = new Map()

  load(scope?: string): readonly HistoryRecord[] {
    if (!scope) return this.records
    return this.stores.get(scope) ?? []
  }

  save(records: readonly HistoryRecord[], scope?: string): void {
    if (!scope) {
      this.records = [...records]
    } else {
      this.stores.set(scope, [...records])
    }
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
  assert.equal(engine.getHistory()[0].text, 'my prompt')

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
  // 持久化存储同步更新
  assert.equal(storage.records.length, 3)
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
  assert.equal(engine.getHistory()[0].text, 'public prompt', '带前导空格的敏感词绝不进入历史')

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
  assert.equal(engine.getHistory()[0].text, 'prompt in session A - 1')
  assert.equal(engine.getHistory()[1].text, 'prompt in session A - 2')

  // 模拟页面刷新（全新 engine 挂载同一 storage）
  const restoredEngine = new PromptHistoryEngine(baseConfig, storage, clock)
  restoredEngine.switchSession('sess-a')
  assert.equal(restoredEngine.getHistory().length, 2, '刷新重载后切入会话 A 应从 Storage 还原历史')
  assert.equal(restoredEngine.getHistory()[1].text, 'prompt in session A - 2')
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
  assert.equal(engine.getHistory()[0].text, multilineCode, '多行 SQL 提示词绝无截断且换行符完整保全')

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

test('15. 旧版全局数据平滑迁移：全新会话不被污染，老会话按需继承旧版 global 存储记录', () => {
  const storage = new MockStorage()
  const clock = new MockClock()

  // 模拟旧版本用户此前在 global 存储中的 3 条记录
  storage.save([
    { text: 'legacy prompt 1', time: 1000 },
    { text: 'legacy prompt 2', time: 2000 },
    { text: 'legacy prompt 3', time: 3000 },
  ]) // 无 scope = 写入全局旧存储

  const engine = new PromptHistoryEngine(baseConfig, storage, clock)

  // 1. 打开一个全新空白会话（宿主无历史消息）
  engine.switchSession('sess-brand-new')
  assert.equal(engine.getHistory().length, 0, '全新会话切入时历史保持纯净空白，绝不被旧全局历史污染！')
  assert.equal(storage.load('sess-brand-new').length, 0, '全新会话存储也保持为空')

  // 2. 打开一个宿主已有消息的老会话
  engine.switchSession('sess-legacy-user')
  const inherited = engine.inheritLegacyGlobalIfEligible(true)
  assert.equal(inherited, true, '检测到老会话且本地无存储，触发无损继承')
  assert.equal(engine.getHistory().length, 3, '从旧版 global 存储成功平滑继承历史记录')
  assert.equal(engine.getHistory()[0].text, 'legacy prompt 1')
  assert.equal(engine.getHistory()[2].text, 'legacy prompt 3')

  // 并且该继承被沉淀到了该 session 的独立存储中
  assert.equal(storage.load('sess-legacy-user').length, 3, '已沉淀到该会话的本地存储')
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
  assert.equal(history[0].text, 'earliest message', '最旧的消息排在 index 0')
  assert.equal(history[1].text, 'middle message', '中间消息排在 index 1')
  assert.equal(history[2].text, 'newer message', '最新的消息排在末尾 index 2')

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
  assert.equal(engine.getHistory()[0].text, 'msg 2')
  assert.equal(engine.getHistory()[2].text, 'msg 4')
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
  assert.equal(history[0].text, '继续')
  assert.equal(history[0].time, 1000)
  assert.equal(history[1].text, '写点代码')
  assert.equal(history[1].time, 2000)
  assert.equal(history[2].text, '继续')
  assert.equal(history[2].time, 3000)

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
  assert.equal(history[0].seq, 10)
})

test('20. 本地乐观提交（无 seq）与服务端回声（带 seq）精准对齐合并', () => {
  const clock = new MockClock()
  const engine = new PromptHistoryEngine(baseConfig, new MockStorage(), clock)
  engine.switchSession('sess-optimistic-reconcile')

  // 1. 用户按下 Enter，本地立刻乐观记录（时间戳为 1700000000000，无 seq）
  engine.recordPrompt('启动自动化任务', 1700000000000)
  assert.equal(engine.getHistory().length, 1)
  assert.equal(engine.getHistory()[0].seq, undefined)

  // 2. 800ms 后，服务端返回正式会话事件（seq=88，真实时间戳 1700000000100）
  clock.advance(800)
  const mutated = engine.supplementMessages([
    { seq: 88, text: '启动自动化任务', time: 1700000000100 },
  ])

  // 3. 应就地合并对齐，而不是当作两条不同提示词添加
  assert.equal(mutated, true)
  const history = engine.getHistory()
  assert.equal(history.length, 1, '乐观记录与服务端回声成功合并为一条')
  assert.equal(history[0].seq, 88, '权威 seq 成功填充')
  assert.equal(history[0].time, 1700000000100, '时间戳精准校准为服务端时间')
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

  // 搜索态下再按 Ctrl+R：循环切换到下一个历史匹配
  const resR2 = engine.onKeyDown({
    key: 'r',
    ctrlKey: true,
    currentDraft: '',
    isCaretOnFirstLine: true,
    isCaretOnLastLine: true,
  })
  assert.equal(resR2.handled, true)
  assert.equal(resR2.action.type, 'show-panel')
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

test('updateConfig 关掉 globalHistory 时把会话键已有记录并入，不静默覆盖', () => {
  const clock = new MockClock()
  const storage = new MockStorage()
  // 全局键里有一条；某个会话键里有另一条（模拟该会话之前留下的历史）
  storage.save([{ text: 'global only', time: 1, seq: 1 }])
  storage.save([{ text: 'session only', time: 2, seq: 2 }], 'session-a')

  const engine = new PromptHistoryEngine({ ...baseConfig, globalHistory: true }, storage, clock)
  engine.switchSession('session-a')

  // 关闭跨会话记忆：旧实现会把 this.history（此刻是全局列表）写进会话键，
  // 覆盖掉会话原有的 'session only'。修复后两条都要在。
  engine.updateConfig({ globalHistory: false })

  const texts = engine.getHistory().map((r) => r.text)
  assert.ok(texts.includes('global only'), '全局记录不能被丢弃')
  assert.ok(texts.includes('session only'), '会话键原有记录不能被全局列表覆盖')
  // 关掉跨会话记忆后全局键必须被清空，否则下次再打开会读到上一轮的残留。
  assert.deepEqual([...storage.records], [], '关→关后全局键应已清空')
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

