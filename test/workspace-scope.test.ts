import test from 'node:test'
import assert from 'node:assert/strict'
import {
  PromptHistoryEngine,
  type EngineClock,
  type HistoryRecord,
  type StorageDriver,
} from '../src/client/history-engine.ts'
import { DEFAULT_PREFS, normalizePrefs } from '../src/client/prefs.ts'
import {
  bindWorkspaces,
  getWorkspaceSnapshot,
  subscribeWorkspaces,
  workspaceIdOf,
  workspaceMembershipOf,
  type WorkspaceSnapshotLike,
} from '../src/client/workspace-context.ts'

class MemoryStorage implements StorageDriver {
  private readonly stores = new Map<string, HistoryRecord[]>()
  private key(scope?: string): string {
    return scope !== undefined && scope !== '' ? `session:${scope}` : 'global'
  }
  load(scope?: string): readonly HistoryRecord[] {
    return structuredClone(this.stores.get(this.key(scope)) ?? [])
  }
  save(records: readonly HistoryRecord[], scope?: string): boolean {
    this.stores.set(this.key(scope), structuredClone([...records]))
    return true
  }
  remove(scope: string): void {
    this.stores.delete(this.key(scope))
  }
  listSessions(): ReadonlyArray<{ readonly sessionId: string; readonly records: readonly HistoryRecord[] }> {
    return [...this.stores.entries()]
      .filter(([key]) => key.startsWith('session:'))
      .map(([key, records]) => ({ sessionId: key.slice('session:'.length), records: structuredClone(records) }))
  }
}

class TestClock implements EngineClock {
  mono = 1000
  wall = 1_700_000_000_000
  monotonicNow(): number { return this.mono }
  wallClockNow(): number { return this.wall }
  advance(ms: number): void { this.mono += ms; this.wall += ms }
}

const base = {
  historyEnabled: true,
  maxHistoryItems: 20,
  doubleEsc: true,
  fuzzyMatch: true,
  ignoreLeadingSpace: false,
}

test('默认偏好是同一工作区共享；历史作用域与旧布尔镜像同源', () => {
  assert.equal(DEFAULT_PREFS.historyScope, 'workspace')
  assert.equal(DEFAULT_PREFS.globalHistory, false)
  assert.equal(normalizePrefs({}).historyScope, 'workspace')
  assert.equal(normalizePrefs({ historyScope: 'session' }).historyScope, 'session')
  assert.equal(normalizePrefs({ historyScope: 'global' }).historyScope, 'global')
  assert.equal(normalizePrefs({ globalHistory: true }).historyScope, 'global')
})

test('工作区模式：同工作区成员会话共享上下键视图，跨工作区严格隔离，搜索私环保持本会话', () => {
  const storage = new MemoryStorage()
  const engine = new PromptHistoryEngine({ ...base, historyScope: 'workspace' }, storage, new TestClock())

  engine.switchSession('session-a', 'workspace-1', ['session-a', 'session-b'])
  engine.recordPrompt('alpha from A', 1000, 1)
  assert.deepEqual(engine.getHistory().map((r) => r.text), ['alpha from A'])

  engine.switchSession('session-b', 'workspace-1', ['session-a', 'session-b'])
  assert.deepEqual(engine.getHistory().map((r) => r.text), ['alpha from A'], '同工作区成员会话共享上下键视图')
  assert.deepEqual(engine.getSessionHistory(), [], '会话 B 搜自己的历史时仍为空')
  engine.recordPrompt('beta from B', 2000, 1)
  assert.deepEqual(engine.getHistory().map((r) => r.text), ['alpha from A', 'beta from B'], '同 seq 不同会话不能互吞')
  assert.deepEqual(engine.getSessionHistory().map((r) => r.text), ['beta from B'])

  engine.switchSession('session-c', 'workspace-2', ['session-c'])
  assert.deepEqual(engine.getHistory(), [], '另一个工作区的视图不含 workspace-1 的记录')
  engine.recordPrompt('gamma from C', 3000, 1)
  assert.deepEqual(engine.getHistory().map((r) => r.text), ['gamma from C'])

  engine.switchSession('session-a', 'workspace-1', ['session-a', 'session-b'])
  assert.deepEqual(engine.getHistory().map((r) => r.text), ['alpha from A', 'beta from B'])
  assert.deepEqual(engine.getSessionHistory().map((r) => r.text), ['alpha from A'])

  assert.deepEqual(storage.load('session-a').map((r) => r.text), ['alpha from A'])
  assert.deepEqual(storage.load('session-b').map((r) => r.text), ['beta from B'])
  assert.deepEqual(storage.load('session-c').map((r) => r.text), ['gamma from C'])
  assert.deepEqual(storage.load(), [], '新版本不写共享缓存副本；全局旧归档才用 global 键')
})

