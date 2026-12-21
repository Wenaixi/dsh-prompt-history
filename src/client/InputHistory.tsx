/**
 * InputHistory: bash-like prompt history + right-click paste for the composer
 * (dsh-prompt-history). Renders nothing — it mounts capture-phase listeners on
 * the document while the session's composer card is live.
 *
 * 核心交互状态机已全部下沉至 PromptHistoryEngine（纯 TypeScript 深模块），
 * 浮层 DOM 渲染由 HistoryOverlayController 接管。本模块采用 Coordinator 模式，
 * 拆解为 3 个单一职责的正交 Hooks，消灭发散式变化坏味道。
 */
import React, { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { getPrefs, subscribePrefsNow } from './prefs.ts'
import {
  flashCopied, flashQuoteResult, hideSelectionToolbar, releaseFeedback, retainFeedback, showSelectionToolbar,
} from './feedback.ts'
import { pasteTextInto } from './paste.ts'
import {
  HistoryOverlayController,
  type HistoryPanelView,
} from './history-overlay.ts'
import { relativeAgeText } from './history-model.ts'
import { T } from './i18n.ts'
import { promptMessage, type PromptMessage } from './nodes.ts'
import { getWorkspaceSnapshot, subscribeWorkspaces, workspaceMembershipOf } from './workspace-context.ts'
import { draftForSubmission, nextLastNonEmptyDraft, type LastNonEmptyDraft } from './draft-submission.ts'
import {
  COMPOSER_CARD, composerCardOf, editorHost,
  focusEditor, isCaretOnFirstLine, isCaretOnLastLine, isEditorTarget, ownsRange, setEditorCaret,
} from './editor.ts'
import {
  PromptHistoryEngine, type EngineAction, type SearchSnapshot,
} from './history-engine.ts'

/** Full props of the input-history entry: framework standard kit + owner share. */
export type InputHistoryProps = PropsRuntime<'conversation.input.right'>

/** Suggestions menu query selector: wait for trigger menu before taking Up/Down keys. */
const OPEN_MENU = '[role="listbox"], [data-trigger-menu]'

/**
 * 宿主 input 相位里「正在提交」的那几个。
 *
 * 宿主契约（dsh-client-ui-conversation 的 input.d.ts）是五相位：
 * plain | adjudicating | claimed | submitting | sending。
 * `sending` 是普通消息（非 `/` 开头）在 onEnter 里的唯一跃迁，也就是
 * 鼠标点发送按钮时唯一能观察到的相位。漏掉它有两个后果：
 *   1. 提交期的 ↑/↓ 不被抑制，历史草稿会顶着正在发送的内容回填；
 *   2. `setDraft` 在宿主侧没有相位守卫（frozen() 只管 insertText 与附件），
 *      所以插件此时写入是真的改用户文档，sending 收尾还会走 commit-draft。
 * 统一成这一处常量，避免三个判定点再次各写各的。
 */
export const BUSY_PHASES: ReadonlySet<string> = new Set(['adjudicating', 'submitting', 'sending'])

/**
 * 本插件实际读取的 Chat 快照面（DSH 0.3.0-rc.4 契约的最小只读子集）。
 *
 * 不通过 `declare module` 把它合并进宿主公开接口：真实 ChatSnapshot 的
 * order/nodes/legacy 都是必填字段，简化的可选形状一旦合并就会与
 * dsh-client-ui-chat 的真实声明冲突（TS2717），并且会随 lib/types 一起发布。
 * 读取点做局部断言，宿主接口保持原样。
 */
interface ChatSnapshotLike {
  readonly order?: readonly string[]
  readonly nodes?: { get?: (key: string) => unknown }
  readonly legacy?: { readonly nodes?: readonly unknown[] }
}

/** views 读取面的最小结构：只声明本插件用到的 get('chat')。 */
interface ChatViewsLike {
  get(target: 'chat'): ChatSnapshotLike | undefined
}

/**
 * 宿主 inputActions 的最小面：本插件只用这四个动作。
 *
 * 完整契约见 dsh-client-ui-conversation 的 input.d.ts。setDraft 是整段替换，
 * 会移除内联引用芯片；insertQuote / insertText 才是保留芯片的增量编辑。
 */
export interface LiveInputActions {
  setDraft: (text: string) => void
  insertQuote: (text: string) => boolean
  captureInsertion: () => { readonly start: number; readonly end: number; readonly draftRev: number }
  insertText: (
    text: string,
    span: { readonly start: number; readonly end: number; readonly draftRev: number },
  ) => boolean
}

/** 实时活跃编辑上下文，供全局事件监听器安全读取防闭包过期。 */
export interface LiveEditorContext {
  draft: string
  phase: string
  removed: boolean
  inputActions: LiveInputActions
}

/**
 * 同一次 selectionchange 事件会分发给页面上所有 InputHistory 实例。
 *
 * auto 复制模式的设计就是全局选区（不像 toolbar 能按本实例卡片过滤），
 * 所以正确修法是让同一事件只被一个实例处理：按事件对象身份登记一次。
 * WeakSet 不持有事件引用，事件被回收后自动出清。
 */
const handledSelectionEvents = new WeakSet<Event>()

/**
 * Hook 1: 划词复制/引用工具栏交互（支持 auto / toolbar / off 模式）。
 *
 * 工具栏是模块级单例，而 `conversation.input.right` 是 session 级槽位：
 * 多会话并存时每个实例都会收到 selectionchange。必须拿到 getOwnCard，
 * 只让自己的选区安装引用回调，否则最后挂载的实例会覆盖 onQuote，
 * 把 A 会话的选区写进 B 会话的输入框。
 */
function useSelectionCopyToolbar(
  liveRef: React.RefObject<LiveEditorContext>,
  getOwnCard: () => Element | null,
): void {
  useEffect(() => {
    // 本挂载实例在工具栏单例里的归属令牌：cleanup 只拆自己显示的那份，
    // 多实例并存时不会拆掉别的会话正在用的工具栏。
    const owner: object = {}
    let timer: number | undefined
    // 卸载代次守卫：剪贴板 Promise 与工具栏按钮回调可能在卸载后才落定，
    // 迟到的回调不得再写 DOM（与 useRightClickPaste 的 alive 同义）。
    let alive = true

    /** execCommand 复制回退：只在真的成功时提示，失败不谎报「已复制」。 */
    const copyViaExecCommand = (): void => {
      if (!alive) return
      try {
        const ok = document.execCommand('copy')
        if (ok) flashCopied(null, T('pill.copied'))
      } catch { /* copy failed */ }
    }

    const copyText = (text: string, quote: boolean): void => {
      if (!alive) return
      const live = liveRef.current
      if (live === null) return
      if (quote) {
        // 引用必须走宿主的原子 quote 插入，而不是整段 setDraft：
        // 宿主契约明写 setDraft 会移除内联引用芯片，整段回写会静默丢掉
        // 草稿里已有的芯片。QuoteNode 自己负责渲染与发送时的 `> ` 前缀，
        // 这里传原始选区文本，不要预先拼 Markdown。
        // 引用失败与粘贴失败是两种动作：失败文案由 feedback 统一选择，
        // 不复用「粘贴位置已变化」。
        flashQuoteResult(live.inputActions.insertQuote(text))
        return
      }
      // 非安全上下文（http、file 等）里 navigator.clipboard 是 undefined：
      // 直接读 .writeText 会同步抛 TypeError，execCommand 回退与提示永远跑不到。
      if (typeof navigator.clipboard?.writeText !== 'function') {
        copyViaExecCommand()
        return
      }
      void navigator.clipboard.writeText(text).then(
        () => { if (alive) flashCopied(null, T('pill.copied')) },
        copyViaExecCommand,
      )
    }

    const stabilize = (): void => {
      const mode = getPrefs().copyMode
      if (mode === 'off') {
        hideSelectionToolbar()
        return
      }
      const sel = document.getSelection()
      if (sel === null || sel.isCollapsed || sel.rangeCount === 0) {
        hideSelectionToolbar()
        return
      }
      const text = sel.toString().trim()
      if (text === '') {
        hideSelectionToolbar()
        return
      }
      const range = sel.getRangeAt(0)
      const rect = range.getBoundingClientRect()
      if (rect.width === 0 && rect.height === 0) {
        hideSelectionToolbar()
        return
      }

      if (mode === 'auto') {
        hideSelectionToolbar()
        copyText(text, false)
        return
      }

      // toolbar 模式：只有选区落在本实例自己的输入卡片内才弹。
      // 工具栏单例的 onQuote 会被最后挂载的实例覆盖，不判归属就会跨会话写入。
      if (!ownsRange(range, getOwnCard())) {
        // 只按令牌收自己显示的那份：同一 selectionchange 会送达每个实例，
        // 无参 hide 会让 B 的选区事件收起 A 正在用的工具栏。
        hideSelectionToolbar(owner)
        return
      }

      // 传入选区 rect 与 onQuote 回调（复制内置于按钮内）
      showSelectionToolbar(
        rect,
        () => {
          if (!alive) return
          hideSelectionToolbar()
          // 150ms 防抖期间选区可能已经移走：点击时再校验一次归属，
          // 不匹配就当作没点过，绝不写进别的会话输入框。
          const now = document.getSelection()
          if (now === null || now.isCollapsed || now.rangeCount === 0) return
          if (!ownsRange(now.getRangeAt(0), getOwnCard())) return
          copyText(text, true)
        },
        owner,
      )
    }

    const onSelectionChange = (event: Event): void => {
      const mode = getPrefs().copyMode
      if (mode === 'off') return
      if (mode === 'auto') {
        // 多实例并存时同一事件对象会依次送达每个监听器：只有第一个实例
        // 有权启动 150ms 稳定计时，否则 auto 模式会把同一选区复制 N 次、
        // 叠 N 个提示。auto 本来就是全局选区，按事件身份仲裁是正确的。
        if (handledSelectionEvents.has(event)) return
        handledSelectionEvents.add(event)
        window.clearTimeout(timer)
        timer = window.setTimeout(stabilize, 150)
        return
      }
      // toolbar 模式不能按事件身份互斥：事件只送达一次到每个实例，
      // 第一个实例若把它登记为已处理，后挂载实例的选区就永远不弹工具栏。
      // 每个实例同步判定选区是否落在自己卡片里，各自决定。
      const sel = document.getSelection()
      if (sel === null || sel.isCollapsed || sel.rangeCount === 0
        || !ownsRange(sel.getRangeAt(0), getOwnCard())) {
        // 不属于本实例（或没有有效选区）：同步收掉自己显示的残留工具栏，
        // 不启动计时。必须带归属令牌：同一事件会送达每个实例，无参 hide
        // 会把别的会话正在用的工具栏一并收起（表现为闪烁、按钮瞬间不可点）。
        hideSelectionToolbar(owner)
        return
      }
      window.clearTimeout(timer)
      timer = window.setTimeout(stabilize, 150)
    }

    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') hideSelectionToolbar()
    }
    const onPointerDown = (e: PointerEvent): void => {
      if (e.target instanceof Element && e.target.closest('.dsh-ph-toolbar') !== null) return
      hideSelectionToolbar()
    }
    const onScroll = (): void => { hideSelectionToolbar() }
    // 必须无参转发：addEventListener 会把 Event 作为第一个实参传入，而
    // hideSelectionToolbar 的形参是 ownership 令牌，Event 与 barOwner 永不
    // 相等，直接注册会让工具栏在窗口缩放时永远收不起来。
    const onResize = (): void => { hideSelectionToolbar() }

    document.addEventListener('selectionchange', onSelectionChange)
    document.addEventListener('keydown', onKeyDown, true)
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', onResize)

    return () => {
      alive = false
      document.removeEventListener('selectionchange', onSelectionChange)
      document.removeEventListener('keydown', onKeyDown, true)
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', onResize)
      window.clearTimeout(timer)
      // 只按归属令牌拆自己显示的那份工具栏：工具栏是模块级共享单例，
      // 多实例并存时本实例卸载不能拆掉别的实例正在用的工具栏。
      // 样式节点由最后一个 releaseFeedback() 回收。
      hideSelectionToolbar(owner)
    }
  }, [liveRef, getOwnCard])
}

