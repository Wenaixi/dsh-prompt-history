/**
 * 插件内瞬时提示 pill（「再按一次 Esc 清空输入」）的 Vanilla DOM 渲染与清理。
 * 不依赖 React，供历史交互的提示使用。
 */

/**
 * 仍在 800ms 计时中的提示 pill：定时器句柄与节点一起登记。
 *
 * pill 是模块级资源，收进集合后由 {@link disposeFeedback} 在插件卸载时
 * 统一取消定时器并移除节点，避免节点与定时器残留到 800ms 之后。
 */
const pills = new Set<{ timer: number; node: HTMLDivElement }>()

/**
 * 显示一条 800ms 后自动移除的提示 pill。
 * 读屏用户靠 live region 听到它：普通提示使用 status/polite。
 */
export function flashHint(text: string): void {
  const pill = document.createElement('div')
  pill.textContent = text
  pill.setAttribute('role', 'status')
  pill.setAttribute('aria-live', 'polite')
  pill.style.cssText = 'position:fixed;left:8px;top:8px;z-index:2147483000;' +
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