test('工作区未解析或旧宿主无 workspaces 服务：只显示当前会话，成员列表就绪后无损聚合', () => {
  const storage = new MemoryStorage()
  storage.save([{ text: 'existing from older session', time: 1000, seq: 1 }], 'older-session')

  const engine = new PromptHistoryEngine({ ...base, historyScope: 'workspace' }, storage, new TestClock())
  engine.switchSession('session-a', null)
  engine.recordPrompt('before workspace known', 2000, 1)
  assert.deepEqual(engine.getHistory().map((r) => r.text), ['before workspace known'], '未知工作区时只显示当前会话')
  assert.deepEqual(engine.getSessionHistory().map((r) => r.text), ['before workspace known'])

  engine.switchSession('session-a', 'workspace-1', ['older-session', 'session-a'])
  assert.deepEqual(
    engine.getHistory().map((r) => r.text),
    ['existing from older session', 'before workspace known'],
    '宿主解析出工作区与成员后，无损聚合全部成员会话日志',
  )
  assert.deepEqual(storage.load('session-a').map((r) => r.text), ['before workspace known'])
  assert.deepEqual(storage.load('older-session').map((r) => r.text), ['existing from older session'])
})

test('双击 Esc 与 Ctrl+R 历史搜索始终只含当前会话记录，上下键仍按工作区/全局共享', () => {
  for (const historyScope of ['workspace', 'global'] as const) {
    const clock = new TestClock()
    const engine = new PromptHistoryEngine({ ...base, historyScope }, new MemoryStorage(), clock)
    engine.switchSession('session-old', 'workspace-1', ['session-old', 'session-current'])
    engine.recordPrompt('old other prompt', 1000, 1)
    engine.switchSession('session-current', 'workspace-1', ['session-old', 'session-current'])
    engine.recordPrompt('current alpha', 2000, 1)
    engine.recordPrompt('current beta', 3000, 2)

    assert.deepEqual(
      engine.getHistory().map((r) => r.text),
      ['old other prompt', 'current alpha', 'current beta'],
      `${historyScope} 模式下上下键应看到共享历史`,
    )

    const up = engine.onKeyDown({ key: 'ArrowUp', currentDraft: '', isCaretOnFirstLine: true, isCaretOnLastLine: true })
    assert.equal(up.handled, true)
    assert.equal(up.action.type === 'set-draft' ? up.action.text : '', 'current beta')

    // 空草稿双击 Esc 打开列表：只列当前会话自己的两条
    engine.onKeyDown({ key: 'Escape', currentDraft: '', isCaretOnFirstLine: true, isCaretOnLastLine: true })
    clock.advance(100)
    const opened = engine.onKeyDown({ key: 'Escape', currentDraft: '', isCaretOnFirstLine: true, isCaretOnLastLine: true })
    assert.equal(opened.action.type, 'show-panel')
    if (opened.action.type === 'show-panel') {
      assert.deepEqual(
        opened.action.snapshot.entries.map((r) => r.text),
        ['current alpha', 'current beta'],
        `${historyScope} 模式下双击 Esc 列表绝不能混入其他会话`,
      )
      assert.ok(opened.action.snapshot.hits.every((index) => (opened.action.type === 'show-panel'
        ? opened.action.snapshot.entries[index]?.text?.startsWith('current')
        : false)))
    }
    engine.cancelSearch()

    const ctrlR = engine.onKeyDown({ key: 'r', ctrlKey: true, currentDraft: 'alpha', isCaretOnFirstLine: true, isCaretOnLastLine: true })
    assert.equal(ctrlR.action.type, 'show-panel')
    if (ctrlR.action.type === 'show-panel') {
      assert.deepEqual(ctrlR.action.snapshot.entries.map((r) => r.text), ['current alpha', 'current beta'])
      assert.equal(ctrlR.action.snapshot.entries.some((r) => r.text === 'old other prompt'), false)
    }
  }
})

test('只有当前会话有记录时才允许双击 Esc 打开列表；共享视图有别人的历史也不算', () => {
  const clock = new TestClock()
  const engine = new PromptHistoryEngine({ ...base, historyScope: 'workspace' }, new MemoryStorage(), clock)
  engine.switchSession('other', 'workspace-1', ['other', 'fresh'])
  engine.recordPrompt('other only', 1000, 1)
  engine.switchSession('fresh', 'workspace-1', ['other', 'fresh'])
  assert.equal(engine.getHistory().length, 1, '上下键能看到工作区成员历史')
  engine.onKeyDown({ key: 'Escape', currentDraft: '', isCaretOnFirstLine: true, isCaretOnLastLine: true })
  clock.advance(100)
  const second = engine.onKeyDown({ key: 'Escape', currentDraft: '', isCaretOnFirstLine: true, isCaretOnLastLine: true })
  assert.equal(second.action.type, 'none', '当前会话没有自己的历史时不打开空列表')
  assert.equal(second.handled, false)
})