/**
 * Hook 2: 终端风格鼠标右键直接粘贴。
 */
function useRightClickPaste(
  liveRef: React.RefObject<LiveEditorContext>,
  getOwnCard: () => Element | null,
): void {
  useEffect(() => {
    // 卸载代次守卫：剪贴板 Promise 可能在组件卸载后才回调。
    let alive = true
    /**
     * 把系统剪贴板粘进编辑器。
     * @returns 是否已接管本次右键；false 时调用方不得 preventDefault，保留原生菜单。
     */
    const pasteInto = (host: HTMLElement): boolean => {
      // 非安全上下文里 navigator.clipboard 是 undefined：读 .readText 会同步抛
      // TypeError，异步回退与拒绝提示都永远跑不到。先判能力，再决定是否接管。
      const canReadClipboard = typeof navigator.clipboard?.readText === 'function'
      focusEditor(host)
      let nativePaste = false
      try {
        nativePaste = document.execCommand('paste')
      } catch {
        nativePaste = false
      }
      if (nativePaste) return true
      if (!canReadClipboard) return false
      void navigator.clipboard.readText().then(
        (text) => {
          if (!alive || liveRef.current === null) return
          const live = liveRef.current
          if (live === null) return
          // 用宿主的增量插入，而不是整段 setDraft：后者会移除草稿里的内联
          // 引用芯片。空文本与宿主拒绝插入都在 paste.ts 里给出可见反馈，
          // 因为右键菜单已被 preventDefault 吞掉。
          pasteTextInto(text, live.inputActions)
        },
        () => {
          // 读剪贴板被拒（非安全上下文 / 用户未授权）时原生右键菜单已被
          // preventDefault 吞掉，必须给可见反馈，否则用户右键后毫无反应。
          if (!alive) return
          flashCopied(null, T('pill.pasteDenied'), true)
        },
      )
      return true
    }

    const onContextMenu = (e: MouseEvent): void => {
      if (!getPrefs().rightClickPaste) return
      const target = e.target
      if (!isEditorTarget(target)) return
      // 多会话并存时 document 级监听会被每个实例收到：只处理发生在
      // 本实例自己卡片里的事件，否则会把别的会话草稿粘进本会话。
      const card = composerCardOf(target)
      if (card === null || card !== getOwnCard()) return
      const host = editorHost(card)
      if (host === null) return
      const live = liveRef.current
      if (live === null) return
      if (BUSY_PHASES.has(live.phase) || live.removed) return
      // 既无同步 execCommand('paste') 也无异步剪贴板读取时，不接管事件：
      // 保留浏览器原生右键菜单，用户仍能用菜单里的粘贴。
      if (!pasteInto(host)) return
      e.preventDefault()
      e.stopPropagation()
    }

    document.addEventListener('contextmenu', onContextMenu, true)
    return () => {
      alive = false
      document.removeEventListener('contextmenu', onContextMenu, true)
    }
  }, [liveRef, getOwnCard])
}

