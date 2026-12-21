import test from 'node:test'
import assert from 'node:assert/strict'
import {
  splitHighlighted,
  formatPreview,
  calculatePanelTop,
  HistoryOverlayController,
} from '../src/client/history-overlay.ts'
import { SEARCH_VIEW_LIMIT, PromptHistoryEngine } from '../src/client/history-engine.ts'

test('splitHighlighted: empty query returns whole text unmatched', () => {
  const result = splitHighlighted('hello world', '')
  assert.deepEqual(result, [{ text: 'hello world', match: false }])
})

test('splitHighlighted: empty text returns single empty segment', () => {
  const result = splitHighlighted('', 'foo')
  assert.deepEqual(result, [{ text: '', match: false }])
})

test('splitHighlighted: case-insensitive matching and multiple occurrences', () => {
  const result = splitHighlighted('Hello HELLO hello', 'hello')
  assert.equal(result.length, 5)
  assert.equal(result[0]!.text, 'Hello')
  assert.equal(result[0]!.match, true)
  assert.equal(result[1]!.text, ' ')
  assert.equal(result[1]!.match, false)
  assert.equal(result[2]!.text, 'HELLO')
  assert.equal(result[2]!.match, true)
  assert.equal(result[3]!.text, ' ')
  assert.equal(result[3]!.match, false)
  assert.equal(result[4]!.text, 'hello')
  assert.equal(result[4]!.match, true)
})

test('splitHighlighted: needle at the beginning, middle, and end', () => {
  const result = splitHighlighted('prefix-git-commit-git-suffix', 'git')
  assert.equal(result.filter(r => r.match).length, 2)
  assert.equal(result.map(r => r.text).join(''), 'prefix-git-commit-git-suffix')
})

test('formatPreview: single-line text returns 1 line with 0 more', () => {
  const { lines, moreCount } = formatPreview('single line')
  assert.deepEqual(lines, ['single line'])
  assert.equal(moreCount, 0)
})

test('formatPreview: exactly 6 lines returns 6 lines with 0 more', () => {
  const text = '1\n2\n3\n4\n5\n6'
  const { lines, moreCount } = formatPreview(text, 6)
  assert.equal(lines.length, 6)
  assert.equal(moreCount, 0)
})

test('formatPreview: 8 lines returns 6 lines with 2 more', () => {
  const text = '1\n2\n3\n4\n5\n6\n7\n8'
  const { lines, moreCount } = formatPreview(text, 6)
  assert.equal(lines.length, 6)
  assert.deepEqual(lines, ['1', '2', '3', '4', '5', '6'])
  assert.equal(moreCount, 2)
})

test('calculatePanelTop: null anchor defaults to 8', () => {
  assert.equal(calculatePanelTop(null, 240, 800), 8)
})

test('calculatePanelTop: sits above composer when space permits', () => {
  // composer at top: 500, bottom: 560; panel height: 200
  // top = 500 - 200 - 6 = 294
  const top = calculatePanelTop({ top: 500, bottom: 560 }, 200, 800)
  assert.equal(top, 294)
})

test('calculatePanelTop: flips below composer when above is cramped', () => {
  // composer at top: 100, bottom: 160; panel height: 200
  // above = 100 - 200 - 6 = -106 (< 8)
  // flips below: bottom + 6 = 160 + 6 = 166
  const top = calculatePanelTop({ top: 100, bottom: 160 }, 200, 800)
  assert.equal(top, 166)
})

test('calculatePanelTop: clamps to bottom of viewport', () => {
  // composer at bottom: 750, panel height: 200, viewport: 800
  // max allowable top = 800 - 200 - 8 = 592
  const top = calculatePanelTop({ top: 50, bottom: 750 }, 200, 800)
  assert.equal(top, 592)
})

test('HistoryOverlayController: initial state and idempotent teardown', () => {
  const controller = new HistoryOverlayController()
  assert.equal(controller.isOpen(), false)
  // Calling hide or destroy before mount is safe and idempotent
  controller.hide()
  controller.destroy()
  assert.equal(controller.isOpen(), false)
})

