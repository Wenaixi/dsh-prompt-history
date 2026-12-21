import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

test('fix-dts-ext：检出路径含空格、中文与 # 时仍能改写 .d.ts 相对说明符', () => {  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ph-dts-'))
  try {
    const root = path.join(temp, '目录 含空格 #hash')
    fs.mkdirSync(path.join(root, 'scripts'), { recursive: true })
    fs.mkdirSync(path.join(root, 'lib', 'types', 'sub'), { recursive: true })
    fs.copyFileSync(
      path.join(repoRoot, 'scripts', 'fix-dts-ext.mjs'),
      path.join(root, 'scripts', 'fix-dts-ext.mjs'),
    )
    const a = path.join(root, 'lib', 'types', 'a.d.ts')
    const b = path.join(root, 'lib', 'types', 'sub', 'b.d.ts')
    fs.writeFileSync(a, "export * from './x.ts'\n", 'utf8')
    fs.writeFileSync(b, "export * from './z.ts'\n", 'utf8')
    const result = spawnSync(process.execPath, [path.join(root, 'scripts', 'fix-dts-ext.mjs')], { encoding: 'utf8' })
    assert.equal(result.status, 0, `stderr: ${result.stderr}`)
    assert.equal(result.stderr.trim(), '')
    const afterA = fs.readFileSync(a, 'utf8')
    const afterB = fs.readFileSync(b, 'utf8')
    assert.match(afterA, /\.\/x\.js/)
    assert.doesNotMatch(afterA, /\.\/x\.ts/)
    assert.match(afterB, /\.\/z\.js/)
    assert.doesNotMatch(afterB, /\.\/z\.ts/)
  } finally {
    fs.rmSync(temp, { recursive: true, force: true })
  }
})

test('fix-dts-ext：注释与 emitDeclarationOnly 的真实产物一致，不再声称 lib/types 会发布 .js', () => {
  const script = fs.readFileSync(path.join(repoRoot, 'scripts', 'fix-dts-ext.mjs'), 'utf8')
  const tsconfig = JSON.parse(fs.readFileSync(path.join(repoRoot, 'tsconfig.build.json'), 'utf8')) as {
    compilerOptions: { emitDeclarationOnly?: boolean; outDir?: string }
  }
  assert.equal(tsconfig.compilerOptions.emitDeclarationOnly, true,
    'tsconfig.build.json 必须是 emitDeclarationOnly（lib/types 下只有声明文件）')
  assert.equal(tsconfig.compilerOptions.outDir, 'lib/types')

  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as { files: string[] }
  assert.deepEqual(pkg.files.filter((file) => file.startsWith('lib/types')), ['lib/types/**/*.d.ts'],
    '发布白名单只能收 lib/types 下的 .d.ts')

  assert.match(script, /没有 \.ts 或 \.js 中间产物/,
    '注释必须写明 lib/types 没有 .ts 或 .js 中间产物')
  assert.doesNotMatch(script, /\.d\.ts 与 \.js/,
    '不得再声称发布包带 lib/types 下的 .js')
})