/**
 * Hook 3: 提示词历史键盘事件调度与引擎动作派发。
 */
function usePromptHistoryHotkeys(params: {
  engine: PromptHistoryEngine
  liveRef: React.RefObject<LiveEditorContext>
  overlay: HistoryOverlayController
  applyAction: (action: EngineAction) => void
  getOwnCard: () => Element | null
}): void {
  const { engine, liveRef, overlay, applyAction, getOwnCard } = params

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      const target = e.target
      if (!isEditorTarget(target)) return
      // 本实例只响应自己卡片里的按键；同一 document 上并存多个会话输入框时，
      // 全局第一个卡片的查询会把 A 会话的按键算进 B 会话的历史。
      const card = composerCardOf(target)
      if (card === null || card !== getOwnCard()) return
      if (e.isComposing || e.keyCode === 229) return
      if (card.querySelector('[data-composer-composing]') !== null) return

      const panelOpen = overlay.isOpen() || engine.getMode() === 'searching'
      if (!panelOpen && card.querySelector(OPEN_MENU) !== null) return

      const live = liveRef.current
      if (live === null) return
      if (BUSY_PHASES.has(live.phase) || live.removed) return

      const host = editorHost(card)
      const isFirst = host !== null ? isCaretOnFirstLine(host, live.draft) : true
      const isLast = host !== null ? isCaretOnLastLine(host, live.draft) : true

      const { handled, action } = engine.onKeyDown({
        key: e.key,
        shiftKey: e.shiftKey,
        ctrlKey: e.ctrlKey,
        altKey: e.altKey,
        metaKey: e.metaKey,
        isComposing: false,
        currentDraft: live.draft,
        isCaretOnFirstLine: isFirst,
        isCaretOnLastLine: isLast,
      })

      if (handled) {
        e.preventDefault()
        e.stopPropagation()
      }
      applyAction(action)
    }

    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      // 只解绑监听即可。浮层的销毁由独立的 useEffect(() => () => overlay.destroy())
      // 负责；如果这里再调 overlay.hide()，任何一次 effect 重跑都会把浮层收掉，
      // 而非 draft 驱动的重跑不会再触发 show-panel，浮层就永久消失了。
      document.removeEventListener('keydown', onKeyDown, true)
    }
  }, [engine, overlay, applyAction, liveRef, getOwnCard])
}

