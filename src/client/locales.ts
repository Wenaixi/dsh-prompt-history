/**
 * dsh-prompt-history 的界面文案（zh/en）。当前语言跟随 DSH 应用语言，
 * `en` 由 `zh` 的键集合约束，保证两种语言不会漏项。
 *
 * 文案成对出现：标题是设置项的名字，说明回答「它做什么、什么时候用」。
 * 标题必须短，长句不再塞进开关的标签里。
 */

/** 本插件的 locale 命名空间。 */
export const NS = 'dsh-prompt-history'

/** zh 字典：键集合的权威来源。 */
const zh = {
  'settings.preset.label': '常用配置一键套用',
  'settings.preset.minimal': '极简',
  'settings.preset.minimal.hint': '只保留上下键翻历史，其余全部关闭。',
  'settings.preset.standard': '标准',
  'settings.preset.standard.hint': '翻历史、双击 Esc、相对时间与模糊匹配，日常够用。',
  'settings.preset.full': '增强',
  'settings.preset.full.hint': '在标准档之上再打开忽略前导空格；上下键历史范围保持不变（默认同一工作区）。',
  'settings.preset.custom': '自定义',
  'settings.preset.custom.hint': '当前开关组合不属于任何预设。',
  'settings.preset.customHint': '{label}：{hint}',
  'settings.group.recall': '找回之前说过的话',
  'settings.group.recall.hint': '控制输入框里的上下键历史与它的容量。',
  'settings.group.find': '快速翻找历史',
  'settings.group.find.hint': '控制历史列表的唤出方式与筛选效果。',
  'settings.group.clipboard': '复制与剪贴板',
  'settings.group.clipboard.hint': '控制选中文字后的行为与右键粘贴。',
  'settings.advanced.title': '高级设置',
  'settings.advanced.hint': '平时不用改，遇到特殊输入场景再看。',
  'settings.health.healed': '配置已成功自愈并重新写入宿主！',
  'settings.health.saveFailedNotice': '保存被拒通常来自值不合法，点自愈会用当前有效值重写 9 个字段。',
  'settings.health.saveFailedHeal': '立即自愈修复',
  'settings.row.history': '上下键历史',
  'settings.row.history.hint': '在输入框里按 ↑ 从最近一条提问逐条往回、↓ 往更新方向走；回到原位恢复开始浏览前那一行。光标在输入框为空时按 ↑ 也可直接调出历史。它是历史总开关：关闭后 ↑/↓、Ctrl+P/N、Ctrl+R、双击 Esc 全部交还宿主，并停止记录新提示词。',
  'settings.row.doubleEsc': '双击 Esc',
  'settings.row.doubleEsc.hint': '输入框有内容时连按两次 Esc（800 毫秒内）把草稿存入历史后清空；为空时（且已有历史记录时）打开历史列表。关闭后 Esc 完全交还宿主。',
  'settings.row.maxHistory': '历史条数上限',
  'settings.row.maxHistory.hint': '上下键历史与历史列表最多记住多少条；超出后最旧的被丢弃。',
  'settings.maxHistory.custom': '自定义',
  'settings.row.relativeTime': '显示相对时间',
  'settings.row.relativeTime.hint': '历史列表每行开头显示「5分钟前 / 3小时前」这类相对时间。',
  'settings.row.fuzzy': '模糊匹配',
  'settings.row.fuzzy.hint': '历史列表过滤时，除了按包含匹配，还允许字符子序列模糊匹配（例如搜「dpl」也能找到「deploy now」）。',
  'settings.row.copy': '选中文本后',
  'settings.row.copy.hint': '在输入框里选中文本之后，复制和引用怎么触发。',
  'copyMode.off': '什么都不做',
  'copyMode.off.hint': '选中文字不会有任何反应，也不显示复制按钮；右键粘贴和手动 Ctrl+C 照常可用。',
  'copyMode.toolbar': '弹出工具栏',
  'copyMode.toolbar.hint': '选中文本后浮出一排按钮，点复制或引用。',
  'copyMode.auto': '选中即复制',
  'copyMode.auto.hint': '选中文本稳定后立刻写入剪贴板，不再显示工具栏。',
  'settings.row.paste': '右键直接粘贴',
  'settings.row.paste.hint': '在输入框上右键即粘贴剪贴板内容，不弹出浏览器右键菜单。',
  'settings.row.scope': '上下键历史范围',
  'settings.row.scope.hint': '默认在同一工作区内的会话之间共享上下键回溯；可改为仅当前会话或所有会话。双击 Esc 与 Ctrl+R 搜索始终只显示当前会话。',
  'settings.scope.session': '仅当前会话',
  'settings.scope.workspace': '同一工作区',
  'settings.scope.global': '所有会话',
  'settings.row.ignoreSpace': '前导空格忽略历史',
  'settings.row.ignoreSpace.hint': '以空格开头的提问不记录到历史中（对齐 Bash ignorespace），适合临时或敏感指令。',
  'settings.reset': '恢复默认',
  'settings.readOnly': '本部署的设置为只读。',
  'settings.unavailable': '该插件当前未加载，暂时无法配置。',
  'toolbar.copy': '复制',
  'toolbar.quote': '引用',
  'pill.copied': '已复制',
  'pill.copyFailed': '复制失败，请手动 Ctrl+C',
  'pill.quoted': '已引用',
  'pill.pasteDenied': '无法读取剪贴板，请用 Ctrl+V 粘贴',
  'pill.insertDenied': '粘贴位置已变化，请重试',
  'pill.quoteDenied': '无法插入引用，请重试',
  'pill.nothingToPaste': '剪贴板为空，没有可粘贴的内容',
  'history.title': '搜索提问',
  'history.hint': '↑↓ 导航 · Enter 使用 · Esc 取消',
  'history.noMatch': '没有匹配的历史',
  'history.relative.now': '刚刚',
  'history.relative.m': '分钟前',
  'history.relative.h': '小时前',
  'history.relative.d': '天前',
  'history.moreLines': '更多行',
  'esc.again': '再按一次 Esc 清空输入',
} as const

