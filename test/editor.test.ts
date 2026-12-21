import test from 'node:test'
import assert from 'node:assert/strict'

// 在 Node 裸环境下为 editor 提供极简 DOM 契约模拟
class FakeNode {
  parentNode: FakeNode | null = null
  childNodes: FakeNode[] = []
  textContent: string = ''
  nodeName: string = '#text'
  nodeType: number = 3 // Node.TEXT_NODE

  contains(other: FakeNode | null): boolean {
    if (!other) return false
    let cur: FakeNode | null = other
    while (cur) {
      if (cur === this) return true
      cur = cur.parentNode
    }
    return false
  }

  appendChild(child: FakeNode): FakeNode {
    child.parentNode = this
    this.childNodes.push(child)
    return child
  }

  /** 与真实 DOM 一致：文本节点的 parentElement 是最近的元素祖先。 */
  get parentElement(): FakeElement | null {
    return this.parentNode instanceof FakeElement ? this.parentNode : null
  }
}

class FakeElement extends FakeNode {
  override nodeName: string = 'DIV'
  override nodeType: number = 1 // Node.ELEMENT_NODE
  /** 本元素匹配的选择器（假 DOM 只支持测试需要的这一个）。 */
  selector: string = ''
  /** focusEditor 只调用 focus({preventScroll})：记录实参供断言，不模拟真实焦点转移。 */
  focusedWith: { preventScroll?: boolean } | null = null
  focus(options?: { preventScroll?: boolean }): void {
    this.focusedWith = options ?? {}
  }
  get firstElementChild(): FakeElement | null {
    return (this.childNodes.find(c => c instanceof FakeElement) as FakeElement) || null
  }
  get lastElementChild(): FakeElement | null {
    const list = this.childNodes.filter(c => c instanceof FakeElement) as FakeElement[]
    return list.length > 0 ? list[list.length - 1]! : null
  }
  matches(selector: string): boolean { return this.selector === selector }
  closest(selector: string): FakeElement | null {
    let cur: FakeNode | null = this
    while (cur !== null) {
      if (cur instanceof FakeElement && cur.matches(selector)) return cur
      cur = cur.parentNode
    }
    return null
  }
  /** 只实现 editorHost 用到的两种选择器：原生 textarea 与 Lexical 编辑宿主。 */
  querySelector(selector: string): FakeElement | null {
    const want = selector === 'textarea' ? 'TEXTAREA'
      : selector === '[data-composer-input]' ? 'EDITOR'
      : null
    if (want === null) return null
    const visit = (n: FakeElement): FakeElement | null => {
      for (const child of n.childNodes) {
        if (!(child instanceof FakeElement)) continue
        if (child.nodeName === want) return child
        const hit = visit(child)
        if (hit !== null) return hit
      }
      return null
    }
    return visit(this)
  }
}

class FakeTextArea extends FakeElement {
  override nodeName: string = 'TEXTAREA'
  value: string = ''
  selectionStart: number = 0
  selectionEnd: number = 0
}

const FAKE_NODE_FILTER = { SHOW_ELEMENT: 1, SHOW_TEXT: 4 }

/**
 * 在作用域内改写全局，结束后逐一还原原描述符。
 *
 * 旧写法在模块级覆盖 globalThis.Element 等且从不恢复，用例靠执行顺序与
 * 每例自设 document 才不互相污染；新增一条不设 document 的用例就会
 * 取决于它前面跑过什么。这里保存/恢复每个被改写的全局。
 */
