/**
 * 宿主工作区快照适配层。
 *
 * 只读取 @deepseek-ai/dsh-client-ui-workspace 通过 `workspaces.list` 暴露的
 * 公共快照：WorkspaceView 的 `workspaceId` 是宿主持久 UUID，`sessionIds` 是
 * 该工作区当前记账的会话。绝不把工作目录路径当工作区身份；快照缺失、服务
 * 未挂载或会话尚未记入任何工作区时解析为 null，由历史引擎保守退回会话私环。
 *
 * 不依赖工作区包的运行时/类型包：只认本文件声明的最小结构，旧宿主或未安装
 * ui-workspace 的 profile 里插件照常工作。
 */

/** 工作区快照里本插件会用到的字段子集。 */
export interface WorkspaceSnapshotLike {
  readonly items?: readonly WorkspaceRowLike[]
}

export interface WorkspaceRowLike {
  readonly workspaceId?: unknown
  readonly sessionIds?: unknown
}

export interface WorkspaceListLike {
  getSnapshot(): WorkspaceSnapshotLike | undefined
  subscribe(listener: () => void): () => void
}

/** 一个会话对应的宿主工作区身份与成员会话列表。 */
export interface WorkspaceMembership {
  readonly workspaceId: string
  readonly sessionIds: readonly string[]
}

let activeSource: WorkspaceListLike | undefined
let snapshot: WorkspaceSnapshotLike | undefined
const listeners = new Set<() => void>()

function notify(): void {
  for (const listener of [...listeners]) {
    try {
      listener()
    } catch {
      // 单个 React 订阅者异常不应阻断其他实例刷新。
    }
  }
}

/** 绑定工作区列表源；返回可逆清理函数（重复解绑幂等）。 */
export function bindWorkspaces(source: WorkspaceListLike | undefined): () => void {
  if (source === undefined || typeof source.getSnapshot !== 'function' || typeof source.subscribe !== 'function') {
    if (activeSource !== undefined) {
      activeSource = undefined
      snapshot = undefined
      notify()
    }
    return () => {}
  }
  activeSource = source
  snapshot = source.getSnapshot()
  const unsubscribe = source.subscribe(() => {
    if (activeSource !== source) return
    snapshot = source.getSnapshot()
    notify()
  })
  notify()
  return () => {
    unsubscribe()
    if (activeSource === source) {
      activeSource = undefined
      snapshot = undefined
      notify()
    }
  }
}

/** 供 React useSyncExternalStore 读取的快照。 */
export function getWorkspaceSnapshot(): WorkspaceSnapshotLike | undefined {
  return snapshot
}

/** 订阅工作区快照变化。 */
export function subscribeWorkspaces(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/**
 * 解析会话所属工作区 UUID。
 *
 * 只有宿主快照里明确的 `workspaceId` 字符串 + `sessionIds` 数组才采纳；
 * 同一会话若被异常列为多个工作区，取第一项，保证同一渲染确定。
 */
export function workspaceMembershipOf(
  value: WorkspaceSnapshotLike | undefined,
  sessionId: string,
): WorkspaceMembership | null {
  if (value === undefined || value === null || typeof value !== 'object' || !Array.isArray(value.items)) return null
  if (typeof sessionId !== 'string' || sessionId === '') return null
  for (const row of value.items) {
    if (row === null || typeof row !== 'object') continue
    if (typeof row.workspaceId !== 'string' || row.workspaceId === '') continue
    if (!Array.isArray(row.sessionIds) || !row.sessionIds.includes(sessionId)) continue
    return {
      workspaceId: row.workspaceId,
      sessionIds: row.sessionIds.filter((id: unknown): id is string => typeof id === 'string' && id !== ''),
    }
  }
  return null
}

/** 解析会话所属工作区 UUID；快照未就绪、服务缺失或尚未记账时返回 null。 */
export function workspaceIdOf(value: WorkspaceSnapshotLike | undefined, sessionId: string): string | null {
  return workspaceMembershipOf(value, sessionId)?.workspaceId ?? null
}