/**
 * 最小 DOM 复刻：只实现 render 真正用到的那几个接口。
 * 不引 jsdom（零依赖），又能让下标运算这类纯确定性逻辑被真实跑到。
 */
class FakeEl {
  tagName: string
  children: FakeEl[] = []
  attrs: Record<string, string> = {}
  parent: FakeEl | null = null
  text = ''
  className = ''
  /**
   * 真实 DOM 里可聚焦元素（button 等）默认 tabIndex 为 0。
   * 假元素默认取 0，这样「行忘了设 -1」在测试里是可观察的失败，
   * 而不是被一个宽松的默认值掩掉。
   */
  tabIndex = 0
  style: { cssText?: string; [k: string]: unknown } = {}
  constructor(tag: string) { this.tagName = tag.toUpperCase() }
  set id(v: string) { this.attrs.id = v }
  get id(): string { return this.attrs.id ?? '' }
  set textContent(v: string) { this.text = v }
  get textContent(): string { return this.text }
  appendChild(c: FakeEl): FakeEl { c.parent = this; this.children.push(c); return c }
  append(...cs: (FakeEl | string | number)[]): void {
    for (const c of cs) {
      if (typeof c === 'string' || typeof c === 'number') this.text += String(c)
      else this.appendChild(c)
    }
  }
  replaceChildren(): void { this.children = [] }
  remove(): void { if (this.parent) this.parent.children = this.parent.children.filter((x) => x !== this) }
  setAttribute(k: string, v: string): void { this.attrs[k] = String(v) }
  removeAttribute(k: string): void { delete this.attrs[k] }
  getAttribute(k: string): string | null { return this.attrs[k] ?? null }
  contains(n: unknown): boolean { if (n === this) return true; return this.children.some((c) => c.contains(n)) }
  /** 极简选择器匹配：只覆盖浮层用到的 textarea 与 contenteditable 两种。 */
  matches(selector: string): boolean {
    return selector.split(',').some((part) => {
      const sel = part.trim()
      if (sel === 'textarea') return this.tagName === 'TEXTAREA'
      if (sel === '[contenteditable="true"]') return this.attrs.contenteditable === 'true'
      return false
    })
  }
  querySelector(sel: string): FakeEl | null {
    const byId = sel.startsWith('#')
    const want = byId ? sel.slice(1) : sel
    const walk = (node: FakeEl): FakeEl | null => {
      for (const c of node.children) {
        if (byId ? c.attrs.id === want : c.matches(want)) return c
        const hit = walk(c)
        if (hit) return hit
      }
      return null
    }
    return walk(this)
  }
  addEventListener(): void {}
  removeEventListener(): void {}
  rect = { top: 500, bottom: 560, left: 0, width: 600, height: 60 }
  getBoundingClientRect() { return this.rect }
  get offsetHeight(): number { return 240 }
  get offsetWidth(): number { return 640 }
  scrollIntoView(): void {}
}

interface FakeEmitter {
  addEventListener: (type: string, fn: (event: unknown) => void) => void
  removeEventListener: (type: string, fn: (event: unknown) => void) => void
  emit: (type: string, event?: unknown) => void
  listenerCount: (type: string) => number
}
interface FakeDomEnv {
  doc: FakeEmitter
  win: FakeEmitter
  flushRaf: () => void
  raf: Map<number, FrameRequestCallback>
}

function makeEmitter(): FakeEmitter {
  const listeners = new Map<string, Set<(event: unknown) => void>>()
  return {
    addEventListener(type, fn) {
      let set = listeners.get(type)
      if (set === undefined) { set = new Set(); listeners.set(type, set) }
      set.add(fn)
    },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn) },
    emit(type, event = {}) { for (const fn of [...(listeners.get(type) ?? [])]) fn(event) },
    listenerCount(type) { return listeners.get(type)?.size ?? 0 },
  }
}

