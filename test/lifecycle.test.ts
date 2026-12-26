import test from 'node:test'
import assert from 'node:assert/strict'
import { T, setTranslator, clearTranslator } from '../src/client/i18n.ts'

/**
 * 模块级资源必须在卸载路径上可回收。
 *
 * 这两个清理函数此前完全不存在：translator 装上后没有卸下的路，
 * feedback 的 <style> 只 append 从不 remove。后果不是崩溃，而是
 * 插件热重载/卸载后旧引用与旧 DOM 节点持续滞留——测试全绿但资源在漏。
 */

test('S3-2 clearTranslator 让 T() 回落到 key 本身', () => {
  setTranslator(((key: string) => (key === 'settings.reset' ? '恢复默认' : key)) as never)
  assert.equal(T('settings.reset'), '恢复默认', '装入后必须命中词典')

  clearTranslator()
  assert.equal(T('settings.reset'), 'settings.reset', '清掉后必须回落到 key，说明引用已释放')
})

test('S3-2 重复 clearTranslator 幂等，不抛错', () => {
  clearTranslator()
  clearTranslator()
  assert.equal(T('esc.again'), 'esc.again')
})
