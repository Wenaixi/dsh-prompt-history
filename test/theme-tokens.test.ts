/**
 * 主题令牌门禁（与 scripts/verify-theme-tokens.mjs 共用判定逻辑）。
 *
 * 为什么需要：--dsw-* 令牌改名或删除不会报错，只会让样式静默退化。
 * 真正的宿主对照需要 ui-theme 源码，由门禁脚本在开发机上执行；
 * 这里守住判定逻辑本身与「旧令牌不得回归」这两条可离线检验的底线。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const rootDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

const { collectDswTokens, definedDswTokens, missingDswTokens, collectClientDswTokens } = await import(
  pathToFileURL(path.join(rootDir, 'scripts', 'verify-theme-tokens.mjs')).href
) as {
  collectDswTokens: (text: string) => Set<string>
  definedDswTokens: (css: string) => Set<string>
  missingDswTokens: (used: Set<string>, available: Set<string>) => string[]
  collectClientDswTokens: (clientDir: string) => Set<string>
}

test('主题令牌门禁：只把 `name:` 当定义，var() 引用不算定义', () => {
  const css = ':root{--dsw-alias-foo: 1px; color: var(--dsw-alias-bar);}'
  assert.deepEqual([...definedDswTokens(css)], ['--dsw-alias-foo'])
  const used = collectDswTokens('var(--dsw-alias-foo) var(--dsw-alias-bar)')
  assert.deepEqual(missingDswTokens(used, definedDswTokens(css)), ['--dsw-alias-bar'])
})

test('主题令牌门禁：src/client 不再引用宿主主题里不存在的旧令牌', () => {
  const srcDir = path.join(rootDir, 'src', 'client')
  const used = collectClientDswTokens(srcDir)
  // 这三个在 0.3.0-rc.4 的 ui-theme 里已不存在；放回任一个本测试立即变红。
  for (const retired of [
    '--dsw-alias-state-error-subtle',
    '--dsw-alias-state-success-subtle',
    '--dsw-specific-menu-hover',
  ]) {
    assert.equal(used.has(retired), false, `${retired} 在宿主主题里不存在，必须换成语义等价的真实令牌`)
  }
  assert.ok(used.has('--dsw-alias-state-error-primary'), '错误横幅必须用真实存在的 primary 令牌')
  assert.ok(used.has('--dsw-alias-state-success-primary'), '成功横幅必须用真实存在的 primary 令牌')
  assert.ok(used.has('--dsw-alias-interactive-bg-hover'), '高亮行必须用真实存在的交互背景令牌')
})

test('主题令牌门禁：src/client 递归扫描的全部引用都在固定 rc.4 快照中定义', () => {
  const fixtureDir = path.join(rootDir, 'test', 'fixtures', 'ui-theme-rc4')
  const available = new Set<string>()
  for (const file of fs.readdirSync(fixtureDir)) {
    if (!file.endsWith('.css')) continue
    for (const token of definedDswTokens(fs.readFileSync(path.join(fixtureDir, file), 'utf-8'))) available.add(token)
  }
  assert.equal(available.size, 453, '固定快照必须包含 rc.4 的全部 453 个 --dsw-* 定义')
  const used = collectClientDswTokens(path.join(rootDir, 'src', 'client'))
  assert.deepEqual(missingDswTokens(used, available), [])
})

type Rgb = readonly [number, number, number]

/** WCAG 2.x 相对亮度。 */
function luminance([r, g, b]: Rgb): number {
  const channel = (value: number): number => {
    const c = value / 255
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)
}

/** WCAG 2.x 对比度（1:1 ~ 21:1）。 */
function contrast(a: Rgb, b: Rgb): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number]
  return (hi + 0.05) / (lo + 0.05)
}

/** 半透明前景叠在不透明背景上的等效颜色（alpha 合成）。 */
function composite(fg: Rgb, alpha: number, bg: Rgb): Rgb {
  return fg.map((c, i) => Math.round(alpha * c + (1 - alpha) * bg[i]!)) as unknown as Rgb
}

test('横幅配色：两套主题下正文对比度均 >= 4.5，旧的 secondary 配对必须不及格', () => {
  // 宿主 ui-theme 0.3.0-rc.4 的真实令牌值：
  // body 为浅色主题，body[data-ds-dark-theme] 为深色主题；两张表里的
  // state-*-primary / label-primary / bg-layer-1 如下（design-platform.css）。
  const themes = [
    {
      name: 'light',
      label: [15, 17, 21] as Rgb,
      surface: [255, 255, 255] as Rgb,
      success: [34, 197, 94] as Rgb,
      error: [236, 19, 19] as Rgb,
    },
    {
      name: 'dark',
      label: [249, 250, 251] as Rgb,
      surface: [35, 35, 36] as Rgb,
      success: [34, 197, 94] as Rgb,
      error: [242, 90, 90] as Rgb,
    },
  ]
  for (const theme of themes) {
    // 12% primary 混合在卡片表面上的等效底色。
    const successBg = composite(theme.success, 0.12, theme.surface)
    const errorBg = composite(theme.error, 0.12, theme.surface)
    const success = contrast(theme.label, successBg)
    const error = contrast(theme.label, errorBg)
    assert.ok(success >= 4.5, `${theme.name} 成功横幅对比度只有 ${success.toFixed(2)}:1`)
    assert.ok(error >= 4.5, `${theme.name} 错误横幅对比度只有 ${error.toFixed(2)}:1`)
  }
  // 可失败对照：旧成功横幅是 green-500 文字压在 green-400 背景上，约 1.17:1。
  // 这个断言保证上面的阈值检查不是永远为真。
  assert.ok(contrast([34, 197, 94], [78, 209, 126]) < 4.5, '旧配色必须被判为不及格')
})

test('横幅：背景用 primary 低比例混合，不再拿饱和 secondary 当底色', () => {
  const source = fs.readFileSync(path.join(rootDir, 'src', 'client', 'index.ts'), 'utf-8')
  assert.match(source,
    /background:color-mix\(in srgb, var\(--dsw-alias-state-success-primary\) 12%, transparent\)/,
    '成功横幅背景必须是 success-primary 的 12% 混合')
  assert.match(source,
    /background:color-mix\(in srgb, var\(--dsw-alias-state-error-primary\) 12%, transparent\)/,
    '错误横幅背景必须是 error-primary 的 12% 混合')
  assert.doesNotMatch(source, /background:var\(--dsw-alias-state-(?:success|error)-secondary\)/,
    '不得再把饱和 secondary 当横幅背景')
  const successLine = source.split('\n').find((line) => line.includes('.dsh-ph-success-banner'))
  assert.ok(successLine !== undefined, '必须能找到成功横幅样式')
  assert.match(successLine, /color:var\(--dsw-alias-label-primary\)/,
    '成功横幅文字必须用 label-primary（primary 文字压 secondary 背景只有约 1.17:1）')
})