function withFakeDom<T>(globals: Record<string, unknown>, run: () => T): T {
  const saved = Object.entries(globals).map(([name]) =>
    [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
  for (const [name, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true })
  }
  try {
    return run()
  } finally {
    for (const [name, descriptor] of saved) {
      if (descriptor === undefined) delete (globalThis as Record<string, unknown>)[name]
      else Object.defineProperty(globalThis, name, descriptor)
    }
  }
}

/** editor.ts 在调用期才读取的全局；document 由各用例单独给。 */
const domGlobals = (document?: unknown): Record<string, unknown> => ({
  Element: FakeElement,
  HTMLTextAreaElement: FakeTextArea,
  NodeFilter: FAKE_NODE_FILTER,
  ...(document === undefined ? {} : { document }),
})

// ---- 贴近真实语义的 Range 支撑（只实现测试用到的部分） ----

/** node 到 ancestor 之间的直接子节点；调用方保证 ancestor 是祖先。 */
function childOfAncestor(ancestor: FakeNode, node: FakeNode): FakeNode {
  let child = node
  while (child.parentNode !== ancestor) {
    assert.ok(child.parentNode !== null, '节点必须在祖先之下')
    child = child.parentNode
  }
  return child
}

function commonAncestor(a: FakeNode, b: FakeNode): FakeNode {
  const ancestors = new Set<FakeNode>()
  for (let n: FakeNode | null = a; n !== null; n = n.parentNode) ancestors.add(n)
  let cur: FakeNode | null = b
  while (cur !== null && !ancestors.has(cur)) cur = cur.parentNode
  return cur ?? a
}

/** 标准 DOM 边界点比较：负数表示 (a, aOffset) 在 (b, bOffset) 之前。 */
function comparePoints(a: FakeNode, aOffset: number, b: FakeNode, bOffset: number): number {
  if (a === b) return aOffset - bOffset
  if (a.contains(b)) {
    const index = a.childNodes.indexOf(childOfAncestor(a, b))
    return aOffset <= index ? -1 : 1
  }
  if (b.contains(a)) {
    const index = b.childNodes.indexOf(childOfAncestor(b, a))
    return bOffset <= index ? 1 : -1
  }
  const common = commonAncestor(a, b)
  const indexA = common.childNodes.indexOf(childOfAncestor(common, a))
  const indexB = common.childNodes.indexOf(childOfAncestor(common, b))
  return indexA < indexB ? -1 : 1
}

/** 按 whatToShow 深度优先遍历 root 的后代（不含 root 自身，与真实 TreeWalker 一致）。 */
function walkNodes(root: FakeNode, whatToShow: number): { nextNode: () => FakeNode | null } {
  const out: FakeNode[] = []
  const visit = (n: FakeNode): void => {
    for (const child of n.childNodes) {
      const shown = child.nodeType === 3 ? (whatToShow & 4) !== 0 : (whatToShow & 1) !== 0
      if (shown) out.push(child)
      visit(child)
    }
  }
  visit(root)
  let i = 0
  return { nextNode: () => (i < out.length ? out[i++]! : null) }
}

/** 真实的 Range 语义：intersectsNode 按边界点比较，而不是按文本位置近似。 */
function fakeRange(root: FakeNode): Record<string, unknown> {
  let startNode: FakeNode | null = null
  let startOffset = 0
  let endNode: FakeNode | null = null
  let endOffset = 0
  return {
    setStart(node: FakeNode, offset: number): void { startNode = node; startOffset = offset },
    setEnd(node: FakeNode, offset: number): void { endNode = node; endOffset = offset },
    get startContainer(): FakeNode | null { return startNode },
    get startOffset(): number { return startOffset },
    get commonAncestorContainer(): FakeNode {
      return startNode !== null && endNode !== null ? commonAncestor(startNode, endNode) : root
    },
    intersectsNode(node: FakeNode): boolean {
      if (startNode === null || endNode === null) return false
      const nodeEnd = node.nodeType === 3 ? node.textContent.length : node.childNodes.length
      return comparePoints(startNode, startOffset, node, nodeEnd) < 0
        && comparePoints(endNode, endOffset, node, 0) > 0
    },
    getBoundingClientRect: () => ({ top: 0, bottom: 0, height: 0 }),
    collapse: () => {},
    selectNodeContents: () => {},
  }
}

/** contenteditable 用例的最小 document：选区 + 真实 Range/TreeWalker。 */
function editableDocument(
  host: FakeElement,
  selection: { anchorNode: FakeNode; anchorOffset: number; focusNode?: FakeNode; focusOffset?: number },
  caret?: { startContainer?: FakeNode | null; startOffset?: number },
): Record<string, unknown> {
  const { focusNode = selection.anchorNode, focusOffset = selection.anchorOffset } = selection
  return {
    activeElement: host,
    getSelection: () => ({
      rangeCount: 1,
      isCollapsed: true,
      anchorNode: selection.anchorNode,
      anchorOffset: selection.anchorOffset,
      focusNode,
      focusOffset,
      getRangeAt: () => ({ getBoundingClientRect: () => ({ top: 0, bottom: 0, height: 0 }) }),
      removeAllRanges: () => {},
      addRange: (range: { startContainer?: FakeNode | null; startOffset?: number }) => {
        if (caret !== undefined) {
          caret.startContainer = range.startContainer ?? null
          caret.startOffset = range.startOffset ?? 0
        }
      },
    }),
    createRange: () => fakeRange(host),
    createTreeWalker: (root: FakeNode, whatToShow: number) => walkNodes(root, whatToShow),
  }
}

// 引入待测模块
const { isCaretOnFirstLine, isCaretOnLastLine, editorText, editorSelectionOffsets, composerCardOf, editorHost, editorFocused, setEditorCaret, ownsRange, isEditorTarget, editorSelectedText, focusEditor } = await import('../src/client/editor.ts')

test('withFakeDom：作用域结束即还原被改写的全局，不泄漏给后续用例', () => {
  const elementBefore = Object.getOwnPropertyDescriptor(globalThis, 'Element')
  withFakeDom(domGlobals({ querySelector: () => null }), () => {
    assert.equal(globalThis.Element, FakeElement, '作用域内必须生效')
    assert.equal(typeof (globalThis as Record<string, unknown>).document, 'object', '作用域内必须有假 document')
  })
  assert.deepEqual(Object.getOwnPropertyDescriptor(globalThis, 'Element'), elementBefore,
    '作用域结束后 Element 必须还原为原描述符')
  assert.equal('document' in globalThis, false, '作用域结束后 document 必须被删除，而不是留给下一个用例')
})

test('textarea: 单行文本光标任意位置既是首行也是末行', () => {
  withFakeDom(domGlobals(), () => {
    const ta = new FakeTextArea()
    ta.value = 'hello world'
    ta.selectionStart = 5
    assert.equal(isCaretOnFirstLine(ta as unknown as HTMLTextAreaElement), true)
    assert.equal(isCaretOnLastLine(ta as unknown as HTMLTextAreaElement), true)
  })
})

test('textarea: 多行文本首行、中行、末行精准区分', () => {
  withFakeDom(domGlobals(), () => {
    const ta = new FakeTextArea()
    ta.value = 'line1\nline2\nline3'

    // 第一行中段
    ta.selectionStart = 3
    assert.equal(isCaretOnFirstLine(ta as unknown as HTMLTextAreaElement), true)
    assert.equal(isCaretOnLastLine(ta as unknown as HTMLTextAreaElement), false)

    // 第二行中段
    ta.selectionStart = 8
    assert.equal(isCaretOnFirstLine(ta as unknown as HTMLTextAreaElement), false)
    assert.equal(isCaretOnLastLine(ta as unknown as HTMLTextAreaElement), false)

    // 第三行中段
    ta.selectionStart = 15
    assert.equal(isCaretOnFirstLine(ta as unknown as HTMLTextAreaElement), false)
    assert.equal(isCaretOnLastLine(ta as unknown as HTMLTextAreaElement), true)
  })
})

test('contenteditable (Lexical 段落模型): 修复多段落无 br 导致的致命误判', () => {
  const host = new FakeElement()
  const p1 = new FakeElement()
  p1.nodeName = 'P'
  p1.textContent = '段落一'

  const p2 = new FakeElement()
  p2.nodeName = 'P'
  p2.textContent = '段落二'

  host.appendChild(p1)
  host.appendChild(p2)

  let activeAnchor: FakeNode = p2
  let activeOffset = 2
  const document = {
    getSelection: () => ({
      rangeCount: 1,
      anchorNode: activeAnchor,
      anchorOffset: activeOffset,
      isCollapsed: true,
      getRangeAt: () => ({}),
    }),
    createRange: () => ({
      setStart: () => {},
      setEnd: () => {},
      intersectsNode: () => false,
      commonAncestorContainer: host,
    }),
    createTreeWalker: () => ({
      nextNode: () => null,
    }),
  }

  withFakeDom(domGlobals(document), () => {
    // 光标在第二段：不能是第一行！
    assert.equal(isCaretOnFirstLine(host as unknown as HTMLElement), false, '第二段光标绝不能被误判为第一行！')
    assert.equal(isCaretOnLastLine(host as unknown as HTMLElement), true, '第二段光标应正确判定为末行')

    // 光标切回第一段
    activeAnchor = p1
    assert.equal(isCaretOnFirstLine(host as unknown as HTMLElement), true, '第一段光标应正确判定为首行')
    assert.equal(isCaretOnLastLine(host as unknown as HTMLElement), false, '第一段光标绝不能被判定为末行')
  })
})

test('contenteditable: 空输入框（仅含一个占位段落）', () => {
  const host = new FakeElement()
  const pEmpty = new FakeElement()
  pEmpty.nodeName = 'P'
  host.appendChild(pEmpty)

  const document = {
    getSelection: () => ({
      rangeCount: 1,
      anchorNode: host,
      anchorOffset: 0,
      isCollapsed: true,
    }),
    createRange: () => ({
      setStart: () => {},
      setEnd: () => {},
      intersectsNode: () => false,
      commonAncestorContainer: host,
    }),
    createTreeWalker: () => ({
      nextNode: () => null,
    }),
  }

  withFakeDom(domGlobals(document), () => {
    assert.equal(isCaretOnFirstLine(host as unknown as HTMLElement), true)
    assert.equal(isCaretOnLastLine(host as unknown as HTMLElement), true)
  })
})

test('contenteditable: 当 anchorNode 为 host 且 anchorOffset > 0 时，指向后续段落，绝不是第一行', () => {
  const host = new FakeElement()
  const p1 = new FakeElement()
  p1.nodeName = 'P'
  p1.textContent = '段落一'
  const p2 = new FakeElement()
  p2.nodeName = 'P'
  p2.textContent = '段落二'
  host.appendChild(p1)
  host.appendChild(p2)

  // anchorNode 是 host，offset 是 1（指向 p2）
  const document = {
    getSelection: () => ({
      rangeCount: 1,
      anchorNode: host,
      anchorOffset: 1,
      isCollapsed: true,
      getRangeAt: () => ({
        getBoundingClientRect: () => ({ top: 0, bottom: 0, height: 0 }),
      }),
    }),
    createRange: () => ({
      setStart: () => {},
      setEnd: () => {},
      intersectsNode: () => false,
      commonAncestorContainer: host,
      getBoundingClientRect: () => ({ top: 0, bottom: 0, height: 0 }),
      collapse: () => {},
      selectNodeContents: () => {},
    }),
    createTreeWalker: () => ({
      nextNode: () => null,
    }),
  }

  withFakeDom(domGlobals(document), () => {
    assert.equal(isCaretOnFirstLine(host as unknown as HTMLElement), false, 'anchorOffset > 0 指向第 2 段时绝不能被误判为第一行！')
    assert.equal(isCaretOnLastLine(host as unknown as HTMLElement), true, 'anchorOffset 为最后一个子节点时应为末行')
  })
})

test('contenteditable: 几何检测（视觉自动换行，无换行符但有视觉行高差）', () => {
  const host = new FakeElement()
  const p1 = new FakeElement()
  p1.nodeName = 'P'
  p1.textContent = '长文本在输入框内产生了多行视觉折行...'
  host.appendChild(p1)

  // 模拟光标在第二行（top: 50, bottom: 70），首行高度为（top: 20, bottom: 40）
  const document = {
    getSelection: () => ({
      rangeCount: 1,
      anchorNode: p1,
      anchorOffset: 20,
      isCollapsed: true,
      getRangeAt: () => ({
        getBoundingClientRect: () => ({ top: 50, bottom: 70, height: 20 }),
      }),
    }),
    createRange: () => {
      let isFirst = true
      return {
        setStart: () => {},
        setEnd: () => {},
        intersectsNode: () => false,
        commonAncestorContainer: host,
        selectNodeContents: () => {},
        collapse: (toStart: boolean) => { isFirst = toStart },
        getBoundingClientRect: () => isFirst ? { top: 20, bottom: 40, height: 20 } : { top: 50, bottom: 70, height: 20 },
      }
    },
    createTreeWalker: () => ({
      nextNode: () => null,
    }),
  }

  withFakeDom(domGlobals(document), () => {
    assert.equal(isCaretOnFirstLine(host as unknown as HTMLElement), false, '光标视觉位置在第二行时，绝不能被误判为第一行！')
    assert.equal(isCaretOnLastLine(host as unknown as HTMLElement), true, '光标视觉位置在末行时应为末行')
  })
})

test('contenteditable: 元素锚点的选区偏移按文档序文本计算，不落到全文末尾', () => {
  // host 结构：<p>ab</p><p（空）></p><p>cd</p>
  const host = new FakeElement()
  const p1 = new FakeElement()
  p1.nodeName = 'P'
  const t1 = new FakeNode()
  t1.textContent = 'ab'
  p1.appendChild(t1)

  const p2 = new FakeElement() // Lexical 空段落：锚点落在元素上
  p2.nodeName = 'P'

  const p3 = new FakeElement()
  p3.nodeName = 'P'
  const t3 = new FakeNode()
  t3.textContent = 'cd'
  p3.appendChild(t3)

  host.appendChild(p1)
  host.appendChild(p2)
  host.appendChild(p3)

  const textOf = (n: FakeNode): string =>
    n.nodeName === '#text' ? n.textContent : n.childNodes.map(textOf).join('')

  // 只实现本用例需要的 Range 语义：host 起点 → end 锚点的文档序文本。
  const makeRange = () => {
    let endNode: FakeNode | null = null
    let endOffset = 0
    return {
      setStart: () => {},
      setEnd: (n: FakeNode, o: number) => { endNode = n; endOffset = o },
      toString: () => {
        let acc = ''
        let done = false
        const walk = (n: FakeNode): void => {
          if (done) return
          if (n === endNode) {
            if (n.nodeName === '#text') {
              acc += n.textContent.slice(0, endOffset)
            } else {
              for (let i = 0; i < Math.min(endOffset, n.childNodes.length); i += 1) {
                const child = n.childNodes[i]
                if (child !== undefined) acc += textOf(child)
              }
            }
            done = true
            return
          }
          if (n.nodeName === '#text') {
            acc += n.textContent
            return
          }
          for (const c of n.childNodes) walk(c)
        }
        walk(host)
        return acc
      },
      intersectsNode: () => false,
      commonAncestorContainer: host,
      getBoundingClientRect: () => ({ top: 0, bottom: 0, height: 0 }),
      collapse: () => {},
      selectNodeContents: () => {},
    }
  }

  let anchor: FakeNode = p2
  let anchorOffset = 0
  const document = {
    activeElement: host,
    getSelection: () => ({
      rangeCount: 1,
      anchorNode: anchor,
      anchorOffset,
      focusNode: anchor,
      focusOffset: anchorOffset,
      isCollapsed: true,
    }),
    createRange: makeRange,
    createTreeWalker: () => {
      const texts = [t1, t3]
      let i = 0
      return { nextNode: () => (i < texts.length ? texts[i++] : null) }
    },
  }

  withFakeDom(domGlobals(document), () => {
    // 空段落锚点：该元素之前的文本是 'ab'；旧实现匹配不到元素，累加到全文末尾 'abcd'。
    assert.deepEqual(editorSelectionOffsets(host as unknown as HTMLElement), { start: 2, end: 2 })

    // 段落边界锚点：offset 是子节点索引（1 = p1 末尾），同样应得到 'ab'。
    anchor = p1
    anchorOffset = 1
    assert.deepEqual(editorSelectionOffsets(host as unknown as HTMLElement), { start: 2, end: 2 })
  })
})

test('多卡片并存：composerCardOf 按事件目标归属，editorHost(card) 只查该卡片', () => {
  const card1 = new FakeElement()
  card1.selector = '[data-composer-card]'
  const card2 = new FakeElement()
  card2.selector = '[data-composer-card]'
  const ta1 = new FakeTextArea()
  const ta2 = new FakeTextArea()
  card1.appendChild(ta1)
  card2.appendChild(ta2)
  const inner = new FakeElement()
  card2.appendChild(inner)

  // 全局查询故意总是指向第一张卡片，模拟多会话并存时 document.querySelector 的行为。
  const document = {
    querySelector: (sel: string) => (sel === '[data-composer-card]' ? card1 : null),
  }

  withFakeDom(domGlobals(document), () => {
    assert.equal(composerCardOf(inner as unknown as EventTarget), card2, '必须返回事件目标最近的卡片')
    assert.equal(composerCardOf(new FakeElement() as unknown as EventTarget), null, '卡片外的事件不得命中任何卡片')
    assert.equal(editorHost(), ta1, '不传卡片时保持旧的全局行为')
    assert.equal(editorHost(card2 as unknown as Element), ta2, '传入卡片时必须只在该卡片内查找，不能落到全局第一个卡片')
    assert.equal(editorHost(null), null, '显式 null 表示没有归属卡片，不得回退全局第一张卡片')
  })
})

test('editorHost/editorFocused：显式 null 不回落全局首卡', () => {
  const card1 = new FakeElement()
  card1.selector = '[data-composer-card]'
  const card2 = new FakeElement()
  card2.selector = '[data-composer-card]'
  const ta1 = new FakeTextArea()
  const ta2 = new FakeTextArea()
  card1.appendChild(ta1)
  card2.appendChild(ta2)
  const document = {
    activeElement: ta1,
    querySelector: (sel: string) => (sel === '[data-composer-card]' ? card1 : null),
  }
  withFakeDom(domGlobals(document), () => {
    assert.equal(editorHost(null), null)
    assert.equal(editorFocused(null), false, '没有归属卡片时不得把焦点判到全局第一张卡片')
    assert.equal(editorHost(), ta1, '不传参仍保持全局首卡兼容')
    assert.equal(editorHost(card2 as unknown as Element), ta2)
  })
})

test('多卡片并存：Range 归属只认选区所在卡片，别的实例不得插入引用', () => {
  const cardA = new FakeElement()
  cardA.selector = '[data-composer-card]'
  const cardB = new FakeElement()
  cardB.selector = '[data-composer-card]'
  // A 卡片内部结构：cardA > p > 文本节点，Range 的公共祖先落在文本节点上。
  const paragraph = new FakeElement()
  const textNode = new FakeNode()
  cardA.appendChild(paragraph)
  paragraph.appendChild(textNode)
  const rangeInA = { commonAncestorContainer: textNode } as unknown as Range

  withFakeDom(domGlobals(), () => {
    // 这就是「两个卡片实例、A 内选区」的路由判定：A 允许插入引用，B 必须被拒。
    // 去掉 ownsRange 里的卡片比较（例如只判 card !== null）后，B 的断言会变红。
    const elA = cardA as unknown as Element
    const elB = cardB as unknown as Element
    assert.equal(ownsRange(rangeInA, elA), true, 'A 卡片内的选区必须归 A')
    assert.equal(ownsRange(rangeInA, elB), false,
      'B 实例绝不能对 A 的选区动手，否则「引用」会写进 B 会话的输入框')

    // 选区在卡片外（正文区）或实例没有卡片时，都不归属任何输入框实例。
    const outside = new FakeNode()
    const rangeOutside = { commonAncestorContainer: outside } as unknown as Range
    assert.equal(ownsRange(rangeOutside, elA), false, '卡片外的选区不得归 A')
    assert.equal(ownsRange(rangeOutside, elB), false, '卡片外的选区不得归 B')
    assert.equal(ownsRange(null, elA), false, '没有选区时不得归属')
    assert.equal(ownsRange(rangeInA, null), false, '实例没有卡片时不得动手')
  })
})

test('contenteditable: host 级锚点按文本偏移换算，不把子节点索引当文本偏移', () => {
  // host 结构：<p>ab</p><p>cd</p>；锚点是 host 自身、offset=1（指向第二个子节点）。
  const host = new FakeElement()
  const p1 = new FakeElement()
  p1.nodeName = 'P'
  const t1 = new FakeNode()
  t1.textContent = 'ab'
  p1.appendChild(t1)
  const p2 = new FakeElement()
  p2.nodeName = 'P'
  const t2 = new FakeNode()
  t2.textContent = 'cd'
  p2.appendChild(t2)
  host.appendChild(p1)
  host.appendChild(p2)

  const textOf = (n: FakeNode): string =>
    n.nodeName === '#text' ? n.textContent : n.childNodes.map(textOf).join('')

  // 只实现本用例需要的 Range 语义：host 起点 → end 锚点的文档序文本。
  const makeRange = () => {
    let endNode: FakeNode | null = null
    let endOffset = 0
    return {
      setStart: () => {},
      setEnd: (n: FakeNode, o: number) => { endNode = n; endOffset = o },
      toString: () => {
        let acc = ''
        let done = false
        const walk = (n: FakeNode): void => {
          if (done) return
          if (n === endNode) {
            if (n.nodeName === '#text') {
              acc += n.textContent.slice(0, endOffset)
            } else {
              for (let i = 0; i < Math.min(endOffset, n.childNodes.length); i += 1) {
                const child = n.childNodes[i]
                if (child !== undefined) acc += textOf(child)
              }
            }
            done = true
            return
          }
          if (n.nodeName === '#text') {
            acc += n.textContent
            return
          }
          for (const c of n.childNodes) walk(c)
        }
        walk(host)
        return acc
      },
      intersectsNode: () => false,
      commonAncestorContainer: host,
    }
  }

  const document = {
    activeElement: host,
    getSelection: () => ({
      rangeCount: 1,
      anchorNode: host,
      anchorOffset: 1,
      focusNode: host,
      focusOffset: 1,
      isCollapsed: true,
    }),
    createRange: makeRange,
    createTreeWalker: () => {
      const texts = [t1, t2]
      let i = 0
      return { nextNode: () => (i < texts.length ? texts[i++] : null) }
    },
  }

  withFakeDom(domGlobals(document), () => {
    // 旧实现直接返回 offset=1（子节点索引）；正确值是第一段文本长度 2。
    assert.deepEqual(editorSelectionOffsets(host as unknown as HTMLElement), { start: 2, end: 2 })
  })
})

test('contenteditable: 段落内的软换行 <br> 参与首末行判定', () => {
  const buildLines = (): { host: FakeElement; before: FakeNode; after: FakeNode } => {
    const host = new FakeElement()
    const p = new FakeElement()
    p.nodeName = 'P'
    const before = new FakeNode()
    before.textContent = 'ab'
    const br = new FakeElement()
    br.nodeName = 'BR'
    const after = new FakeNode()
    after.textContent = 'cd'
    p.appendChild(before)
    p.appendChild(br)
    p.appendChild(after)
    host.appendChild(p)
    return { host, before, after }
  }

  const { host, before, after } = buildLines()
  withFakeDom(domGlobals(editableDocument(host, { anchorNode: before, anchorOffset: 1 })), () => {
    assert.equal(isCaretOnFirstLine(host as unknown as HTMLElement), true, '软换行之前仍在第一行')
    assert.equal(isCaretOnLastLine(host as unknown as HTMLElement), false, '软换行之后还有内容，不得判为末行')
  })
  withFakeDom(domGlobals(editableDocument(host, { anchorNode: after, anchorOffset: 1 })), () => {
    assert.equal(isCaretOnFirstLine(host as unknown as HTMLElement), false, '软换行之前已有内容，不得判为首行')
    assert.equal(isCaretOnLastLine(host as unknown as HTMLElement), true, '软换行之后没有内容，应为末行')
  })
})

test('contenteditable: 多段落草稿的末行判定不拿 DOM 偏移与草稿投影偏移比较', () => {
  // 宿主投影 clipboardText 在段落之间有换行（projection.ts），DOM textContent 没有。
  // 三段 a/b/c、光标在第三段行首时，DOM 偏移（2）必然小于 draft 的末换行下标（3）；
  // 旧捷径据此提前判否，回填多行历史后 ↓ 永远退不出浏览。
  const host = new FakeElement()
  const paragraphs = ['a', 'b', 'c'].map((content) => {
    const p = new FakeElement()
    p.nodeName = 'P'
    const t = new FakeNode()
    t.textContent = content
    p.appendChild(t)
    host.appendChild(p)
    return t
  })
  const last = paragraphs[2]!

  withFakeDom(domGlobals(editableDocument(host, { anchorNode: last, anchorOffset: 0 })), () => {
    assert.equal(isCaretOnLastLine(host as unknown as HTMLElement, 'a\nb\nc'), true,
      '第三段行首必须判为末行，不能被「DOM 偏移 < 草稿末换行下标」误导')
    assert.equal(isCaretOnFirstLine(host as unknown as HTMLElement, 'a\nb\nc'), false,
      '第三段行首不是首行')
  })
})

test('contenteditable: chip 的 DOM label 与 clipboardText 长度不同，不影响首末行', () => {
  // 引用 chip 在 DOM 里渲染短 label，投影却是完整的 formatQuoteText Markdown
  // （chip-node.tsx 的 getTextContent 是 clipboardText，QuoteNode 同理）。
  // 两个坐标系长度不同，首末行只能由段落结构与几何决定。
  const host = new FakeElement()
  const p1 = new FakeElement()
  p1.nodeName = 'P'
  const chip = new FakeElement()
  chip.nodeName = 'SPAN'
  const label = new FakeNode()
  label.textContent = 'Q'
  chip.appendChild(label)
  p1.appendChild(chip)

  const p2 = new FakeElement()
  p2.nodeName = 'P'
  const answer = new FakeNode()
  answer.textContent = 'answer'
  p2.appendChild(answer)
  host.appendChild(p1)
  host.appendChild(p2)

  // 草稿投影：引号块的 clipboardText 远长于 DOM label，后面还有一段回答。
  const draft = '> a much longer quoted passage\n\nanswer'

  withFakeDom(domGlobals(editableDocument(host, { anchorNode: answer, anchorOffset: 3 })), () => {
    assert.equal(isCaretOnLastLine(host as unknown as HTMLElement, draft), true,
      'chip 长度差不得把末段光标误判为非末行')
    assert.equal(isCaretOnFirstLine(host as unknown as HTMLElement, draft), false,
      '第二段光标不是首行')
  })
})

test('contenteditable：setEditorCaret 目标落在尾随空段而不是上一段文本末尾', () => {
  const host = new FakeElement()
  host.nodeName = 'EDITOR'
  const p1 = new FakeElement()
  p1.nodeName = 'P'
  const text = new FakeNode()
  text.textContent = 'abc'
  p1.appendChild(text)
  const p2 = new FakeElement()
  p2.nodeName = 'P'
  const br = new FakeElement()
  br.nodeName = 'BR'
  p2.appendChild(br)
  host.appendChild(p1)
  host.appendChild(p2)
  host.textContent = 'abc'
  const caret: { startContainer?: FakeNode | null; startOffset?: number } = {}
  withFakeDom(domGlobals(editableDocument(host, { anchorNode: text, anchorOffset: 3 }, caret)), () => {
    setEditorCaret(host as unknown as HTMLElement, 'abc\n'.length)
    assert.equal(caret.startContainer, p2, '尾随换行应落入尾随空段')
    assert.equal(caret.startOffset, 0)
  })
})

test('contenteditable：连续尾随空段时 setEditorCaret 落入最后一个空段', () => {
  const host = new FakeElement()
  host.nodeName = 'EDITOR'
  const p1 = new FakeElement()
  p1.nodeName = 'P'
  const text = new FakeNode()
  text.textContent = 'abc'
  p1.appendChild(text)
  const p2 = new FakeElement()
  p2.nodeName = 'P'
  p2.appendChild(Object.assign(new FakeElement(), { nodeName: 'BR' }))
  const p3 = new FakeElement()
  p3.nodeName = 'P'
  p3.appendChild(Object.assign(new FakeElement(), { nodeName: 'BR' }))
  host.appendChild(p1)
  host.appendChild(p2)
  host.appendChild(p3)
  host.textContent = 'abc'
  const caret: { startContainer?: FakeNode | null; startOffset?: number } = {}
  withFakeDom(domGlobals(editableDocument(host, { anchorNode: text, anchorOffset: 3 }, caret)), () => {
    setEditorCaret(host as unknown as HTMLElement, 'abc\n\n'.length)
    assert.equal(caret.startContainer, p3, '连续尾随空段应落入最后一个空段')
    assert.equal(caret.startOffset, 0)
  })
})

test('contenteditable：setEditorCaret 多段末尾仍落在最后文本节点末尾', () => {
  const host = new FakeElement()
  host.nodeName = 'EDITOR'
  const p1 = new FakeElement()
  p1.nodeName = 'P'
  p1.appendChild(Object.assign(new FakeNode(), { textContent: 'a' }))
  const p2 = new FakeElement()
  p2.nodeName = 'P'
  p2.appendChild(Object.assign(new FakeNode(), { textContent: 'b' }))
  const p3 = new FakeElement()
  p3.nodeName = 'P'
  const last = new FakeNode()
  last.textContent = 'c'
  p3.appendChild(last)
  host.appendChild(p1)
  host.appendChild(p2)
  host.appendChild(p3)
  host.textContent = 'abc'
  const caret: { startContainer?: FakeNode | null; startOffset?: number } = {}
  withFakeDom(domGlobals(editableDocument(host, { anchorNode: last, anchorOffset: 1 }, caret)), () => {
    setEditorCaret(host as unknown as HTMLElement, 5)
    assert.equal(caret.startContainer, last)
    assert.equal(caret.startOffset, 1)
  })
})

test('R39-17a. isEditorTarget 路由：只接管卡片内编辑器（textarea / contenteditable）的目标', () => {
  const card = new FakeElement()
  card.selector = '[data-composer-card]'
  const ta = new FakeTextArea()
  card.appendChild(ta)
  const editor = new FakeElement()
  editor.selector = '[data-composer-input]'
  card.appendChild(editor)
  const inner = new FakeElement()
  editor.appendChild(inner)
  const plain = new FakeElement()
  card.appendChild(plain)
  const outside = new FakeElement()

  withFakeDom(domGlobals(), () => {
    assert.equal(isEditorTarget(ta as unknown as EventTarget), true, '卡片内 textarea 必须接管')
    assert.equal(isEditorTarget(editor as unknown as EventTarget), true, 'contenteditable 宿主必须接管')
    assert.equal(isEditorTarget(inner as unknown as EventTarget), true, 'contenteditable 内部节点必须接管')
    assert.equal(isEditorTarget(plain as unknown as EventTarget), false, '卡片内普通元素不得接管')
    assert.equal(isEditorTarget(outside as unknown as EventTarget), false, '卡片外目标不得接管')
    assert.equal(isEditorTarget(null), false, '非元素目标不得接管')
  })
})

test('R39-17b. editorSelectedText：textarea 与 contenteditable 的选区读取', () => {
  const ta = new FakeTextArea()
  ta.value = 'hello world'
  ta.selectionStart = 6
  ta.selectionEnd = 11

  const host = new FakeElement()
  const p1 = new FakeElement()
  p1.nodeName = 'P'
  const t1 = new FakeNode()
  t1.textContent = 'ab'
  p1.appendChild(t1)
  const p2 = new FakeElement()
  p2.nodeName = 'P'
  const t2 = new FakeNode()
  t2.textContent = 'cd'
  p2.appendChild(t2)
  host.appendChild(p1)
  host.appendChild(p2)

  let active: FakeNode = ta
  let collapsed = false
  let anchor: FakeNode = t1
  const focus: FakeNode = t2
  const document = {
    get activeElement(): FakeNode { return active },
    getSelection: () => ({
      isCollapsed: collapsed,
      rangeCount: 1,
      anchorNode: anchor,
      anchorOffset: 1,
      focusNode: focus,
      focusOffset: 1,
      toString: () => 'b\ncd',
    }),
  }

  withFakeDom(domGlobals(document), () => {
    assert.equal(editorSelectedText(ta as unknown as HTMLTextAreaElement), 'world', '有选区时返回选中文本')
    ta.selectionStart = ta.selectionEnd = 3
    assert.equal(editorSelectedText(ta as unknown as HTMLTextAreaElement), '', '无选区时为空')
    ta.selectionStart = 6
    ta.selectionEnd = 11
    active = host
    assert.equal(editorSelectedText(ta as unknown as HTMLTextAreaElement), '', '未聚焦的 textarea 不返回选区')
    active = ta

    assert.equal(editorSelectedText(host as unknown as HTMLElement), 'b\ncd', 'contenteditable 多行选区原样返回')
    collapsed = true
    assert.equal(editorSelectedText(host as unknown as HTMLElement), '', '折叠选区为空')
    collapsed = false
    anchor = new FakeNode()
    assert.equal(editorSelectedText(host as unknown as HTMLElement), '', '选区不在 host 内时为空')
  })
})

test('R39-17c. focusEditor：无滚动地聚焦 host，且不改变现有选区', () => {
  const ta = new FakeTextArea()
  ta.value = 'abc'
  ta.selectionStart = 1
  ta.selectionEnd = 2
  withFakeDom(domGlobals(), () => {
    focusEditor(ta as unknown as HTMLTextAreaElement)
    assert.deepEqual(ta.focusedWith, { preventScroll: true }, '必须用 preventScroll 聚焦，避免页面跳动')
    assert.equal(ta.selectionStart, 1, '聚焦不得改动选区起点')
    assert.equal(ta.selectionEnd, 2, '聚焦不得改动选区终点')
  })
})