export function InputHistory(props: InputHistoryProps): React.JSX.Element {
  const { useInput, useSession, useConversation, inputActions, sessionId } = props
  const workspaceSnapshot = useSyncExternalStore(subscribeWorkspaces, getWorkspaceSnapshot, getWorkspaceSnapshot)
  const workspace = useMemo(() => workspaceMembershipOf(workspaceSnapshot, sessionId), [workspaceSnapshot, sessionId])
  const workspaceId = workspace?.workspaceId ?? null
  const workspaceMembers = workspace?.sessionIds
  const workspaceMembersKey = workspaceMembers?.join('\u0000') ?? ''

  // 隐藏标记渲染在本实例所属的 composer 卡片内。document 级监听没有
  // 「我是谁」的上下文，靠它 closest 反查自己的卡片，才能丢弃别的会话事件。
  const markerRef = useRef<HTMLSpanElement | null>(null)
  const getOwnCard = useCallback((): Element | null =>
    markerRef.current?.closest(COMPOSER_CARD) ?? null, [])

  const draft = (useInput((s) => s.draft) as string | undefined) ?? ''
  const phase = (useInput((s) => (s as { phase?: unknown }).phase) as string | undefined) ?? ''
  const chat = useConversation?.((c) =>
    (c?.views as unknown as ChatViewsLike | undefined)?.get('chat')) as ChatSnapshotLike | undefined
  const rawNodes = useMemo(() => {
    if (chat === undefined) return []
    // 优先从 order + nodes.get 提取
    if (Array.isArray(chat.order) && typeof chat.nodes?.get === 'function') {
      const fromOrder = chat.order
        .map((key) => chat.nodes?.get?.(key))
        .filter((n): n is unknown => n !== null && n !== undefined)
      if (fromOrder.length > 0) return fromOrder
    }
    // 次选从 legacy.nodes 提取（当 order 尚未投影或为空时）
    if (Array.isArray(chat.legacy?.nodes) && chat.legacy.nodes.length > 0) {
      return [...chat.legacy.nodes]
    }
    return []
  }, [chat])
  const messages = useMemo(
    () => rawNodes.map(promptMessage).filter((m): m is PromptMessage => m !== null),
    [rawNodes],
  )
  const removed = (useSession((s) => s.removed) as boolean | undefined) ?? false

  const liveRef = useRef<LiveEditorContext>({ draft, phase, removed, inputActions })
  // 渲染期不写 ref（并发渲染被丢弃时会留下过期草稿）：同步放进 effect。
  // 该 effect 声明在读取 liveRef 的监听器 effect 之前，挂载时先执行。
  useEffect(() => {
    liveRef.current = { draft, phase, removed, inputActions }
  }, [draft, phase, removed, inputActions])

  // 卸载代次守卫：迟到的 rAF 回调（set-draft 后的光标定位）不得在卸载后再操作 DOM。
  const aliveRef = useRef(true)
  const caretRafRef = useRef(0)
  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
      cancelAnimationFrame(caretRafRef.current)
    }
  }, [])

  const messagesRef = useRef(messages)
  useEffect(() => {
    messagesRef.current = messages
  }, [messages])

  // 记录最近一次非空草稿及其所属会话，用于鼠标点击发送或快捷键提交时的
  // 零延迟沉淀。命令原型无需二次拼接：draft 是 clipboardText，官方已让 chip
  // 展开为其剪贴板投影（dsh-client-ui-conversation 的 projection.ts 注释明确
  // 「chips expand to their clipboard projection」），斜杠命令已在其中。
  //
  // 组件在会话切换间常驻，而宿主允许「空文本 + 附件」提交并立即进入
  // sending（machine.ts 的 onEnter/send）：只记文本会把 A 会话的提示词写进
  // B 会话历史。归属必须随文本一起记，提交前核对。
  //
  // 同样不在渲染期赋值：并发渲染被丢弃时会留下过期草稿。同步 effect 声明在
  // 下方读取它的相位跃迁 effect 之前，执行顺序有保证。
  const lastNonEmptyDraftRef = useRef<LastNonEmptyDraft>({ sessionId, text: '' })
  // 会话变化先作废旧归属。声明在记录 effect 之前：同一提交里先清后记，
  // 新会话自己的草稿不会被误清。
  useEffect(() => {
    lastNonEmptyDraftRef.current = { sessionId, text: '' }
  }, [sessionId])
  useEffect(() => {
    lastNonEmptyDraftRef.current = nextLastNonEmptyDraft(draft, sessionId)
    // 依赖 draft 与 sessionId：会话切换后同值草稿也要重新归属到新会话；
    // 草稿删空时同步清空，纯附件提交不会带入已删除的旧文本。
  }, [draft, sessionId])

  // 浮层控制器深模块实例
  const overlayRef = useRef<HistoryOverlayController | null>(null)
  if (overlayRef.current === null) {
    overlayRef.current = new HistoryOverlayController()
  }
  const overlay = overlayRef.current

  // 核心无头引擎实例
  const engineRef = useRef<PromptHistoryEngine | null>(null)
  if (engineRef.current === null) {
    engineRef.current = new PromptHistoryEngine(getPrefs())
  }
  const engine = engineRef.current

  // 提交态跃迁监听：phase 进入任一 BUSY_PHASES 时，全渠道捕获用户提交（涵盖鼠标点击发送按钮）。
  // 鼠标点发送没有 keydown，普通消息只产生 `sending`，所以漏掉它等于鼠标路径完全不入库。
  const prevPhaseRef = useRef(phase)
  useEffect(() => {
    const prev = prevPhaseRef.current
    const isNowSubmitting = BUSY_PHASES.has(phase) && !BUSY_PHASES.has(prev)

    if (isNowSubmitting) {
      // 只沉淀属于当前会话的草稿：纯附件提交（空文本 + 附件）同样会进入
      // sending，不核对归属就会把上一会话的提示词写进本会话历史。
      const text = draftForSubmission(lastNonEmptyDraftRef.current, sessionId)
      if (text.trim() !== '') {
        engine.recordPrompt(text)
      }
    }
    prevPhaseRef.current = phase
  }, [phase, engine, sessionId])

  /** 执行引擎产出的声明式动作。
   *
   * 必须用 useCallback 固定引用：它被传入 usePromptHistoryHotkeys，而那个
   * hook 的 effect 依赖数组含 applyAction。每次渲染新建引用会导致 document
   * keydown 监听被反复重挂，其 cleanup 又会调 overlay.hide()——非 draft 驱动
   * 的渲染（流式输出、phase 变化）会让浮层就此消失且不再重绘，而 engine 仍
   * 停在 searching 模式，Enter 入库与菜单判断被连带抑制。
   *
   * 依赖里只有 overlay 与 liveRef（都是稳定引用）；T / flashCopied 是模块级导入。
   * 因为 renderSnapshot 需要反过来调用 applyAction，这里用 ref 打破循环。 */
  const applyActionRef = useRef<(action: EngineAction) => void>(() => {})
  const applyAction = useCallback((action: EngineAction): void => {
    if (action.type === 'none') return
    if (action.type === 'set-draft') {
      // 唯一出口守卫：浮层的鼠标采纳/取消也走这里。发送中改写草稿会覆盖
      // 正在发送的文档，随后被 commit-draft 清掉；键盘与右键路径早已判
      // BUSY_PHASES，这里补齐最后一条入口。hide-panel 等其它动作不受影响。
      //
      // 丢弃 set-draft 时必须同时收起浮层：cancelSearch/acceptSearch 在返回
      // set-draft 之前已经把 picker 置空，若这里只 return，浮层会停在打开
      // 状态而引擎已不在搜索模式，Esc 又被 BUSY_PHASES 吞掉，面板再也关不掉。
      const live = liveRef.current
      if (live.removed || BUSY_PHASES.has(live.phase)) { overlay.hide(); return }
      live.inputActions.setDraft(action.text)
      overlay.hide()
      caretRafRef.current = requestAnimationFrame(() => {
        if (!aliveRef.current) return
        const host = editorHost(getOwnCard())
        if (host === null) return
        focusEditor(host)
        setEditorCaret(host, action.caret === 'start' ? 0 : action.text.length)
      })
    } else if (action.type === 'show-panel') {
      hideSelectionToolbar()
      renderSnapshotRef.current(action.snapshot)
    } else if (action.type === 'hide-panel') {
      overlay.hide()
    } else if (action.type === 'flash-hint') {
      flashCopied(null, T(action.hintKey))
    }
  }, [liveRef, overlay, getOwnCard])
  // ref 的写入放在 effect 里：React 明确要求不在渲染期读写 ref.current
  // （唯一例外是「只初始化一次」的写法）。移到这里语义不变——ref 只在事件
  // 回调中被读，而事件不可能在首渲染与 effect 之间发生。
  useEffect(() => {
    applyActionRef.current = applyAction
  }, [applyAction])

  /** 渲染搜索快照到历史浮层（同样需要固定引用，见上） */
  const renderSnapshotRef = useRef<(snapshot: SearchSnapshot) => void>(() => {})
  const renderSnapshot = useCallback((snapshot: SearchSnapshot): void => {
    const prefs = getPrefs()
    const now = Date.now()
    const entries = snapshot.hits.map((idx) => snapshot.entries[idx])
    // 浮层只属于本实例：定位与「点外部关闭」都以本会话的卡片为界。
    overlay.setAnchor(getOwnCard())
    overlay.render(
      {
        texts: entries.map((entry) => entry?.text ?? ''),
        ages: prefs.relativeTime
          ? entries.map((entry) => relativeAgeText(entry?.time ?? 0, now, T))
          : entries.map(() => null),
        highlight: snapshot.highlight,
        query: snapshot.query,
        shown: snapshot.hits.length,
        total: snapshot.entries.length,
      },
      {
        onPick: (index) => applyActionRef.current(engine.acceptSearch(index)),
        onDismiss: () => applyActionRef.current(engine.cancelSearch()),
      },
    )
  }, [engine, overlay, getOwnCard])
  useEffect(() => {
    renderSnapshotRef.current = renderSnapshot
  }, [renderSnapshot])

  // 挂载期间持有 feedback 的模块级共享资源（工具栏单例与懒注入样式）。
  // `conversation.input.right` 是 session 级 list 槽位，多实例并存是常态：
  // 卸载只释放自己的一份，最后一个持有者才真正回收（见 feedback.ts 的引用计数）。
  useEffect(() => {
    retainFeedback()
    return () => {
      overlay.destroy()
      releaseFeedback()
    }
  }, [overlay])

  // 偏好设置更新同步：订阅后立刻同步一次当前值。引擎在渲染期构造、订阅在
  // 被动 effect 里，首次发布恰好落在这个窗口时普通订阅会整场错过，
  // 引擎一直沿用默认配置（容量、存储键都错），直到下次设置变更才纠正。
  useEffect(() => {
    return subscribePrefsNow(() => {
      engine.updateConfig(getPrefs())
      overlay.syncWithMode(engine.getMode())
    })
  }, [engine, overlay])

  // 会话切换：重置引擎状态并关闭浮层
  useEffect(() => {
    engine.switchSession(sessionId, workspaceId, workspaceMembers)
    overlay.hide()
    // workspaceMembers 由 useMemo 绑定同一快照，key 代表内容变化，避免每次渲染无谓重绑。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engine, sessionId, workspaceId, workspaceMembersKey, overlay])

  // removed 是瞬时标志（SessionSnapshot 契约：会话重新列出时宿主会把它翻回
  // false），不是永久删除信号。它只用于暂停下方的吸收与巡检，绝不能清理持久化
  // 历史：cleanupSession 会删 localStorage 并把 currentSessionId 置 null，而切会话
  // effect 只依赖 sessionId，翻回 false 时不会重绑，历史就永久丢失、迟到消息也无处
  // 落盘。翻回 false 时在这里重新绑定会话，switchSession 负责从存储 hydrate。
  // 没有明确删除信号时，旧会话交给存储上限淘汰。
  const sessionRemovedRef = useRef({ sessionId, removed })
  useEffect(() => {
    const prev = sessionRemovedRef.current
    sessionRemovedRef.current = { sessionId, removed }
    if (prev.sessionId === sessionId && prev.removed && !removed) {
      engine.switchSession(sessionId, workspaceId, workspaceMembers)
      overlay.hide()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engine, removed, sessionId, workspaceId, workspaceMembersKey, overlay])

  // 消息流实时响应式吸收：只要宿主消息就绪，立即执行吸收。
  // 默认模式只写当前会话键，不自动读取或搬迁旧版全局键；跨会话共享仅在用户显式开启后生效。
  // removed 期间暂停：宿主可能还在推送旧消息；历史并未被删除，翻回 false 后由
  // 上面的重新绑定 effect 从存储恢复。
  useEffect(() => {
    if (removed) return
    if (messages.length > 0) {
      engine.supplementMessages(messages)
    }
  }, [engine, messages, removed])

  // 周期性旧消息巡检补充：每 1500ms 独立兜底巡检视口滚动加载的旧历史。
  // removed 期间停表；历史保留在存储里，不会因停表丢失。
  useEffect(() => {
    if (removed) return
    const timer = window.setInterval(() => {
      const currentMsgs = messagesRef.current
      if (currentMsgs.length > 0) {
        engine.supplementMessages(currentMsgs)
      }
    }, 1500)

    return () => {
      window.clearInterval(timer)
    }
  }, [engine, removed])

  // 草稿变更驱动：感知用户编辑脱离或差量搜索更新
  useEffect(() => {
    const action = engine.onDraftChange(draft)
    applyAction(action)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft])

  // 挂载 3 个单一职责的正交 Hooks
  usePromptHistoryHotkeys({ engine, liveRef, overlay, applyAction, getOwnCard })
  useRightClickPaste(liveRef, getOwnCard)
  useSelectionCopyToolbar(liveRef, getOwnCard)

  return <span ref={markerRef} style={{ display: 'none' }} aria-hidden="true" />
}
