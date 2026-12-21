import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

function listFiles(dir: string, rel: string): string[] {
  if (!fs.existsSync(dir)) return []
  const out: string[] = []
  const walk = (current: string, relDir: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const childRel = `${relDir}/${entry.name}`
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) walk(full, childRel)
      else if (entry.isFile()) out.push(childRel)
    }
  }
  walk(dir, rel)
  return out
}

const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as {
  files: string[]
  main: string
  types: string
  exports: Record<string, unknown>
  dsh?: Record<string, unknown>
}
const repoFiles = listFiles(path.join(repoRoot, 'src'), 'src')
const localeFiles = fs.readdirSync(path.join(repoRoot, 'locale'))
  .filter((f) => f.endsWith('.json'))
  .map((f) => `locale/${f}`)
const libTypes = listFiles(path.join(repoRoot, 'lib', 'types'), 'lib/types').filter((f) => f.endsWith('.d.ts'))
const { verifyPackManifest } = await import(
  pathToFileURL(path.join(repoRoot, 'scripts', 'verify-pack-manifest.mjs')).href
) as {
  verifyPackManifest: (input: {
    packFiles: string[]
    pkg: { files?: string[]; main?: string; types?: string; exports?: unknown; dsh?: Record<string, unknown> }
    repoFiles?: string[]
    localeFiles?: string[]
  }) => { missing: string[]; forbidden: string[]; unexpected: string[]; unsupported: string[] }
}
const baselinePack = [
  'package.json', 'README.md', 'README.zh.md', 'CHANGELOG.md', 'CONTRIBUTING.md', 'LICENSE',
  'assets/icon.png', 'cordis.patch.yml', 'lib/index.js', 'lib/client.js',
  ...libTypes, ...repoFiles, ...localeFiles,
]

function withFiles(files: string[]): typeof pkg {
  return { ...pkg, files }
}

test('Pack manifest gate：当前仓库基线清单通过且拒绝 test、映射、CLAUDE.md 与缩小的 src 通配', () => {
  const base = verifyPackManifest({ packFiles: baselinePack, pkg, repoFiles, localeFiles })
  assert.deepEqual(base.missing, [])
  assert.deepEqual(base.forbidden, [])
  assert.deepEqual(base.unexpected, [])
  assert.deepEqual(base.unsupported, [])

  const testAdded = verifyPackManifest({
    packFiles: [...baselinePack, 'test/card-controller.test.ts'],
    pkg: withFiles([...pkg.files, 'test']),
    repoFiles,
    localeFiles,
  })
  assert.ok(testAdded.forbidden.includes('test/card-controller.test.ts'))

  const mapAdded = verifyPackManifest({
    packFiles: [...baselinePack, 'lib/client.js.map'],
    pkg: withFiles([...pkg.files, '*.map']),
    repoFiles,
    localeFiles,
  })
  assert.ok(mapAdded.forbidden.includes('lib/client.js.map'))

  const claudeAdded = verifyPackManifest({
    packFiles: [...baselinePack, 'CLAUDE.md'],
    pkg: withFiles([...pkg.files, 'CLAUDE.md']),
    repoFiles,
    localeFiles,
  })
  assert.ok(claudeAdded.forbidden.includes('CLAUDE.md'))

  const shrunk = verifyPackManifest({
    packFiles: [...baselinePack.filter((f) => !f.startsWith('src/')), 'src/index.ts'],
    pkg: withFiles(pkg.files.map((f) => (f === 'src' ? 'src/index.ts' : f))),
    repoFiles,
    localeFiles,
  })
  assert.ok(shrunk.missing.includes('src/client/history-engine.ts'),
    'src/* 通配必须按仓库真实源码展开，不得只查 src/index.ts')
})

test('Pack manifest gate：未知通配导出前缀直接报错，不静默跳过', () => {
  const pkgWithOther = { ...pkg, exports: { ...pkg.exports, './other/*': './other/*' } }
  const result = verifyPackManifest({ packFiles: baselinePack, pkg: pkgWithOther, repoFiles, localeFiles })
  assert.equal(result.unsupported.length > 0, true)
})