function withFakeDom<T>(run: (env: FakeDomEnv) => T): T {
  const g = globalThis as unknown as Record<string, unknown>
  const saved = {
    document: g.document, window: g.window, Node: g.Node, HTMLElement: g.HTMLElement,
    requestAnimationFrame: g.requestAnimationFrame, cancelAnimationFrame: g.cancelAnimationFrame,
  }
  const body = new FakeEl('body')
  const doc = makeEmitter()
  const win = makeEmitter()
  const raf = new Map<number, FrameRequestCallback>()
  let seq = 0
  const requestAnimationFrame = (cb: FrameRequestCallback): number => {
    const id = ++seq
    raf.set(id, cb)
    return id
  }
  const cancelAnimationFrame = (id: number): void => { raf.delete(id) }
  const flushRaf = (): void => {
    const pending = [...raf.entries()]
    raf.clear()
    for (const [, cb] of pending) cb(0)
  }
  g.document = {
    body,
    head: new FakeEl('head'),
    createElement: (t: string) => new FakeEl(t),
    getSelection: () => null,
    querySelector: () => null,
    addEventListener: doc.addEventListener,
    removeEventListener: doc.removeEventListener,
  }
  g.window = {
    innerWidth: 1200,
    innerHeight: 900,
    addEventListener: win.addEventListener,
    removeEventListener: win.removeEventListener,
  }
  g.HTMLElement = FakeEl
  g.Node = FakeEl
  g.requestAnimationFrame = requestAnimationFrame
  g.cancelAnimationFrame = cancelAnimationFrame
  try { return run({ doc, win, flushRaf, raf }) } finally {
    g.document = saved.document
    g.window = saved.window
    g.Node = saved.Node
    g.HTMLElement = saved.HTMLElement
    g.requestAnimationFrame = saved.requestAnimationFrame
    g.cancelAnimationFrame = saved.cancelAnimationFrame
  }
}

/** 深度优先收集子树里的全部元素（含自身以外的后代）。 */
function collectAll(n: FakeEl): FakeEl[] {
  const out: FakeEl[] = []
  const walk = (x: FakeEl): void => { for (const c of x.children) { out.push(c); walk(c) } }
  walk(n)
  return out
}

/** 在子树里找第一个指定 ARIA role 的元素。 */
function findByRole(n: FakeEl, role: string): FakeEl | null {
  for (const c of n.children) {
    if (c.attrs.role === role) return c
    const hit = findByRole(c, role)
    if (hit !== null) return hit
  }
  return null
}

test('S2-2 浮层只渲染 SEARCH_VIEW_LIMIT 行，高亮下标由引擎保证在可见范围内', () => {
  withFakeDom(() => {
    const total = 300
    const texts = Array.from({ length: total }, (_, i) => `prompt-${i}`)
    const controller = new HistoryOverlayController()
    // 引擎已把高亮夹在可见范围内（本用例取最后一行可见项），浮层直接采用。
    controller.render(
      { texts, ages: texts.map(() => null), highlight: SEARCH_VIEW_LIMIT - 1, query: '', shown: total, total },
      { onPick() {}, onDismiss() {} },
    )
    const doc = (globalThis as unknown as { document: { body: FakeEl } }).document
    const panel = doc.body.children[0]
    assert.ok(panel, '面板必须已挂载')
    assert.equal(panel.getAttribute('role'), null, '面板本身不得声明 listbox')
    const list = findByRole(panel, 'listbox')
    assert.ok(list, '列表必须有 listbox 角色')

    const rows = collectAll(list).filter((c) => c.tagName === 'BUTTON')
    assert.equal(rows.length, SEARCH_VIEW_LIMIT, '渲染行数受 SEARCH_VIEW_LIMIT 限制')

    const selected = rows.filter((c) => c.getAttribute('aria-selected') === 'true')
    assert.equal(selected.length, 1, '恰好一行被标记为选中')
    assert.equal(selected[0], rows[SEARCH_VIEW_LIMIT - 1], '选中的必须是高亮对应的那一行')

    controller.destroy()
  })
})

