/**
 * HistoryOverlay: 终端提示词历史浮层的深模块控制器。
 *
 * 将历史面板的 DOM 构建、ARIA 无障碍属性、高亮着色、视口坐标计算、
 * 宽屏预览以及生命周期闭环封装为独立控制器，彻底消除全局模块级指针。
 */
import { T } from './i18n.ts'
import { SEARCH_VIEW_LIMIT } from './history-engine.ts'

export const HISTORY_CLASS = 'dsh-ph-history'
/** 相对时间列宽（右对齐，Claude Code AGE_WIDTH=8）。 */
export const AGE_WIDTH = 8
/** 宽屏阈值：Claude Code 终端列数 ≥100，web 用像素近似。 */
export const WIDE_MIN_PX = 1000
/** 预览最多行数，对齐 Claude Code PREVIEW_ROWS=6。 */
export const PREVIEW_ROWS = 6

/**
 * 实例序号：`conversation.input.right` 是 session 级槽位，同一页面可并存多个
 * 浮层。list/row 的元素 id 与 ARIA 引用必须按实例区分，否则两个面板同时打开时
 * aria-activedescendant 会指到另一个实例的行。
 */
let instanceSeq = 0

export interface HistoryPanelView {
  /** 命中条目的文本，按展示顺序排列。 */
  readonly texts: readonly string[]
  /** 每行的相对时间文案；null 表示不显示（时间未知或设置关闭）。 */
  readonly ages: readonly (string | null)[]
  /** 高亮项在 texts 里的下标；-1 表示没有高亮。 */
  readonly highlight: number
  /** 过滤词；空串表示未过滤。 */
  readonly query: string
  /** 命中条数与历史总条数，用于底部提示。 */
  readonly shown: number
  /** 历史总条数。 */
  readonly total: number
}

export interface HistoryPanelRefs {
  /** 鼠标点中的下标；键盘与点击两条路径共用同一个提交入口。 */
  readonly onPick: (index: number) => void
  readonly onDismiss: () => void
}

/** 文本高亮切片结果，支持纯 Node 离线测试断言。 */
export interface HighlightSegment {
  readonly text: string
  readonly match: boolean
}

/**
 * 纯算法：将文本按搜索关键词切分为普通片段与高亮片段。
 */
export function splitHighlighted(text: string, query: string): HighlightSegment[] {
  if (query === '' || text === '') {
    return [{ text, match: false }]
  }
  const segments: HighlightSegment[] = []
  const lower = text.toLowerCase()
  const needle = query.toLowerCase()
  let cursor = 0
  let hit = lower.indexOf(needle)

  while (hit >= 0) {
    if (hit > cursor) {
      segments.push({ text: text.slice(cursor, hit), match: false })
    }
    segments.push({ text: text.slice(hit, hit + needle.length), match: true })
    cursor = hit + needle.length
    hit = lower.indexOf(needle, cursor)
  }

  if (cursor < text.length) {
    segments.push({ text: text.slice(cursor), match: false })
  }
  return segments
}

/**
 * 纯算法：格式化多行预览文本与溢出统计。
 */
export function formatPreview(text: string, maxRows: number = PREVIEW_ROWS): { lines: string[]; moreCount: number } {
  const lines = text.split('\n')
  const shown = lines.slice(0, maxRows)
  const moreCount = Math.max(0, lines.length - maxRows)
  return { lines: shown, moreCount }
}

/**
 * 纯算法：计算历史浮层相对于输入框卡片与视口的 Top 坐标。
 */
export function calculatePanelTop(
  anchorRect: { top: number; bottom: number } | null,
  panelHeight: number,
  viewportHeight: number,
): number {
  const h = panelHeight || 240
  if (anchorRect === null) return 8
  const above = anchorRect.top - h - 6
  // 输入框上方放不下时改放下方，两种情况都夹在视口 [8, viewportHeight - h - 8] 内。
  const top = above >= 8 ? above : Math.min(anchorRect.bottom + 6, viewportHeight - h - 8)
  return Math.max(8, Math.min(top, viewportHeight - h - 8))
}

