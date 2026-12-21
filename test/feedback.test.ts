/**
 * feedback.ts 共享单例的引用计数（行为级单测）。
 *
 * 背景：`conversation.input.right` 是 session 级 list 槽位，同一页面可以并存
 * 多个 InputHistory 实例；工具栏与懒注入样式是模块级单例。若任一实例卸载就
 * 无条件销毁，会拆掉别的实例正在用的工具栏与样式。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  disposeFeedback, flashCopied, flashQuoteResult, hideSelectionToolbar, releaseFeedback, retainFeedback,
  showSelectionToolbar,
} from '../src/client/feedback.ts'
import { T } from '../src/client/i18n.ts'

/** 最小 DOM 复刻：只实现 feedback.ts 真正用到的那几个接口。 */
class FakeEl {
  readonly tagName: string
  children: FakeEl[] = []
  parent: FakeEl | null = null
  dataset: Record<string, string> = {}
  attrs: Record<string, string> = {}
  textContent = ''
  className = ''
  type = ''
  style: Record<string, string> = {}
  listeners: Record<string, ((event: unknown) => void)[]> = {}
  constructor(tag: string) { this.tagName = tag.toUpperCase() }
  appendChild(child: FakeEl): FakeEl {
    child.parent = this
    this.children.push(child)
    return child
  }
  addEventListener(type: string, fn: (event: unknown) => void): void {
    ;(this.listeners[type] ??= []).push(fn)
  }
  /** 触发已注册的监听器（测试侧使用）。 */
  fire(type: string): void {
    for (const fn of this.listeners[type] ?? []) fn({})
  }
  setAttribute(name: string, value: string): void { this.attrs[name] = String(value) }
  remove(): void {
    if (this.parent === null) return
    this.parent.children = this.parent.children.filter((c) => c !== this)
    this.parent = null
  }
}

interface FakeDocument {
  head: FakeEl
  body: FakeEl
  createElement: (tag: string) => FakeEl
  querySelector: (selector: string) => FakeEl | null
  execCommand: (command: string) => boolean
  getSelection: () => { isCollapsed: boolean; toString: () => string } | null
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

/** 深度优先找懒注入的工具栏样式节点。 */
function findToolbarStyle(root: FakeEl): FakeEl | null {
  for (const child of root.children) {
    if (child.tagName === 'STYLE' && child.dataset.pluginCss === 'dsh-ph-toolbar') return child
    const hit = findToolbarStyle(child)
    if (hit !== null) return hit
  }
  return null
}

interface FakeDomOptions {
  /** document.execCommand 的返回值；默认 false（浏览器拒绝时返回 false 而不抛错）。 */
  execResult?: boolean
  /** 当前文档选区文本；undefined 表示没有选区。 */
  selectionText?: string
}

function withFakeDom<T>(run: (doc: FakeDocument) => T, options: FakeDomOptions = {}): T {
  const g = globalThis as unknown as Record<string, unknown>
  const saved = { document: g.document, window: g.window }
  const head = new FakeEl('head')
  const body = new FakeEl('body')
  // 定时器假实现：只登记回调，由用例显式触发或由 dispose 清理。
  const timers = new Map<number, () => void>()
  const clearedTimers: number[] = []
  let nextTimer = 1
  const doc: FakeDocument = {
    head,
    body,
    timers,
    clearedTimers,
    createElement: (tag) => new FakeEl(tag),
    querySelector: (selector) => {
      // feedback.ts 只查询这一种选择器；别的查询说明实现漂移了。
      assert.equal(selector, 'style[data-plugin-css="dsh-ph-toolbar"]')
      return findToolbarStyle(head) ?? findToolbarStyle(body)
    },
    execCommand: () => options.execResult ?? false,
    getSelection: () => options.selectionText === undefined
      ? null
      : { isCollapsed: false, toString: () => options.selectionText ?? '' },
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
    // 异步用例要在假 DOM 仍然安装时完成断言：等 Promise 落定后再恢复全局。
    if (result instanceof Promise) return result.finally(restore) as T
    restore()
    return result
  } catch (error) {
    restore()
    throw error
  }
}

/**
 * 临时替换全局 navigator 的 clipboard 字段。
 *
 * Node 的 navigator 是只读 getter（configurable），不能直接赋值；
 * 用属性描述符换掉再恢复，模拟浏览器安全上下文 / 非安全上下文两种环境。
 */
function withClipboard<T>(clipboard: unknown, run: () => T): T {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  Object.defineProperty(globalThis, 'navigator', {
    value: { clipboard }, configurable: true, writable: true,
  })
  const restore = (): void => {
    if (original === undefined) {
      delete (globalThis as unknown as Record<string, unknown>).navigator
    } else {
      Object.defineProperty(globalThis, 'navigator', original)
    }
  }
  try {
    const result = run()
    // 异步用例的断言要在 navigator 仍然被替换时执行。
    if (result instanceof Promise) return result.finally(restore) as T
    restore()
    return result
  } catch (error) {
    restore()
    throw error
  }
}

/** 等一轮宏任务，确保复制 Promise 链上的两级 then 都已执行。 */
const drain = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve, 0) })