test('浮层：aria-activedescendant 挂在持焦点的 composer 编辑器上，关闭后清除', () => {
  withFakeDom(() => {
    const doc = (globalThis as unknown as { document: { body: FakeEl } }).document
    const anchor = new FakeEl('div')
    const editor = new FakeEl('div')
    editor.attrs.contenteditable = 'true'
    anchor.appendChild(editor)

    const controller = new HistoryOverlayController()
    controller.setAnchor(anchor as unknown as Element)
    controller.render(
      { texts: ['a', 'b', 'c'], ages: [null, null, null], highlight: 1, query: '', shown: 3, total: 3 },
      { onPick() {}, onDismiss() {} },
    )

    const panel = doc.body.children[0]!
    const list = findByRole(panel, 'listbox')
    assert.ok(list, '列表必须有 listbox 角色')
    assert.match(list!.attrs.id!, /^dsh-ph-history-\d+-list$/, '列表必须有按实例区分的 id')
    assert.ok(list!.attrs['aria-label'], 'listbox 必须有可访问名称')
    // 行必须是 listbox 的后代；footer 与预览与列表同级，不得混进 listbox。
    const rows = collectAll(list!).filter((c) => c.tagName === 'BUTTON')
    assert.equal(rows.length, 3)
    assert.equal(rows.every((r) => list!.contains(r)), true)
    const body = panel.children[0]!
    assert.equal(body.children[0], list, '列表直接挂在 body 下')
    assert.equal(body.children[1]!.className, 'dsh-ph-history-preview', '预览与列表同级')
    assert.equal(list!.contains(panel.children[1]!), false, 'footer 不得混进 listbox')

    assert.equal(editor.attrs['aria-controls'], list!.attrs.id, '编辑器必须声明 aria-controls 指向本实例列表')
    assert.equal(editor.attrs['aria-activedescendant'], rows[1]!.attrs.id,
      'aria-activedescendant 必须指向当前高亮行')

    controller.hide()
    assert.equal(editor.attrs['aria-controls'], undefined, '关闭后必须移除 aria-controls')
    assert.equal(editor.attrs['aria-activedescendant'], undefined, '关闭后必须移除 aria-activedescendant')
  })
})

test('浮层：行与预览用合法字体长写，不得用 font 简写混入 inherit', () => {
  withFakeDom(() => {
    const doc = (globalThis as unknown as { document: { body: FakeEl } }).document
    const controller = new HistoryOverlayController()
    controller.render(
      { texts: ['a'], ages: [null], highlight: 0, query: '', shown: 1, total: 1 },
      { onPick() {}, onDismiss() {} },
    )
    const panel = doc.body.children[0]!
    const list = findByRole(panel, 'listbox')!
    const row = collectAll(list).find((c) => c.tagName === 'BUTTON')!
    // `font:13px/1.45 inherit` 里的 inherit 是 CSS-wide 关键字，不能做简写分量，
    // 整条声明会被浏览器丢弃：行落回 UA 按钮字体。必须拆成长写。
    const rowCss = String(row.style.cssText)
    assert.match(rowCss, /font-size:13px/, '行字号必须真实生效')
    assert.match(rowCss, /line-height:1\.45/, '行行高必须真实生效')
    assert.match(rowCss, /font-family:inherit/, '行字体族必须继承')
    assert.doesNotMatch(rowCss, /font:13px/, '不得再用含 inherit 的 font 简写')

    const preview = panel.children[0]!.children[1]!
    const previewCss = String(preview.style.cssText)
    assert.match(previewCss, /font-size:12\.5px/, '预览字号必须真实生效')
    assert.match(previewCss, /line-height:1\.6/, '预览行高必须真实生效')
    assert.match(previewCss, /font-family:inherit/, '预览字体族必须继承')
    assert.doesNotMatch(previewCss, /font:12\.5px/, '不得再用含 inherit 的 font 简写')
    controller.destroy()
  })
})