const PANEL_CSS = 'position:fixed;z-index:2147483000;' +
  'left:50%;transform:translateX(-50%);' +
  'width:min(640px, calc(100vw - 24px));border-radius:10px;overflow:hidden;' +
  'background:var(--dsw-specific-menu);border:1px solid var(--dsw-alias-border-l1);' +
  'box-shadow:0 8px 28px rgba(0,0,0,.28);'

const ROW_CSS = 'display:flex;align-items:baseline;gap:8px;width:100%;text-align:left;' +
  'padding:7px 12px;border:0;background:transparent;cursor:pointer;' +
  // 不能写 `font:13px/1.45 inherit`：inherit 是 CSS-wide 关键字，不能充当
  // 简写的分量，整条声明会被浏览器判为非法丢弃，行就落回 UA 按钮字体。
  'font-size:13px;line-height:1.45;font-family:inherit;' +
  'color:var(--dsw-alias-label-secondary);border-left:2px solid transparent;'

const ROW_ACTIVE_CSS = 'background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);' +
  'border-left-color:var(--dsw-static-blue-500);'

const AGE_CSS = 'flex:none;font:11px/1.5 ui-monospace,SFMono-Regular,Consolas,monospace;' +
  `min-width:${AGE_WIDTH}ch;text-align:right;color:var(--dsw-alias-label-tertiary);`

const ROW_TEXT_CSS = 'min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;'

/**
 * anchor（composer 卡片）内真正持焦点的编辑器元素。
 *
 * 按设计焦点始终留在 composer（README「keyboard focus remains on the
 * composer」）：Lexical 宿主是 contenteditable，旧宿主是 textarea。
 * aria-activedescendant 只有设在持焦点的组合控件上才会被读屏播报。
 */
function focusedEditorIn(anchor: Element | null): HTMLElement | null {
  if (anchor === null) return null
  const textarea = anchor.querySelector<HTMLTextAreaElement>('textarea')
  if (textarea !== null) return textarea
  return anchor.querySelector<HTMLElement>('[contenteditable="true"]')
}

/**
 * 历史列表浮层控制器类：管理 DOM 挂载、渲染与事件回收。
 */
export class HistoryOverlayController {
  /** 本实例的 DOM id 前缀：list/row 的 id 与 ARIA 引用都从这里派生。 */
  private readonly idPrefix: string = `${HISTORY_CLASS}-${++instanceSeq}`
  private panel: HTMLDivElement | null = null
  private list: HTMLDivElement | null = null
  private foot: HTMLDivElement | null = null
  private preview: HTMLDivElement | null = null
  private refs: HistoryPanelRefs | null = null
  /** 浮层所属的 composer 卡片；多会话并存时不能退化成全局第一个。 */
  private anchor: Element | null = null
  /** 持有 aria-controls / aria-activedescendant 的编辑器元素（焦点所在）。 */
  private editor: HTMLElement | null = null
  /** 布局刷新调度：resize/scroll 高频触发时用 rAF 合并，每帧最多重算一次。 */
  private layoutFrame: number | null = null
  private readonly onPointerDownOutside = (e: PointerEvent): void => {
    if (!(e.target instanceof Node)) return
    if (this.panel?.contains(e.target) === true) return
    if (this.anchor !== null && this.anchor.contains(e.target)) return
    this.refs?.onDismiss()
  }
  private readonly onLayoutChanged = (): void => {
    if (this.panel === null || this.layoutFrame !== null) return
    if (typeof requestAnimationFrame !== 'function') {
      // 无 rAF 环境（极老浏览器/测试桩）直接同步重定位，不登记帧 ID，
      // 否则返回的 0 会被当成「帧待执行」把后续 resize/scroll 永久短路。
      this.reposition()
      return
    }
    this.layoutFrame = requestAnimationFrame(() => {
      this.layoutFrame = null
      if (this.panel !== null) this.reposition()
    })
  }

  /** 绑定浮层所属输入框卡片；定位与外部点击判定都以它为界。 */
  public setAnchor(anchor: Element | null): void {
    this.anchor = anchor
  }

  /** 当前浮层是否处于挂载打开状态。 */
  public isOpen(): boolean {
    return this.panel !== null
  }

  /** 偏好更新后对齐引擎模式：引擎已离开搜索态（如 historyEnabled 翻转清空 picker）时收起残留浮层。 */
  public syncWithMode(mode: string): void {
    if (this.panel !== null && mode !== 'searching') this.hide()
  }

