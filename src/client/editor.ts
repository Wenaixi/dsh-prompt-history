/**
 * DSH 0.3.0-rc.4 输入框编辑器底层适配器。
 *
 * 现代 DSH 采用 Lexical contenteditable 宿主（`[data-composer-input]`），
 * 内部草稿修改通过 `inputActions.setDraft` 流转，选区与光标映射通过 DOM Selection 与 TreeWalker 计算；
 * 同时保持对原生单行与多行编辑器的容积适配。精准判定视觉与逻辑行首末行，防止方向键历史回溯误吞正常多行光标移动。
 */

export const COMPOSER_CARD = '[data-composer-card]'
/** The Lexical contenteditable host attribute (rc.4). */
const EDITOR_HOST = '[data-composer-input]'

/**
 * 事件目标所属的 composer 卡片；不在任何输入框内时为 null。
 *
 * 多会话（主会话 + sidebar-chat）并存时页面里有多张卡片，document 级监听
 * 必须先定位「这次事件发生在哪张卡片」，再和本实例自己的卡片比对。
 */
export function composerCardOf(target: EventTarget | null): Element | null {
  if (!(target instanceof Element)) return null
  return target.closest(COMPOSER_CARD)
}

/**
 * 选区是否归属于给定的 composer 卡片。
 *
 * 划词工具栏是模块级单例：同一页面的每个 InputHistory 实例都会收到
 * selectionchange，最后挂载的实例会覆盖 onQuote。只有选区所属卡片的实例
 * 才允许安装引用回调，否则 A 会话的选区会被写进 B 会话的输入框。
 *
 * Range 的公共祖先可能是文本节点，先归到最近的元素再沿 DOM 向上找卡片。
 */
export function ownsRange(range: Range | null, card: Element | null): boolean {
  if (range === null || card === null) return false
  const node = range.commonAncestorContainer
  const element = node instanceof Element ? node : node.parentElement
  return composerCardOf(element) === card
}

/**
 * The composer editor host (textarea on old DSH, contenteditable on new), if any.
 * @param card - composer card to search; undefined = whole document, null = no card (returns null).
 */
export function editorHost(card?: Element | null): HTMLTextAreaElement | HTMLElement | null {
  // undefined（不传）保持旧的全局查找；显式 null 表示没有归属卡片，直接返回 null。
  const root = card === undefined ? document.querySelector<HTMLElement>(COMPOSER_CARD) : card
  if (root === null) return null
  const textarea = root.querySelector<HTMLTextAreaElement>('textarea')
  if (textarea !== null) return textarea
  return root.querySelector<HTMLElement>(EDITOR_HOST)
}

/** Is the event target the composer editor (the host or a node inside it)? */
export function isEditorTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  if (target.closest(COMPOSER_CARD) === null) return false
  if (target instanceof HTMLTextAreaElement) return true
  return target.closest(EDITOR_HOST) !== null
}

/** Whether the composer editor currently holds focus. */
export function editorFocused(card?: Element | null): boolean {
  const host = editorHost(card)
  if (host === null) return false
  const active = document.activeElement
  return active === host || (active !== null && host.contains(active))
}

/** The editor host's current plain text (its own content, not the draft mirror). */
export function editorText(host: HTMLTextAreaElement | HTMLElement): string {
  if (host instanceof HTMLTextAreaElement) return host.value
  return host.textContent ?? ''
}

/**
 * Text offset of a DOM Selection endpoint within a contenteditable host's
 * textContent (document-order text-node walk). Lexical decorations (chips)
 * are stripped by using the node's text; plain drafts map 1:1 to draft text.
 */