/** 弹出工具栏并点击「复制」按钮。 */
function clickCopy(doc: FakeDocument): void {
  showSelectionToolbar({ left: 100, top: 200, width: 50, height: 10 } as unknown as DOMRect)
  const toolbar = doc.body.children.find((c) => c.className === 'dsh-ph-toolbar')
  assert.ok(toolbar !== undefined, '工具栏必须挂到 body')
  const copy = toolbar.children.find((c) => c.tagName === 'BUTTON')
  assert.ok(copy !== undefined, '工具栏必须有复制按钮')
  copy.fire('click')
}

/** body 上是否出现了「已复制」提示 pill。 */
function hasCopiedPill(doc: FakeDocument): boolean {
  return doc.body.children.some((c) => c.textContent === T('pill.copied'))
}

test('共享 feedback 单例按引用计数回收：最后一个 release 才隐藏工具栏并移除样式', () => {
  withFakeDom((doc) => {
    // 两个 InputHistory 实例并存：各自持有一次。
    retainFeedback()
    retainFeedback()
    showSelectionToolbar({ left: 100, top: 200, width: 50, height: 10 } as unknown as DOMRect)

    const styleTag = findToolbarStyle(doc.head)
    assert.ok(styleTag !== null, '首次显示工具栏必须懒注入样式')
    const toolbar = doc.body.children.find((c) => c.className === 'dsh-ph-toolbar')
    assert.ok(toolbar !== undefined, '工具栏必须挂到 body')

    // 第一个实例卸载：另一个实例还在，不能拆共享资源。
    assert.equal(releaseFeedback(), false, '还有持有者时 release 不得触发回收')
    assert.ok(findToolbarStyle(doc.head) !== null, '还有持有者时样式必须保留')
    assert.ok(doc.body.children.includes(toolbar), '还有持有者时工具栏必须保留')

    // 最后一个持有者释放：真正回收。
    assert.equal(releaseFeedback(), true, '最后一个 release 必须触发回收')
    assert.equal(findToolbarStyle(doc.head), null, '最后一个 release 必须移除样式')
    assert.equal(doc.body.children.includes(toolbar), false, '最后一个 release 必须隐藏工具栏')
  })
})

test('工具栏归属令牌：非持有者的 hide 不拆别人的工具栏，持有者才拆，无参仍无条件隐藏', () => {
  withFakeDom((doc) => {
    const rect = { left: 100, top: 200, width: 50, height: 10 } as unknown as DOMRect
    const ownerA = {}
    const ownerB = {}

    // A 显示工具栏后，B 的清理（例如另一个实例卸载）不得把它拆掉。
    showSelectionToolbar(rect, undefined, ownerA)
    const toolbar = doc.body.children.find((c) => c.className === 'dsh-ph-toolbar')
    assert.ok(toolbar !== undefined, '工具栏必须挂到 body')
    hideSelectionToolbar(ownerB)
    assert.ok(doc.body.children.includes(toolbar), '非持有者不得拆掉别人显示的工具栏')

    // 持有者自己可以拆。
    hideSelectionToolbar(ownerA)
    assert.equal(doc.body.children.includes(toolbar), false, '持有者必须能拆掉自己显示的工具栏')

    // 不传令牌的全局收起路径（pointerdown / scroll / Escape）仍然无条件生效。
    showSelectionToolbar(rect, undefined, ownerA)
    const again = doc.body.children.find((c) => c.className === 'dsh-ph-toolbar')
    assert.ok(again !== undefined, '第二次显示必须重新挂到 body')
    hideSelectionToolbar()
    assert.equal(doc.body.children.includes(again), false, '无参 hide 必须无条件收起工具栏')
  })
})

test('复制按钮：execCommand 返回 false 且无剪贴板 API 时不得谎报「已复制」', async () => {
  await withClipboard(undefined, () => withFakeDom(async (doc) => {
    clickCopy(doc)
    await drain()
    // 修复前：execCommand 的返回值被忽略，失败也弹「已复制」。
    assert.equal(hasCopiedPill(doc), false, 'execCommand 失败时不得出现成功提示')
    assert.equal(doc.body.children.some((c) => c.textContent === T('pill.copyFailed')), true,
      '失败必须有可见提示，而不是静默')
  }, { execResult: false, selectionText: 'hello' }))
})

test('复制按钮：execCommand 成功才弹「已复制」', async () => {
  await withClipboard(undefined, () => withFakeDom(async (doc) => {
    clickCopy(doc)
    await drain()
    assert.equal(hasCopiedPill(doc), true, 'execCommand 成功时必须给成功提示')
  }, { execResult: true, selectionText: 'hello' }))
})

test('复制按钮：剪贴板对象存在时走 writeText，成功后才给成功提示', async () => {
  const writes: string[] = []
  const clipboard = {
    writeText: (text: string): Promise<void> => {
      writes.push(text)
      return Promise.resolve()
    },
  }
  await withClipboard(clipboard, () => withFakeDom(async (doc) => {
    clickCopy(doc)
    // 异步写入尚未落定：不得抢先提示成功。
    assert.equal(hasCopiedPill(doc), false, '异步写入完成之前不得提示成功')
    await drain()
    assert.deepEqual(writes, ['hello'], '有异步 API 时必须把选区交给 writeText')
    assert.equal(hasCopiedPill(doc), true, '异步复制成功后同样给成功提示')
  }, { execResult: false, selectionText: 'hello' }))
})

