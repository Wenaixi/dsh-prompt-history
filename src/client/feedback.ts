/**
 * 插件内瞬时提示 pill（已复制 / 粘贴被拒等）的 Vanilla DOM 渲染与清理。
 * 不依赖 React，供粘贴与历史交互的提示共用。
 */
import { T } from './i18n.ts'

/**
 * 仍在 800ms 计时中的提示 pill：定时器句柄与节点一起登记。
 *
 * pill 是模块级资源，收进集合后由 {@link disposeFeedback} 在插件卸载时
 * 统一取消定时器并移除节点，避免节点与定时器残留到 800ms 之后。
 */
const pills = new Set<{ timer: number; node: HTMLDivElement }>()

/**
 * A brief feedback pill (已复制 / 粘贴被拒 …) near the given rect.
 *
 * 这个 pill 是粘贴拒绝、「再按一次 Esc」等操作的唯一反馈，且 800ms 后就被移除，
 * 读屏用户只能靠 live region 听到它：普通提示用 status/polite，错误用 alert/assertive。
 */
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

/** 取消所有仍在计时的 pill 定时器并移除节点（幂等）。 */
export function disposeFeedback(): void {
  for (const entry of pills) {
    window.clearTimeout(entry.timer)
    entry.node.remove()
  }
  pills.clear()
}
