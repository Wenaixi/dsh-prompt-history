/**
 * dsh-prompt-history 的 Host 半侧。
 *
 * 浏览器半侧通过 package.json 的 exports["./client"] 交付，由 Loader 挂在与
 * 本条目同名的行上；这里只负责声明宿主可见的配置 schema。
 *
 * Settings 命名空间就是 Loader 条目 id（dsh-settings 取 entry.options.id），
 * 而 cordis.patch.yml 里的行 id 为 dsh-prompt-history，所以不需要在此注册命名
 * 空间：宿主会把这个条目的 volatile 字段投影成一份表单。
 */

import type { Context } from '@deepseek-ai/cordis'
// 仅类型：把可选的 ctx.settings（SettingsForms）服务合并进 Context。
import type {} from '@deepseek-ai/dsh-settings'
import z from '@deepseek-ai/schemastery'

/** 插件的用户配置，字段名与浏览器半侧的 PluginPrefs 一一对应。 */
export interface Config {
  /** 选中文本之后的复制行为：off / toolbar / auto。 */
  copyMode: 'off' | 'toolbar' | 'auto'
  /** 输入框上右键是否直接粘贴。 */
  rightClickPaste: boolean
  /** 上下键历史是否启用。 */
  historyEnabled: boolean
  /** 双击 Esc 是否启用（非空清空 / 空草稿开历史列表）。 */
  doubleEsc: boolean
  /** 历史环与列表的最大条数。 */
  maxHistoryItems: number
  /** 历史列表行首是否显示相对时间。 */
  relativeTime: boolean
  /** 历史列表过滤是否允许字符子序列模糊匹配。 */
  fuzzyMatch: boolean
  /** 上下键历史作用域：session 仅当前会话 / workspace 同一工作区（默认）/ global 所有会话。 */
  historyScope: 'session' | 'workspace' | 'global'
  /** 旧版布尔开关的兼容镜像：等于 historyScope === 'global'；新配置请写 historyScope。 */
  globalHistory: boolean
  /** 以空格开头的提示词不记录入历史（对齐 Bash ignorespace）。 */
  ignoreLeadingSpace: boolean
}

/**
 * 配置 schema。
 *
 * 每个字段都必须标记 volatile：Settings 只把 volatile 字段投影成表单，
 * 普通字段无法从插件详情页写入。默认值必须与 cordis.patch.yml 里写的
 * config 逐字段一致，否则 config-editor 会判定配置被更高层覆盖而拒绝写入。
 */
export const Config = z.object({
  copyMode: z.union(['off', 'toolbar', 'auto']).default('toolbar').volatile(),
  rightClickPaste: z.boolean().default(true).volatile(),
  historyEnabled: z.boolean().default(true).volatile(),
  doubleEsc: z.boolean().default(true).volatile(),
  maxHistoryItems: z.natural().min(10).max(1000).default(100).volatile(),
  relativeTime: z.boolean().default(true).volatile(),
  fuzzyMatch: z.boolean().default(true).volatile(),
  historyScope: z.union(['session', 'workspace', 'global']).default('workspace').volatile(),
  globalHistory: z.boolean().default(false).volatile(),
  ignoreLeadingSpace: z.boolean().default(false).volatile(),
})

export function apply(ctx: Context, _config: Config): void {
  // 自带配置页面的插件必须显式声明不自动生成页面，否则宿主会再造一份，
  // 配置入口出现两份。settings 服务是可选的：缺失时插件其余能力照常运行。
  // effect 必须挂在注入作用域 sctx 上：settings 服务每次重载都会重跑本回调，
  // 挂在外层 ctx 上会让 configure 注册层层叠加、旧服务实例被保留到插件卸载。
  // 但 owner 必须是外层 ctx.fiber：宿主 describe() 用条目根 fiber 的
  // `entry.fiber.ctx.fiber` 查 presentations，注入子 fiber 永远命中不到条目。
  ctx.inject(['settings'], (sctx) => {
    sctx.effect(
      () => sctx.settings.configure({ auto: false }, ctx.fiber),
      'dsh-prompt-history: settings presentation',
    )
  })
}