test('复制按钮：writeText 被拒时不得谎报「已复制」，并提示复制失败', async () => {
  const clipboard = {
    writeText: (): Promise<void> => Promise.reject(new Error('permission denied')),
  }
  const warns: unknown[][] = []
  const originalWarn = console.warn
  console.warn = (...args: unknown[]) => { warns.push(args) }
  try {
    await withClipboard(clipboard, () => withFakeDom(async (doc) => {
      clickCopy(doc)
      await drain()
      assert.equal(hasCopiedPill(doc), false, '写入被拒时绝不能出现成功提示')
      assert.equal(doc.body.children.some((c) => c.textContent === T('pill.copyFailed')), true,
        '权限被拒时必须提示复制失败')
      assert.equal(warns.length, 1, '失败要保留可排查的 console.warn')
    }, { execResult: false, selectionText: 'hello' }))
  } finally {
    console.warn = originalWarn
  }
})

test('提示 pill 是 live region：普通提示 polite，错误提示 assertive', async () => {
  // 读屏用户唯一能收到这些 800ms 即逝的提示的通道。
  await withClipboard(undefined, () => withFakeDom(async (doc) => {
    clickCopy(doc)
    await drain()
    const failed = doc.body.children.find((c) => c.textContent === T('pill.copyFailed'))
    assert.ok(failed, '失败提示必须出现')
    assert.equal(failed.attrs.role, 'alert', '错误提示必须是 alert')
    assert.equal(failed.attrs['aria-live'], 'assertive', '错误提示必须立即播报')
  }, { execResult: false, selectionText: 'hello' }))

  await withClipboard(undefined, () => withFakeDom(async (doc) => {
    clickCopy(doc)
    await drain()
    const copied = doc.body.children.find((c) => c.textContent === T('pill.copied'))
    assert.ok(copied, '成功提示必须出现')
    assert.equal(copied.attrs.role, 'status', '普通提示必须是 status')
    assert.equal(copied.attrs['aria-live'], 'polite', '普通提示礼貌播报')
  }, { execResult: true, selectionText: 'hello' }))
})

test('读剪贴板被拒的 pasteDenied 使用 alert/assertive（默认 polite 保持不变）', () => {  withFakeDom((doc) => {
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
  })
})

test('引用插入被拒：提示引用失败（alert/assertive），不复用粘贴失败文案', () => {
  withFakeDom((doc) => {
    // 模拟宿主 insertQuote 返回 false（只读、忙碌或草稿版本过期）。
    flashQuoteResult(false)
    const denied = doc.body.children.find((c) => c.textContent === T('pill.quoteDenied'))
    assert.ok(denied !== undefined, '引用失败必须有可见提示')
    assert.equal(denied.attrs.role, 'alert', '引用失败属于错误级提示')
    assert.equal(denied.attrs['aria-live'], 'assertive', '引用失败必须立即播报')
    assert.equal(doc.body.children.some((c) => c.textContent === T('pill.insertDenied')), false,
      '不得把引用失败报成「粘贴位置已变化」')
  })

  withFakeDom((doc) => {
    flashQuoteResult(true)
    const quoted = doc.body.children.find((c) => c.textContent === T('pill.quoted'))
    assert.ok(quoted !== undefined, '引用成功必须提示已引用')
    assert.equal(quoted.attrs.role, 'status', '成功提示保持普通级别')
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

test('工具栏复制按钮：异步回调在工具栏被回收后不得再插入提示 pill', async () => {
  const pending: Array<(value: void) => void> = []
  const clipboard = {
    writeText: (): Promise<void> => new Promise<void>((resolve) => { pending.push(resolve) }),
  }
  await withClipboard(clipboard, () => withFakeDom(async (doc) => {
    showSelectionToolbar({ left: 100, top: 200, width: 50, height: 10 } as unknown as DOMRect)
    const toolbar = doc.body.children.find((c) => c.className === 'dsh-ph-toolbar')
    assert.ok(toolbar !== undefined, '工具栏必须挂到 body')
    const copy = toolbar.children.find((c) => c.tagName === 'BUTTON')
    assert.ok(copy !== undefined, '工具栏必须有复制按钮')
    copy.fire('click')
    assert.equal(pending.length, 1, '点击复制必须发起异步剪贴板写入')

    // 异步写入尚未落定，工具栏先被回收（插件卸载或已被新工具栏替换）。
    disposeFeedback()
    const resolveWrite = pending[0]
    assert.ok(resolveWrite !== undefined, '必须捕获到剪贴板写入的 resolve')
    resolveWrite()
    await drain()

    assert.equal(doc.body.children.some((c) => c.textContent === T('pill.copied')), false,
      '工具栏已被回收时，迟到的复制回调不得再写 DOM')
  }, { execResult: false, selectionText: 'hello' }))
})
