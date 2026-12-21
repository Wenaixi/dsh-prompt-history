/**
 * PromptHistoryEngine: 终端提示词历史的核心无头状态机（深模块）。
 *
 * 彻底脱离 React 声明周期与 DOM 环境，纯数据驱动：
 * 1. 历史环存储：容量上限 FIFO 截断、会话滑动窗口 seq 去重、跨会话全环去重 vs 单会话相邻去重；
 * 2. 上下键浏览：Claude Code 风格浏览步进、到底不环绕、输入恢复与用户手动编辑失效脱离；
 * 3. 双击 Esc 状态机：800ms 单调时钟黄金判定窗口、任意非 Esc 按键打断待定态（Primed Reset）；
 * 4. 搜索面板状态机：差量搜索词提取、子序列模糊匹配、两端夹取导航、无损还原基准草稿；
 * 5. 隐私与过滤：ignoreLeadingSpace 前导空格不存历史，含已被宿主 trim 的回声路径。
 */

import {
  atStep,
  clampIndex,
  downStep,
  fuzzyMatchesOf,
  isDoubleEscape,
  matchesOf,
  upStep,
} from './history-model.ts'

export interface HistoryRecord {
  readonly text: string
  readonly time: number
  readonly seq?: number | undefined
/** 聚合视图里的来源会话标识：seq 只在单个会话内唯一，跨会话去重必须看它。 */
  readonly sourceSessionId?: string | undefined
  /** 旧版全局归档可能携带的来源工作区标识（兼容保留）。 */
  readonly sourceWorkspaceId?: string | undefined
}

/** 上下键历史的三种作用域：仅当前会话 / 同一工作区 / 所有会话。 */
export type HistoryScope = 'session' | 'workspace' | 'global'

export interface PromptHistoryConfig {
  historyEnabled: boolean
  /** 旧版布尔开关；仅在 historyScope 缺省时参与兼容推导。 */
  globalHistory?: boolean
  /** 三态作用域；缺省时 globalHistory=true 等价 global，否则 session。 */
  historyScope?: HistoryScope
  maxHistoryItems: number
  doubleEsc: boolean
  fuzzyMatch: boolean
  ignoreLeadingSpace?: boolean
}

interface NormalizedConfig extends Omit<PromptHistoryConfig, 'historyScope' | 'globalHistory' | 'ignoreLeadingSpace'> {
  historyScope: HistoryScope
  globalHistory: boolean
  ignoreLeadingSpace: boolean
}

function normalizeScope(config: Pick<PromptHistoryConfig, 'historyScope' | 'globalHistory'>): HistoryScope {
  if (config.historyScope === 'session' || config.historyScope === 'workspace' || config.historyScope === 'global') {
    return config.historyScope
  }
  return config.globalHistory === true ? 'global' : 'session'
}

export interface StorageDriver {
  load(scope?: string): readonly HistoryRecord[]
  /**
   * 写入历史；返回 false 表示写入失败（如 localStorage 配额超限），
   * 调用方必须据此保留旧数据。返回 undefined 的旧实现按成功处理。
   *
   * protectScope：即使写入的是全局键，也要保护不被淘汰的当前会话键。
   */
  save(records: readonly HistoryRecord[], scope?: string, protectScope?: string): boolean
  remove?(scope: string): void
  /** 枚举全部会话日志，供全局视图聚合；未实现的旧驱动由引擎退回内存已知会话。 */
  listSessions?(): ReadonlyArray<{ readonly sessionId: string; readonly records: readonly HistoryRecord[] }>
}

export interface EngineClock {
  monotonicNow(): number
  wallClockNow(): number
}

export interface SearchSnapshot {
  readonly query: string
  readonly highlight: number
  /** 命中的历史记录下标（以引擎原 history 数组下标为准，便于回填）。 */
  readonly hits: readonly number[]
  /** 完整的历史记录引用。 */
  readonly entries: readonly HistoryRecord[]
  readonly total: number
}

export type EngineAction =
  | { readonly type: 'none' }
  | { readonly type: 'set-draft'; readonly text: string; readonly caret: 'start' | 'end' }
  | { readonly type: 'show-panel'; readonly snapshot: SearchSnapshot }
  | { readonly type: 'hide-panel' }
  | { readonly type: 'flash-hint'; readonly hintKey: 'esc.again' }

export interface KeyInputContext {
  readonly key: string
  readonly shiftKey?: boolean
  readonly ctrlKey?: boolean
  readonly altKey?: boolean
  readonly metaKey?: boolean
  readonly isComposing?: boolean
  readonly currentDraft: string
  readonly isCaretOnFirstLine: boolean
  readonly isCaretOnLastLine: boolean
}

export type EngineMode = 'idle' | 'browsing' | 'searching'

const STORAGE_PREFIX = 'dsh-prompt-history'

/**
 * 搜索浮层一次最多渲染的命中行数。
 *
 * 上限属于「可导航视图」而非渲染细节：高亮只能在可见行里移动，否则
 * End/方向键会把高亮推到没渲染的下标上，Enter 采纳的条目与屏幕上
 * aria-selected 的条目不是同一条（所见非所得）。浮层从这里导入同一常量，
 * 两边不再各写一个 200。
 */
export const SEARCH_VIEW_LIMIT = 200

function storageKey(scope?: string): string {
  return scope !== undefined && scope !== '' ? `${STORAGE_PREFIX}.session:${scope}` : `${STORAGE_PREFIX}.global`
}

/** 保留的会话历史键上限（不含 global 键与当前会话）。 */
const MAX_STORED_SESSIONS = 50

/**
 * 被忽略提示词的回声匹配窗口：消息时间与提交时刻相差不超过它才视为同一条回声。
 * 这是匹配条件，不是指纹寿命（pending 不按 TTL 过期）。
 */
const IGNORED_ECHO_WINDOW_MS = 10_000

/**
 * 隐私回声护栏的独立存储键：不占 dsh-prompt-history.session: 前缀，
 * 不会被会话淘汰清理，也不混进历史数组污染显示与搜索。
 */
const ECHO_GUARD_KEY = 'dsh-prompt-history.echo-guard'

/** 待匹配的忽略指纹：只含会话标识、非加密等值指纹（不抗字典攻击）与提交时刻，绝不存原文。 */
interface EchoGuardPending {
  sessionId: string
  digest: string
  submittedAt: number
}

/** 持久回声护栏：pending 按消息时间窗口匹配、不按墙钟 TTL 丢弃；suppressed 是已确认忽略的 `会话:seq` 身份。 */
interface EchoGuardState {
  pending: EchoGuardPending[]
  suppressed: string[]
}

/**
 * 淘汰超出上限的会话历史键。
 *
 * localStorage 没有可靠的键龄信息，这里用「枚举顺序 + 跳过受保护键」近似 LRU：
 * 浏览器实现通常按插入顺序枚举，所以先出现的更可能是旧会话。精确 LRU 需要给
 * 每个键单独记 lastAccess，会改变数据结构、增加写入量，收益不成比例——先用
 * 一个有界上限把「无限增长」堵住，够用即可。
 *
 * @param currentScope - 本次正在写入的作用域（其键绝不能被淘汰）。
 * @param protectScope - 额外保护的会话作用域：写全局键时当前会话键仍必须保住，
 *   否则切回单会话模式时它的历史已被淘汰。
 */
export function evictOldSessions(currentScope?: string, protectScope?: string): void {
  try {
    const protectedKeys = new Set<string>([storageKey(currentScope)])
    if (protectScope !== undefined && protectScope !== '') protectedKeys.add(storageKey(protectScope))
    const keys: string[] = []
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i)
      if (key !== null && key.startsWith(`${STORAGE_PREFIX}.session:`) && !protectedKeys.has(key)) {
        keys.push(key)
      }
    }
    // 当前会话这条之后还会写入，所以只要「其它会话」不超过上限即可。
    const overflow = keys.length - MAX_STORED_SESSIONS
    for (let i = 0; i < overflow; i += 1) {
      const victim = keys[i]
      if (victim !== undefined) localStorage.removeItem(victim)
    }
  } catch {
    // 枚举失败不影响主写入路径
  }
}

/**
 * 默认存储驱动：直接读写 localStorage。
 *
 * 导出给测试用：MockStorage 只复刻接口形状，旧格式归一化、坏 JSON 容错、
 * 配额失败返回 false 与会话键淘汰这些真实语义只有它自己才有。
 */
