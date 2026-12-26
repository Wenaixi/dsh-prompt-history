/**
 * 插件详情页的配置卡：自绘外壳 + 操作即写 + 配置自愈维护。
 *
 * 采用四大精细化功能分区（剪贴板联动、历史回溯、历史搜索、健康自愈维护）。
 * 保存语义为「写即生效」，且自带强力配置自愈重构引擎与容灾提取工具。
 */
import React, { useEffect, useRef, useState } from 'react'
import { Button, Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { PrefsCardSnapshot } from './card-controller.ts'
import { historyLimitChoices } from './prefs.ts'
import type { HistoryScope, PluginPrefs, PrefOp } from './prefs.ts'
import type { PromptHistoryKey } from './locales.ts'

export type SettingsCardProps = PropsRuntime<'plugins.bundle.config'>
  & PropsLocale<'dsh-prompt-history'>
  & {
    readonly usePrefsCard: <S>(select: (snapshot: PrefsCardSnapshot) => S, equal?: (a: S, b: S) => boolean) => S
    readonly edit: <F extends keyof PluginPrefs>(field: F, next: PluginPrefs[F]) => void
    readonly applyOps: (ops: PrefOp[]) => void
    readonly resetAll: () => void
    readonly healAndRegenerate: () => Promise<boolean>
  }

/** 历史条数上限的档位，按从小到大排列。 */
const MAX_HISTORY_OPTIONS: readonly { value: number; label: string }[] = [
  { value: 50, label: '50' },
  { value: 100, label: '100' },
  { value: 200, label: '200' },
  { value: 500, label: '500' },
  { value: 1000, label: '1000' },
]

/** 上下键历史的三种范围：仅当前会话、同一工作区（默认）、所有会话。 */
const HISTORY_SCOPE_OPTIONS: readonly { value: HistoryScope; label: PromptHistoryKey }[] = [
  { value: 'session', label: 'settings.scope.session' },
  { value: 'workspace', label: 'settings.scope.workspace' },
  { value: 'global', label: 'settings.scope.global' },
]

/** 一个开关行：标题 + 说明 + 开关。 */
function ToggleRow(props: {
  title: string
  hint: string
  checked: boolean
  disabled: boolean
  onChange: (next: boolean) => void
}): React.JSX.Element {
  return (
    <div className="dsh-ph-row">
      <div className="dsh-ph-rowText">
        <p className="dsh-ph-rowTitle">{props.title}</p>
        <p className="dsh-ph-rowHint">{props.hint}</p>
      </div>
      <Switch
        checked={props.checked}
        onChange={props.onChange}
        label={props.title}
        disabled={props.disabled}
        className="dsh-ph-rowControl"
      />
    </div>
  )
}

/** 一组设置：标题 + 若干行。行与行之间只用细分隔线。 */
function Group(props: { title: string; hint?: string; children: React.ReactNode }): React.JSX.Element {
  return (
    <section className="dsh-ph-group">
      <h3 className="dsh-ph-groupTitle">{props.title}</h3>
      {props.hint === undefined ? null : <p className="dsh-ph-groupHint">{props.hint}</p>}
      <div className="dsh-ph-groupBody">{props.children}</div>
    </section>
  )
}

/** 单选块：几块并列的面板，每块自带标题与说明。 */
function ChoiceRow(props: {
  title: string
  hint: string
  value: string
  disabled: boolean
  options: readonly { value: string; label: string; hint: string }[]
  onChange: (next: string) => void
}): React.JSX.Element {
  const buttonsRef = useRef<(HTMLButtonElement | null)[]>([])
  // roving tabindex：整个单选组只有一个 Tab 停靠点（选中项，没有选中项时为
  // 首项），组内移动靠方向键，符合 WAI-ARIA radio group 模式。
  const checkedIndex = props.options.findIndex((option) => option.value === props.value)
  const tabStop = checkedIndex >= 0 ? checkedIndex : 0

  const moveTo = (index: number): void => {
    const option = props.options[index]
    if (option === undefined) return
    buttonsRef.current[index]?.focus()
    props.onChange(option.value)
  }

  const onKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, index: number): void => {
    if (props.disabled) return
    const total = props.options.length
    if (total === 0) return
    let next: number
    switch (event.key) {
      case 'ArrowRight':
      case 'ArrowDown':
        next = (index + 1) % total
        break
      case 'ArrowLeft':
      case 'ArrowUp':
        next = (index - 1 + total) % total
        break
      case 'Home':
        next = 0
        break
      case 'End':
        next = total - 1
        break
      default:
        return
    }
    event.preventDefault()
    moveTo(next)
  }

  return (
    <div className="dsh-ph-row dsh-ph-rowColumn">
      <div className="dsh-ph-rowText">
        <p className="dsh-ph-rowTitle">{props.title}</p>
        <p className="dsh-ph-rowHint">{props.hint}</p>
      </div>
      <div className="dsh-ph-options" role="radiogroup" aria-label={props.title}>
        {props.options.map((option, index) => {
          const selected = props.value === option.value
          return (
            <button
              key={option.value}
              ref={(element) => { buttonsRef.current[index] = element }}
              type="button"
              role="radio"
              aria-checked={selected}
              tabIndex={index === tabStop ? 0 : -1}
              className={selected ? 'dsh-ph-option isSelected' : 'dsh-ph-option'}
              disabled={props.disabled}
              onClick={() => props.onChange(option.value)}
              onKeyDown={(event) => onKeyDown(event, index)}
            >
              <span className="dsh-ph-optionTitle">{option.label}</span>
              {option.hint ? <span className="dsh-ph-optionHint">{option.hint}</span> : null}
            </button>
          )
        })}
      </div>
    </div>
  )
}