  /**
   * 渲染或更新历史浮层视图。
   */
  public render(view: HistoryPanelView, refs: HistoryPanelRefs): void {
    if (this.panel === null) {
      this.mount()
    }
    const el = this.panel
    const list = this.list
    const foot = this.foot
    const preview = this.preview
    if (el === null || list === null || foot === null || preview === null) return
    this.refs = refs

    list.replaceChildren()
    const rows = view.texts.slice(0, SEARCH_VIEW_LIMIT)
    // 上限与夹取都在引擎（SEARCH_VIEW_LIMIT）：快照里的 highlight 已保证落在
    // 可见行内，这里直接使用。两处各夹一次会让上限悄悄漂移，也会掩盖引擎回归。
    const highlight = rows.length === 0 ? -1 : view.highlight
    rows.forEach((text, i) => {
      const row = document.createElement('button')
      row.type = 'button'
      // 焦点模型是「焦点留在 composer、用 aria-activedescendant 指代高亮行」：
      // option 行若可 Tab 聚焦，焦点进入列表后上下键导航就彻底失效。
      // 鼠标点击不受 tabIndex 影响。
      row.tabIndex = -1
      row.id = `${this.idPrefix}-row-${i}`
      row.setAttribute('role', 'option')
      row.setAttribute('aria-selected', i === highlight ? 'true' : 'false')
      row.style.cssText = ROW_CSS + (i === highlight ? ROW_ACTIVE_CSS : '')
      row.title = text
      const age = view.ages[i]
      if (age !== null && age !== undefined && age !== '') {
        const ageEl = document.createElement('span')
        ageEl.style.cssText = AGE_CSS
        ageEl.textContent = age
        row.appendChild(ageEl)
      }
      const textEl = document.createElement('span')
      textEl.style.cssText = ROW_TEXT_CSS
      this.paintHighlighted(textEl, text, view.query)
      row.appendChild(textEl)
      row.addEventListener('click', () => { this.refs?.onPick(i) })
      list.appendChild(row)
    })

    this.syncActiveDescendant(highlight >= 0 ? `${this.idPrefix}-row-${highlight}` : null)

    foot.textContent = view.shown === 0
      ? T('history.noMatch')
      : `${view.shown} / ${view.total}　${T('history.hint')}`

    // 宽屏右侧预览：显示高亮条目的完整文本，超过 6 行截断 + 「… +N more lines」。
    // 显隐与定位统一由 reposition() 按当前视口计算，resize/scroll 后同步更新。
    preview.replaceChildren()
    if (highlight >= 0) {
      const text = rows[highlight] ?? ''
      const { lines, moreCount } = formatPreview(text, PREVIEW_ROWS)
      preview.textContent = lines.join('\n')
      if (moreCount > 0) {
        preview.append(`\n… +${moreCount} ${T('history.moreLines')}`)
      }
    }

    this.reposition()
    // 高亮项滚进可视区，但不抢焦点。
    const active = list.querySelector(`#${this.idPrefix}-row-${highlight}`)
    if (active instanceof HTMLElement) active.scrollIntoView({ block: 'nearest' })
  }