export const DEFAULT_STORAGE: StorageDriver = {
  load: (scope?: string) => {
    try {
      if (typeof localStorage === 'undefined') return []
      const raw = localStorage.getItem(storageKey(scope))
      if (raw === null) return []
      const parsed = JSON.parse(raw)
      if (!Array.isArray(parsed)) return []
      return parsed
        .map((item: unknown): HistoryRecord | null => {
          if (typeof item === 'string') return { text: item, time: 0 }
          if (typeof item === 'object' && item !== null && typeof (item as { text?: unknown }).text === 'string') {
            const time = typeof (item as { time?: unknown }).time === 'number' ? (item as { time: number }).time : 0
            // seq 是权威序号，必须随记录往返：丢了它，刷新后强去重与回声
            // 精确对齐就退化为「文本 + 5 秒近似」。坏值（NaN、字符串等）丢弃。
            const rawSeq = (item as { seq?: unknown }).seq
            const seq = typeof rawSeq === 'number' && Number.isFinite(rawSeq) ? rawSeq : undefined
            const rawSource = (item as { sourceSessionId?: unknown }).sourceSessionId
            const sourceSessionId = typeof rawSource === 'string' && rawSource !== '' ? rawSource : undefined
            const rawWorkspace = (item as { sourceWorkspaceId?: unknown }).sourceWorkspaceId
            const sourceWorkspaceId = typeof rawWorkspace === 'string' && rawWorkspace !== '' ? rawWorkspace : undefined
            return {
              text: (item as { text: string }).text,
              time,
              ...(seq !== undefined ? { seq } : {}),
              ...(sourceSessionId !== undefined ? { sourceSessionId } : {}),
              ...(sourceWorkspaceId !== undefined ? { sourceWorkspaceId } : {}),
            }
          }
          return null
        })
        .filter((e): e is HistoryRecord => e !== null)
    } catch {
      return []
    }
  },
  save: (records, scope?: string, protectScope?: string) => {
    try {
      if (typeof localStorage === 'undefined') return true
      // 先写后淘汰：写入失败（典型是配额超限）时，其它会话已存的历史必须
      // 原样保留。反过来先淘汰再写，失败一次就会「新历史没存下、旧会话的
      // 历史却已被删掉」，违反 StorageDriver「失败保留旧数据」的契约，
      // 用户刷新后那些会话的历史会真的消失。
      localStorage.setItem(storageKey(scope), JSON.stringify(records))
      // 全局预算：本插件的键按会话各存一份，单会话有 maxHistoryItems 约束，
      // 但会话数没有上限。长期使用 + 频繁切换会话会让 localStorage 一路涨到
      // 配额顶。写入成功后再淘汰最旧的会话键；protectScope 保住当前会话。
      evictOldSessions(scope, protectScope)
      return true
    } catch (e) {
      // 不再完全静默：配额超限是「写入悄悄失效」类问题，留一条可排查的痕迹。
      if (typeof console !== 'undefined') {
        console.debug('[dsh-prompt-history] 历史写入失败（可能是 localStorage 配额）:', e)
        return false
      }
      return false
    }
  },
  remove: (scope: string) => {
    try {
      if (typeof localStorage === 'undefined') return
      localStorage.removeItem(storageKey(scope))
    } catch {
      /* ignore */
    }
  },
  listSessions: () => {
    const entries: Array<{ readonly sessionId: string; readonly records: readonly HistoryRecord[] }> = []
    try {
      if (typeof localStorage === 'undefined') return entries
      const prefix = `${STORAGE_PREFIX}.session:`
      for (let i = 0; i < localStorage.length; i += 1) {
        const key = localStorage.key(i)
        if (key === null || !key.startsWith(prefix)) continue
        const sessionId = key.slice(prefix.length)
        if (sessionId === '') continue
        entries.push({ sessionId, records: DEFAULT_STORAGE.load(sessionId) })
      }
    } catch {
      // 枚举失败时返回已收集部分；不阻塞当前会话加载。
    }
    entries.sort((a, b) => a.sessionId.localeCompare(b.sessionId))
    return entries
  },
}

const DEFAULT_CLOCK: EngineClock = {
  monotonicNow: () => (typeof performance !== 'undefined' ? performance.now() : Date.now()),
  wallClockNow: () => Date.now(),
}

/** 合并同一条记录时保留双方各自的来源字段，不受较短记录缺失影响。 */
function mergeRecordFields(existing: HistoryRecord, record: HistoryRecord): HistoryRecord {
  const mergedSeq = existing.seq ?? record.seq
  const mergedSourceSessionId = existing.sourceSessionId ?? record.sourceSessionId
  const mergedSourceWorkspaceId = existing.sourceWorkspaceId ?? record.sourceWorkspaceId
  return {
    text: existing.text,
    time: record.time > 0 && existing.seq === undefined ? record.time : existing.time,
    ...(mergedSeq !== undefined ? { seq: mergedSeq } : {}),
    ...(mergedSourceSessionId !== undefined ? { sourceSessionId: mergedSourceSessionId } : {}),
    ...(mergedSourceWorkspaceId !== undefined ? { sourceWorkspaceId: mergedSourceWorkspaceId } : {}),
  }
}

/**
 * 单个历史环的排序、去重与容量裁剪。
 *
 * shared=false 用于当前会话私环：同一 seq 或同刻文本即同一事件。
 * shared=true 用于工作区/全局共享环：只允许同来源会话内合并，
 * 来源未知的旧记录仅合并字段完全相同的副本，绝不按裸 seq/时间邻近吞并。
 */
function sortAndClampRecords(
  records: readonly HistoryRecord[],
  shared: boolean,
  cap: number,
): HistoryRecord[] {
  if (records.length <= 1) return records.slice(-cap)

  const deduplicated: HistoryRecord[] = []
  for (const record of records) {
    let dupIdx = !shared && record.seq !== undefined && record.seq > 0
      ? deduplicated.findIndex((d) => d.seq !== undefined && d.seq > 0 && d.seq === record.seq)
      : -1

    if (dupIdx === -1) {
      let bestDelta = Number.POSITIVE_INFINITY
      deduplicated.forEach((d, index) => {
        if (d.text !== record.text) return
        if (shared) {
          const bothUnknown = d.sourceSessionId === undefined && record.sourceSessionId === undefined
          const identicalLegacy = bothUnknown && d.time === record.time && d.seq === record.seq
          if (!sameSource(d, record) && !identicalLegacy) return
        }
        let delta: number
        if (d.time === record.time) {
          delta = 0
        } else if ((d.seq === undefined) !== (record.seq === undefined)) {
          // 一方是带 seq 的正式回声，另一方是不带 seq 的乐观草稿：
          // 只允许回声对齐到时间不晚于它的乐观条目。
          const echoTime = d.seq !== undefined ? d.time : record.time
          const optimisticTime = d.seq !== undefined ? record.time : d.time
          if (echoTime < optimisticTime) return
          delta = Math.abs(d.time - record.time)
          if (delta > 5000) return
        } else {
          return
        }
        if (delta < bestDelta) {
          bestDelta = delta
          dupIdx = index
        }
      })
    }

    if (dupIdx === -1) {
      deduplicated.push(record)
    } else {
      const existing = deduplicated[dupIdx]
      if (existing !== undefined) {
        const mergedSeq = existing.seq ?? record.seq
        const mergedTime = record.time > 0 ? record.time : existing.time
        const mergedSourceSessionId = existing.sourceSessionId ?? record.sourceSessionId
        const mergedSourceWorkspaceId = existing.sourceWorkspaceId ?? record.sourceWorkspaceId
        deduplicated[dupIdx] = {
          text: existing.text,
          time: mergedTime,
          ...(mergedSeq !== undefined ? { seq: mergedSeq } : {}),
          ...(mergedSourceSessionId !== undefined ? { sourceSessionId: mergedSourceSessionId } : {}),
          ...(mergedSourceWorkspaceId !== undefined ? { sourceWorkspaceId: mergedSourceWorkspaceId } : {}),
        }
      }
    }
  }

  deduplicated.sort((a, b) => {
    if (a.time !== b.time) return a.time - b.time
    return (a.seq ?? 0) - (b.seq ?? 0)
  })
  return deduplicated.slice(-cap)
}

/**
 * 合并共享键（工作区或全局）的盘上记录与内存记录。
 *
 * 同一事件只保留一条：同来源会话下双方都有正 seq 时按 seq 判定；
 * 来源未知的旧记录只合并字段完全相同的副本；其余沿用 sortAndClamp 的
 * 同刻与乐观条目 5 秒窗口规则。
 */
