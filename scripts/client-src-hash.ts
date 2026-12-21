/**
 * 客户端产物的构建输入指纹。
 *
 * tsdown.config.ts 在打包时把它写进 lib/client.js 的 banner，
 * test/client-manifest.test.ts 重算并比对：产物必须由当前源码与构建配置生成。
 *
 * 为什么不能只比 mtime：cp -p、解压、粗粒度文件系统都能让旧产物看起来比源码新；
 * 而 tsdown.config.ts（模块 ID）与 package.json（包名契约）根本不在 src/client 里，
 * 改了它们 mtime 门禁完全看不见。哈希的是内容，改什么都会变。
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

/** 递归收集目录下全部文件，返回相对根目录的 posix 路径（调用方负责排序）。 */
function collectFiles(root: string, relDir: string): string[] {
  const out: string[] = []
  const walk = (rel: string): void => {
    for (const entry of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
      const childRel = `${rel}/${entry.name}`
      if (entry.isDirectory()) walk(childRel)
      else if (entry.isFile()) out.push(childRel)
    }
  }
  walk(relDir)
  return out
}

/** 按「相对路径 + 内容」与附加清单字段计算 sha256 十六进制指纹。 */
function hashInputs(root: string, files: readonly string[], pkgLabel: string, pkgFields: unknown): string {
  const hash = createHash('sha256')
  const feed = (label: string, content: string | Buffer): void => {
    hash.update(label)
    hash.update('\0')
    hash.update(content)
    hash.update('\0')
  }
  for (const rel of [...files].sort()) feed(rel, fs.readFileSync(path.join(root, rel)))
  feed(pkgLabel, JSON.stringify(pkgFields))
  return hash.digest('hex')
}

/**
 * 计算客户端构建输入指纹（sha256 十六进制）。
 *
 * 输入 = src/client 全部文件 + tsdown.config.ts + tsconfig.json +
 * package.json 的 {name, version, dsh} 三个字段。每项连同相对路径一起参与哈希，
 * 所以改名与移动同样会被识别。package.json 只取相关字段：脚本或开发依赖变化
 * 不该逼着重新构建。tsconfig.json 是 tsdown 实际读取的根配置；tsconfig.build.json
 * 只影响声明生成，不再参与客户端指纹。
 */
export function clientSrcHash(root: string): string {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf-8')) as Record<string, unknown>
  return hashInputs(root, [
    ...collectFiles(root, 'src/client'),
    'tsdown.config.ts',
    'tsconfig.json',
  ], 'package.json:{name,version,dsh}', { name: pkg.name, version: pkg.version, dsh: pkg.dsh })
}

/**
 * 计算 Host 构建输入指纹（sha256 十六进制）。
 *
 * 输入 = src 下除 src/client 外的全部 TS 源码 + tsconfig.json + tsdown.config.ts +
 * package.json 的 {name, version, main, types, peerDependencies, dsh}。
 * Host 产物同样必须有内容指纹：mtime 可被 cp -p/解压/改配置不重建绕过或失真。
 */
export function hostSrcHash(root: string): string {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf-8')) as Record<string, unknown>
  const hostSources = collectFiles(root, 'src').filter((rel) =>
    !rel.startsWith('src/client/') && (rel.endsWith('.ts') || rel.endsWith('.tsx')))
  return hashInputs(root, [
    ...hostSources,
    'tsconfig.json',
    'tsdown.config.ts',
  ], 'package.json:{name,version,main,types,peerDependencies,dsh}', {
    name: pkg.name,
    version: pkg.version,
    main: pkg.main,
    types: pkg.types,
    peerDependencies: pkg.peerDependencies,
    dsh: pkg.dsh,
  })
}