test('三态互切无损且只换视图：session / workspace / global 都是同一批会话日志的不同聚合', () => {
  const storage = new MemoryStorage()
  const engine = new PromptHistoryEngine({ ...base, historyScope: 'session' }, storage, new TestClock())

  engine.switchSession('session-a', 'workspace-1', ['session-a'])
  engine.recordPrompt('from session mode', 1000, 1)
  engine.updateConfig({ historyScope: 'workspace' })
  assert.deepEqual(engine.getHistory().map((r) => r.text), ['from session mode'])
  assert.deepEqual(storage.load('session-a').map((r) => r.text), ['from session mode'])

  engine.switchSession('session-b', 'workspace-2', ['session-b'])
  assert.deepEqual(engine.getHistory(), [], 'workspace-2 视图不含 workspace-1')
  engine.updateConfig({ historyScope: 'global' })
  assert.deepEqual(engine.getHistory().map((r) => r.text), ['from session mode'],
    '全局视图聚合全部已有会话日志，即使当前在另一个空工作区')
  engine.recordPrompt('from global B', 2000, 1)
  engine.switchSession('session-c', 'workspace-1', ['session-a', 'session-c'])
  assert.deepEqual(engine.getHistory().map((r) => r.text), ['from session mode', 'from global B'],
    '全局模式跨工作区共享所有会话日志')

  engine.updateConfig({ historyScope: 'workspace' })
  assert.deepEqual(engine.getHistory().map((r) => r.text), ['from session mode'],
    '工作区视图只聚合 workspace-1 成员日志，不含 workspace-2 的 B')
  engine.switchSession('session-b', 'workspace-2', ['session-b'])
  assert.deepEqual(engine.getHistory().map((r) => r.text), ['from global B'])

  engine.updateConfig({ historyScope: 'session' })
  assert.deepEqual(engine.getHistory().map((r) => r.text), ['from global B'], 'session 视图回到 B 自己的日志')
  assert.deepEqual(storage.load('session-a').map((r) => r.text), ['from session mode'])
  assert.deepEqual(storage.load('session-b').map((r) => r.text), ['from global B'],
    '切换只换视图，不删除或改写任何会话日志')
})

test('全局视图兼容旧版单一全局键归档：显式全局范围可读，默认工作区/会话范围不读', () => {
  const storage = new MemoryStorage()
  storage.save([{ text: 'legacy global archive', time: 1000 }])
  const sessionScoped = new PromptHistoryEngine({ ...base, historyScope: 'workspace' }, storage, new TestClock())
  sessionScoped.switchSession('session-a', 'workspace-1', ['session-a'])
  assert.deepEqual(sessionScoped.getHistory(), [], '默认工作区视图不自动读取旧全局键')

  const engine = new PromptHistoryEngine({ ...base, historyScope: 'global' }, storage, new TestClock())
  engine.switchSession('session-a', 'workspace-1', ['session-a'])
  assert.deepEqual(engine.getHistory().map((r) => r.text), ['legacy global archive'], '显式全局模式保留旧归档兼容')
  engine.recordPrompt('new session prompt', 2000, 1)
  assert.deepEqual(storage.load().map((r) => r.text), ['legacy global archive'],
    '新记录写入会话日志，不覆盖或污染旧全局归档')
})

test('工作区成员解析与订阅：只信 workspaceId + sessionIds，快照缺失/畸形返回 null，解绑后不再通知', () => {
  let snapshot: WorkspaceSnapshotLike = {
    items: [
      { workspaceId: 'ws-a', sessionIds: ['s1', 's2'] },
      { workspaceId: 'ws-b', sessionIds: ['s3'] },
    ],
  }
  let listeners: Array<() => void> = []
  const source = {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.push(listener)
      return () => { listeners = listeners.filter((entry) => entry !== listener) }
    },
  }
  assert.equal(workspaceIdOf(snapshot, 's2'), 'ws-a')
  assert.deepEqual(workspaceMembershipOf(snapshot, 's2'), { workspaceId: 'ws-a', sessionIds: ['s1', 's2'] })
  assert.equal(workspaceIdOf(snapshot, 's3'), 'ws-b')
  assert.equal(workspaceIdOf(snapshot, 'missing'), null)
  assert.equal(workspaceIdOf(undefined, 's2'), null)
  assert.equal(workspaceIdOf({ items: [{ workspaceId: '', sessionIds: ['s2'] }] }, 's2'), null)
  assert.equal(workspaceIdOf({ items: [{ workspaceId: 'ws-x', sessionIds: 's2' as unknown as string[] }] }, 's2'), null)

  let notifications = 0
  const off = subscribeWorkspaces(() => { notifications += 1 })
  const unbind = bindWorkspaces(source)
  assert.equal(workspaceIdOf(getWorkspaceSnapshot(), 's3'), 'ws-b')
  snapshot = { items: [{ workspaceId: 'ws-c', sessionIds: ['s3'] }] }
  for (const listener of [...listeners]) listener()
  assert.equal(notifications, 2, '绑定通知一次 + 后续快照变化一次')
  assert.equal(workspaceIdOf(getWorkspaceSnapshot(), 's3'), 'ws-c')

  unbind()
  assert.equal(getWorkspaceSnapshot(), undefined)
  assert.equal(listeners.length, 0, '解绑必须退订宿主列表源')
  snapshot = { items: [{ workspaceId: 'ws-d', sessionIds: ['s3'] }] }
  assert.equal(notifications, 3, '解绑时通知一次清理，之后不再收到陈旧快照变化')
  off()
})