function mergeSharedRecords(
  disk: readonly HistoryRecord[],
  memory: readonly HistoryRecord[],
  cap: number,
): HistoryRecord[] {
  const sameEvent = (a: HistoryRecord, b: HistoryRecord): boolean => {
    if (a.text !== b.text) return false
    if (a.sourceSessionId === undefined || b.sourceSessionId === undefined) {
      return a.sourceSessionId === b.sourceSessionId && a.time === b.time && a.seq === b.seq
    }
    if (a.sourceSessionId !== b.sourceSessionId) return false
    if (a.seq !== undefined && b.seq !== undefined && a.seq > 0 && b.seq > 0) {
      return a.seq === b.seq
    }
    if (a.time === b.time) return true
    const oneOptimistic = (a.seq === undefined) !== (b.seq === undefined)
    return oneOptimistic && Math.abs(a.time - b.time) <= 5000
  }

  const merged: HistoryRecord[] = []
  for (const record of [...disk, ...memory]) {
    const index = merged.findIndex((existing) => sameEvent(existing, record))
    if (index === -1) {
      merged.push(record)
      continue
    }
    const existing = merged[index]
    if (existing === undefined) continue
    merged[index] = { ...mergeRecordFields(existing, record), time: Math.max(existing.time, record.time) }
  }
  merged.sort((a, b) => {
    if (a.time !== b.time) return a.time - b.time
    return (a.seq ?? 0) - (b.seq ?? 0)
  })
  return merged.slice(-cap)
}

function sameRecordLists(a: readonly HistoryRecord[], b: readonly HistoryRecord[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  return a.every((record, index) => {
    const other = b[index]
    return other !== undefined && record.text === other.text && record.time === other.time
      && record.seq === other.seq && record.sourceSessionId === other.sourceSessionId
      && record.sourceWorkspaceId === other.sourceWorkspaceId
  })
}

/**
 * 把引号块两侧的宿主分隔空行归一到草稿投影形态，只用于回声对齐比较。
 *
 * 宿主发送前用 serializeDraftPrompt 在引号块两侧插入 QUOTE_SEPARATOR（两个换行）
 * 再 trim（ui-conversation/src/client/input/prompt.ts）；而草稿投影里引号节点的
 * getTextContent 只返回 formatQuoteText，不带分隔符（QuoteNode.tsx）。同一条提示词
 * 的「草稿原文」与「宿主回声」因此差一对空行，逐字比较必然对不上。
 *
 * 两次替换各自只去掉一个分隔空行：用户自己在引号旁敲的换行必须保留。
 */
function quoteEchoComparable(text: string): string {
  return text
    .replace(/(^|\n)(> ?[^\n]*)\n\n/g, '$1$2')
    .replace(/\n\n(?=>)/g, '\n')
}

/** 回声对齐用的文本等价：逐字相等，或归一引号分隔空行后相等。 */
function sameEchoText(a: string, b: string): boolean {
  return a === b || quoteEchoComparable(a) === quoteEchoComparable(b)
}

/** 全局模式下两条记录是否来自同一已知来源会话；来源未知一律不视为同源。 */
function sameSource(a: HistoryRecord, b: HistoryRecord): boolean {
  return a.sourceSessionId !== undefined && a.sourceSessionId === b.sourceSessionId
}

/** 读取持久回声护栏；无 localStorage、坏 JSON 或未知版本时安全降级为空状态。 */
function readEchoGuard(): EchoGuardState {
  try {
    if (typeof localStorage === 'undefined') return { pending: [], suppressed: [] }
    const raw = localStorage.getItem(ECHO_GUARD_KEY)
    if (raw === null) return { pending: [], suppressed: [] }
    const parsed = JSON.parse(raw) as { v?: unknown; pending?: unknown; suppressed?: unknown } | null
    if (parsed === null || typeof parsed !== 'object' || parsed.v !== 1) return { pending: [], suppressed: [] }
    const pending: EchoGuardPending[] = []
    if (Array.isArray(parsed.pending)) {
      for (const item of parsed.pending) {
        if (item === null || typeof item !== 'object') continue
        const entry = item as { sessionId?: unknown; digest?: unknown; submittedAt?: unknown }
        if (typeof entry.sessionId !== 'string' || typeof entry.digest !== 'string') continue
        if (typeof entry.submittedAt !== 'number' || !Number.isFinite(entry.submittedAt)) continue
        pending.push({ sessionId: entry.sessionId, digest: entry.digest, submittedAt: entry.submittedAt })
      }
    }
    const suppressed: string[] = []
    if (Array.isArray(parsed.suppressed)) {
      for (const item of parsed.suppressed) {
        if (typeof item === 'string' && item !== '') suppressed.push(item)
      }
    }
    return { pending, suppressed }
  } catch {
    return { pending: [], suppressed: [] }
  }
}

/** 写入持久回声护栏：只写无明文摘要与事件身份；配额/隐私模式失败时保留内存抑制。 */
function writeEchoGuard(state: EchoGuardState): void {
  try {
    if (typeof localStorage === 'undefined') return
    localStorage.setItem(ECHO_GUARD_KEY, JSON.stringify({ v: 1, pending: state.pending, suppressed: state.suppressed }))
  } catch {
    // ponytail: 写入失败（配额/隐私模式）仅失去刷新后的抑制，内存护栏仍生效。
  }
}

/** 合并盘上与内存护栏：多标签页共享同一键，只做并集，不回退已新增条目。 */
function mergeEchoGuard(disk: EchoGuardState, memory: EchoGuardState): EchoGuardState {
  const pending: EchoGuardPending[] = []
  const seenPending = new Set<string>()
  for (const entry of [...disk.pending, ...memory.pending]) {
    const key = `${entry.sessionId}\u0000${entry.digest}\u0000${entry.submittedAt}`
    if (seenPending.has(key)) continue
    seenPending.add(key)
    pending.push(entry)
  }
  const suppressed: string[] = []
  const seenSuppressed = new Set<string>()
  for (const key of [...disk.suppressed, ...memory.suppressed]) {
    if (seenSuppressed.has(key)) continue
    seenSuppressed.add(key)
    suppressed.push(key)
  }
  return { pending, suppressed }
}

/**
 * 被忽略提示词的短期等值摘要：只用于回声匹配，不保存原文。
 *
 * ponytail: 同步双路 FNV-1a 加长度，够短期等值匹配；抗字典攻击或跨设备隐私
 * 需升级宿主保留原始前导空白元数据或加密存储。
 */
function echoDigest(text: string): string {
  const s = quoteEchoComparable(text.trim())
  let h1 = 0x811c9dc5
  let h2 = 0x9e3779b9
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i)
    h1 ^= c
    h1 = Math.imul(h1, 0x01000193) >>> 0
    h2 ^= c + i
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0
  }
  return `${h1.toString(16)}:${h2.toString(16)}:${s.length}`
}

export class PromptHistoryEngine {
  private config: NormalizedConfig
  private readonly storage: StorageDriver
  private readonly clock: EngineClock

  /** 上下键浏览与 Ctrl+P/N：按当前 historyScope 指向的环。 */
  private history: HistoryRecord[] = []
  /** 当前会话自己的私环：双击 Esc 与 Ctrl+R 搜索唯一可见的记录。 */
  private sessionHistory: HistoryRecord[] = []
  private currentSessionId: string | null = null
  private currentWorkspaceId: string | null = null
  /** 当前工作区的宿主成员会话列表（不含嵌套子代理语义，仅用于聚合视图）。 */
  private workspaceSessionIds: readonly string[] = []
  /** cleanupSession 解绑当前会话后的迟到输入闸门；重新 switchSession 绑定即复位。 */
  private detached = false
  private sessionHistories: Map<string, HistoryRecord[]> = new Map()
  private browse: { step: number; saved: string; lastSet: string | null } = {
    step: 0,
    saved: '',
    lastSet: null,
  }
  private picker: {
    query: string
    highlight: number
    origin: string
    seen: string
    /**
     * 最近一次发布给浮层的命中身份，按渲染顺序排列（与浮层最多渲染的
     * SEARCH_VIEW_LIMIT 行一一对应）。
     *
     * 浮层行来自上一次渲染，而 supplementMessages / 1.5 秒巡检只更新历史、
     * 不重绘浮层。采纳若现算新快照，Enter 会选中屏幕高亮之外的条目，点击
     * 也会按旧下标映射到别的条目。记住「对外发布过什么」，采纳时按身份回查。
     */
    published: readonly HistoryRecord[]
  } | null = null
  private lastEscape: number = 0

