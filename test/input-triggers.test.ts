import test from 'node:test'
import assert from 'node:assert/strict'
import {
  installInputTriggerPatch,
  type TriggerPatch,
  type TriggerService,
} from '../src/client/input-triggers.ts'

/** 行内斜杠：光标前最近一个 "/" 晚于最近一个空白。 */
const inlineSlash = (draft: string, caret: number): boolean => {
  const before = draft.slice(0, caret)
  return before.lastIndexOf('/') > before.lastIndexOf(' ')
}

test('input-triggers: 原型方法两轮 apply→dispose 后不留下自有属性', () => {
  const proto = {
    sessionOf(this: TriggerService, _scope: unknown): TriggerPatch | undefined {
      return undefined
    },
  }
  const service = Object.create(proto) as TriggerService

  for (let round = 1; round <= 2; round += 1) {
    const resolve = service.sessionOf!
    const dispose = installInputTriggerPatch(service, resolve, inlineSlash)
    assert.notEqual(service.sessionOf, resolve, `第 ${round} 轮必须安装补丁`)
    dispose()
    // 旧写法把包装函数写回自有属性：第一轮 dispose 后 hasOwn 即为 true，
    // 第二轮再包一层，热重载逐次累积并强引用已卸载的 Context。
    assert.equal(Object.hasOwn(service, 'sessionOf'), false,
      `第 ${round} 轮 dispose 后不得留下自有属性`)
    assert.equal(service.sessionOf, proto.sessionOf,
      `第 ${round} 轮 dispose 后必须回落到原型方法`)
  }
})

test('input-triggers: 已有自有属性时 dispose 原样还原描述符', () => {
  const ownMethod = (_scope: unknown): TriggerPatch | undefined => undefined
  const service: TriggerService = {}
  Object.defineProperty(service, 'sessionOf', {
    value: ownMethod,
    writable: true,
    enumerable: false,
    configurable: true,
  })
  const before = Object.getOwnPropertyDescriptor(service, 'sessionOf')

  const dispose = installInputTriggerPatch(service, ownMethod, inlineSlash)
  assert.notEqual(service.sessionOf, ownMethod, '补丁必须覆盖原有自有属性')
  dispose()

  assert.deepEqual(Object.getOwnPropertyDescriptor(service, 'sessionOf'), before,
    '还原必须恢复原描述符（值、可写性、可枚举性、可配置性），而不是写回一个包装函数')
})

test('input-triggers: 认领态行内斜杠降级为 plain，四元组其余字段原样转发，dispose 还原 track', () => {
  // 包装层的职责之一是原样转发 draft/caret/draftRev 与 guard 的其余字段：
  // 宿主 controller 把 draftRev 写进 hit.span.draftRev，采纳时用它做 CAS。
  // 只记 tier 时，转发丢失或传错在任何断言下都不可见。
  interface RecordedCall {
    draft: string
    caret: number
    guard: { tier: string; marker?: string } | null | undefined
    draftRev: number
  }
  const seen: RecordedCall[] = []
  const controller = {
    track(draft: string, caret: number, guard: RecordedCall['guard'], draftRev: number): void {
      seen.push({ draft, caret, guard, draftRev })
    },
  }
  const origTrack = controller.track
  const service: TriggerService = { sessionOf: () => controller }
  const dispose = installInputTriggerPatch(service, service.sessionOf!, inlineSlash)

  const claimed = { tier: 'claimed', marker: 'keep' }
  const untouched = { tier: 'claimed' }
  const patched = service.sessionOf!('scope')
  patched?.track('/plan /ds', 9, claimed, 1)
  patched?.track('/plan x', 7, untouched, 2)

  assert.deepEqual(seen[0], { draft: '/plan /ds', caret: 9, guard: { tier: 'plain', marker: 'keep' }, draftRev: 1 },
    '行内斜杠只改 tier，draft/caret/draftRev 与 guard 其余字段必须原样转发')
  assert.notEqual(seen[0]?.guard, claimed, '降级必须产生新 guard 对象')
  assert.equal(claimed.tier, 'claimed', '不得原地改写调用方的 guard 对象')
  assert.deepEqual(seen[1], { draft: '/plan x', caret: 7, guard: { tier: 'claimed' }, draftRev: 2 },
    '无行内斜杠时 guard 与 draftRev 必须原样转发')
  assert.equal(seen[1]?.guard, untouched, '无行内斜杠时不得替换 guard 对象')

  dispose()
  assert.equal(controller.track, origTrack, 'dispose 必须还原原始 track')
})

test('input-triggers: 原型 track 的控制器两轮 apply→dispose 后不留下自有属性', () => {
  class Controller {
    calls: Array<{ draft: string; caret: number; guard: unknown; draftRev: number }> = []
    track(draft: string, caret: number, guard: { tier: string; marker?: string } | null | undefined, draftRev: number): void {
      this.calls.push({ draft, caret, guard, draftRev })
    }
  }
  const controller = new Controller()
  const resolve = (): TriggerPatch => controller
  const service: TriggerService = { sessionOf: resolve }
  for (let round = 1; round <= 2; round += 1) {
    const dispose = installInputTriggerPatch(service, resolve, inlineSlash)
    const claimed = { tier: 'claimed', marker: 'keep' }
    service.sessionOf!('scope')!.track('/plan /ds', 9, claimed, 1)
    assert.deepEqual(controller.calls.at(-1), {
      draft: '/plan /ds', caret: 9, guard: { tier: 'plain', marker: 'keep' }, draftRev: 1,
    })
    dispose()
    assert.equal(Object.hasOwn(controller, 'track'), false, `第 ${round} 轮 dispose 后不得留下自有 track`)
    assert.equal(Object.getOwnPropertyDescriptor(controller, 'track'), undefined)
    assert.equal(controller.track, Controller.prototype.track)
  }
})

test('input-triggers: 已有自有 track 时 dispose 原样还原描述符', () => {
  const controller = {
    track(_draft: string, _caret: number, _guard: { tier: string } | null | undefined, _draftRev: number): void {},
  }
  Object.defineProperty(controller, 'track', {
    value: controller.track,
    writable: true,
    enumerable: false,
    configurable: true,
  })
  const before = Object.getOwnPropertyDescriptor(controller, 'track')
  const service: TriggerService = { sessionOf: () => controller }
  const dispose = installInputTriggerPatch(service, service.sessionOf!, inlineSlash)
  service.sessionOf!('scope')!.track('/plan /x', 8, { tier: 'claimed' }, 1)
  dispose()
  assert.deepEqual(Object.getOwnPropertyDescriptor(controller, 'track'), before)
})