test('浮层：option 行不可 Tab 聚焦，焦点模型由 aria-activedescendant 承担', () => {
  withFakeDom(() => {
    const doc = (globalThis as unknown as { document: { body: FakeEl } }).document
    const controller = new HistoryOverlayController()
    controller.render(
      { texts: ['a', 'b', 'c'], ages: [null, null, null], highlight: 0, query: '', shown: 3, total: 3 },
      { onPick() {}, onDismiss() {} },
    )
    const panel = doc.body.children[0]!
    const list = findByRole(panel, 'listbox')!
    const rows = collectAll(list).filter((c) => c.tagName === 'BUTTON')
    assert.equal(rows.length, 3)
    // 交互模型是焦点留在 composer、用 aria-activedescendant 指代高亮行：
    // 行按钮若进入 Tab 顺序，焦点落到列表后 ↑/↓ 导航彻底失效。
    for (const row of rows) {
      assert.equal(row.tabIndex, -1, '每个 option 行都必须 tabIndex = -1')
    }
    controller.destroy()
  })
})

test('浮层定位使用实例 anchor，而不是全局第一个 composer 卡片', () => {
  withFakeDom(() => {
    const doc = (globalThis as unknown as {
      document: { body: FakeEl; querySelector: (sel: string) => FakeEl | null }
    }).document
    const firstCard = new FakeEl('div')
    firstCard.rect = { top: 700, bottom: 760, left: 0, width: 600, height: 60 }
    const ownCard = new FakeEl('div')
    ownCard.rect = { top: 100, bottom: 160, left: 0, width: 600, height: 60 }
    // 模拟多会话并存：全局查询永远拿到第一张卡片（别的会话）。
    doc.querySelector = () => firstCard

    const controller = new HistoryOverlayController()
    controller.setAnchor(ownCard as unknown as Element)
    controller.render(
      { texts: ['a'], ages: [null], highlight: 0, query: '', shown: 1, total: 1 },
      { onPick() {}, onDismiss() {} },
    )
    const panel = doc.body.children[0]
    assert.ok(panel, '面板必须已挂载')
    // ownCard 上方放不下，翻到下方：160 + 6 = 166。
    // 若误用全局第一张卡片会是 700 - 240 - 6 = 454。
    assert.equal(panel.style.top, '166px', '必须按本实例卡片定位')
    controller.destroy()
  })
})

test('浮层：两个实例的 id、ARIA 引用与水平定位互不干扰', () => {
  withFakeDom(() => {
    const doc = (globalThis as unknown as { document: { body: FakeEl } }).document
    const makeCard = (rect: { top: number; bottom: number; left: number; width: number; height: number }): FakeEl => {
      const card = new FakeEl('div')
      card.rect = rect
      const editor = new FakeEl('div')
      editor.attrs.contenteditable = 'true'
      card.appendChild(editor)
      return card
    }
    // 两张卡片左右错开：面板水平位置必须随各自 anchor 变化，而不是恒定居中。
    const cardA = makeCard({ top: 700, bottom: 760, left: 0, width: 600, height: 60 })
    const cardB = makeCard({ top: 100, bottom: 160, left: 700, width: 400, height: 60 })

    const a = new HistoryOverlayController()
    a.setAnchor(cardA as unknown as Element)
    a.render({ texts: ['a'], ages: [null], highlight: 0, query: '', shown: 1, total: 1 }, { onPick() {}, onDismiss() {} })
    const b = new HistoryOverlayController()
    b.setAnchor(cardB as unknown as Element)
    b.render({ texts: ['b'], ages: [null], highlight: 0, query: '', shown: 1, total: 1 }, { onPick() {}, onDismiss() {} })

    const panelA = doc.body.children[0]!
    const panelB = doc.body.children[1]!
    const listA = findByRole(panelA, 'listbox')!
    const listB = findByRole(panelB, 'listbox')!
    assert.notEqual(listA.attrs.id, listB.attrs.id, '两个实例的列表 id 必须不同')

    const rowA = collectAll(listA).find((c) => c.tagName === 'BUTTON')!
    const rowB = collectAll(listB).find((c) => c.tagName === 'BUTTON')!
    assert.notEqual(rowA.attrs.id, rowB.attrs.id, '两个实例的行 id 必须不同')

    const editorA = cardA.children[0]!
    const editorB = cardB.children[0]!
    assert.equal(editorA.attrs['aria-activedescendant'], rowA.attrs.id)
    assert.equal(editorB.attrs['aria-activedescendant'], rowB.attrs.id)
    assert.notEqual(editorA.attrs['aria-controls'], editorB.attrs['aria-controls'],
      'aria-controls 必须各指各的列表')
    assert.equal(panelA.querySelector(`#${editorA.attrs['aria-activedescendant']}`), rowA,
      '实例 A 的 aria-activedescendant 必须在本实例面板内可解析')
    assert.equal(panelB.querySelector(`#${editorB.attrs['aria-activedescendant']}`), rowB,
      '实例 B 的 aria-activedescendant 必须在本实例面板内可解析')

    assert.notEqual(panelA.style.left, panelB.style.left, '不同 anchor 的面板水平位置必须不同')
    assert.equal(panelA.style.transform, 'none', '显式 left 之后必须关掉 CSS 居中位移')
    a.destroy()
    b.destroy()
  })
})