function hostOffsetOf(host: HTMLElement, node: Node, offset: number): number {
  // host 自身作锚点时 offset 同样是子节点索引，不是文本偏移：必须和元素锚点
  // 一样用 Range 换算。早先直接返回 offset，草稿含换行且锚点在编辑器根容器时，
  // 末行判定会读到一个远小于真实文本位置的值，误判「不在末行」而吞掉 ↓。
  if (node === host) {
    try {
      const range = document.createRange()
      range.setStart(host, 0)
      range.setEnd(host, Math.min(offset, host.childNodes.length))
      return range.toString().length
    } catch {
      /* 容错降级至下面的文本遍历 */
    }
  } else if (node.nodeType === 1 /* Node.ELEMENT_NODE */) {
    // 元素锚点（Lexical 的空段落或段落边界）：offset 是子节点索引，不是文本偏移。
    // 直接走文本遍历会匹配不到该元素、一路累加到全文末尾，右键粘贴的落点就偏了。
    // 用 Range 取「host 起点 → 该元素钳制后的子节点位置」之间的文档序文本长度。
    try {
      const range = document.createRange()
      range.setStart(host, 0)
      range.setEnd(node, Math.min(offset, node.childNodes.length))
      return range.toString().length
    } catch {
      /* 容错降级至下面的文本遍历 */
    }
  }
  const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT)
  let acc = 0
  let current: Node | null = walker.nextNode()
  while (current !== null) {
    if (current === node) return acc + Math.min(offset, (current.textContent ?? '').length)
    acc += (current.textContent ?? '').length
    current = walker.nextNode()
  }
  return acc
}

/** Focus the editor host without scrolling (textarea or contenteditable). */
export function focusEditor(host: HTMLTextAreaElement | HTMLElement): void {
  host.focus({ preventScroll: true })
}

/**
 * The editor's selection as draft-text offsets [start, end), or null when the
 * editor is not the active selection owner. Exact on a textarea; best-effort
 * on the contenteditable (maps the DOM Selection through its text content).
 */
export function editorSelectionOffsets(host: HTMLTextAreaElement | HTMLElement): { start: number; end: number } | null {
  if (host instanceof HTMLTextAreaElement) {
    if (document.activeElement !== host) return null
    const start = host.selectionStart ?? 0
    const end = host.selectionEnd ?? start
    return { start, end }
  }
  if (document.activeElement !== host) {
    const hostNode = host.contains(document.activeElement) ? document.activeElement : null
    if (hostNode === null) return null
  }
  const sel = document.getSelection()
  if (sel === null || sel.rangeCount === 0) return null
  const { anchorNode, anchorOffset, focusNode, focusOffset } = sel
  if (anchorNode === null || focusNode === null) return null
  const inHost = (n: Node): boolean => n === host || host.contains(n)
  if (!inHost(anchorNode) || !inHost(focusNode)) return null
  const start = hostOffsetOf(host, anchorNode, anchorOffset)
  const end = hostOffsetOf(host, focusNode, focusOffset)
  return { start: Math.min(start, end), end: Math.max(start, end) }
}

/** The editor's selected text ('' when there is no selection inside it). */
export function editorSelectedText(host: HTMLTextAreaElement | HTMLElement): string {
  if (host instanceof HTMLTextAreaElement) {
    if (document.activeElement !== host) return ''
    const start = host.selectionStart ?? 0
    const end = host.selectionEnd ?? start
    return end > start ? host.value.slice(start, end) : ''
  }
  const sel = document.getSelection()
  if (sel === null || sel.isCollapsed || sel.rangeCount === 0) return ''
  const { anchorNode, focusNode } = sel
  if (anchorNode === null || focusNode === null) return ''
  if (!host.contains(anchorNode) || !host.contains(focusNode)) return ''
  return sel.toString()
}

/**
 * 检查 Range 容器内是否存在 <br> 换行符。
 */
function hasBrInRange(container: Node, startOffset: number, endNode: Node, endOffset: number): boolean {
  try {
    const range = document.createRange()
    range.setStart(container, startOffset)
    range.setEnd(endNode, endOffset)
    const walker = document.createTreeWalker(range.commonAncestorContainer, NodeFilter.SHOW_ELEMENT)
    let el = walker.nextNode()
    while (el !== null) {
      if (el.nodeName === 'BR' && range.intersectsNode(el)) return true
      el = walker.nextNode()
    }
    return false
  } catch {
    return false
  }
}

/**
 * 光标是否位于 contenteditable 编辑器的第一逻辑行。
 *
 * Lexical 的换行模型有两种：
 * 1. 硬回车生成兄弟段落 <p>（非空段落内部没有 <br>）；
 * 2. 软换行（Shift+Enter）在段落内插入 <br>。
 *
 * 判定依据：
 * - 若有块级段落（firstElementChild 存在），光标必须位于首个块级子元素内部，且在光标前没有 <br> 软换行；
 * - 若光标停在 host 根节点边界（空内容），也视为第一行；
 * - 若无块级子元素（平铺结构），则检查 host 开头到光标之间是否有 <br>。
 */
