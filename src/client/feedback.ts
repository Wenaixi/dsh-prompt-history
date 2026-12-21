/**
 * Transient DOM feedback for dsh-prompt-history: the copied pill and the
 * floating copy toolbar shown above a selection in 'toolbar' copy mode.
 * Vanilla DOM (no React) so both can be driven from event handlers.
 */
import { T } from './i18n.ts'

/**
 * Copy the current document selection via execCommand, clipboard API fallback.
 *
 * 返回真实结果而不是「发起了写入」：异步 API 只是在 Promise 里失败时，
 * 调用方若立刻拿到 true 就会谎报「已复制」。
 */
function copyDocumentSelection(): Promise<boolean> {
  let ok = false
  try {
    ok = document.execCommand('copy')
  } catch {
    ok = false
  }
  if (ok) return Promise.resolve(true)
  const sel = document.getSelection()
  const text = sel !== null && !sel.isCollapsed ? sel.toString() : ''
  if (text === '') return Promise.resolve(false)
  // 非安全上下文里 navigator.clipboard 是 undefined：直接读 .writeText 会同步
  // 抛 TypeError，调用方连「复制失败」都无从判断。没有异步通道就如实返回失败。
  if (typeof navigator.clipboard?.writeText !== 'function') return Promise.resolve(false)
  return navigator.clipboard.writeText(text).then(
    () => true,
    (error) => {
      console.warn('[dsh-prompt-history] clipboard copy failed:', error)
      return false
    },
  )
}

/**
 * A brief feedback pill (已复制 / 已引用 …) above the given rect.
 *
 * 这个 pill 是复制、引用、拒绝粘贴、「再按一次 Esc」等操作的唯一反馈，
 * 且 800ms 后就被移除，读屏用户只能靠 live region 听到它：
 * 普通提示用 status/polite，错误（复制失败、粘贴被拒）用 alert/assertive。
 */
/**
 * 仍在 800ms 计时中的提示 pill：定时器句柄与节点一起登记。
 *
 * pill 是模块级一次性资源，但它的移除定时器早先无人跟踪：插件卸载/热重载后
 * 定时器仍会到点，节点也会残留到那时。收进集合后由 {@link disposeFeedback}
 * 统一取消与移除，生命周期归属与工具栏、懒注入样式一致。
 */
const pills = new Set<{ timer: number; node: HTMLDivElement }>()

/**
 * 引用插入的结果反馈：成功与失败各自对应真实动作。
 *
 * 引用失败（只读、忙碌、草稿版本过期）与粘贴失败是两种不同的动作，
 * 复用 `pill.insertDenied`（「粘贴位置已变化」）会让用户误以为粘贴坏了。
 */
export function flashQuoteResult(inserted: boolean): void {
  if (inserted) flashCopied(null, T('pill.quoted'))
  else flashCopied(null, T('pill.quoteDenied'), true)
}

export function flashCopied(rect?: DOMRect | null, text?: string, urgent = false): void {
  const label = text ?? T('pill.copied')
  let x = 8
  let y = 8
  if (rect !== undefined && rect !== null && (rect.width > 0 || rect.height > 0)) {
    x = Math.max(4, Math.min(rect.left, window.innerWidth - 90))
    y = Math.max(4, rect.top - 26)
  }
  const pill = document.createElement('div')
  pill.textContent = label
  pill.setAttribute('role', urgent ? 'alert' : 'status')
  pill.setAttribute('aria-live', urgent ? 'assertive' : 'polite')
  pill.style.cssText = `position:fixed;left:${x}px;top:${y}px;z-index:2147483000;` +
    'padding:3px 8px;border-radius:6px;pointer-events:none;' +
    'background:var(--dsw-specific-tip);border:1px solid var(--dsw-alias-border-l1);' +
    'color:var(--dsw-alias-label-primary);font:12px system-ui,sans-serif;' +
    'box-shadow:0 2px 8px rgba(0,0,0,.2);'
  document.body.appendChild(pill)
  const entry = { timer: 0, node: pill }
  entry.timer = window.setTimeout(() => {
    pills.delete(entry)
    pill.remove()
  }, 800)
  pills.add(entry)
}

const BAR_CLASS = 'dsh-ph-toolbar'
let bar: HTMLDivElement | null = null
/**
 * 当前工具栏的归属令牌：显示它的那个 InputHistory 挂载实例。
 * 无令牌显示（如测试或旧调用点）时为 null。
 */
let barOwner: object | null = null

/**
 * 共享 feedback 资源的持有计数。
 *
 * `conversation.input.right` 是 session 级 list 槽位（宿主 slots 契约），
 * 同一页面可以同时挂载多个 InputHistory 实例；工具栏与懒注入样式却是模块级
 * 单例。任一实例卸载都直接销毁，会拆掉别的实例正在用的工具栏与样式，
 * 所以生命周期改为引用计数：实例与插件纤维各持有一份，最后一个持有者
 * 释放时才真正回收。
 */
let holders = 0

/** 持有一份共享 feedback 资源（InputHistory 挂载、插件纤维启动时调用）。 */
export function retainFeedback(): void {
  holders += 1
}

/**
 * 释放一份持有；只有最后一个持有者释放时才隐藏工具栏并移除懒注入样式。
 * @returns 本次释放是否触发了回收（计数归零）。
 */