  /**
   * 隐私回声护栏（PH-A-F01）：待匹配指纹与已确认忽略事件身份，按会话隔离。
   *
   * 提交时插件拿到的是原始草稿（可能带前导空格），可以当场拦截；但宿主的
   * 消息回声在发送前已被 trimStart（ui-conversation 的 prompt.ts），
   * leadingSpace 恒为 false，同一条提示词会经消息 effect 与 1.5 秒巡检
   * 重新流回来。护栏独立持久化且只含非加密等值指纹（不抗字典攻击）与事件身份，覆盖刷新、
   * 重挂载、多标签页与已挂载第二实例；无 localStorage 时退化为纯内存。
   */
  private echoGuard: EchoGuardState = { pending: [], suppressed: [] }

  constructor(config: PromptHistoryConfig, storage?: StorageDriver, clock?: EngineClock) {
    const historyScope = normalizeScope(config)
    this.config = {
      ...config,
      historyScope,
      globalHistory: historyScope === 'global',
      ignoreLeadingSpace: config.ignoreLeadingSpace ?? false,
    }
    this.storage = storage ?? DEFAULT_STORAGE
    this.clock = clock ?? DEFAULT_CLOCK

    if (this.config.historyEnabled) this.hydrate()
    if (this.config.ignoreLeadingSpace) this.loadEchoGuard()
  }

  /** 上下键视图是否为共享环：全局，或工作区已解析到宿主 UUID。 */
  private isShared(): boolean {
    return this.config.historyScope === 'global'
      || (this.config.historyScope === 'workspace' && this.currentWorkspaceId !== null && this.currentWorkspaceId !== '')
  }

  /** 聚合视图里的记录：保留原记录字段，补上来源会话（当前会话额外带来源工作区）。 */
  private withSource(record: HistoryRecord, sessionId: string, workspaceId?: string | null): HistoryRecord {
    return {
      ...record,
      sourceSessionId: sessionId,
      ...(workspaceId !== undefined && workspaceId !== null && workspaceId !== '' ? { sourceWorkspaceId: workspaceId } : {}),
    }
  }

  /**
   * 汇聚上下键共享视图。会话日志是唯一真源，切作用域从不搬运或删除历史：
   * - 工作区：合并宿主工作区快照里该工作区所有成员会话的日志；
   * - 全局：合并全部会话日志，并兼容读入旧版单一全局键归档（现代记录按来源去重）。
   */
  private buildHistoryView(): HistoryRecord[] {
    if (!this.isShared()) return this.sessionHistory
    const candidates: HistoryRecord[] = []
    const seen = new Set<string>()
    const pushRecords = (sessionId: string, records: readonly HistoryRecord[], own: boolean): void => {
      seen.add(sessionId)
      for (const record of records) {
        candidates.push(this.withSource(record, sessionId, own ? this.currentWorkspaceId : undefined))
      }
    }
    if (this.currentSessionId !== null) {
      pushRecords(this.currentSessionId, this.sessionHistory, true)
    }
    if (this.config.historyScope === 'global') {
      if (typeof this.storage.listSessions === 'function') {
        for (const entry of this.storage.listSessions()) {
          if (seen.has(entry.sessionId)) continue
          pushRecords(entry.sessionId, entry.records, false)
        }
      }
      for (const [sessionId, records] of this.sessionHistories) {
        if (seen.has(sessionId)) continue
        pushRecords(sessionId, records, false)
      }
      for (const record of this.storage.load()) candidates.push(record)
    } else {
      const members = new Set<string>(this.workspaceSessionIds)
      if (this.currentSessionId !== null) members.add(this.currentSessionId)
      for (const sessionId of members) {
        if (seen.has(sessionId)) continue
        const disk = this.storage.load(sessionId)
        const fallback = this.sessionHistories.get(sessionId)
        pushRecords(sessionId, disk.length > 0 || fallback === undefined ? disk : fallback, false)
      }
    }
    return mergeSharedRecords(candidates, [], this.config.maxHistoryItems)
  }

  /**
   * 旧版全局归档兼容迁移：仅在显式进入全局视图时执行。
   *
   * 旧全局键里的记录若带 sourceSessionId，就补回对应会话日志，让用户随后切回
   * 工作区/仅会话时仍能看到自己的历史；全局键本身保持原样（不写不删）。
   * 来源未知的旧记录只留在全局视图里，不猜归属，也不进入任何会话私环。
   */
  private importLegacyGlobalIntoSessions(): void {
    const legacy = this.storage.load()
    if (legacy.length === 0) return
    const bySession = new Map<string, HistoryRecord[]>()
    for (const record of legacy) {
      const sessionId = record.sourceSessionId
      if (sessionId === undefined || sessionId === '') continue
      const list = bySession.get(sessionId) ?? []
      list.push({
        text: record.text,
        time: record.time,
        ...(record.seq !== undefined ? { seq: record.seq } : {}),
      })
      bySession.set(sessionId, list)
    }
    const cap = this.config.maxHistoryItems
    for (const [sessionId, incoming] of bySession) {
      const isCurrent = sessionId === this.currentSessionId
      const existing = isCurrent ? this.sessionHistory : this.storage.load(sessionId)
      const merged = sortAndClampRecords([...existing, ...incoming], false, cap)
      if (isCurrent) this.sessionHistory = merged
      this.rememberSession(sessionId, [...merged])
      this.storage.save(merged, sessionId)
    }
  }

  /**
   * 从存储载入当前会话日志与上下键视图。
   * 会话切换/总开关重开都走这里；共享视图完全由会话日志实时派生。
   */
  private hydrate(): void {
    const cap = this.config.maxHistoryItems
    if (this.config.historyScope === 'global') this.importLegacyGlobalIntoSessions()
    if (this.currentSessionId === null) {
      this.sessionHistory = []
      this.history = this.config.historyScope === 'global' ? this.buildHistoryView() : []
      return
    }
    const loaded = sortAndClampRecords(this.storage.load(this.currentSessionId), false, cap)
    this.sessionHistory = loaded
    this.rememberSession(this.currentSessionId, [...loaded])
    this.history = this.isShared() ? this.buildHistoryView() : this.sessionHistory
  }

  /** 获取当前运行模式 */
  public getMode(): EngineMode {
    if (this.picker !== null) return 'searching'
    if (this.browse.step !== 0) return 'browsing'
    return 'idle'
  }

  /** 只读暴露上下键视图（随 historyScope 指向会话私环/工作区聚合/全局聚合）。 */
  public getHistory(): readonly HistoryRecord[] {
    return this.history
  }

  /** 只读暴露当前会话私环（双击 Esc / Ctrl+R 搜索的数据源，不受共享作用域影响）。 */
  public getSessionHistory(): readonly HistoryRecord[] {
    return this.sessionHistory
  }

  private normalizeSession(): void {
    this.sessionHistory = sortAndClampRecords(this.sessionHistory, false, this.config.maxHistoryItems)
    if (this.currentSessionId !== null) this.rememberSession(this.currentSessionId, [...this.sessionHistory])
    if (!this.isShared()) this.history = this.sessionHistory
  }

  /**
   * 只把当前会话私环写到会话键，并同步内存缓存。
   * 工作区/全局视图是派生结果，不另写一份会漂移的副本；旧全局归档保持只读兼容。
   */
  private persistCurrent(): boolean {
    if (this.currentSessionId === null) return !this.detached
    const sessionSnapshot = [...this.sessionHistory]
    this.rememberSession(this.currentSessionId, [...sessionSnapshot])
    let ok = true
    if (this.storage.save(sessionSnapshot, this.currentSessionId) === false) {
      ok = false
      if (typeof console !== 'undefined') {
        console.warn('[dsh-prompt-history] 历史写入失败，已保留内存与旧存储中的历史以免丢失')
      }
    }
    return ok
  }