function isContentEditableCaretFirstLine(host: HTMLElement): boolean {
  const sel = document.getSelection()
  if (sel === null || sel.rangeCount === 0) return true
  const anchor = sel.anchorNode
  if (anchor === null || !host.contains(anchor)) return true

  // 1. 几何探测优先：若能获取光标与首行的 DOMRect，以视觉行高判定（精准支持视觉自动折行）
  try {
    const range = sel.getRangeAt(0)
    const caretRect = range.getBoundingClientRect()
    if (caretRect && typeof caretRect.height === 'number' && caretRect.height > 0) {
      const startRange = document.createRange()
      startRange.selectNodeContents(host)
      startRange.collapse(true)
      const firstLineRect = startRange.getBoundingClientRect()
      if (firstLineRect && typeof firstLineRect.height === 'number' && firstLineRect.height > 0) {
        // 若光标顶部明显低于首行底部（预留 2px 浮点容差），说明光标绝对在第二行及以后
        if (caretRect.top >= firstLineRect.bottom - 2) {
          return false
        }
      }
    }
  } catch {
    /* 容错降级至 DOM 结构判定 */
  }

  // 2. DOM 结构判定：
  // 若 anchor 为 host 自身（光标直接停在根容器，常发生于块级元素之间或多段落切换）
  if (anchor === host) {
    // anchorOffset 表示子节点索引，若有多段且大于 0 说明光标停在第 2 个或后续段落
    if (host.childNodes.length > 1 && sel.anchorOffset > 0) return false
    return true
  }

  const firstBlock = host.firstElementChild
  if (firstBlock !== null) {
    // 若光标不在首个块级元素内部，绝对不是第一行（例如在第 2 段、第 3 段）
    if (!firstBlock.contains(anchor)) return false
    // 若在首个块内，检查首块起点到当前光标之间是否有软换行 <br>
    return !hasBrInRange(firstBlock, 0, anchor, sel.anchorOffset)
  }

  // 无块级元素的平铺 fallback：检查 host 起点到光标之间是否有 <br>
  return !hasBrInRange(host, 0, anchor, sel.anchorOffset)
}

/**
 * 光标是否位于 contenteditable 编辑器的最后一行。
 */
function isContentEditableCaretLastLine(host: HTMLElement): boolean {
  const sel = document.getSelection()
  if (sel === null || sel.rangeCount === 0) return true
  const anchor = sel.anchorNode
  if (anchor === null || !host.contains(anchor)) return true

  // 1. 几何探测优先：若能获取光标与末行的 DOMRect，以视觉行高判定（精准支持视觉自动折行）
  try {
    const range = sel.getRangeAt(0)
    const caretRect = range.getBoundingClientRect()
    if (caretRect && typeof caretRect.height === 'number' && caretRect.height > 0) {
      const endRange = document.createRange()
      endRange.selectNodeContents(host)
      endRange.collapse(false)
      const lastLineRect = endRange.getBoundingClientRect()
      if (lastLineRect && typeof lastLineRect.height === 'number' && lastLineRect.height > 0) {
        // 若光标底部明显高于末行顶部（预留 2px 浮点容差），说明光标绝对在末行之上
        if (caretRect.bottom <= lastLineRect.top + 2) {
          return false
        }
      }
    }
  } catch {
    /* 容错降级至 DOM 结构判定 */
  }

  // 2. DOM 结构判定：
  if (anchor === host) {
    // 若 anchor 为 host 且 offset 小于末尾子节点索引，说明不在末段
    const count = host.childNodes.length
    if (count > 1 && sel.anchorOffset < count - 1) return false
    return true
  }

  const lastBlock = host.lastElementChild
  if (lastBlock !== null) {
    // 若光标不在末尾块级元素内部，绝对不是最后一行
    if (!lastBlock.contains(anchor)) return false
    // 若在末块内，检查光标到末块末尾之间是否有软换行 <br>
    const endOffset = lastBlock.childNodes.length
    return !hasBrInRange(anchor, sel.anchorOffset, lastBlock, endOffset)
  }

  // 无块级元素的平铺 fallback：检查光标到 host 末尾是否有 <br>
  return !hasBrInRange(anchor, sel.anchorOffset, host, host.childNodes.length)
}

