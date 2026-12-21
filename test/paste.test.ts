/**
 * paste.ts：右键粘贴的写入与反馈。
 *
 * InputHistory.tsx 是 .tsx，Node 的类型剥离不支持 JSX，纯 Node 测试无法导入
 * 它；粘贴的失败分支又全是「不报错、只静默」的形态，所以逻辑下沉到 paste.ts
 * 后用最小假 DOM 真实驱动。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { pasteTextInto, type PasteInsertion } from '../src/client/paste.ts'
import { T } from '../src/client/i18n.ts'

/** 最小 DOM 复刻：只实现 flashCopied 用到的接口。 */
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

function withFakeDom<T>(run: (body: FakeEl) => T): T {
  const g = globalThis as unknown as Record<string, unknown>
  const saved = { document: g.document, window: g.window }
  const body = new FakeEl('body')
  g.document = {
    body,
    createElement: (tag: string) => new FakeEl(tag),
  }
  // setTimeout 只用于 800ms 后移除提示 pill；测试只断言即时状态，不跑定时器。
  g.window = { innerWidth: 1200, setTimeout: () => 0 }
  try {
    return run(body)
  } finally {
    g.document = saved.document
    g.window = saved.window
  }
}

/** 最小宿主动作面：记录插入调用，按 accepted 返回宿主回执。 */
function fakeActions(accepted: boolean): PasteInsertion & { inserted: string[] } {
  const inserted: string[] = []
  return {
    inserted,
    captureInsertion: () => ({ start: 0, end: 0, draftRev: 1 }),
    insertText: (text) => {
      inserted.push(text)
      return accepted
    },
  }
}

test('insertText 被宿主拒绝时提示插入位置失效，而不是剪贴板读取失败', () => {
  withFakeDom((body) => {
    const actions = fakeActions(false)
    assert.equal(pasteTextInto('hello', actions), false, '被拒绝不得报告成功')
    assert.deepEqual(actions.inserted, ['hello'], '必须真的尝试过插入')
    // 剪贴板已经成功读到文本：失败发生在宿主插入这一步，文案必须指向真正的原因。
    const pill = body.children.find((c) => c.textContent === T('pill.insertDenied'))
    assert.ok(pill, '宿主拒绝插入时必须提示「粘贴位置已变化」')
    assert.equal(body.children.some((c) => c.textContent === T('pill.pasteDenied')), false,
      '不得把插入被拒误报成剪贴板读取失败')
    assert.equal(pill!.attrs.role, 'alert', '失败提示必须立即播报')
    assert.equal(pill!.attrs['aria-live'], 'assertive')
  })
})

test('insertText 成功时不弹任何提示', () => {
  withFakeDom((body) => {
    const actions = fakeActions(true)
    assert.equal(pasteTextInto('hello', actions), true)
    assert.deepEqual(actions.inserted, ['hello'])
    assert.equal(body.children.length, 0, '成功路径不得有多余反馈')
  })
})

test('空剪贴板不发起插入，并提示没有可粘贴内容', () => {
  withFakeDom((body) => {
    const actions = fakeActions(true)
    assert.equal(pasteTextInto('', actions), false)
    assert.deepEqual(actions.inserted, [], '空文本不得调用宿主插入')
    const pill = body.children.find((c) => c.textContent === T('pill.nothingToPaste'))
    assert.ok(pill, '空剪贴板同样不能静默')
    assert.equal(pill!.attrs.role, 'status', '空剪贴板不是错误，用普通提示')
  })
})