  /** 动态更新配置（处理运行时容量缩容、总开关与三态作用域变更） */
  public updateConfig(patch: Partial<PromptHistoryConfig>): void {
    const prevScope = this.config.historyScope
    const prevEnabled = this.config.historyEnabled
    const prevIgnore = this.config.ignoreLeadingSpace

    const merged = { ...this.config, ...patch }
    let nextScope = this.config.historyScope
    if (patch.historyScope !== undefined) {
      nextScope = normalizeScope({ historyScope: patch.historyScope })
    } else if (patch.globalHistory !== undefined) {
      nextScope = normalizeScope({ globalHistory: patch.globalHistory })
    }
    this.config = {
      ...merged,
      historyScope: nextScope,
      globalHistory: nextScope === 'global',
      ignoreLeadingSpace: merged.ignoreLeadingSpace ?? false,
    }
    const nextEnabled = this.config.historyEnabled
    const nextIgnore = this.config.ignoreLeadingSpace
    const nextCap = this.config.maxHistoryItems

    if (prevIgnore !== nextIgnore) {
      // 任一方向翻转都不复用旧 pending：关闭时清未消费指纹，重开时不复活；
      // 已确认的 suppressed 身份保留，重开后同一敏感事件重放仍不得入库。
      this.loadEchoGuard()
      this.echoGuard = { pending: [], suppressed: this.echoGuard.suppressed }
      this.writeEchoGuardNow()
    }

    const scopeChanged = prevScope !== nextScope
    const enabledChanged = prevEnabled !== nextEnabled
    if (scopeChanged || enabledChanged) {
      this.browse = { step: 0, saved: '', lastSet: null }
      this.picker = null
      this.lastEscape = 0
    }

    if (!nextEnabled) {
      this.sessionHistory = []
      this.history = []
      return
    }
    if (!prevEnabled && nextEnabled) {
      this.hydrate()
      return
    }
    if (nextScope === 'global' && prevScope !== 'global') this.importLegacyGlobalIntoSessions()

    if (this.currentSessionId !== null) {
      let sessionShrunk = false
      if (this.sessionHistory.length > nextCap) {
        this.normalizeSession()
        sessionShrunk = true
      }
      this.history = this.isShared() ? this.buildHistoryView() : this.sessionHistory
      if (sessionShrunk) {
        this.persistCurrent()
        if (!scopeChanged) this.browse.step = Math.min(this.browse.step, this.history.length)
      }
    } else {
      this.history = this.isShared() ? this.buildHistoryView() : []
    }
  }

  /** 切换会话与工作区上下文：重置瞬态状态机，按当前作用域派生上下键视图 */
  public switchSession(
    sessionId: string,
    workspaceId?: string | null,
    workspaceSessionIds?: readonly string[],
  ): void {
    const nextWorkspaceId = workspaceId !== undefined && workspaceId !== null && workspaceId !== '' ? workspaceId : null
    const nextMembers = nextWorkspaceId === null || workspaceSessionIds === undefined
      ? []
      : [...new Set(workspaceSessionIds.filter((id) => typeof id === 'string' && id !== ''))]
    const sameMembers = nextMembers.length === this.workspaceSessionIds.length
      && nextMembers.every((id, index) => id === this.workspaceSessionIds[index])
    if (!this.detached && this.currentSessionId === sessionId && this.currentWorkspaceId === nextWorkspaceId && sameMembers) {
      return
    }
    this.detached = false
    this.browse = { step: 0, saved: '', lastSet: null }
    this.picker = null
    this.lastEscape = 0

    if (!this.config.historyEnabled) {
      this.currentSessionId = sessionId
      this.currentWorkspaceId = nextWorkspaceId
      this.workspaceSessionIds = nextMembers
      this.sessionHistory = []
      this.history = []
      return
    }

    if (this.currentSessionId !== null) {
      this.rememberSession(this.currentSessionId, [...this.sessionHistory])
    }
    this.currentSessionId = sessionId
    this.currentWorkspaceId = nextWorkspaceId
    this.workspaceSessionIds = nextMembers

    const cached = this.sessionHistories.get(sessionId)
    const loaded = cached !== undefined
      ? [...cached]
      : sortAndClampRecords(this.storage.load(sessionId), false, this.config.maxHistoryItems)
    this.sessionHistory = sortAndClampRecords(loaded, false, this.config.maxHistoryItems)
    this.rememberSession(sessionId, [...this.sessionHistory])
    this.history = this.isShared() ? this.buildHistoryView() : this.sessionHistory
    if (this.sessionHistory.length > 0) this.persistCurrent()
  }

  /** 向一个环追加已规范化记录；返回被相邻折叠替换掉的旧共享记录（无则 undefined）。 */
  private appendToRing(
    ring: HistoryRecord[],
    record: HistoryRecord,
    shared: boolean,
  ): { next: HistoryRecord[]; replaced?: HistoryRecord | undefined } {
    const last = ring[ring.length - 1]
    if (last !== undefined && last.text === record.text && (!shared || sameSource(last, record))) {
      if (record.time > last.time || (record.seq !== undefined && last.seq === undefined)) {
        ring[ring.length - 1] = {
          ...last,
          time: record.time > last.time ? record.time : last.time,
          ...(record.seq !== undefined ? { seq: record.seq } : {}),
          ...(record.sourceSessionId !== undefined ? { sourceSessionId: record.sourceSessionId } : {}),
          ...(record.sourceWorkspaceId !== undefined ? { sourceWorkspaceId: record.sourceWorkspaceId } : {}),
        }
        return { next: ring, replaced: shared ? last : undefined }
      }
      return { next: ring }
    }
    ring.push(record)
    return { next: ring }
  }

  /** 主动录入用户提交的完整长文本（即发即入库、时间戳排序、本地双环持久化） */
  public recordPrompt(text: string, time?: number, seq?: number): void {
    if (!this.config.historyEnabled) return
    if (this.detached) return
    const trimmed = text.trim()
    if (trimmed === '') return
    if (this.config.ignoreLeadingSpace && text.startsWith(' ')) {
      // 只在提交时能看到原始前导空格（回声已被宿主 trim），趁现在留下
      // 文本指纹。时刻一律用本地墙钟：检查侧也用 wallClockNow 比较，
      // 而 recordPrompt 的 time 参数可能来自宿主时钟，两边不能混用。
      this.rememberIgnored(trimmed, this.clock.wallClockNow())
      return
    }

    const recordTime = typeof time === 'number' && time > 0 ? time : this.clock.wallClockNow()
    // 入库一律写规范化后的 trimmed：宿主回声是 trim 过的（nodes.ts 的
    // extractedText.trim()），写原始 draft（含尾随换行）会让同一条提示词
    // 变成「带换行」与「不带换行」两条并存，回声永远对不上。
    const base: HistoryRecord = {
      text: trimmed,
      time: recordTime,
      ...(seq !== undefined ? { seq } : {}),
    }
    const cap = this.config.maxHistoryItems

    // 会话日志是唯一真源：双击 Esc / Ctrl+R 搜索只看这一份，共享视图由它派生。
    this.sessionHistory = sortAndClampRecords(this.appendToRing(this.sessionHistory, base, false).next, false, cap)
    this.history = this.isShared() ? this.buildHistoryView() : this.sessionHistory
    this.persistCurrent()
  }

