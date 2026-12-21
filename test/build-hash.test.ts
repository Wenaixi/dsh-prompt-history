import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as srcHash from '../scripts/client-src-hash.ts'

function writeMinimalRepo(root: string): void {
  fs.mkdirSync(path.join(root, 'src', 'client'), { recursive: true })
  fs.writeFileSync(path.join(root, 'src', 'client', 'index.ts'), 'export const client = 1\n', 'utf8')
  fs.writeFileSync(path.join(root, 'src', 'index.ts'), 'export const host = 1\n', 'utf8')
  fs.writeFileSync(path.join(root, 'tsdown.config.ts'), "export default [{ name: 'host', target: 'es2024' }]\n", 'utf8')
  fs.writeFileSync(path.join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: { target: 'ES2022', jsx: 'react-jsx' } }), 'utf8')
  fs.writeFileSync(path.join(root, 'tsconfig.build.json'), JSON.stringify({ compilerOptions: { emitDeclarationOnly: true } }), 'utf8')
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
    name: 'ph-hash-fixture',
    version: '0.0.0',
    main: 'lib/index.js',
    types: 'lib/types/index.d.ts',
    peerDependencies: { react: '^19.3.1' },
    dsh: { client: { inject: ['react'] } },
  }), 'utf8')
}

test('构建指纹：改根 tsconfig.json 会改变 clientSrcHash 与 hostSrcHash，改仅声明用的 tsconfig.build.json 不再影响 clientSrcHash', () => {
  const hostSrcHash = (srcHash as { hostSrcHash?: (root: string) => string }).hostSrcHash
  assert.equal(typeof hostSrcHash, 'function', 'client-src-hash 必须导出 hostSrcHash')
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ph-hash-'))
  try {
    writeMinimalRepo(temp)
    const client0 = srcHash.clientSrcHash(temp)
    const host0 = hostSrcHash!(temp)
    fs.writeFileSync(path.join(temp, 'tsconfig.json'), JSON.stringify({ compilerOptions: { target: 'ES2020', jsx: 'react-jsx' } }), 'utf8')
    assert.notEqual(srcHash.clientSrcHash(temp), client0, '改根 tsconfig.json 必须改变 clientSrcHash')
    assert.notEqual(hostSrcHash!(temp), host0, '改根 tsconfig.json 必须改变 hostSrcHash')
    const client1 = srcHash.clientSrcHash(temp)
    fs.writeFileSync(path.join(temp, 'tsconfig.build.json'), JSON.stringify({ compilerOptions: { emitDeclarationOnly: false } }), 'utf8')
    assert.equal(srcHash.clientSrcHash(temp), client1, 'tsconfig.build.json 只影响声明生成，不得影响 clientSrcHash')
    const host1 = hostSrcHash!(temp)
    fs.writeFileSync(path.join(temp, 'tsdown.config.ts'), "export default [{ name: 'host', target: 'es2020' }]\n", 'utf8')
    assert.notEqual(hostSrcHash!(temp), host1, '改 tsdown.config.ts 必须改变 hostSrcHash')
  } finally {
    fs.rmSync(temp, { recursive: true, force: true })
  }
})