test('HistoryOverlayController：resize/scroll 时按新锚点重定位并切换宽屏预览，关闭后解绑', () => {
  withFakeDom((env) => {
    const doc = (globalThis as unknown as { document: { body: FakeEl } }).document
    const win = (globalThis as unknown as { window: { innerWidth: number; innerHeight: number } }).window
    const anchor = new FakeEl('div')
    anchor.rect = { top: 700, bottom: 760, left: 100, width: 500, height: 60 }
    const controller = new HistoryOverlayController()
    controller.setAnchor(anchor as unknown as Element)
    controller.render(
      { texts: ['a'], ages: [null], highlight: 0, query: '', shown: 1, total: 1 },
      { onPick() {}, onDismiss() {} },
    )
    const panel = doc.body.children[0]!
    const preview = panel.children[0]!.children[1]!
    assert.equal(panel.style.top, '454px')
    assert.equal(panel.style.left, '30px')
    assert.equal(preview.style.display, 'block')

    // 视口缩窄并移动 anchor：resize 后下一帧重定位，宽屏预览收起。
    anchor.rect = { top: 100, bottom: 160, left: 800, width: 300, height: 60 }
    win.innerWidth = 800
    win.innerHeight = 700
    env.win.emit('resize')
    env.flushRaf()
    assert.equal(panel.style.top, '166px')
    assert.equal(panel.style.left, '152px')
    assert.equal(preview.style.display, 'none')

    // scroll 同样触发重定位。
    anchor.rect = { top: 300, bottom: 360, left: 200, width: 300, height: 60 }
    env.doc.emit('scroll')
    env.flushRaf()
    assert.equal(panel.style.top, '54px')
    assert.equal(panel.style.left, '30px')

    // 关闭后解绑：再派发 resize/scroll 不抛错、样式不变，监听器已移除。
    controller.hide()
    anchor.rect = { top: 10, bottom: 70, left: 10, width: 100, height: 60 }
    env.win.emit('resize')
    env.doc.emit('scroll')
    env.flushRaf()
    assert.equal(panel.style.top, '54px')
    assert.equal(env.win.listenerCount('resize'), 0)
    assert.equal(env.doc.listenerCount('scroll'), 0)
  })
})

