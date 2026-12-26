/**
 * feedback.ts 的提示 pill 行为：live region 语义与 800ms 生命周期归属。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { disposeFeedback, flashCopied } from '../src/client/feedback.ts'
import { T } from '../src/client/i18n.ts'

/** 最小 DOM 复刻：只实现 feedback.ts 真正用到的那几个接口。 */
class FakeEl {
  readonly tagName: string
  children: FakeEl[] = []
  parent: FakeEl | null = null
  attrs: Record<string, string> = {}
  textContent = ''
  style: Record<string, string> = {}
  constructor(tag: string) { this.tagName = tag.toUpperCase() }
  appendChild(child: FakeEl): FakeEl {
    child.parent = this
    this.children.push(child)
    return child
  }
  setAttribute(name: string, value: string): void { this.attrs[name] = String(value) }
  remove(): void {
    if (this.parent === null) return
    this.parent.children = this.parent.children.filter((c) => c !== this)
    this.parent = null
  }
}

interface FakeDocument {
  body: FakeEl
  createElement: (tag: string) => FakeEl
  /** 尚未触发的定时器：id → 回调（window.setTimeout 的假实现）。 */
  timers: Map<number, () => void>
  /** 被 clearTimeout 取消的定时器 id，按调用顺序。 */
  clearedTimers: number[]
}

/** 手动触发一个尚未到点的定时器，并把它从登记表里摘掉（模拟真实到点）。 */
function fireTimer(doc: FakeDocument, id: number): void {
  const fn = doc.timers.get(id)
  assert.ok(fn !== undefined, `定时器 ${id} 必须仍登记在案`)
  doc.timers.delete(id)
  fn()
}

function withFakeDom<T>(run: (doc: FakeDocument) => T): T {
  const g = globalThis as unknown as Record<string, unknown>
  const saved = { document: g.document, window: g.window }
  const body = new FakeEl('body')
  // 定时器假实现：只登记回调，由用例显式触发或由 dispose 清理。
  const timers = new Map<number, () => void>()
  const clearedTimers: number[] = []
  let nextTimer = 1
  const doc: FakeDocument = {
    body,
    timers,
    clearedTimers,
    createElement: (tag) => new FakeEl(tag),
  }
  g.document = doc
  g.window = {
    innerWidth: 1200,
    setTimeout: (fn: () => void): number => {
      const id = nextTimer++
      timers.set(id, fn)
      return id
    },
    clearTimeout: (id: number): void => {
      clearedTimers.push(id)
      timers.delete(id)
    },
  }
  const restore = (): void => {
    // 让仍未到点的假定时器「自然到点」：pill 回调会把自己从模块级登记表里
    // 出清，避免 Set 跨用例残留（真实浏览器里 800ms 后本来就会发生）。
    for (const [id, fn] of [...timers]) {
      timers.delete(id)
      fn()
    }
    g.document = saved.document
    g.window = saved.window
  }
  try {
    const result = run(doc)
    restore()
    return result
  } catch (error) {
    restore()
    throw error
  }
}

test('提示 pill 是 live region：默认 polite，错误提示 assertive', () => {
  withFakeDom((doc) => {
    flashCopied(null, T('pill.insertDenied'), true)
    const urgent = doc.body.children.find((c) => c.textContent === T('pill.insertDenied'))
    assert.ok(urgent !== undefined, '错误提示必须出现')
    assert.equal(urgent.attrs.role, 'alert', '错误提示必须是 alert')
    assert.equal(urgent.attrs['aria-live'], 'assertive', '错误提示必须立即播报')
    disposeFeedback()

    flashCopied()
    const normal = doc.body.children.find((c) => c.textContent === T('pill.copied'))
    assert.ok(normal !== undefined, '默认文案提示必须出现')
    assert.equal(normal.attrs.role, 'status', '普通提示必须是 status')
    assert.equal(normal.attrs['aria-live'], 'polite', '普通提示礼貌播报')
    disposeFeedback()
  })
})

test('读剪贴板被拒的 pasteDenied 使用 alert/assertive（默认 polite 保持不变）', () => {
  withFakeDom((doc) => {
    flashCopied(null, T('pill.pasteDenied'), true)
    const urgent = doc.body.children.find((c) => c.textContent === T('pill.pasteDenied'))
    assert.ok(urgent !== undefined, '拒绝提示必须出现')
    assert.equal(urgent.attrs.role, 'alert', '读剪贴板被拒属于错误级提示')
    assert.equal(urgent.attrs['aria-live'], 'assertive', '读剪贴板被拒必须立即播报')
    disposeFeedback()
    flashCopied(null, T('pill.pasteDenied'))
    const polite = doc.body.children.find((c) => c.textContent === T('pill.pasteDenied'))
    assert.ok(polite !== undefined)
    assert.equal(polite.attrs.role, 'status', '默认仍为 polite，证明只改拒绝调用点')
    assert.equal(polite.attrs['aria-live'], 'polite')
    disposeFeedback()
  })
})

test('提示 pill 的 800ms 定时器有生命周期归属：到点移除节点，disposeFeedback 清定时器并移除节点', () => {
  // 到点路径：节点被移除，登记条目同步出清（dispose 不再取消已触发的定时器）。
  withFakeDom((doc) => {
    flashCopied()
    const pill = doc.body.children.find((c) => c.textContent === T('pill.copied'))
    assert.ok(pill !== undefined, '提示 pill 必须挂到 body')
    assert.equal(doc.timers.size, 1, '每个 pill 必须有且只有一个移除定时器')
    const [id] = [...doc.timers.keys()]
    assert.ok(id !== undefined, '必须能取到定时器 id')
    fireTimer(doc, id)
    assert.equal(doc.body.children.includes(pill), false, '到点必须移除 pill')
    disposeFeedback()
    assert.deepEqual(doc.clearedTimers, [], '已触发的定时器不得再被 dispose 取消')
  })

  // 未到点路径：dispose 必须取消定时器并移除仍在显示的节点。
  withFakeDom((doc) => {
    flashCopied()
    const pill = doc.body.children.find((c) => c.textContent === T('pill.copied'))
    assert.ok(pill !== undefined, '提示 pill 必须挂到 body')
    disposeFeedback()
    assert.equal(doc.body.children.includes(pill), false, 'dispose 必须移除仍在显示的 pill')
    assert.equal(doc.timers.size, 0, 'dispose 必须清掉 pill 的定时器')
    assert.equal(doc.clearedTimers.length, 1, '必须通过 clearTimeout 取消定时器')
  })
})