/** Whether the caret sits on the first line of the draft (or the draft is single-line). */
export function isCaretOnFirstLine(host: HTMLTextAreaElement | HTMLElement, draft?: string): boolean {
  if (host instanceof HTMLTextAreaElement) {
    const text = draft ?? editorText(host)
    const firstBreak = text.indexOf('\n')
    if (firstBreak === -1) return true
    return editorCaretOffset(host) <= firstBreak
  }
  // contenteditable 不走 draft 换行下标捷径：editorSelectionOffsets 量的是 DOM 文本偏移，
  // 而 draft 是宿主的 clipboardText 投影（段落间有换行、chip 是 clipboardText 而非 DOM label），
  // 两个坐标系不可比，拿它们比较会把多行历史回填后的光标误判成非首行。
  return isContentEditableCaretFirstLine(host)
}

/** Whether the caret sits on the last line of the draft (or the draft is single-line). */
export function isCaretOnLastLine(host: HTMLTextAreaElement | HTMLElement, draft?: string): boolean {
  if (host instanceof HTMLTextAreaElement) {
    const text = draft ?? editorText(host)
    const lastBreak = text.lastIndexOf('\n')
    if (lastBreak === -1) return true
    return editorCaretOffset(host) > lastBreak
  }
  // 同上：DOM 偏移与草稿投影偏移不可比，完全交给几何与 DOM 结构判定。
  return isContentEditableCaretLastLine(host)
}

/** The editor caret's offset into the draft text. */
function editorCaretOffset(host: HTMLTextAreaElement | HTMLElement): number {
  if (host instanceof HTMLTextAreaElement) {
    return host.selectionStart ?? 0
  }
  return editorSelectionOffsets(host)?.start ?? 0
}

/**
 * Move the editor caret to a draft-text offset (used to park the caret after
 * an insertion). Exact on a textarea; best-effort collapse on the
 * contenteditable (falls back to leaving the caret wherever the editor put it).
 */
export function setEditorCaret(host: HTMLTextAreaElement | HTMLElement, offset: number): void {
  if (host instanceof HTMLTextAreaElement) {
    const clamp = Math.max(0, Math.min(offset, host.value.length))
    host.setSelectionRange(clamp, clamp)
    return
  }
  // 空输入框或 0 偏移兜底：直接锚定在首段容器起点，防止因找不到 Text 节点静默丢失光标
  if (offset === 0 || (host.textContent ?? '') === '') {
    const target = host.firstElementChild ?? host
    try {
      const range = document.createRange()
      range.setStart(target, 0)
      range.collapse(true)
      const sel = document.getSelection()
      sel?.removeAllRanges()
      sel?.addRange(range)
    } catch { /* 容错保护 */ }
    return
  }

  // offset 是草稿投影坐标（段落间换行、尾随空段、chip 展开都计入），
  // 不是 DOM 纯文本长度：不得用 textContent.length 钳制。
  const target = Math.max(0, offset)
  const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT)
  let acc = 0
  let node: Node | null = walker.nextNode()
  while (node !== null) {
    const len = (node.textContent ?? '').length
    if (acc + len >= target) {
      try {
        const range = document.createRange()
        range.setStart(node, Math.min(target - acc, len))
        range.collapse(true)
        const sel = document.getSelection()
        sel?.removeAllRanges()
        sel?.addRange(range)
      } catch { /* structure edge: leave the caret alone */ }
      return
    }
    acc += len
    node = walker.nextNode()
  }

  // 遍历未命中：target 落在草稿投影尾部。落到最后一个块：
  // 末块有文本 → 文本末尾；末块为空段（<p><br></p> 无文本节点）→ 块内偏移 0。
  const lastBlock = host.lastElementChild
  const tail: Node = lastBlock ?? host
  const tailWalker = document.createTreeWalker(tail, NodeFilter.SHOW_TEXT)
  let lastText: Node | null = null
  for (let n = tailWalker.nextNode(); n !== null; n = tailWalker.nextNode()) lastText = n
  try {
    const range = document.createRange()
    if (lastText !== null) range.setStart(lastText, (lastText.textContent ?? '').length)
    else if (lastBlock !== null) range.setStart(lastBlock, 0)
    else range.setStart(host, host.childNodes.length)
    range.collapse(true)
    const sel = document.getSelection()
    sel?.removeAllRanges()
    sel?.addRange(range)
  } catch { /* structure edge: leave the caret alone */ }
}