export function SettingsCardSlot(props: SettingsCardProps): React.JSX.Element | null {
  const { t } = props

  // 所有 hooks 必须在任何早退之前：同一实例在 summary/page 之间切换时，
  // hooks 数量一旦变化，React 会抛 "Rendered fewer hooks than expected"
  // 并让整张卡被错误边界吞掉。
  const snapshot = props.usePrefsCard((state) => state)
  const [healNotice, setHealNotice] = useState<string | null>(null)
  // 自愈成功提示的自动消退定时器：连续成功时只保留最后一个，卸载时必须清掉。
  const healTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  // 卸载标记：healAndRegenerate 是 await，等待期间卸载的话，await 之后创建的
  // 定时器不在清理 effect 的视野里，会对已卸载组件 setState。
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (healTimer.current !== null) clearTimeout(healTimer.current)
    }
  }, [])

  if (props.view !== 'page') return null

  if (!snapshot.available) {
    return <p className="dsh-ph-notice" role="status">{t('settings.unavailable')}</p>
  }

  const locked = !snapshot.writable
  // 配置控件只在只读或自愈期间禁用；写入在飞(pending)交给 controller 的乐观草稿串联连续操作，
  // 原生 disabled 会把持焦按钮移出焦点，导致方向键/空格每调一次就失焦。
  const controlsDisabled = locked || snapshot.healing
  // 一次性提交/破坏性按钮（自愈、恢复默认）仍与写入在飞/自愈互斥。
  const actionDisabled = controlsDisabled || snapshot.pending
  const value = snapshot.values

  // schema 允许 10-1000 的任意值，界面只常驻 5 个档位：当前值不在档位里时
  // 补一项「自定义 N」，否则单选组按严格相等判定会一个都不选中。
  const maxHistoryChoices = historyLimitChoices(
    value.maxHistoryItems,
    MAX_HISTORY_OPTIONS.map((option) => option.value),
  )

  const handleHeal = async () => {
    // 先撤掉上一次提示与它的定时器：否则旧定时器会提前清掉这次的提示。
    if (healTimer.current !== null) {
      clearTimeout(healTimer.current)
      healTimer.current = null
    }
    setHealNotice(null)
    const success = await props.healAndRegenerate()
    // await 期间组件可能已卸载：此时既不能 setState，也不能再创建定时器
    // （清理 effect 早已执行完，之后创建的定时器没人清）。
    if (!mountedRef.current) return
    if (success) {
      setHealNotice(t('settings.health.healed'))
      healTimer.current = setTimeout(() => {
        healTimer.current = null
        setHealNotice(null)
      }, 4000)
    }
  }

  return (
    <div className="dsh-ph-settings">
      {locked ? <p className="dsh-ph-notice" role="status">{t('settings.readOnly')}</p> : null}

      {/* 保存失败容灾横幅 */}
      {snapshot.failed ? (
        <div className="dsh-ph-failed-banner" role="alert">
          <span>{t('settings.health.saveFailedNotice')}</span>
          <button
            type="button"
            className="dsh-ph-inline-link"
            onClick={handleHeal}
            disabled={actionDisabled}
          >
            {t('settings.health.saveFailedHeal')}
          </button>
        </div>
      ) : null}

      {/* 自愈成功临时反馈 */}
      {healNotice ? (
        <div className="dsh-ph-success-banner" role="status">
          <span>{healNotice}</span>
        </div>
      ) : null}

      {/* 分组一：找回之前说过的话 */}
      <Group title={t('settings.group.recall')} hint={t('settings.group.recall.hint')}>
        <ToggleRow
          title={t('settings.row.history')}
          hint={t('settings.row.history.hint')}
          checked={value.historyEnabled}
          disabled={controlsDisabled}
          onChange={(next) => props.edit('historyEnabled', next)}
        />
        <ChoiceRow
          title={t('settings.row.scope')}
          hint={t('settings.row.scope.hint')}
          value={value.historyScope}
          options={HISTORY_SCOPE_OPTIONS.map((option) => ({
            value: option.value,
            label: t(option.label),
            hint: '',
          }))}
          disabled={controlsDisabled}
          onChange={(next) => {
            const scope = next as HistoryScope
            props.applyOps([
              { op: 'set', path: ['historyScope'], value: scope },
              { op: 'set', path: ['globalHistory'], value: scope === 'global' },
            ])
          }}
        />
        <ChoiceRow
          title={t('settings.row.maxHistory')}
          hint={t('settings.row.maxHistory.hint')}
          value={String(value.maxHistoryItems)}
          options={maxHistoryChoices.map((limit) => {
            const known = MAX_HISTORY_OPTIONS.find((option) => option.value === limit)
            return {
              value: String(limit),
              label: known !== undefined ? known.label : `${t('settings.maxHistory.custom')} ${limit}`,
              hint: '',
            }
          })}
          disabled={controlsDisabled}
          onChange={(next) => props.edit('maxHistoryItems', Number(next))}
        />
      </Group>

      {/* 分组二：快速翻找 */}
      <Group title={t('settings.group.find')} hint={t('settings.group.find.hint')}>
        <ToggleRow
          title={t('settings.row.doubleEsc')}
          hint={t('settings.row.doubleEsc.hint')}
          checked={value.doubleEsc}
          disabled={controlsDisabled}
          onChange={(next) => props.edit('doubleEsc', next)}
        />
        <ToggleRow
          title={t('settings.row.fuzzy')}
          hint={t('settings.row.fuzzy.hint')}
          checked={value.fuzzyMatch}
          disabled={controlsDisabled}
          onChange={(next) => props.edit('fuzzyMatch', next)}
        />
        <ToggleRow
          title={t('settings.row.relativeTime')}
          hint={t('settings.row.relativeTime.hint')}
          checked={value.relativeTime}
          disabled={controlsDisabled}
          onChange={(next) => props.edit('relativeTime', next)}
        />
      </Group>

      {/* 分组三：剪贴板 */}
      <Group title={t('settings.group.clipboard')} hint={t('settings.group.clipboard.hint')}>
        <ToggleRow
          title={t('settings.row.paste')}
          hint={t('settings.row.paste.hint')}
          checked={value.rightClickPaste}
          disabled={controlsDisabled}
          onChange={(next) => props.edit('rightClickPaste', next)}
        />
      </Group>

      {/* 高级设置：少用项收进可展开区 */}
      <details className="dsh-ph-group dsh-ph-advanced">
        <summary className="dsh-ph-groupTitle dsh-ph-advancedSummary">
          {t('settings.advanced.title')}
        </summary>
        <p className="dsh-ph-groupHint">{t('settings.advanced.hint')}</p>
        <div className="dsh-ph-groupBody">
          <ToggleRow
            title={t('settings.row.ignoreSpace')}
            hint={t('settings.row.ignoreSpace.hint')}
            checked={value.ignoreLeadingSpace}
            disabled={controlsDisabled}
            onChange={(next) => props.edit('ignoreLeadingSpace', next)}
          />
        </div>
      </details>

      {/* 底部重置操作 */}
      <div className="dsh-ph-foot">
        <Button variant="outline" size="sm" onClick={props.resetAll} disabled={actionDisabled}>
          {t('settings.reset')}
        </Button>
      </div>
    </div>
  )
}
