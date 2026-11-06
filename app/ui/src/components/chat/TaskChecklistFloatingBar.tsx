import { useState, useMemo, useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import {
  CheckCircle2,
  Loader2,
  Circle,
  AlertCircle,
  XCircle,
  MinusCircle,
  X,
  ChevronUp,
} from 'lucide-react'
import { cn } from '@/lib/utils'
import { useAgentStore } from '@/store/agentStore'
import { useGoalStore } from '@/store/goalStore'

export type ChecklistItemStatus =
  | 'completed'
  | 'in_progress'
  | 'pending'
  | 'failed'
  | 'blocked'
  | 'skipped'

export interface ChecklistItem {
  id: string
  title: string
  status: ChecklistItemStatus
  detail?: string
}

export interface TaskChecklistData {
  hasChecklist: boolean
  totalSteps: number
  currentStep: number
  isRunning: boolean
  items: ChecklistItem[]
  phaseLabel?: string
  toolName?: string
}

/**
 * Custom clean-room hook to extract task checklist state from Ovolve reactive stores.
 * Evaluates active Goal plan, turn currentPhase, and message timeline steps.
 */
export function useTaskChecklistData(): TaskChecklistData {
  const goals = useGoalStore((s) => s.goals)
  const activeGoalId = useGoalStore((s) => s.activeGoalId)
  const currentPhase = useAgentStore((s) => s.currentPhase)
  const isWorking = useAgentStore((s) => s.isWorking)
  const sessionId = useAgentStore((s) => s.sessionId)
  const messages = useAgentStore((s) => s.messages)

  return useMemo(() => {
    // 1. Check for active goal with subtasks
    let targetGoal = activeGoalId
      ? goals.find((g) => g.id === activeGoalId)
      : null

    if (!targetGoal && sessionId) {
      targetGoal =
        goals.find(
          (g) =>
            g.sessionId === sessionId &&
            (g.status === 'started' ||
              g.status === 'running' ||
              g.status === 'paused' ||
              g.status === 'queued'),
        ) || null
    }

    if (!targetGoal) {
      targetGoal =
        goals.find(
          (g) =>
            (g.status === 'started' || g.status === 'running') &&
            g.plan &&
            g.plan.length > 0,
        ) || null
    }

    if (targetGoal && targetGoal.plan && targetGoal.plan.length > 0) {
      const planItems: ChecklistItem[] = targetGoal.plan.map((sub, idx) => ({
        id: sub.id || String(idx + 1),
        title: sub.title || `步骤 ${idx + 1}`,
        status: (sub.status as ChecklistItemStatus) || 'pending',
      }))

      let inProgressIdx = planItems.findIndex((it) => it.status === 'in_progress')
      if (inProgressIdx === -1) {
        const firstPendingIdx = planItems.findIndex((it) => it.status === 'pending')
        inProgressIdx =
          firstPendingIdx !== -1
            ? firstPendingIdx
            : Math.max(0, planItems.length - 1)
      }

      const currentStep = inProgressIdx + 1
      const totalSteps = planItems.length
      const isRunning =
        isWorking || targetGoal.status === 'started' || targetGoal.status === 'running'

      return {
        hasChecklist: totalSteps > 0,
        totalSteps,
        currentStep,
        isRunning,
        items: planItems,
        phaseLabel: currentPhase?.phase,
        toolName: currentPhase?.tool,
      }
    }

    // 2. Check transient currentPhase if steps count declared
    if (
      currentPhase &&
      typeof currentPhase.steps === 'number' &&
      currentPhase.steps > 1
    ) {
      const totalSteps = currentPhase.steps
      const currentStep = Math.max(
        1,
        Math.min(currentPhase.step || 1, totalSteps),
      )

      // Synthesize item descriptions from turnSteps if present
      const latestAssistant = [...messages]
        .reverse()
        .find((m) => m.role === 'assistant')
      const turnSteps = latestAssistant?.turnSteps || []

      const items: ChecklistItem[] = Array.from({ length: totalSteps }, (_, i) => {
        const stepNum = i + 1
        const matchedTurnStep = turnSteps.find((ts) => ts.step === stepNum)
        let itemStatus: ChecklistItemStatus = 'pending'
        if (stepNum < currentStep) itemStatus = 'completed'
        else if (stepNum === currentStep) itemStatus = 'in_progress'

        let title = matchedTurnStep?.monologue?.trim() || `步骤 ${stepNum}`
        if (
          stepNum === currentStep &&
          currentPhase.tool &&
          title === `步骤 ${stepNum}`
        ) {
          title = `正在执行工具: ${currentPhase.tool}`
        }

        return {
          id: String(stepNum),
          title,
          status: itemStatus,
        }
      })

      return {
        hasChecklist: true,
        totalSteps,
        currentStep,
        isRunning: isWorking,
        items,
        phaseLabel: currentPhase.phase,
        toolName: currentPhase.tool,
      }
    }

    return {
      hasChecklist: false,
      totalSteps: 0,
      currentStep: 0,
      isRunning: false,
      items: [],
    }
  }, [goals, activeGoalId, currentPhase, isWorking, sessionId, messages])
}

interface TaskChecklistFloatingBarProps {
  className?: string
  checklistData?: TaskChecklistData
  onOpenChange?: (open: boolean) => void
}

/**
 * TaskChecklistFloatingBar
 *
 * Clean-room implementation of the floating Checklist Pill and Popover Card.
 * Floats harmoniously at the bottom of the chat view.
 * When expanded, the Popover Card emerges upwards, leaving all companion
 * controls (like the Scroll-to-Bottom button) completely uncovered.
 */
export function TaskChecklistFloatingBar({
  className,
  checklistData: externalData,
  onOpenChange,
}: TaskChecklistFloatingBarProps) {
  const { t } = useTranslation()
  const internalData = useTaskChecklistData()
  const data = externalData || internalData

  const [isOpen, setIsOpen] = useState(false)
  const containerRef = useRef<HTMLDivElement>(null)
  const autoOpenedRef = useRef(false)

  // Auto-expand if there are issues (blocked or failed) to immediately notify user
  useEffect(() => {
    if (!data.hasChecklist) {
      setIsOpen(false)
      return
    }
    const hasIssues = data.items.some(
      (it) => it.status === 'blocked' || it.status === 'failed',
    )
    if (hasIssues && !autoOpenedRef.current) {
      setIsOpen(true)
      autoOpenedRef.current = true
      onOpenChange?.(true)
    }
  }, [data.hasChecklist, data.items, onOpenChange])

  // Handle click outside to dismiss popover
  useEffect(() => {
    if (!isOpen) return

    const handlePointerDown = (e: MouseEvent) => {
      if (
        containerRef.current &&
        !containerRef.current.contains(e.target as Node)
      ) {
        setIsOpen(false)
        onOpenChange?.(false)
      }
    }

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setIsOpen(false)
        onOpenChange?.(false)
      }
    }

    document.addEventListener('pointerdown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [isOpen, onOpenChange])

  if (!data.hasChecklist || data.totalSteps === 0) {
    return null
  }

  const completedCount = data.items.filter(
    (it) => it.status === 'completed' || it.status === 'skipped',
  ).length
  const progressPct = Math.min(
    100,
    Math.round((completedCount / data.totalSteps) * 100),
  )

  const toggleOpen = () => {
    const next = !isOpen
    setIsOpen(next)
    onOpenChange?.(next)
  }

  return (
    <div
      ref={containerRef}
      className={cn('relative inline-flex items-center', className)}
    >
      {/* 1. UPWARD FLOATING CHECKLIST POPOVER CARD */}
      {isOpen && (
        <div
          role="dialog"
          aria-label="任务执行清单"
          className="absolute bottom-full mb-2.5 left-1/2 -translate-x-1/2 w-[360px] sm:w-[410px] max-w-[calc(100vw-32px)] max-h-[320px] rounded-2xl border border-border/80 bg-card/95 dark:bg-card/95 backdrop-blur-2xl shadow-2xl overflow-hidden flex flex-col z-50 text-foreground animate-in fade-in zoom-in-95 slide-in-from-bottom-2 duration-150"
        >
          {/* Popover Header */}
          <div className="flex items-center justify-between px-3.5 py-2.5 border-b border-border/50 bg-muted/30">
            <div className="flex items-center gap-2 min-w-0">
              <span className="text-xs font-semibold text-foreground tracking-tight">
                {t('checklist.title', '工作进度')}
              </span>
              <span className="text-[11px] font-medium text-muted-foreground px-2 py-0.5 rounded-full bg-muted/80 border border-border/40">
                {t('checklist.stepOf', {
                  current: data.currentStep,
                  total: data.totalSteps,
                  defaultValue: `步骤 ${data.currentStep} / ${data.totalSteps}`,
                })}
              </span>
            </div>
            <div className="flex items-center gap-2">
              <span className="text-[11px] font-semibold text-primary tabular-nums">
                {progressPct}%
              </span>
              <button
                type="button"
                onClick={() => {
                  setIsOpen(false)
                  onOpenChange?.(false)
                }}
                className="p-1 rounded-md text-muted-foreground hover:text-foreground hover:bg-muted/80 transition-colors"
                title="关闭"
              >
                <X size={13} />
              </button>
            </div>
          </div>

          {/* Progress Bar Line */}
          <div className="h-1 w-full bg-muted/50 overflow-hidden">
            <div
              className={cn(
                'h-full transition-all duration-300 ease-out',
                progressPct === 100 ? 'bg-emerald-500' : 'bg-primary',
              )}
              style={{ width: `${progressPct}%` }}
            />
          </div>

          {/* Scrollable Checklist Items */}
          <div className="flex-1 overflow-y-auto overflow-x-hidden p-2.5 space-y-1 scrollbar-thin">
            {data.items.map((item, index) => {
              const isCurrent = item.status === 'in_progress'
              const isDone = item.status === 'completed'
              const isBlocked = item.status === 'blocked'
              const isFailed = item.status === 'failed'
              const isSkipped = item.status === 'skipped'

              return (
                <div
                  key={item.id || index}
                  className={cn(
                    'flex items-start gap-2.5 px-2.5 py-1.5 rounded-lg text-xs transition-colors',
                    isCurrent &&
                      'bg-primary/10 border border-primary/20 font-medium',
                    (isBlocked || isFailed) &&
                      'bg-destructive/10 border border-destructive/20',
                    !isCurrent && !isBlocked && !isFailed && 'hover:bg-muted/40',
                  )}
                >
                  {/* Status Icon */}
                  <div className="shrink-0 mt-0.5">
                    {isDone && (
                      <CheckCircle2 size={13} className="text-emerald-500" />
                    )}
                    {isCurrent && (
                      <Loader2
                        size={13}
                        className="animate-spin text-primary"
                      />
                    )}
                    {item.status === 'pending' && (
                      <Circle size={13} className="text-muted-foreground/35" />
                    )}
                    {isBlocked && (
                      <AlertCircle size={13} className="text-amber-500" />
                    )}
                    {isFailed && (
                      <XCircle size={13} className="text-destructive" />
                    )}
                    {isSkipped && (
                      <MinusCircle
                        size={13}
                        className="text-muted-foreground/40"
                      />
                    )}
                  </div>

                  {/* Title & Detail */}
                  <div className="flex-1 min-w-0">
                    <div
                      className={cn(
                        'leading-relaxed break-words',
                        isDone && 'text-muted-foreground/80',
                        isCurrent && 'text-foreground font-medium',
                        item.status === 'pending' && 'text-muted-foreground/70',
                        (isBlocked || isFailed) &&
                          'text-destructive font-medium',
                      )}
                    >
                      {item.title}
                    </div>
                    {item.detail && (
                      <div className="text-[11px] text-muted-foreground/60 mt-0.5 break-words">
                        {item.detail}
                      </div>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      )}

      {/* 2. THE TRIGGER PILL CAPSULE */}
      <button
        type="button"
        onClick={toggleOpen}
        aria-expanded={isOpen}
        aria-haspopup="dialog"
        title="点击查看步骤清单"
        className={cn(
          'inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-medium',
          'bg-card/90 dark:bg-card/85 text-foreground shadow-lg border border-border/60 hover:bg-muted/90',
          'backdrop-blur-xl transition-all cursor-pointer select-none group',
          'ring-1 ring-black/[0.04] dark:ring-white/[0.08]',
          isOpen && 'ring-primary/40 border-primary/50 shadow-primary/10',
        )}
      >
        {data.isRunning ? (
          <Loader2
            size={13}
            className="animate-spin text-primary shrink-0 transition-transform"
          />
        ) : progressPct === 100 ? (
          <CheckCircle2 size={13} className="text-emerald-500 shrink-0" />
        ) : (
          <ChevronUp
            size={13}
            className={cn(
              'text-muted-foreground transition-transform',
              isOpen && 'rotate-180',
            )}
          />
        )}
        <span className="tracking-tight">
          {t('checklist.stepOf', {
            current: data.currentStep,
            total: data.totalSteps,
            defaultValue: `步骤 ${data.currentStep} / ${data.totalSteps}`,
          })}
        </span>
      </button>
    </div>
  )
}