  /**
   * 把一批宿主消息融合进一个环。
   *
   * shared=false 是当前会话私环（seq 绝对唯一）；shared=true 是工作区/全局共享环
   * （seq 只在来源会话内唯一，跨来源只合并字段完全相同的旧记录）。
   * 回声护栏按当前会话与消息时间匹配，私有/共享两次调用中先消费者抑制、后调用者
   * 看到已登记身份同样跳过，不会让被忽略提示词从任一环漏入。
   */
  private supplementInto(
    records: readonly HistoryRecord[],
    messages: ReadonlyArray<{ seq: number; text: string | null; time: number; leadingSpace?: boolean }>,
    shared: boolean,
  ): { ring: HistoryRecord[]; mutated: boolean } {
    let ring = [...records]
    const ignoreSpace = this.config.ignoreLeadingSpace
    const msgSource = shared ? (this.currentSessionId ?? undefined) : undefined
    let mutated = false
    if (ignoreSpace) this.loadEchoGuard()

    for (const msg of messages) {
      if (msg.text === null || msg.text.trim() === '') continue
      if (ignoreSpace && (msg.leadingSpace === true || msg.text.startsWith(' '))) continue
      if (ignoreSpace && (this.isSuppressedSeq(msg.seq) || this.consumeIgnoredEcho(msg.text, msg.seq, msg.time))) continue

      // 0. 幂等短路：同 seq 同文本就是同一个事件，环里已有则直接跳过。
      if (msg.seq > 0 && ring.some((h) => h.seq === msg.seq && h.text === msg.text
        && (!shared || (msgSource !== undefined
          ? h.sourceSessionId === msgSource
          : h.sourceSessionId === undefined && (msg.time <= 0 || h.time === msg.time))))) continue

      // 1. 优先按权威序号 seq 匹配（单会话中 seq > 0 是绝对唯一真源）；
      //    共享环里 seq 只在同一来源会话内唯一，必须同来源才算同一事件。
      let existingIndex = msg.seq > 0
        ? ring.findIndex((h) => h.seq === msg.seq
            && (!shared || (msgSource !== undefined && h.sourceSessionId === msgSource)))
        : -1

      // 2. 若未按 seq 命中，尝试与相同文本的已有记录对齐（乐观条目或同时间事件）。
      if (existingIndex === -1) {
        let bestDelta = Number.POSITIVE_INFINITY
        let staleEcho = false
        for (let index = 0; index < ring.length; index += 1) {
          const h = ring[index]
          if (h === undefined || !sameEchoText(h.text, msg.text)) continue
          if (shared && (msgSource === undefined || h.sourceSessionId !== msgSource)) continue
          if (!shared && h.seq !== undefined && msg.seq > 0
            && h.seq !== msg.seq && msg.time > 0 && h.time > 0 && msg.time <= h.time) {
            staleEcho = true
            continue
          }
          let delta: number
          if (msg.time === 0 || h.time === 0) {
            delta = 0
          } else if (h.seq !== undefined && msg.seq > 0) {
            if (h.seq !== msg.seq && Math.abs(h.time - msg.time) > 5000) continue
            delta = h.seq === msg.seq ? 0 : Math.abs(h.time - msg.time)
          } else if (h.seq === undefined && msg.seq <= 0) {
            delta = Math.abs(h.time - msg.time)
            if (delta > 5000) continue
          } else {
            const echoTime = h.seq !== undefined ? h.time : msg.time
            const optimisticTime = h.seq !== undefined ? msg.time : h.time
            if (echoTime < optimisticTime) continue
            delta = Math.abs(h.time - msg.time)
            if (delta > 5000) continue
          }
          if (delta < bestDelta) {
            bestDelta = delta
            existingIndex = index
          }
        }
        if (staleEcho) continue
      }

      if (existingIndex === -1) {
        const msgTime = msg.time > 0 ? msg.time : this.clock.wallClockNow()
        ring.push({
          text: msg.text,
          time: msgTime,
          ...(msg.seq > 0 ? { seq: msg.seq } : {}),
          ...(shared && msgSource !== undefined ? { sourceSessionId: msgSource } : {}),
          ...(shared && this.currentWorkspaceId !== null && this.currentWorkspaceId !== ''
            ? { sourceWorkspaceId: this.currentWorkspaceId }
            : {}),
        })
        mutated = true
      } else {
        const existing = ring[existingIndex]
        if (existing !== undefined) {
          let itemUpdated = false
          let nextSeq = existing.seq
          let nextTime = existing.time
          if (msg.time > 0 && msg.time > existing.time) {
            nextTime = msg.time
            itemUpdated = true
          }
          if (msg.seq > 0 && msg.seq !== existing.seq
            && (existing.seq === undefined || msg.time > existing.time)) {
            nextSeq = msg.seq
            itemUpdated = true
          }
          if (itemUpdated) {
            ring[existingIndex] = {
              text: existing.text,
              time: nextTime,
              ...(nextSeq !== undefined ? { seq: nextSeq } : {}),
              ...(existing.sourceSessionId !== undefined ? { sourceSessionId: existing.sourceSessionId } : {}),
              ...(existing.sourceWorkspaceId !== undefined ? { sourceWorkspaceId: existing.sourceWorkspaceId } : {}),
            }
            mutated = true
          }
        }
      }
    }

    if (mutated) ring = sortAndClampRecords(ring, shared, this.config.maxHistoryItems)
    return { ring, mutated }
  }

  public supplementMessages(
    messages: ReadonlyArray<{ seq: number; text: string | null; time: number; leadingSpace?: boolean }>,
  ): boolean {
    if (!this.config.historyEnabled || messages.length === 0) return false
    if (this.detached) return false
    const sessionResult = this.supplementInto(this.sessionHistory, messages, false)
    this.sessionHistory = sessionResult.ring
    // 共享视图实时从会话日志重算：另一个会话刚写入磁盘的日志也能在下一次巡检后看到。
    this.history = this.isShared() ? this.buildHistoryView() : this.sessionHistory
    if (sessionResult.mutated) this.persistCurrent()
    return sessionResult.mutated
  }

  /**
   * 加载并合并持久护栏；无 localStorage 或坏 JSON 时安全降级到内存。
   *
   * pending 不按墙钟 TTL 丢弃：匹配本身已由「消息时间与提交时刻相差 ±10 秒」
   * 约束，而刷新后重读旧消息时携带的仍是原始消息时间，迟到的回放仍需命中。
   * 按 TTL 过期会让「提交后关页、10 秒后重开」把用户明确要求忽略的敏感文本
   * 重新入库。清理只发生在 cleanupSession（按会话）与开关翻转（清 pending、
   * 留 suppressed）。
   */
  private loadEchoGuard(): void {
    const merged = mergeEchoGuard(readEchoGuard(), this.echoGuard)
    this.echoGuard = { pending: merged.pending, suppressed: merged.suppressed }
  }

  /** 直接落盘当前护栏（不含原文）；异常在 writeEchoGuard 内吞掉并保留内存抑制。 */
  private writeEchoGuardNow(): void {
    writeEchoGuard(this.echoGuard)
  }

  /** 记下被隐私开关拦截的提示词指纹（非加密等值指纹，不抗字典攻击，附本地时刻），不设固定容量。 */
  private rememberIgnored(text: string, time: number): void {
    this.loadEchoGuard()
    const sessionId = this.currentSessionId ?? ''
    const digest = echoDigest(text)
    const exists = this.echoGuard.pending.some((entry) =>
      entry.sessionId === sessionId && entry.digest === digest && entry.submittedAt === time)
    if (!exists) this.echoGuard.pending.push({ sessionId, digest, submittedAt: time })
    this.writeEchoGuardNow()
  }

  /** seq 只在单个会话内唯一，跨会话必须带上前缀。 */
  private seqKey(seq: number): string {
    return `${this.currentSessionId ?? ''}:${seq}`
  }

  private isSuppressedSeq(seq: number): boolean {
    return seq > 0 && this.echoGuard.suppressed.includes(this.seqKey(seq))
  }

  /**
   * 判断一条回声是否命中「被忽略提示词」的摘要；命中即抑制。
   *
   * 必须同一来源会话且摘要一致；宿主消息时间与提交时刻临近（±10 秒），
   * msg.time <= 0 时才退回本地墙钟窗口。命中且有正 seq 时消费指纹、登记事件
   * 身份并同步落盘，后续巡检、刷新或重放同 seq 都不会再入库；无正 seq 时保留
   * 指纹，让同一回放的再次到达仍被抑制。指纹不按 TTL 过期，同文新 seq 由
   * 时间窗与 suppressed 身份区分。
   */
  private consumeIgnoredEcho(text: string, seq: number, msgTime: number): boolean {
    const sessionId = this.currentSessionId ?? ''
    const digest = echoDigest(text)
    const now = this.clock.wallClockNow()
    const index = this.echoGuard.pending.findIndex((entry) => {
      if (entry.sessionId !== sessionId || entry.digest !== digest) return false
      if (msgTime > 0) return Math.abs(msgTime - entry.submittedAt) <= IGNORED_ECHO_WINDOW_MS
      return now - entry.submittedAt <= IGNORED_ECHO_WINDOW_MS
    })
    if (index === -1) return false
    if (seq > 0) {
      // 有权威序号才能登记稳定身份并消费指纹。
      this.echoGuard.pending.splice(index, 1)
      const key = this.seqKey(seq)
      if (!this.echoGuard.suppressed.includes(key)) this.echoGuard.suppressed.push(key)
      this.writeEchoGuardNow()
    }
    // seq <= 0 时保留 pending：没有可登记的稳定身份，消费掉会让同一条回声的
    // 下一次回放（巡检）直接入库。留着它，后续回放仍落在 ±10 秒时间窗内被抑制。
    return true
  }

