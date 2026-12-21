/**
 * inputTriggers.sessionOf 的可逆补丁（纯逻辑，便于无 JSX 的 Node 测试）。
 *
 * 宿主给每个会话一个触发控制器；本插件在认领态下把行内斜杠的守卫从
 * claimed 降级为 plain，让 "/plan /skill" 这类参数里的技能补全照常工作。
 */

/** 宿主每会话一个触发控制器；这里只用到补全管线的 track 入口。 */
export interface TriggerPatch {
  track: (draft: string, caret: number, guard: { tier: string } | null | undefined, draftRev: number) => void
}

/** 服务面：sessionOf 是唯一的注入点。 */
export interface TriggerService {
  sessionOf?: (scope: unknown) => TriggerPatch | undefined
}

export const ORIG_TRACK = Symbol.for('dsh.ph.origTrack')

/** 行内斜杠判定由调用方注入，本模块保持与 DOM 无关。 */
export type InlineSlashCheck = (draft: string, caret: number) => boolean

/**
 * 安装补丁并返回还原函数。
 *
 * 还原必须恢复「补丁前的属性形状」，而不是把读到的函数写回去：sessionOf 通常
 * 来自 cordis 的 traceable 代理，写入最终会落到真实服务实例上成为自有属性
 * （vendor/cordis 的 createTraceable + withProp）。把包装函数写回自有属性会让
 * 下一次补丁在它之上再包一层，热重载逐次累积，并强引用已卸载的 Context。
 * 因此先记录原始自有描述符：有则原样 defineProperty 还原，无则 delete 掉自有
 * 属性（透传到目标实例），让读取回落到原型上的原始方法。
 */
export function installInputTriggerPatch(
  service: TriggerService,
  resolve: NonNullable<TriggerService['sessionOf']>,
  hasInlineSlash: InlineSlashCheck,
): () => void {
  // proxy 没有 getOwnPropertyDescriptor trap，这里读到的就是目标实例的真实形状。
  const own = Object.getOwnPropertyDescriptor(service, 'sessionOf')
  let active = true
  const live = new Set<WeakRef<object>>()

  service.sessionOf = (scope: unknown): TriggerPatch | undefined => {
    const controller = resolve.call(service, scope)
    if (controller === undefined || typeof controller.track !== 'function') return controller
    const c = controller as unknown as Record<symbol, unknown> & { track: unknown }
    if (!c[ORIG_TRACK]) {
      // 记录 track 的补丁前函数值与自有描述符：真实宿主的方法在原型上，
      // 赋值会新建自有属性；还原时必须 delete 掉，原本自有则原样 defineProperty。
      const origTrack = controller.track
      const ownTrack = Object.getOwnPropertyDescriptor(controller, 'track')
      c[ORIG_TRACK] = { value: origTrack, own: ownTrack }
      live.add(new WeakRef(controller))
      controller.track = (draft, caret, guard, draftRev) => {
        // 行内斜杠（光标前最近一个空白之后有 "/"）才放宽；无斜杠的前导认领照旧。
        if (active && guard?.tier === 'claimed' && hasInlineSlash(draft, caret)) {
          return origTrack.call(controller, draft, caret, { ...guard, tier: 'plain' }, draftRev)
        }
        return origTrack.call(controller, draft, caret, guard, draftRev)
      }
    }
    return controller
  }

  return () => {
    active = false
    if (own !== undefined) {
      Object.defineProperty(service, 'sessionOf', own)
    } else {
      delete service.sessionOf
    }
    for (const r of live) {
      const c = r.deref() as (Record<symbol, unknown> & { track: unknown }) | undefined
      if (c && c[ORIG_TRACK]) {
        const saved = c[ORIG_TRACK] as { value: TriggerPatch['track']; own: PropertyDescriptor | undefined }
        if (saved.own !== undefined) {
          Object.defineProperty(c, 'track', saved.own)
        } else {
          delete c.track
        }
        delete c[ORIG_TRACK]
      }
    }
    live.clear()
  }
}