export function releaseFeedback(): boolean {
  if (holders > 0) holders -= 1
  if (holders > 0) return false
  disposeFeedback()
  return true
}

/**
 * 强制回收模块级注入的 <style> 与工具栏单例（幂等）。
 *
 * 这段样式是懒加载注入的（第一次选中文本才出现），早先只 append 从不移除，
 * 于是插件卸载/热重载后 head 里会一直留着一个 dsh-ph-toolbar 样式节点。
 * 常规路径由 {@link releaseFeedback} 在计数归零时调用；这里保留导出，
 * 供需要无条件清理的场景直接使用。
 */
export function disposeFeedback(): void {
  // 未到点的提示 pill 与工具栏同属模块级共享资源：先取消定时器再移除节点，
  // 否则卸载后定时器仍会到点、节点残留到那时。
  for (const entry of pills) {
    window.clearTimeout(entry.timer)
    entry.node.remove()
  }
  pills.clear()
  hideSelectionToolbar()
  const tag = document.querySelector('style[data-plugin-css="dsh-ph-toolbar"]')
  if (tag !== null) tag.remove()
}

function ensureToolbarStyle(): void {
  if (document.querySelector('style[data-plugin-css="dsh-ph-toolbar"]') !== null) return
  const tag = document.createElement('style')
  tag.dataset.pluginCss = 'dsh-ph-toolbar'
  tag.textContent = [
    `.${BAR_CLASS}{position:fixed;z-index:2147483000;display:flex;align-items:center;padding:4px;`,
    'border-radius:8px;background:var(--dsw-specific-menu);',
    'border:1px solid var(--dsw-alias-border-l1);box-shadow:0 4px 16px rgba(0,0,0,.25);}',
    `.${BAR_CLASS} button{border:0;border-radius:6px;padding:4px 12px;font-size:12px;line-height:1.4;cursor:pointer;`,
    'background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);}',
    `.${BAR_CLASS} button:hover{background:var(--dsw-alias-bg-layer-3);}`,
  ].join('')
  document.head.appendChild(tag)
}

/**
 * Hide the copy toolbar (idempotent).
 * @param owner - 传入时只隐藏该所有者显示的工具栏：多实例并存时，非持有者
 *   （包括已卸载实例的迟到 cleanup）不得拆掉别人正在用的工具栏。
 *   不传则无条件隐藏，供 pointerdown / scroll / Escape 等全局收起路径使用。
 */
export function hideSelectionToolbar(owner?: object): void {
  if (owner !== undefined && owner !== barOwner) return
  if (bar !== null) {
    bar.remove()
    bar = null
  }
  barOwner = null
}

/**
 * Show the floating selection toolbar above the selection rect: 复制 copies
 * the current document selection; 引用 (when a handler is given) hands the
 * selection to the caller for insertion into the composer as a quote. Mousedown
 * is suppressed so the selection survives the click.
 * @param rect - the selection's bounding rect (toolbar sits above it).
 * @param onQuote - quote handler; renders the 引用 button only when provided.
 * @param owner - 显示者的归属令牌，之后可用同一个令牌只拆掉这份工具栏。
 */
export function showSelectionToolbar(rect: DOMRect, onQuote?: () => void, owner?: object): void {
  ensureToolbarStyle()
  hideSelectionToolbar()
  const copyButton = document.createElement('button')
  copyButton.type = 'button'
  copyButton.textContent = T('toolbar.copy')
  copyButton.addEventListener('mousedown', (e) => { e.preventDefault() }) // keep the selection
  copyButton.addEventListener('click', () => {
    void copyDocumentSelection().then((copied) => {
      // 复制是异步的：等待期间工具栏可能已被收起、替换或随卸载回收。
      // bar 已不是本次显示的工具栏时，迟到的回调不得再写 DOM。
      if (bar !== el) return
      hideSelectionToolbar()
      if (copied) flashCopied(rect)
      else flashCopied(rect, T('pill.copyFailed'), true)
    })
  })
  const el = document.createElement('div')
  el.className = BAR_CLASS
  el.appendChild(copyButton)
  if (onQuote !== undefined) {
    const quoteButton = document.createElement('button')
    quoteButton.type = 'button'
    quoteButton.textContent = T('toolbar.quote')
    quoteButton.addEventListener('mousedown', (e) => { e.preventDefault() }) // keep the selection
    quoteButton.addEventListener('click', () => {
      hideSelectionToolbar()
      onQuote()
    })
    el.appendChild(quoteButton)
  }
  const W = onQuote !== undefined ? 116 : 64
  const H = 30
  const x = Math.max(4, Math.min(rect.left + rect.width / 2 - W / 2, window.innerWidth - W - 4))
  const y = Math.max(4, rect.top - H - 4)
  el.style.left = `${x}px`
  el.style.top = `${y}px`
  document.body.appendChild(el)
  bar = el
  barOwner = owner ?? null
}

// ---- history list panel: delegate to HistoryOverlayController ----
// 面板渲染由 history-overlay 的实例负责，调用点直接持有控制器；
// 这里不维护模块级默认单例（曾导出 showHistoryPanel/hideHistoryPanel，
// 但全仓无消费者，且 import 时即构造实例带来无谓副作用）。
