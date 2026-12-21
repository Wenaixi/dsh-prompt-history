/**
 * 客户端偏好模型与单一真源 Store（dsh-prompt-history）。
 *
 * 聚合了纯设置规范化/差异比对纯函数，以及连接宿主 ConfigForm 的单一快照 Store。
 * 纯函数保持无 DOM / 无依赖设计，供纯 Node 测试套件高速验证。
 */
import type { ConfigForm, ConfigFormSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client'

/** 复制方式：关闭、工具栏按钮、选中即自动复制。 */
export type CopyMode = 'off' | 'toolbar' | 'auto'

/** 上下键历史的三种作用域：仅当前会话 / 同一工作区（默认）/ 所有会话。 */
export type HistoryScope = 'session' | 'workspace' | 'global'

export const HISTORY_SCOPES: readonly HistoryScope[] = ['session', 'workspace', 'global']

/** 一条路径寻址的字段写入操作，形状与宿主 remote.settings 的线格式一致。 */
export type PrefOp =
  | { op: 'set'; path: string[]; value: boolean | number | CopyMode | HistoryScope }
  | { op: 'unset'; path: string[] }

/** 插件的用户偏好，字段名与宿主 Config schema 一一对应。 */
export interface PluginPrefs {
  /** 选中文本之后的复制行为；off 表示不做任何自动复制。 */
  copyMode: CopyMode
  /** 输入框上右键是否直接粘贴剪贴板内容。 */
  rightClickPaste: boolean
  /** 上下键历史是否启用；关闭后全部历史行为交还宿主。 */
  historyEnabled: boolean
  /** 双击 Esc 是否启用（非空清空 / 空草稿开列表）；关闭后 Esc 完全交还宿主。 */
  doubleEsc: boolean
  /** 历史环与列表的最大条数。 */
  maxHistoryItems: number
  /** 历史列表行首是否显示相对时间。 */
  relativeTime: boolean
  /** 历史列表过滤是否允许字符子序列模糊匹配。 */
  fuzzyMatch: boolean
  /** 上下键历史作用域：仅当前会话 / 同一工作区（默认）/ 所有会话。 */
  historyScope: HistoryScope
  /** 旧版布尔开关的兼容镜像：等于 historyScope === 'global'。 */
  globalHistory: boolean
  /** 以空格开头的提示词不记录入历史（对齐 Bash ignorespace）。 */
  ignoreLeadingSpace: boolean
}

export const DEFAULT_PREFS: PluginPrefs = {
  copyMode: 'toolbar',
  rightClickPaste: true,
  historyEnabled: true,
  doubleEsc: true,
  maxHistoryItems: 100,
  relativeTime: true,
  fuzzyMatch: true,
  historyScope: 'workspace',
  globalHistory: false,
  ignoreLeadingSpace: false,
}

/** 历史条数上限的合法区间（对应 schema 的 min/max）。 */
export const MAX_HISTORY_MIN = 10
export const MAX_HISTORY_MAX = 1000

/**
 * maxHistoryItems 的唯一合法性口径：宿主 schema 只接受 10..1000 的整数。
 *
 * 字符串数字（"500"）、小数（12.9）与越界值一律判 invalid：宿主写入会
 * 拒绝它们，插件若在别处「夹取」成合法值，诊断结论就会与真实可写性相反。
 * 非法值统一回退 fallback（默认值），不做静默夹取。
 *
 * normalizePrefs、extractValidConfig 与 analyzeConfigHealth 都必须从这里
 * 派生结论，否则同一字段会出现多套互相矛盾的判定。
 */
export function normalizeMaxHistoryItems(
  value: unknown,
  fallback: number = DEFAULT_PREFS.maxHistoryItems,
): { value: number; valid: boolean } {
  if (typeof value === 'number' && Number.isInteger(value)
    && value >= MAX_HISTORY_MIN && value <= MAX_HISTORY_MAX) {
    return { value, valid: true }
  }
  return { value: fallback, valid: false }
}

/**
 * 历史条数上限的完整档位：预设档位之外，当前值不在档位里（手工配置或旧版
 * 留下的 10-49、123 这类非整档值）时补上当前值。
 *
 * 设置卡的单选组按严格相等判定选中，缺了这一项就会「一个都不选中」，
 * 用户既看不出现值，也点不回它。
 *
 * @param current - 当前生效值。
 * @param presets - 界面上常驻的预设档位。
 * @returns 按数值升序排列的档位；不修改传入数组。
 */
export function historyLimitChoices(current: number, presets: readonly number[]): number[] {
  if (presets.includes(current)) return [...presets]
  return [...presets, current].sort((a, b) => a - b)
}

/** 字段写入顺序固定，便于宿主合并与回读时逐字段比对。 */
const FIELDS = [
  'copyMode', 'rightClickPaste', 'historyEnabled', 'doubleEsc',
  'maxHistoryItems', 'relativeTime', 'fuzzyMatch', 'historyScope',
  'globalHistory', 'ignoreLeadingSpace',
] as const

/** 旧版浏览器配置里已被 copyMode 取代的字段。 */
interface LegacyPrefs {
  copyOnSelect?: unknown
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function copyModeOf(value: unknown, legacy?: unknown): CopyMode {
  if (value === 'off' || value === 'auto' || value === 'toolbar') return value
  // 旧字段 copyOnSelect=true 表示选中即复制，false 表示只用工具栏。
  return typeof legacy === 'boolean' ? (legacy ? 'auto' : 'toolbar') : DEFAULT_PREFS.copyMode
}

/**
 * 解析上下键历史作用域。
 *
 * 新字段是唯一真源；旧版 `globalHistory: true` 在未显式选择 session 时迁移为
 * global（即使用户配置里已有默认的 workspace）。显式非 workspace 的
 * historyScope 优先，避免旧镜像字段残留把用户新选择覆盖掉。
 */
function historyScopeOf(raw: Record<string, unknown>, fallback: HistoryScope): HistoryScope {
  const explicit = raw.historyScope === 'session' || raw.historyScope === 'workspace' || raw.historyScope === 'global'
    ? raw.historyScope
    : undefined
  if (explicit !== undefined && explicit !== 'workspace') return explicit
  if (raw.globalHistory === true) return 'global'
  return explicit ?? fallback
}

function boolOf(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

/**
 * 历史条数上限：合法值采用，非法值回退 fallback。
 *
 * 口径统一由 normalizeMaxHistoryItems 提供：不再解析字符串数字、不再夹取。
 * 宿主只接受 10..1000 的整数，插件替它「纠偏」只会让界面显示一个
 * 宿主实际拒绝的值。
 */
function intOf(value: unknown, fallback: number): number {
  return normalizeMaxHistoryItems(value, fallback).value
}

/**
 * 逐字段规范化：合法值采用，坏字段单独回退默认，不因单个坏字段放弃整份数据。
 */
export function normalizePrefs(raw: unknown): PluginPrefs {
  if (!isRecord(raw)) return { ...DEFAULT_PREFS }
  const historyScope = historyScopeOf(raw, DEFAULT_PREFS.historyScope)
  return {
    copyMode: copyModeOf(raw.copyMode),
    rightClickPaste: boolOf(raw.rightClickPaste, DEFAULT_PREFS.rightClickPaste),
    historyEnabled: boolOf(raw.historyEnabled, DEFAULT_PREFS.historyEnabled),
    doubleEsc: boolOf(raw.doubleEsc, DEFAULT_PREFS.doubleEsc),
    maxHistoryItems: intOf(raw.maxHistoryItems, DEFAULT_PREFS.maxHistoryItems),
    relativeTime: boolOf(raw.relativeTime, DEFAULT_PREFS.relativeTime),
    fuzzyMatch: boolOf(raw.fuzzyMatch, DEFAULT_PREFS.fuzzyMatch),
    historyScope,
    globalHistory: historyScope === 'global',
    ignoreLeadingSpace: boolOf(raw.ignoreLeadingSpace, DEFAULT_PREFS.ignoreLeadingSpace),
  }
}

/** 解析旧 localStorage 载荷（含 copyOnSelect 兼容映射）。 */
export function parseLegacyPrefs(raw: string | null | undefined): PluginPrefs {
  if (raw === null || raw === undefined) return { ...DEFAULT_PREFS }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!isRecord(parsed)) return { ...DEFAULT_PREFS }
    const legacy = parsed as LegacyPrefs
    const historyScope = historyScopeOf(parsed, DEFAULT_PREFS.historyScope)
    return {
      copyMode: copyModeOf(parsed.copyMode, legacy.copyOnSelect),
      rightClickPaste: boolOf(parsed.rightClickPaste, DEFAULT_PREFS.rightClickPaste),
      historyEnabled: boolOf(parsed.historyEnabled, DEFAULT_PREFS.historyEnabled),
      doubleEsc: boolOf(parsed.doubleEsc, DEFAULT_PREFS.doubleEsc),
      maxHistoryItems: intOf(parsed.maxHistoryItems, DEFAULT_PREFS.maxHistoryItems),
      relativeTime: boolOf(parsed.relativeTime, DEFAULT_PREFS.relativeTime),
      fuzzyMatch: boolOf(parsed.fuzzyMatch, DEFAULT_PREFS.fuzzyMatch),
      historyScope,
      globalHistory: historyScope === 'global',
      ignoreLeadingSpace: boolOf(parsed.ignoreLeadingSpace, DEFAULT_PREFS.ignoreLeadingSpace),
    }
  } catch {
    return { ...DEFAULT_PREFS }
  }
}

/** 把一份完整偏好拆成逐字段写入操作。 */
export function prefsOps(prefs: PluginPrefs): PrefOp[] {
  return FIELDS.map((field) => ({ op: 'set' as const, path: [field], value: prefs[field] }))
}

/**
 * 全量 9 字段 set：预设档位在旧配置迁移尚未终结时必须整体落地。
 *
 * 迁移同样是 9 字段全量 set，且排在用户操作之前；预设若只发差量，
 * 未被 diff 覆盖的字段最终等于迁移值而不是预设值（例如极简档本该保持
 * historyEnabled=true、globalHistory=false，却继承了旧载荷里的相反值）。
 */
export function fullSetOps(prefs: PluginPrefs): PrefOp[] {
  return prefsOps(prefs)
}

/** 两份偏好是否逐字段完全相同。 */
export function prefsEqual(a: PluginPrefs, b: PluginPrefs): boolean {
  return FIELDS.every((field) => a[field] === b[field])
}

/**
 * 草稿与当前值的差异写入操作：只写真正变化的字段，未变的字段不重申。
 */
export function draftDiffOps(
  draft: PluginPrefs,
  current: PluginPrefs,
  fields: readonly PrefField[] = FIELDS,
): PrefOp[] {
  return fields.filter((field) => draft[field] !== current[field])
    .map((field) => ({ op: 'set' as const, path: [field], value: draft[field] }))
}

/**
 * 为宿主 user 层里「真实存在」的标准字段生成 unset 操作。
 *
 * 宿主把「字段存在于 user 层」本身视为显式覆盖：值等于组合默认值仍然是覆盖
 * （config-form-types 明确写了这一点），所以「恢复默认」不能只写差异字段的
 * set——全默认值的显式覆盖会一条操作都不发，永远留在 user 层。按存在性发
 * unset 才能把覆盖真正撤掉。
 *
 * 只处理 9 个标准字段：非 schema 键会被宿主以 not volatile 拒绝，不能出现在
 * 这批操作里。
 *
 * @param user - 宿主快照的 user 层原始对象（已由宿主投影）。
 * @returns 按固定字段顺序排列的 unset 操作；user 层不是对象时为空。
 */
export function userOverrideUnsetOps(user: unknown): PrefOp[] {
  if (!isRecord(user)) return []
  return FIELDS.filter((field) => Object.hasOwn(user, field))
    .map((field) => ({ op: 'unset' as const, path: [field] }))
}

/** 一条偏好字段名。 */
export type PrefField = keyof PluginPrefs

/** 预设只改体验类字段，不碰上下键历史作用域（含旧版兼容镜像）。 */
export const PRESET_FIELDS: readonly PrefField[] = ['copyMode', 'rightClickPaste', 'historyEnabled', 'doubleEsc',
  'maxHistoryItems', 'relativeTime', 'fuzzyMatch', 'ignoreLeadingSpace']

/** 预设是否命中：只看体验字段，忽略用户独立选择的历史作用域。 */
export function presetMatches(current: PluginPrefs, preset: PluginPrefs): boolean {
  return PRESET_FIELDS.every((field) => current[field] === preset[field])
}

/** 应用预设的差量写入：绝不改动 historyScope 与 globalHistory。 */
export function presetDiffOps(preset: PluginPrefs, current: PluginPrefs): PrefOp[] {
  return draftDiffOps(preset, current, PRESET_FIELDS)
}


/**
 * 配置健康度诊断报告。
 */
export interface ConfigHealthReport {
  /** 健康档位：healthy（完美）、degraded（残缺但可用）、corrupted（严重损坏/含未知脏键）。 */
  status: 'healthy' | 'degraded' | 'corrupted'
  /** 缺失的标准字段列表（如升级后缺少 ignoreLeadingSpace）。 */
  missingKeys: PrefField[]
  /** 宿主层中残留的未知/废弃脏键（可能导致宿主拒绝写入，如旧版 tocVisible）。 */
  unknownKeys: string[]
  /** 类型不匹配或非法的字段列表。 */
  invalidKeys: string[]
  /** 9 个核心标准字段是否全部有效存在。 */
  isComplete: boolean
  /** 诊断说明摘要（zh）。 */
  summary: string
}

/**
 * 从损坏数据中提取出的配置结果。
 */
export interface ExtractedConfigResult {
  /** 抢救并清洗后的标准配置（缺失或损坏项已用默认值补齐）。 */
  prefs: PluginPrefs
  /** 成功抢救并保留的有效字段数量（0..9）。 */
  salvagedCount: number
  /** 修复详情记录。 */
  repairs: string[]
}

/**
 * 诊断一份配置对象的健康度。
 *
 * @param raw 待检测的配置对象（如宿主 snapshot.value 或任意输入）
 * @param userLayer 宿主 user 层原始对象（用于探测是否有陈旧脏键）
 */
export function analyzeConfigHealth(raw: unknown, userLayer?: unknown): ConfigHealthReport {
  const missingKeys: PrefField[] = []
  const invalidKeys: string[] = []
  const unknownKeys: string[] = []

  if (!isRecord(raw)) {
    return {
      status: 'corrupted',
      missingKeys: [...FIELDS],
      unknownKeys: [],
      invalidKeys: ['(not an object)'],
      isComplete: false,
      summary: '配置不是有效的键值对象',
    }
  }

  // 1. 检查 10 个标准字段的完整性与类型有效性
  for (const field of FIELDS) {
    if (!(field in raw) || raw[field] === undefined) {
      missingKeys.push(field)
    } else {
      const val = raw[field]
      if (field === 'historyScope') {
        if (val !== 'session' && val !== 'workspace' && val !== 'global') invalidKeys.push(field)
      } else if (field === 'copyMode') {
        if (val !== 'off' && val !== 'toolbar' && val !== 'auto') invalidKeys.push(field)
      } else if (field === 'maxHistoryItems') {
        // 与 normalizePrefs / extractValidConfig 共用唯一口径：
        // 10..1000 的整数才合法，字符串数字与小数同样判坏。
        if (!normalizeMaxHistoryItems(val).valid) invalidKeys.push(field)
      } else {
        if (typeof val !== 'boolean') invalidKeys.push(field)
      }
    }
  }

  // 2. 检查未知脏键（探测 raw 和 userLayer，宿主可能因脏键拒绝保存）
  const candidates = new Set<string>()
  for (const k of Object.keys(raw)) candidates.add(k)
  if (isRecord(userLayer)) {
    for (const k of Object.keys(userLayer)) candidates.add(k)
  }
  for (const k of candidates) {
    if (!FIELDS.includes(k as PrefField)) {
      unknownKeys.push(k)
    }
  }

  const isComplete = missingKeys.length === 0 && invalidKeys.length === 0
  let status: ConfigHealthReport['status'] = 'healthy'
  let summary = '配置完整且健康'

  if (unknownKeys.length > 0 || invalidKeys.length > 0) {
    status = 'corrupted'
    summary = `检测到 ${unknownKeys.length} 个废弃脏键或 ${invalidKeys.length} 个异常值，需清理自愈`
  } else if (missingKeys.length > 0) {
    status = 'degraded'
    summary = `缺少 ${missingKeys.length} 个标准配置项，需补全`
  }

  return { status, missingKeys, unknownKeys, invalidKeys, isComplete, summary }
}

/**
 * 容灾提取器：即使配置部分损坏、丢失或含有脏键，也能最大程度提取完好配置，
 * 损坏字段用默认值修复补齐，并彻底剔除未知脏键。
 */
export function extractValidConfig(raw: unknown, fallback: PluginPrefs = DEFAULT_PREFS): ExtractedConfigResult {
  const repairs: string[] = []
  let salvagedCount = 0

  if (!isRecord(raw)) {
    return {
      prefs: { ...fallback },
      salvagedCount: 0,
      repairs: ['输入非合法对象，全量采用安全默认值'],
    }
  }

  // copyMode 提取（兼容旧 copyOnSelect）
  let copyMode: CopyMode
  if (raw.copyMode === 'off' || raw.copyMode === 'toolbar' || raw.copyMode === 'auto') {
    copyMode = raw.copyMode
    salvagedCount++
  } else if (typeof raw.copyOnSelect === 'boolean') {
    copyMode = raw.copyOnSelect ? 'auto' : 'toolbar'
    repairs.push(`从旧字段 copyOnSelect=${raw.copyOnSelect} 迁移 copyMode=${copyMode}`)
    salvagedCount++
  } else {
    copyMode = fallback.copyMode
    repairs.push(`copyMode 无效或缺失，采用默认值 ${copyMode}`)
  }

  // 布尔字段提取
  const extractBool = (field: PrefField): boolean => {
    const val = raw[field]
    if (typeof val === 'boolean') {
      salvagedCount++
      return val
    }
    const def = fallback[field] as boolean
    repairs.push(`${field} 无效或缺失，采用默认值 ${def}`)
    return def
  }

  // maxHistoryItems 提取：与 normalizePrefs / analyzeConfigHealth 共用同一口径。
  // 非法值（字符串数字、小数、越界）回退默认值，不再静默夹取成宿主可能接受的值。
  const maxCheck = normalizeMaxHistoryItems(raw.maxHistoryItems, fallback.maxHistoryItems)
  const maxHistoryItems = maxCheck.value
  if (maxCheck.valid) {
    salvagedCount++
  } else if (raw.maxHistoryItems === undefined) {
    repairs.push(`maxHistoryItems 缺失，采用默认值 ${maxHistoryItems}`)
  } else {
    repairs.push(`maxHistoryItems 无效（宿主只接受 ${MAX_HISTORY_MIN}..${MAX_HISTORY_MAX} 的整数），采用默认值 ${maxHistoryItems}`)
  }

  const prefs: PluginPrefs = {
    copyMode,
    rightClickPaste: extractBool('rightClickPaste'),
    historyEnabled: extractBool('historyEnabled'),
    doubleEsc: extractBool('doubleEsc'),
    maxHistoryItems,
    relativeTime: extractBool('relativeTime'),
    fuzzyMatch: extractBool('fuzzyMatch'),
    historyScope: historyScopeOf(raw, fallback.historyScope),
    globalHistory: false,
    ignoreLeadingSpace: extractBool('ignoreLeadingSpace'),
  }
  prefs.globalHistory = prefs.historyScope === 'global'
  if (raw.historyScope === 'session' || raw.historyScope === 'workspace' || raw.historyScope === 'global') {
    salvagedCount++
  } else {
    repairs.push(`historyScope 无效或缺失，采用 ${prefs.historyScope}`)
  }

  return { prefs, salvagedCount, repairs }
}

/**
 * 生成自愈重构操作流：对 9 个标准字段生成全量 set
 * （写全所有字段，满足宿主深比较与 patch 约束）。
 *
 * 不生成任何 unset：宿主投影给客户端的 user 层已经过 projectForm 过滤，
 * 只含 schema 字段，未知脏键永远不会出现在这里；即便出现，宿主写入校验
 * 也会以 not volatile 拒绝非 schema 键。对 9 字段以外的键发 unset 必然整批失败，
 * 反而让这次自愈什么也写不进去。
 */
export function generateHealingOps(extractedPrefs: PluginPrefs): PrefOp[] {
  return FIELDS.map((field) => ({ op: 'set' as const, path: [field], value: extractedPrefs[field] }))
}

/**
 * 从任意配置文本（如 JSON 或导出的字符串）中安全提取配置并诊断。
 */
export function safeParseAndExtract(text: string): { success: boolean; result: ExtractedConfigResult; health: ConfigHealthReport } {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (err) {
    return {
      success: false,
      result: {
        prefs: { ...DEFAULT_PREFS },
        salvagedCount: 0,
        repairs: ['JSON 解析失败：' + (err instanceof Error ? err.message : String(err))],
      },
      health: {
        status: 'corrupted',
        missingKeys: [...FIELDS],
        unknownKeys: [],
        invalidKeys: ['(invalid json)'],
        isComplete: false,
        summary: '非合法的 JSON 格式',
      },
    }
  }

  const result = extractValidConfig(parsed)
  const health = analyzeConfigHealth(parsed)
  return { success: true, result, health }
}

export function planLegacyMigration(user: unknown, raw: string | null | undefined): PrefOp[] | undefined {
  if (user !== undefined && user !== null && Object.keys(user as object).length > 0) return undefined
  if (raw === null || raw === undefined) return undefined
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { return undefined }
  if (!isRecord(parsed)) return undefined
  return prefsOps(parseLegacyPrefs(raw))
}

// ----------------- 单一真源运行时 Store -----------------

let currentPrefs: PluginPrefs = { ...DEFAULT_PREFS }
const listeners = new Set<() => void>()

function publish(next: PluginPrefs): void {
  currentPrefs = next
  for (const fn of [...listeners]) {
    try { fn() } catch { /* 单个监听器异常不阻断全局 */ }
  }
}

/** 当前偏好快照；宿主表单未就绪时返回默认值。 */
export function getPrefs(): PluginPrefs { return currentPrefs }

/** 订阅偏好变化，返回取消订阅的函数。 */
export function subscribePrefs(fn: () => void): () => void {
  listeners.add(fn)
  return () => { listeners.delete(fn) }
}

/**
 * 订阅偏好变化，并在订阅完成后立即用当前值回调一次。
 *
 * 消费方通常在渲染期构造引擎、在被动 effect 里订阅：首次发布若恰好落在
 * 两者之间，普通 subscribePrefs 会永远错过它，整场会话沿用默认配置。
 * 先订阅、再补一次当前值，窗口被彻底闭合；后到的发布仍由订阅接住。
 */
export function subscribePrefsNow(fn: () => void): () => void {
  const unsubscribe = subscribePrefs(fn)
  fn()
  return unsubscribe
}

/**
 * 把偏好快照接到宿主表单上：读取初始值并订阅其后继快照。
 *
 * 只在快照真正携带配置（ready 且有 value）时发布。宿主快照会短暂回到
 * loading / unavailable（重连、命名空间重建），此时若发布 DEFAULT_PREFS，
 * 运行中的引擎会被改回默认配置，容量截断落盘、跨会话迁移之类的副作用都会
 * 真实发生。非 ready 快照一律忽略，保留上一次已知值；首次绑定前
 * currentPrefs 本来就是默认值，不需要再发布一次。
 */
export function bindHostForm(form: ConfigForm<Record<string, unknown>>): () => void {
  const derive = (snapshot: ConfigFormSnapshot<Record<string, unknown>>): PluginPrefs | undefined =>
    snapshot.status === 'ready' && snapshot.value !== undefined
      ? normalizePrefs(snapshot.value)
      : undefined
  const sync = (): void => {
    const next = derive(form.getSnapshot())
    if (next !== undefined) publish(next)
  }
  sync()
  return form.subscribe(sync)
}