test('historyEnabled 翻转清空 picker 后，syncWithMode 收起残留浮层且不影响正常搜索态', () => {
  withFakeDom((env) => {
    const doc = (globalThis as unknown as { document: { body: FakeEl } }).document
    const storage = {
      load: () => [{ text: 'first', time: 100 }, { text: 'second', time: 200 }],
      save: () => true,
    }
    const clock = { monotonicNow: () => 1000, wallClockNow: () => 1700000000000 }
    const config = {
      historyEnabled: true,
      globalHistory: false,
      maxHistoryItems: 10,
      doubleEsc: true,
      fuzzyMatch: true,
      ignoreLeadingSpace: false,
    }
    const engine = new PromptHistoryEngine(config, storage, clock)
    engine.switchSession('s')
    const controller = new HistoryOverlayController()
    const anchor = new FakeEl('div')
    controller.setAnchor(anchor as unknown as Element)

    const action = engine.openSearch('origin draft')
    assert.equal(action.type, 'show-panel')
    if (action.type === 'show-panel') {
      const snap = action.snapshot
      const texts = snap.hits.slice(0, SEARCH_VIEW_LIMIT).map((i) => snap.entries[i]!.text)
      controller.render(
        {
          texts,
          ages: texts.map(() => null),
          highlight: snap.highlight,
          query: snap.query,
          shown: snap.total,
          total: snap.entries.length,
        },
        { onPick() {}, onDismiss() {} },
      )
    }
    assert.equal(engine.getMode(), 'searching')
    assert.equal(controller.isOpen(), true)

    // 正常搜索态不误关。
    controller.syncWithMode(engine.getMode())
    assert.equal(controller.isOpen(), true)

    // 偏好翻转：引擎离开搜索态，syncWithMode 收起残留浮层。
    engine.updateConfig({ ...config, historyEnabled: false })
    assert.equal(engine.getMode(), 'idle')
    assert.equal(engine.getSearchSnapshot(), null)
    controller.syncWithMode(engine.getMode())
    assert.equal(controller.isOpen(), false)
    assert.equal(doc.body.children.length, 0)
    assert.equal(env.win.listenerCount('resize'), 0)
    assert.equal(env.doc.listenerCount('scroll'), 0)
  })
})

test('HistoryOverlayController：无 requestAnimationFrame 环境连续 resize/scroll 仍同步重定位', () => {
  withFakeDom((env) => {
    const doc = (globalThis as unknown as { document: { body: FakeEl } }).document
    const win = (globalThis as unknown as { window: { innerWidth: number; innerHeight: number } }).window
    delete (globalThis as unknown as { requestAnimationFrame?: unknown }).requestAnimationFrame
    const anchor = new FakeEl('div')
    anchor.rect = { top: 700, bottom: 760, left: 100, width: 500, height: 60 }
    const controller = new HistoryOverlayController()
    controller.setAnchor(anchor as unknown as Element)
    controller.render(
      { texts: ['a'], ages: [null], highlight: 0, query: '', shown: 1, total: 1 },
      { onPick() {}, onDismiss() {} },
    )
    const panel = doc.body.children[0]!
    assert.equal(panel.style.top, '454px')
    assert.equal(panel.style.left, '30px')

    // 第一次 resize：翻到下方 166px。
    anchor.rect = { top: 100, bottom: 160, left: 800, width: 300, height: 60 }
    win.innerWidth = 800
    win.innerHeight = 700
    env.win.emit('resize')
    assert.equal(panel.style.top, '166px')
    assert.equal(panel.style.left, '152px')

    // 第二次 resize：视口恢复、anchor 回到底部，必须重新重定位到 454px（旧实现停在 166px）。
    anchor.rect = { top: 700, bottom: 760, left: 100, width: 500, height: 60 }
    win.innerWidth = 1200
    win.innerHeight = 900
    env.win.emit('resize')
    assert.equal(panel.style.top, '454px')
    assert.equal(panel.style.left, '30px')

    // 连续 scroll 同样同步跟随。
    anchor.rect = { top: 300, bottom: 360, left: 200, width: 300, height: 60 }
    win.innerWidth = 800
    win.innerHeight = 700
    env.doc.emit('scroll')
    assert.equal(panel.style.top, '54px')
    anchor.rect = { top: 700, bottom: 760, left: 100, width: 500, height: 60 }
    win.innerWidth = 1200
    win.innerHeight = 900
    env.doc.emit('scroll')
    assert.equal(panel.style.top, '454px')
    assert.equal(env.raf.size, 0, '无 rAF 降级不得登记帧 ID')
    controller.hide()
  })
})