  /**
   * 移除会话：清理内存与持久化存储中的对应会话条目。
   *
   * 内部防御 API：当前产品路径不调用它。宿主快照的 removed 是「可翻回 false 的
   * 瞬时状态」，不是永久删除信号，InputHistory 明确不得据此清理（会永久丢历史）；
   * 等宿主提供真正的永久删除信号后再接线。重新 switchSession 绑定即恢复。
   */
  public cleanupSession(sessionId: string): void {
    this.sessionHistories.delete(sessionId)
    this.storage.remove?.(sessionId)
    // 隐私护栏按会话分区清理：该会话的待匹配指纹与已确认忽略身份一并删除。
    // ponytail: 每会话 suppressed 身份不设固定上限，仅按会话清理；海量忽略再压缩为位图/区间。
    this.loadEchoGuard()
    const pending = this.echoGuard.pending.filter((entry) => entry.sessionId !== sessionId)
    const suppressed = this.echoGuard.suppressed.filter((key) => key.slice(0, key.lastIndexOf(':')) !== sessionId)
    if (pending.length !== this.echoGuard.pending.length || suppressed.length !== this.echoGuard.suppressed.length) {
      this.echoGuard = { pending, suppressed }
      this.writeEchoGuardNow()
    }
    if (this.currentSessionId === sessionId) {
      this.detached = true
      this.history = []
      this.sessionHistory = []
      this.currentWorkspaceId = null
      this.workspaceSessionIds = []
      // 解绑当前会话：删除后宿主仍可能补发迟到回声，1.5 秒巡检也会再喂一次
      // 消息。persistCurrent 只写 currentSessionId 指向的键，解绑后这些迟到
      // 输入就不会把刚删掉的会话历史重新写回去。
      this.currentSessionId = null
      this.browse = { step: 0, saved: '', lastSet: null }
      this.picker = null
    } else if (this.isShared()) {
      this.history = this.buildHistoryView()
    }
  }

  /**
   * 记录会话历史，并保证内存表有界。
   *
   * sessionHistories 早先只增不减：长驻页面访问过的会话越多内存越大，且与
   * localStorage 的 50 会话上限不对齐。超出上限时按 Map 插入序淘汰最旧、
   * 非当前会话的键；被淘汰的数据仍在存储里，切回时按需重读。
   */
  private rememberSession(sessionId: string, records: HistoryRecord[]): void {
    this.sessionHistories.set(sessionId, records)
    while (this.sessionHistories.size > MAX_STORED_SESSIONS) {
      const oldest = this.sessionHistories.keys().next().value
      if (oldest === undefined) return
      if (oldest === this.currentSessionId) {
        // 当前会话不能淘汰：挪到插入序末尾，再淘汰下一个最旧。
        const current = this.sessionHistories.get(oldest)
        this.sessionHistories.delete(oldest)
        if (current !== undefined) this.sessionHistories.set(oldest, current)
        continue
      }
      this.sessionHistories.delete(oldest)
    }
  }

  /** 吸收宿主消息流（委托给增量补充中枢） */
  public ingestMessages(
    messages: ReadonlyArray<{ seq: number; text: string | null; time: number; leadingSpace?: boolean }>,
  ): void {
    this.supplementMessages(messages)
  }

  /**
   * 响应草稿变更：
   * 1. 浏览态下：感知用户手动编辑（脱离浏览状态机）；
   * 2. 搜索态下：计算输入法差量搜索词并刷新面板快照。
   */
  public onDraftChange(currentDraft: string): EngineAction {
    // 浏览态：如果当前草稿既不是空也不是上次插件写入的文本，说明用户手动修改了，脱离历史链
    if (this.browse.step !== 0 && currentDraft !== this.browse.lastSet) {
      this.browse = { step: 0, saved: '', lastSet: null }
    }

    // 搜索态：差量更新
    if (this.picker !== null) {
      if (this.picker.seen === currentDraft) return { type: 'none' }
      this.picker.seen = currentDraft
      const origin = this.picker.origin
      const query = currentDraft.startsWith(origin) ? currentDraft.slice(origin.length) : currentDraft
      this.picker.query = query
      this.picker.highlight = 0
      const snapshot = this.publishSearchSnapshot()
      return snapshot !== null ? { type: 'show-panel', snapshot } : { type: 'none' }
    }

    return { type: 'none' }
  }

  /**
   * 统一键盘调度中枢：判定事件是否消费，并产出明确的声明式动作。
   */
  public onKeyDown(ctx: KeyInputContext): { handled: boolean; action: EngineAction } {
    if (!this.config.historyEnabled) return { handled: false, action: { type: 'none' } }
    if (ctx.isComposing) return { handled: false, action: { type: 'none' } }

    const isCtrlR = (ctx.key === 'r' || ctx.key === 'R') && Boolean(ctx.ctrlKey) && !ctx.metaKey && !ctx.altKey
    const isUp = (ctx.key === 'ArrowUp' && !ctx.shiftKey && !ctx.ctrlKey && !ctx.metaKey && !ctx.altKey) ||
                 ((ctx.key === 'p' || ctx.key === 'P') && Boolean(ctx.ctrlKey) && !ctx.shiftKey && !ctx.metaKey && !ctx.altKey)
    const isDown = (ctx.key === 'ArrowDown' && !ctx.shiftKey && !ctx.ctrlKey && !ctx.metaKey && !ctx.altKey) ||
                   ((ctx.key === 'n' || ctx.key === 'N') && Boolean(ctx.ctrlKey) && !ctx.shiftKey && !ctx.metaKey && !ctx.altKey)

    // ----------------- 模式 A：搜索面板开启中 -----------------
    if (this.picker !== null) {
      if (ctx.key === 'Escape') {
        return { handled: true, action: this.cancelSearch() }
      }
      if (ctx.key === 'Enter' || ctx.key === 'Tab') {
        return { handled: true, action: this.acceptSearch() }
      }
      if (isCtrlR || isUp || isDown || ctx.key === 'Home' || ctx.key === 'End') {
        const snapshot = this.getSearchSnapshot()
        if (snapshot === null || snapshot.total === 0) return { handled: true, action: { type: 'none' } }
        let nextIndex = snapshot.highlight
        if (isUp) nextIndex = clampIndex(snapshot.highlight, -1, snapshot.total)
        else if (isCtrlR || isDown) nextIndex = clampIndex(snapshot.highlight, 1, snapshot.total)
        else if (ctx.key === 'Home') nextIndex = 0
        else if (ctx.key === 'End') nextIndex = snapshot.total - 1

        // 高亮只能在浮层真正渲染出来的行里移动，否则 Enter 采纳的会是
        // 屏幕上看不见的那一条。End 在命中超过上限时同样落在最后一行可见项。
        this.picker.highlight = Math.min(nextIndex, Math.min(snapshot.total, SEARCH_VIEW_LIMIT) - 1)
        const nextSnapshot = this.publishSearchSnapshot()
        return {
          handled: true,
          action: nextSnapshot !== null ? { type: 'show-panel', snapshot: nextSnapshot } : { type: 'none' },
        }
      }
      // 其余按键放行给输入框草稿处理（驱动 onDraftChange 差量搜索）
      return { handled: false, action: { type: 'none' } }
    }

    // ----------------- 模式 B：面板关闭状态 -----------------

    // Claude Code 规范：Ctrl+R 唤起交互式反向历史搜索
    if (isCtrlR) {
      if (this.sessionHistory.length === 0) return { handled: true, action: { type: 'none' } }
      return { handled: true, action: this.openSearch(ctx.currentDraft) }
    }

    // 非 Esc 键立即清零待定 Esc 态（Primed Reset）
    if (ctx.key !== 'Escape') {
      this.lastEscape = 0
    } else {
      // Esc 键分支
      if (!this.config.doubleEsc) {
        this.lastEscape = 0
        return { handled: false, action: { type: 'none' } }
      }

      const now = this.clock.monotonicNow()
      const doubled = isDoubleEscape(this.lastEscape, now)

      if (ctx.currentDraft !== '') {
        // 分支 1：非空草稿双击清空
        if (doubled) {
          this.lastEscape = 0
          if (ctx.currentDraft.trim() !== '') {
            this.appendManualDraft(ctx.currentDraft)
          }
          this.browse = { step: 0, saved: '', lastSet: null }
          return { handled: true, action: { type: 'set-draft', text: '', caret: 'start' } }
        }
        // 第一次 Esc：记时并不拦截，提示再按一次
        this.lastEscape = now
        return { handled: false, action: { type: 'flash-hint', hintKey: 'esc.again' } }
      } else if (this.sessionHistory.length > 0) {
        // 分支 2：空草稿双击唤起历史列表
        if (doubled) {
          this.lastEscape = 0
          return { handled: true, action: this.openSearch(ctx.currentDraft) }
        }
        this.lastEscape = now
        return { handled: false, action: { type: 'none' } }
      } else {
        this.lastEscape = 0
        return { handled: false, action: { type: 'none' } }
      }
    }

    // 方向键（Up/Down）与 Readline/Emacs 键（Ctrl+P/Ctrl+N）：Claude Code 规范浏览历史
    if (!isUp && !isDown) {
      return { handled: false, action: { type: 'none' } }
    }
    if (this.history.length === 0) {
      return { handled: false, action: { type: 'none' } }
    }

    // Up / Ctrl+P：首行接管，逐条往回
    if (isUp) {
      if (!ctx.isCaretOnFirstLine) return { handled: false, action: { type: 'none' } }
      const next = upStep(this.browse.step, this.history.length)
      if (this.browse.step === 0) {
        this.browse = { step: next, saved: ctx.currentDraft, lastSet: null }
      } else if (next === this.browse.step) {
        // 已经到最旧一条：到底不环绕，保持不变
        return { handled: true, action: { type: 'none' } }
      } else {
        this.browse = { ...this.browse, step: next }
      }
      const entry = this.history[atStep(next, this.history.length)]
      const text = entry !== undefined ? entry.text : ''
      this.browse.lastSet = text
      return { handled: true, action: { type: 'set-draft', text, caret: 'start' } }
    }

    // Down / Ctrl+N：未浏览时不拦截；末行接管，递减恢复草稿
    if (this.browse.step === 0) return { handled: false, action: { type: 'none' } }
    if (!ctx.isCaretOnLastLine) return { handled: false, action: { type: 'none' } }
    const next = downStep(this.browse.step)
    if (next === 0) {
      const saved = this.browse.saved
      this.browse = { step: 0, saved: '', lastSet: saved }
      return { handled: true, action: { type: 'set-draft', text: saved, caret: 'end' } }
    }
    const entryIndex = atStep(next, this.history.length)
    if (entryIndex === -1) {
      // 历史在浏览期间被缩容，剩余位置已不存在：直接复位并恢复浏览前草稿，
      // 绝不能把空串写回输入框。
      const saved = this.browse.saved
      this.browse = { step: 0, saved: '', lastSet: saved }
      return { handled: true, action: { type: 'set-draft', text: saved, caret: 'end' } }
    }
    this.browse = { ...this.browse, step: next }
    const text = this.history[entryIndex]?.text ?? ''
    this.browse.lastSet = text
    return { handled: true, action: { type: 'set-draft', text, caret: 'end' } }
  }

