import test from 'node:test'
import assert from 'node:assert/strict'
import {
  splitHighlighted,
  formatPreview,
  calculatePanelTop,
  HistoryOverlayController,
} from '../src/client/history-overlay.ts'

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
  assert.equal(result[0].text, 'Hello')
  assert.equal(result[0].match, true)
  assert.equal(result[1].text, ' ')
  assert.equal(result[1].match, false)
  assert.equal(result[2].text, 'HELLO')
  assert.equal(result[2].match, true)
  assert.equal(result[3].text, ' ')
  assert.equal(result[3].match, false)
  assert.equal(result[4].text, 'hello')
  assert.equal(result[4].match, true)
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
  querySelector(sel: string): FakeEl | null {
    const want = sel.replace(/^#/, '')
    const walk = (node: FakeEl): FakeEl | null => {
      for (const c of node.children) {
        if (c.attrs.id === want) return c
        const hit = walk(c)
        if (hit) return hit
      }
      return null
    }
    return walk(this)
  }
  addEventListener(): void {}
  removeEventListener(): void {}
  getBoundingClientRect() { return { top: 500, bottom: 560, left: 0, width: 600, height: 60 } }
  get offsetHeight(): number { return 240 }
  scrollIntoView(): void {}
}

function withFakeDom<T>(run: () => T): T {
  const g = globalThis as unknown as Record<string, unknown>
  const saved = { document: g.document, window: g.window, Node: g.Node, HTMLElement: g.HTMLElement }
  const body = new FakeEl('body')
  g.document = {
    body,
    head: new FakeEl('head'),
    createElement: (t: string) => new FakeEl(t),
    getSelection: () => null,
    querySelector: () => null,
    addEventListener() {},
    removeEventListener() {},
  }
  g.window = { innerWidth: 1200, innerHeight: 900 }
  g.HTMLElement = FakeEl
  g.Node = FakeEl
  try { return run() } finally {
    g.document = saved.document
    g.window = saved.window
    g.Node = saved.Node
    g.HTMLElement = saved.HTMLElement
  }
}

test('S2-2 命中超过 HISTORY_MAX_ROWS 时高亮下标必须夹回可见范围', () => {
  withFakeDom(() => {
    const total = 300
    const texts = Array.from({ length: total }, (_, i) => `prompt-${i}`)
    const controller = new HistoryOverlayController()
    controller.render(
      { texts, ages: texts.map(() => null), highlight: total - 1, query: '', shown: total, total },
      { onPick() {}, onDismiss() {} },
    )
    const doc = (globalThis as unknown as { document: { body: FakeEl } }).document
    const panel = doc.body.children.find((c) => c.attrs.role === 'listbox')
    assert.ok(panel, '面板必须已挂载')

    const collect = (n: FakeEl): FakeEl[] => {
      const out: FakeEl[] = []
      const walk = (x: FakeEl): void => { for (const c of x.children) { out.push(c); walk(c) } }
      walk(n)
      return out
    }
    const rows = collect(panel).filter((c) => c.tagName === 'BUTTON')
    assert.equal(rows.length, 200, '渲染行数受 HISTORY_MAX_ROWS 限制')

    // 关键断言：aria 指向的 id 必须真实存在，否则屏幕阅读器与 scrollIntoView 全部落空。
    const aria = panel.getAttribute('aria-activedescendant')
    assert.ok(aria !== null, '必须有 aria-activedescendant')
    const target = doc.body.querySelector('#' + aria)
    assert.ok(target !== null, `aria-activedescendant 指向的 ${aria} 必须真实渲染出来`)

    const selected = rows.filter((c) => c.getAttribute('aria-selected') === 'true')
    assert.equal(selected.length, 1, '恰好一行被标记为选中')

    controller.destroy()
  })
})