/** en 字典：键集合必须与 zh 完全一致。 */
const en: Record<keyof typeof zh, string> = {
  'settings.preset.label': 'Apply a common setup',
  'settings.preset.minimal': 'Minimal',
  'settings.preset.minimal.hint': 'Only Up/Down history; everything else off.',
  'settings.preset.standard': 'Standard',
  'settings.preset.standard.hint': 'History, double-Esc, relative time and fuzzy match - enough for daily use.',
  'settings.preset.full': 'Extended',
  'settings.preset.full.hint': 'Standard plus ignoring leading-space prompts; the Up/Down history scope is left unchanged (same workspace by default).',
  'settings.preset.custom': 'Custom',
  'settings.preset.custom.hint': 'The current switch combination matches no preset.',
  'settings.preset.customHint': '{label}: {hint}',
  'settings.group.recall': 'Find what you typed before',
  'settings.group.recall.hint': 'Controls the Up/Down history in the composer and how much it keeps.',
  'settings.group.find': 'Search the history list',
  'settings.group.find.hint': 'Controls how the list opens and how filtering behaves.',
  'settings.group.clipboard': 'Copy & clipboard',
  'settings.group.clipboard.hint': 'Controls what happens on text selection and right-click paste.',
  'settings.advanced.title': 'Advanced',
  'settings.advanced.hint': 'Rarely needed; check these for unusual input setups.',
  'settings.health.healed': 'Configuration successfully healed and regenerated!',
  'settings.health.saveFailedNotice': 'The Host rejected the save, usually because a value is invalid. Auto-heal rewrites all 9 fields with the current valid values.',
  'settings.health.saveFailedHeal': 'Auto-heal now',
  'settings.row.history': 'Up/Down history',
  'settings.row.history.hint': 'Press Up with the caret on the first line to walk back through prompts one by one from the most recent, Down to walk forward; reaching the bottom restores the line you were typing before browsing. This is the master switch: turning it off hands Up/Down, Ctrl+P/N, Ctrl+R and double-Esc back to the Host and stops recording new prompts.',
  'settings.row.doubleEsc': 'Double Escape',
  'settings.row.doubleEsc.hint': 'With text in the box, pressing Esc twice within 800 ms saves the draft to history and clears the input; with an empty box it opens the history list (only when there is history). Off hands Escape back to the Host.',
  'settings.row.maxHistory': 'Max history entries',
  'settings.row.maxHistory.hint': 'How many prompts the Up/Down history and the history list remember at most; older entries are dropped.',
  'settings.maxHistory.custom': 'Custom',
  'settings.row.relativeTime': 'Relative time',
  'settings.row.relativeTime.hint': 'Show a "5m ago / 3h ago" relative timestamp at the start of each history-list row.',
  'settings.row.fuzzy': 'Fuzzy match',
  'settings.row.fuzzy.hint': 'Besides substring matches, the history-list filter also allows character-subsequence matches (e.g. "dpl" finds "deploy now").',
  'settings.row.copy': 'After selecting text',
  'settings.row.copy.hint': 'What happens when you select text inside the input box.',
  'copyMode.off': 'Nothing',
  'copyMode.off.hint': 'Selecting text does nothing and no buttons appear; right-click paste and manual Ctrl+C keep working.',
  'copyMode.toolbar': 'Show a toolbar',
  'copyMode.toolbar.hint': 'A small toolbar appears on the selection with copy and quote.',
  'copyMode.auto': 'Copy immediately',
  'copyMode.auto.hint': 'The selection goes to the clipboard as soon as it settles; no toolbar.',
  'settings.row.paste': 'Right-click paste',
  'settings.row.paste.hint': 'Right-clicking the input box pastes the clipboard directly, without the browser context menu.',
  'settings.row.scope': 'Up/Down history scope',
  'settings.row.scope.hint': 'By default, Up/Down recalls prompts shared across sessions in the same workspace. Choose current session only or all sessions instead. Double-Esc and Ctrl+R search always show only the current session.',
  'settings.scope.session': 'Current session only',
  'settings.scope.workspace': 'Same workspace',
  'settings.scope.global': 'All sessions',
  'settings.row.ignoreSpace': 'Ignore leading space',
  'settings.row.ignoreSpace.hint': 'Prompts starting with a space are not saved to history (like Bash ignorespace), ideal for temporary or sensitive commands.',
  'settings.reset': 'Restore defaults',
  'settings.readOnly': 'This deployment stores settings read-only.',
  'settings.unavailable': 'This plugin is not loaded, so it cannot be configured right now.',
  'toolbar.copy': 'Copy',
  'toolbar.quote': 'Quote',
  'pill.copied': 'Copied',
  'pill.copyFailed': 'Copy failed - press Ctrl+C',
  'pill.quoted': 'Quoted',
  'pill.pasteDenied': 'Clipboard unavailable - press Ctrl+V to paste',
  'pill.insertDenied': 'Paste position changed - try again',
  'pill.quoteDenied': 'Could not insert the quote - try again',
  'pill.nothingToPaste': 'Clipboard is empty - nothing to paste',
  'history.title': 'Search prompts',
  'history.hint': 'Up/Down to move · Enter to use · Esc to cancel',
  'history.noMatch': 'No matching prompt',
  'history.relative.now': 'just now',
  'history.relative.m': ' min ago',
  'history.relative.h': ' hr ago',
  'history.relative.d': ' d ago',
  'history.moreLines': 'more lines',
  'esc.again': 'Esc again to clear',
}

/** 本插件全部文案键的联合类型。 */
export type PromptHistoryKey = keyof typeof zh

/**
 * 用词典模板拼文案：把 `{name}` 占位符替换为给定值。
 *
 * 分隔符、标点这类会随语言变化的片段必须留在词典里（例如中文用全角冒号、
 * 英文用半角冒号加空格），调用方只提供内容，不硬编码标点。
 * 未提供值的占位符原样保留，便于发现漏传。
 */
export function fillTemplate(template: string, values: Record<string, string>): string {
  return template.replace(/\{([A-Za-z0-9_]+)\}/g, (whole, name: string) => values[name] ?? whole)
}

/** 把命名空间并入 slot 的 locale 表，提供带类型的 t 与 bind。 */
declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    'dsh-prompt-history': PromptHistoryKey
  }
}

export { zh, en }