  /**
   * 关闭浮层并解绑监听（幂等）。
   */
  public hide(): void {
    if (this.editor !== null) {
      this.editor.removeAttribute('aria-controls')
      this.editor.removeAttribute('aria-activedescendant')
      this.editor = null
    }
    if (this.panel !== null) {
      document.removeEventListener('pointerdown', this.onPointerDownOutside, true)
      window.removeEventListener('resize', this.onLayoutChanged)
      document.removeEventListener('scroll', this.onLayoutChanged, true)
      if (this.layoutFrame !== null) {
        if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.layoutFrame)
        this.layoutFrame = null
      }
      this.panel.remove()
      this.panel = null
    }
    this.list = null
    this.foot = null
    this.preview = null
    this.refs = null
    this.anchor = null
  }

  /** 销毁实例（等同 hide）。 */
  public destroy(): void {
    this.hide()
  }

  /**
   * 把组合框语义同步到真正持焦点的编辑器元素上。
   *
   * 面板本身永不聚焦（焦点留在 composer），所以 aria-activedescendant
   * 不能挂在面板上：ARIA 要求它设在持焦点的组合控件上。anchor 变化或编辑器
   * 换人时，先清掉旧元素上的属性，避免浮层关闭后残留指向已删除行的引用。
   */
  private syncActiveDescendant(activeId: string | null): void {
    const editor = focusedEditorIn(this.anchor)
    if (this.editor !== null && this.editor !== editor) {
      this.editor.removeAttribute('aria-controls')
      this.editor.removeAttribute('aria-activedescendant')
    }
    this.editor = editor
    if (editor === null) return
    editor.setAttribute('aria-controls', `${this.idPrefix}-list`)
    if (activeId === null) editor.removeAttribute('aria-activedescendant')
    else editor.setAttribute('aria-activedescendant', activeId)
  }

  /** 装配 DOM 结构。 */
  private mount(): void {
    const el = document.createElement('div')
    el.className = HISTORY_CLASS
    el.style.cssText = PANEL_CSS

    const body = document.createElement('div')
    body.style.cssText = 'display:flex;align-items:stretch;'

    const list = document.createElement('div')
    list.id = `${this.idPrefix}-list`
    list.style.cssText = 'flex:1 1 0;min-width:0;max-height:240px;overflow-y:auto;overscroll-behavior:contain;'
    // listbox 必须是真正的列表：面板还装着 footer 与预览，不是 option 容器。
    list.setAttribute('role', 'listbox')
    list.setAttribute('aria-label', T('history.title'))

    const preview = document.createElement('div')
    preview.className = 'dsh-ph-history-preview'
    preview.style.cssText = 'display:none;flex:1 1 0;min-width:0;max-height:240px;overflow-y:auto;' +
      'padding:7px 12px;border-left:1px solid var(--dsw-alias-border-l2);' +
      // 同上：`font:12.5px/1.6 inherit` 整条非法，预览会落回继承的 16px。
      'font-size:12.5px;line-height:1.6;font-family:inherit;' +
      'color:var(--dsw-alias-label-secondary);white-space:pre-wrap;' +
      'word-break:break-word;'

    body.append(list, preview)

    const foot = document.createElement('div')
    foot.style.cssText = 'padding:5px 12px;font:11px/1.5 ui-monospace,SFMono-Regular,Consolas,monospace;' +
      'color:var(--dsw-alias-label-tertiary);border-top:1px solid var(--dsw-alias-border-l2);'

    el.append(body, foot)
    document.body.appendChild(el)

    this.panel = el
    this.list = list
    this.foot = foot
    this.preview = preview
    document.addEventListener('pointerdown', this.onPointerDownOutside, true)
    window.addEventListener('resize', this.onLayoutChanged)
    document.addEventListener('scroll', this.onLayoutChanged, true)
  }

  /** 将高亮片段着色并填充至 host 容器。 */
  private paintHighlighted(host: HTMLElement, text: string, query: string): void {
    const segments = splitHighlighted(text, query)
    for (const seg of segments) {
      if (seg.match) {
        const mark = document.createElement('mark')
        mark.textContent = seg.text
        host.append(mark)
      } else {
        host.append(seg.text)
      }
    }
  }

  /** 计算并更新浮层视口定位：垂直避让 anchor，水平与 anchor 中心对齐并夹在视口内。 */
  private reposition(): void {
    if (this.panel === null) return
    const rect = this.anchor?.getBoundingClientRect() ?? null
    const vh = typeof window !== 'undefined' ? window.innerHeight : 800
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1200
    const top = calculatePanelTop(rect, this.panel.offsetHeight, vh)
    this.panel.style.top = `${top}px`

    // 宽屏预览显隐与 top/left 同一布局出口，窗口缩放跨阈值后无需按键即可切换。
    if (this.preview !== null) this.preview.style.display = vw >= WIDE_MIN_PX ? 'block' : 'none'

    // 面板宽度取实际布局宽度（CSS 已把它夹在视口内），不能写死 640。
    const width = this.panel.offsetWidth
    const centered = rect === null ? (vw - width) / 2 : rect.left + rect.width / 2 - width / 2
    const left = Math.max(8, Math.min(centered, vw - width - 8))
    this.panel.style.left = `${left}px`
    // CSS 的 translateX(-50%) 只服务首帧；显式 left 之后必须关掉，
    // 否则面板会被再左移半个宽度。
    this.panel.style.transform = 'none'
  }
}