  /** 打开搜索面板 */
  public openSearch(origin: string): EngineAction {
    // 搜索往返必须清除双击 Esc 的待定态：否则取消搜索后一次普通 Esc
    // 会被判成第二次，直接清空草稿。
    this.lastEscape = 0
    this.picker = { query: '', highlight: 0, origin, seen: origin, published: [] }
    const snapshot = this.publishSearchSnapshot()
    return snapshot !== null ? { type: 'show-panel', snapshot } : { type: 'none' }
  }

  /**
   * 取当前搜索快照，并把本次要发布给浮层的命中身份记进 picker。
   *
   * 浮层最多渲染 SEARCH_VIEW_LIMIT 行，这里按同一上限切片，保证
   * published[i] 就是屏幕上第 i 行。所有 show-panel 的产出点都必须走
   * 这里，采纳时才能按「屏幕上显示过的身份」回查。
   */
  private publishSearchSnapshot(): SearchSnapshot | null {
    const snapshot = this.getSearchSnapshot()
    if (snapshot !== null && this.picker !== null) {
      this.picker.published = snapshot.hits
        .slice(0, SEARCH_VIEW_LIMIT)
        .map((index) => snapshot.entries[index])
        .filter((entry): entry is HistoryRecord => entry !== undefined)
    }
    return snapshot
  }

  /** 面板提交：按浮层最近一次发布的命中身份解析目标并回填草稿。 */
  public acceptSearch(index?: number): EngineAction {
    this.lastEscape = 0
    if (this.picker === null) return { type: 'none' }
    const picker = this.picker
    this.picker = null
    const hitIndex = index !== undefined ? index : picker.highlight
    const published = picker.published[hitIndex]
    // 身份已不存在（历史在面板打开期间被缩容/切换）：只关面板，绝不写草稿。
    if (published === undefined) return { type: 'hide-panel' }
    // 按身份回查当前历史：条目在环里会被重建/替换，对象引用不可靠。
    //
    // 先按权威 seq 回查：回声融合 supplementMessages 会把同一条目重建并回填
    // seq/time，三元组精确匹配会因此落空，Enter 静默无效、草稿仍是查询词。
    const sameSource = (entry: HistoryRecord): boolean =>
      published.sourceSessionId === undefined || entry.sourceSessionId === published.sourceSessionId
    let target = published.seq !== undefined && published.seq > 0
      ? this.sessionHistory.find((entry) => entry.seq === published.seq && sameSource(entry))
      : undefined
    // seq 被改写（或原条目本就没有 seq）时退化为按文本回查，同文本多条取最新一条；
    // 有来源标识时限定同来源，避免全局模式下采纳到别的会话的同文条目。
    if (target === undefined) {
      const candidates = this.sessionHistory.filter((entry) => entry.text === published.text && sameSource(entry))
      target = candidates[candidates.length - 1]
    }
    // 条目已被彻底删除：与 cancelSearch 一致恢复打开面板时的 origin 草稿，
    // 不让 Enter 变成「什么也没发生」。
    if (target === undefined) return { type: 'set-draft', text: picker.origin, caret: 'end' }
    this.browse = { step: 0, saved: '', lastSet: target.text }
    return { type: 'set-draft', text: target.text, caret: 'end' }
  }

  /** 面板取消：无损恢复打开面板时的 origin 草稿并关闭面板 */
  public cancelSearch(): EngineAction {
    this.lastEscape = 0
    if (this.picker === null) return { type: 'none' }
    const origin = this.picker.origin
    this.picker = null
    return { type: 'set-draft', text: origin, caret: 'end' }
  }

  /** 获取当前只读搜索快照 */
  public getSearchSnapshot(): SearchSnapshot | null {
    if (this.picker === null) return null
    const query = this.picker.query
    // matchesOf / fuzzyMatchesOf 从数组末尾向前扫描，返回的下标本身就是
    // history 下标且已是最新优先（见 history-model.ts 的约定与测试）。
    // 不要再先 reverse 再换算回来：双重反转会把列表变回最旧优先，
    // 默认高亮与 Enter 采纳就会落到最旧一条，与设计文档和 README 相反。
    const strings = this.sessionHistory.map((e) => e.text)
    const hits = this.config.fuzzyMatch ? fuzzyMatchesOf(strings, query) : matchesOf(strings, query)
    // 高亮夹在「实际可见行」内：浮层最多渲染 SEARCH_VIEW_LIMIT 行，
    // 未夹取的下标会指向没渲染的行，aria-selected 与 Enter 采纳随之分叉。
    const highlight = clampIndex(this.picker.highlight, 0, Math.min(hits.length, SEARCH_VIEW_LIMIT))
    return {
      query,
      highlight,
      hits,
      entries: this.sessionHistory,
      total: hits.length,
    }
  }

  /** 手动把双击清空的有效草稿存入历史 */
  private appendManualDraft(text: string): void {
    if (this.detached) return
    if (this.config.ignoreLeadingSpace && text.startsWith(' ')) return
    // 入库一律用 trim 后的文本，与 recordPrompt 保持同一规范化：
    // 双击 Esc 存下 'fix the bug\n' 后再提交 'fix the bug'，未规范化会留下
    // 两条几乎相同的记录，搜索与上翻都重复。
    const trimmed = text.trim()
    if (trimmed === '') return
    const cap = this.config.maxHistoryItems
    const base: HistoryRecord = { text: trimmed, time: this.clock.wallClockNow() }

    if (this.sessionHistory[this.sessionHistory.length - 1]?.text !== trimmed) {
      this.sessionHistory.push(base)
    }
    this.sessionHistory = sortAndClampRecords(this.sessionHistory, false, cap)
    this.history = this.isShared() ? this.buildHistoryView() : this.sessionHistory
    this.persistCurrent()
  }
}
