// src/components/chat/ConfirmScenarioCard.tsx
// 确认场景化卡片（U2 确认政策分类学的前端呈现）。
//
// 后端在确认停点（router._build_confirm_meta）把三类语义随 tool_result 带来：
//   · confirm_reason      —— 为什么被拦（策略层裁决理由原文）
//   · scenario_tags       —— 命中的敏感场景（删除/支付/验证码…）
//   · confirmation_class  —— standard / always_confirm / pre_approval / handoff
//   · allow_always        —— 「以后都允许」对这次确认是否实际有效
//   · handoff             —— 移交人类：该动作是被拒不是待确认
//
// 三条硬规则在这里落地（对应后端 resolve_confirmation_tier 的裁决序）：
//   1. handoff → 接管提示卡，不渲染任何批准按钮，Enter 也不触发批准；
//   2. allow_always === false → 「以后都允许」置灰并说明原因——后端对必弹
//      场景本来就不接受持久预批准，UI 不能假装能给；
//   3. pre_approval / 无新字段 → 与既有审批条行为完全一致（零回归哨兵：
//      大量既有工具调用没有 confirm 元数据，缺一个字段都不能变样）。
//
// 渲染决策的纯函数（按钮状态/形态分流/chip 文案）在 @lib/confirmScenario，
// tier1 测试锁死那一层——本组件只消费结论。
import { useEffect, useState, useCallback, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { AlertTriangle, Hand, ShieldAlert, Sparkles, Loader2, ChevronDown, ChevronUp } from 'lucide-react'
import { useAgentStore } from '@/store/agentStore'
import { cn } from '@lib/utils'
import { API_BASE, apiFetch } from '@lib/api'
import {
  GUARD_FLAG_META,
  alwaysAllowState,
  enterApproves,
  scenarioChips,
} from '@lib/confirmScenario'
import type { ToolCall } from '@apptypes/index'

function ScenarioChips({ tags }: { tags: string[] | undefined }) {
  const { t } = useTranslation()
  const chips = scenarioChips(tags)
  if (chips.length === 0) return null
  return (
    <div className="mt-1.5 flex flex-wrap gap-1">
      {chips.map(({ tag, key, label }) => (
        <span
          key={tag}
          className="px-1.5 py-0.5 rounded bg-warning/10 border border-warning/25 text-[10px] font-medium text-ink-1"
        >
          {t(`approval.scenarioTags.${key}`, label)}
        </span>
      ))}
    </div>
  )
}

/**
 * 确认场景化卡片。needs_confirmation 渲染点经 ActivityFeed 的 FeedApprovalBar
 * 壳原样调用；denied 且 handoff 的卡片由渲染点直接传 toolCall，组件内部按
 * handoff 分流到接管卡。
 */
export function ConfirmScenarioCard({ toolCall }: { toolCall: ToolCall }) {
  if (toolCall.handoff === true) {
    return <HandoffTakeoverCard toolCall={toolCall} />
  }
  return <ConfirmApprovalBar toolCall={toolCall} />
}

/** 接管提示卡：handoff 类动作是被拒不是待确认——没有批准按钮这回事。 */
export function HandoffTakeoverCard({ toolCall }: { toolCall: ToolCall }) {
  const { t } = useTranslation()
  const critical = toolCall.riskLevel === 'critical'
  const reason = toolCall.confirmReason
  return (
    <div className={cn(
      'my-2.5 rounded-xl border p-3.5 select-none shadow-xs',
      critical ? 'border-destructive/30 bg-destructive/5' : 'border-warning/30 bg-warning/5',
    )}>
      <div className="flex items-center gap-2">
        <Hand className={cn('h-4 w-4 shrink-0', critical ? 'text-destructive' : 'text-warning')} />
        <span className="font-semibold text-sm text-foreground tracking-tight">
          {t('approval.handoffTitle', '此操作需要你亲自执行')}
        </span>
      </div>
      {reason && (
        <div className="mt-1.5 flex items-start gap-1.5 text-xs leading-relaxed">
          <ShieldAlert className="h-3.5 w-3.5 text-warning shrink-0 mt-0.5" />
          <span className="text-ink-1 min-w-0">{reason}</span>
        </div>
      )}
      <ScenarioChips tags={toolCall.scenarioTags} />
      <div className="mt-2 text-[11px] text-ink-3 leading-relaxed">
        {t('approval.handoffNote', '这类动作涉及你的账号与安全边界，Agent 无法代为执行或批准，请在对应页面或应用中亲手完成。')}
      </div>
    </div>
  )
}

/** 审批条：既有 FeedApprovalBar 的完整形态 + 场景语义的增量分支。 */
function ConfirmApprovalBar({ toolCall }: { toolCall: ToolCall }) {
  const { t } = useTranslation()
  const respond = useAgentStore((s) => s.respondPermission)
  const critical = toolCall.riskLevel === 'critical'
  const isHighRisk = toolCall.riskLevel === 'high' || critical

  const toolName = toolCall.toolName || ''
  const args = toolCall.args || {}

  // Extract command or file payload
  const isCommand = toolName === 'shell_executor' || toolName === 'command' || !!args.command || !!args.CommandLine
  const isFileOp = toolName.includes('file') || toolName.includes('edit') || toolName.includes('write') || !!args.path || !!args.TargetFile
  const isScript = toolName.includes('script') || toolName.includes('node') || toolName.includes('repl') || toolName.includes('js')

  // Qoder 风格清晰标题: 允许“XXX”？
  let actionName = toolName
  if (isScript) actionName = t('approval.actionJs', '运行 JavaScript')
  else if (isCommand) actionName = t('approval.actionCmd', '执行系统命令')
  else if (isFileOp) actionName = t('approval.actionFile', '修改文件')

  const headerTitle = t('approval.qoderTitle', '允许“{{action}}”？', { action: actionName })

  const rawCommand = String(args.command || args.CommandLine || args.cmd || '')
  const rawPath = String(args.path || args.TargetFile || args.file_path || '')

  const highlightSnippet = rawCommand
    ? (rawCommand.length > 40 ? rawCommand.slice(0, 40) + '…' : rawCommand)
    : (rawPath ? extractFilename(rawPath) : toolName)

  const payloadText = rawCommand || rawPath || (Object.keys(args).length > 0 ? JSON.stringify(args, null, 2) : '')
  const [showFullPayload, setShowFullPayload] = useState(false)
  const isLongPayload = payloadText.length > 180 || payloadText.split('\n').length > 4

  // 命令安全检查结果（COMMAND 策略层）
  const guard = toolCall.commandGuard
  const guardReasons = (guard?.reasons || []).filter(Boolean)
  const guardFlags = (guard?.flags || []).filter(f => GUARD_FLAG_META[f])

  // U2 场景语义
  const confirmReason = toolCall.confirmReason
  const alwaysState = alwaysAllowState(toolCall)

  // Qoder 风格 [🪄 解释] 状态
  const [explaining, setExplaining] = useState(false)
  const [explanation, setExplanation] = useState<string[] | null>(null)
  const [explainModel, setExplainModel] = useState<string>('')
  const autoFetchedRef = useRef(false)

  const fetchExplanation = useCallback(async () => {
    if (explaining) return
    setExplaining(true)
    try {
      const res = await apiFetch(`${API_BASE}/api/utility/explain`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          toolName,
          args,
          confirmReason,
          scenarioTags: toolCall.scenarioTags || [],
        }),
      })
      if (res.ok) {
        const data = await res.json()
        if (data.ok && Array.isArray(data.explanation) && data.explanation.length > 0) {
          setExplanation(data.explanation)
          if (data.model) setExplainModel(data.model)
        }
      }
    } catch {
      // fail-open
    } finally {
      setExplaining(false)
    }
  }, [toolName, args, confirmReason, toolCall.scenarioTags, explaining])


  // Keyboard shortcut listener (Esc -> Deny, Enter -> Approve; handoff 卡 Enter 不批准)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) {
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        respond(toolCall.id, 'deny')
      } else if (e.key === 'Enter' && !e.shiftKey && enterApproves(toolCall)) {
        e.preventDefault()
        respond(toolCall.id, 'approve')
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [toolCall.id, toolCall.handoff, respond])

  return (
    <div className={cn(
      "my-2.5 rounded-xl border p-4 select-none transition-all shadow-xs backdrop-blur-md",
      isHighRisk
        ? "border-destructive/30 bg-destructive/5 dark:bg-destructive/10"
        : "border-warning/30 bg-warning/5 dark:bg-warning/10"
    )}>
      {/* 1. Header: Alert Icon + Qoder 风格 Bold Title */}
      <div className="flex items-center gap-2">
        {isHighRisk ? (
          <AlertTriangle className="h-4 w-4 text-destructive shrink-0 animate-pulse" />
        ) : (
          <AlertTriangle className="h-4 w-4 text-warning shrink-0" />
        )}
        <span className="font-semibold text-sm text-foreground tracking-tight">
          {headerTitle}
        </span>
      </div>

      {/* 1.5 拦截原因行（U2） */}
      {confirmReason && (
        <div className="mt-1.5 flex items-start gap-1.5 text-xs leading-relaxed">
          <ShieldAlert className="h-3.5 w-3.5 text-warning shrink-0 mt-0.5" />
          <span className="text-ink-1 min-w-0">{confirmReason}</span>
        </div>
      )}

      {/* 1.6 场景标签 chips（U2） */}
      <ScenarioChips tags={toolCall.scenarioTags} />

      {/* 2. Subtext with highlight badge */}
      <div className="mt-1.5 text-xs text-muted-foreground leading-relaxed">
        <span>{isCommand ? t('approval.detectedCommand', '检测到命令调用 ') : t('approval.detectedAction', '检测到操作调用 ')}</span>
        {highlightSnippet && (
          <span className="px-1.5 py-0.5 mx-0.5 rounded bg-muted/80 font-mono text-[11px] font-medium text-foreground border border-border/50 inline-block max-w-[280px] sm:max-w-md truncate align-middle">
            {highlightSnippet}
          </span>
        )}
      </div>

      {/* 2.5 安全检查发现 */}
      {guardReasons.length > 0 && (
        <div className="mt-2 rounded-lg border border-warning/30 bg-warning/5 px-2.5 py-2">
          <div className="flex items-start gap-1.5 text-xs leading-relaxed">
            <ShieldAlert className="h-3.5 w-3.5 text-warning shrink-0 mt-0.5" />
            <div className="min-w-0">
              <span className="font-medium text-ink-1">
                {t('approval.guardTitle', '安全检查发现：')}
              </span>
              <span className="text-ink-1">{guardReasons[0]}</span>
              {guardFlags.length > 0 && (
                <div className="mt-1.5 flex flex-wrap gap-1">
                  {guardFlags.map((f) => {
                    const meta = GUARD_FLAG_META[f]
                    return (
                      <span
                        key={f}
                        className="px-1.5 py-0.5 rounded bg-muted/70 border border-border/40 text-[10px] text-muted-foreground"
                      >
                        {t(`approval.guardFlags.${meta.key}`, meta.fallback)}
                      </span>
                    )
                  })}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* 3. Dedicated Code/Argument Box with Qoder Collapsible Content */}
      {payloadText && (
        <div className="mt-2.5 rounded-lg bg-muted/40 dark:bg-black/50 border border-border/40 p-2.5 font-mono text-[11px] leading-relaxed select-text">
          <div className={cn(
            "overflow-hidden transition-all duration-200",
            !showFullPayload && isLongPayload ? "max-h-24" : "max-h-96 overflow-y-auto"
          )}>
            {isCommand && <span className="text-ink-3 select-none mr-1.5 font-bold">$</span>}
            <span className="text-ink-1 whitespace-pre-wrap break-all">{payloadText}</span>
          </div>
          {isLongPayload && (
            <button
              type="button"
              onClick={() => setShowFullPayload(!showFullPayload)}
              className="mt-1.5 text-[11px] text-muted-foreground hover:text-foreground font-sans flex items-center gap-1 transition-colors"
            >
              {showFullPayload ? (
                <>
                  <ChevronUp className="w-3 h-3" />
                  <span>{t('approval.collapseContent', '收起完整内容')}</span>
                </>
              ) : (
                <>
                  <ChevronDown className="w-3 h-3" />
                  <span>{t('approval.expandContent', '展开完整内容')}</span>
                </>
              )}
            </button>
          )}
        </div>
      )}

      {/* 3.5 Qoder 风格 AI 意图解释核心展示区 */}
      {(explanation || explaining) && (
        <div className="mt-2.5 rounded-lg bg-background/80 dark:bg-muted/20 border border-border/50 p-2.5 text-xs text-foreground animate-fade-in shadow-2xs">
          {explaining && !explanation ? (
            <div className="flex items-center gap-2 text-muted-foreground py-1">
              <Loader2 className="w-3.5 h-3.5 animate-spin text-primary" />
              <span className="text-[11px]">{t('approval.explaining', '极速小模型正在审计操作意图...')}</span>
            </div>
          ) : (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                <span className="flex items-center gap-1.5 font-medium text-foreground">
                  <Sparkles className="w-3.5 h-3.5 text-primary" />
                  <span>{t('approval.explainTitle', '操作安全意图说明')}</span>
                </span>
                {explainModel && (
                  <span className="font-mono text-[10px] text-muted-foreground/75">
                    {explainModel}
                  </span>
                )}
              </div>
              <ul className="space-y-1 text-ink-1 text-xs leading-relaxed">
                {explanation?.map((item, i) => (
                  <li key={i} className="flex items-start gap-1.5">
                    <span className="text-muted-foreground shrink-0 mt-0.5">•</span>
                    <span className="min-w-0">{item.replace(/^[•\-*]\s*/, '')}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      {/* 4. Action Buttons Footer */}
      <div className="mt-3.5 flex items-center justify-between gap-2 pt-2.5 border-t border-border/30">
        {/* 左侧: [🪄 解释] 按钮 */}
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={fetchExplanation}
            disabled={explaining}
            title={t('approval.explainTooltip', '调用极速小模型分析该操作的意图与安全边界')}
            className={cn(
              "h-8 px-2.5 rounded-lg text-xs font-medium border transition-all active:scale-98 flex items-center gap-1.5 shadow-2xs",
              explanation
                ? "bg-primary/10 text-primary border-primary/30 hover:bg-primary/20"
                : "bg-background hover:bg-muted text-foreground border-border/60"
            )}
          >
            {explaining ? (
              <>
                <Loader2 className="w-3.5 h-3.5 animate-spin text-primary" />
                <span>{t('approval.explainingBtn', '分析中...')}</span>
              </>
            ) : (
              <>
                <Sparkles className="w-3.5 h-3.5 text-primary" />
                <span>{explanation ? t('approval.reExplain', '重新解释') : t('approval.explain', '解释')}</span>
              </>
            )}
          </button>

          {critical && (
            <span className="px-1.5 py-0.5 rounded bg-destructive/15 text-destructive border border-destructive/30 text-[10px] font-medium">
              {t('activityFeed.irreversibleRisk')}
            </span>
          )}
        </div>

        {/* 右侧: 跳过 / 以后都允许 / 允许一次 */}
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => respond(toolCall.id, 'deny')}
            className="h-8 px-3 rounded-lg text-xs font-medium text-muted-foreground hover:text-foreground bg-muted/30 hover:bg-muted/60 border border-border/40 transition-all active:scale-98 flex items-center gap-1"
          >
            <span>{t('approval.skip', '拒绝')}</span>
            <kbd className="hidden sm:inline-block px-1 py-0.2 text-[10px] font-mono text-ink-3 bg-muted/80 rounded border border-border/40">Esc</kbd>
          </button>

          {alwaysState !== 'hidden' && (
            <button
              type="button"
              disabled={alwaysState === 'disabled'}
              onClick={alwaysState === 'disabled' ? undefined : () => respond(toolCall.id, 'approve_always')}
              title={alwaysState === 'disabled'
                ? t('approval.alwaysBlockedHint', '删除/支付/验证码类操作每次都要确认')
                : t('approval.alwaysHint', '本会话内不再询问同类操作')}
              className={cn(
                'h-8 px-3 rounded-lg text-xs font-medium border transition-all active:scale-98',
                alwaysState === 'disabled'
                  ? 'text-ink-3 bg-muted/20 border-border/40 cursor-not-allowed'
                  : 'text-ink-1 hover:text-foreground hover:bg-accent border-border/60',
              )}
            >
              {t('approval.always', '以后都允许')}
            </button>
          )}

          <button
            type="button"
            onClick={() => respond(toolCall.id, 'approve')}
            className={cn(
              "h-8 px-4 rounded-lg text-xs font-semibold shadow-xs transition-all active:scale-98 flex items-center gap-1.5",
              isHighRisk
                ? "bg-destructive text-destructive-foreground hover:opacity-90 shadow-destructive/20"
                : "bg-red-500 hover:bg-red-600 text-white dark:bg-red-600 dark:hover:bg-red-500 shadow-red-500/20"
            )}
          >
            <span>{t('approval.allowOnce', '允许一次')}</span>
            <kbd className="hidden sm:inline-block px-1 py-0.2 text-[10px] font-mono opacity-70 bg-black/20 dark:bg-white/20 rounded">↵</kbd>
          </button>
        </div>
      </div>
    </div>
  )
}

/** 从路径里取文件名（与 ActivityFeed 同款语义，供高亮徽标用）。 */
function extractFilename(p: string): string {
  if (!p) return ''
  const norm = p.replace(/\\/g, '/')
  const parts = norm.split('/')
  return parts[parts.length - 1] || p
}
