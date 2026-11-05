// src/components/chat/QueuePanel.tsx
// The waiting list that sits directly above the composer. Only rendered when
// something is actually queued, so it costs zero space in the common case.
//
// Per item: drag the handle (or focus it and press ↑/↓) to reorder, 插话 to
// hand the prompt to the RUNNING turn at its next safe boundary — the current
// run is never stopped — 撤回 to pull the text back into the composer for
// editing, trash to drop it. When the queue is paused a banner explains why and
// offers 继续 — nothing auto-sends behind the user's back.
//
// The header collapses the list, and that choice is remembered per session: a
// long queue is worth seeing at a glance and noise the rest of the time.
//
// Every action is optimistic and then confirmed by the next `queue_state`
// snapshot. The pending ledger below is what makes a disagreement visible: if an
// id we asked to drop is still there after the backend answered, the user gets a
// notice instead of a row that quietly refuses to leave.
import { useState, useEffect, useRef } from 'react'
import {
  DndContext,
  closestCenter,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
} from '@dnd-kit/core'
import { restrictToVerticalAxis } from '@dnd-kit/modifiers'
import {
  SortableContext,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import {
  ChevronDown,
  CornerDownLeft,
  GripVertical,
  Loader2,
  Paperclip,
  PlayCircle,
  Trash2,
  Undo2,
} from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { cn } from '@lib/utils'
import {
  attachmentCountOf,
  readQueueExpanded,
  reorderQueued,
  useQueueStore,
  writeQueueExpanded,
  QUEUE_STEER_OPTIONS,
  type QueuedPrompt,
} from '@store/queueStore'
import type { ContextRef } from '@store/composerContextStore'
import { useAgentStore } from '@store/agentStore'
import { toast } from '@components/ui/sonner'

/** "刚刚" / "等待 2 分钟" — how long this item has been in line. */
function waitedLabel(queuedAt: number, now: number, t: any): string {
  const secs = Math.floor((now - queuedAt) / 1000)
  if (secs < 10) return t('queue.justNow', '刚刚')
  if (secs < 60) return t('queue.seconds', '{{n}} 秒', { n: secs })
  return t('queue.minutes', '{{n}} 分钟', { n: Math.floor(secs / 60) })
}

interface RowProps {
  item: QueuedPrompt
  index: number
  now: number
  /** Nothing is running, so there is no boundary to deliver into. */
  steerDisabled: boolean
  steerDisabledTip: string
  steering: boolean
  onSteer: (id: string, text: string) => void
  onWithdraw: (id: string, text: string, refs: ContextRef[]) => void
  onRemove: (id: string) => void
  onMove: (id: string, dir: -1 | 1) => void
}

function QueueRow({
  item, index, now, steerDisabled, steerDisabledTip, steering,
  onSteer, onWithdraw, onRemove, onMove,
}: RowProps) {
  const { t } = useTranslation()

  const { attributes, listeners, setNodeRef, transform, transition, isDragging } =
    useSortable({ id: item.id })

  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
    zIndex: isDragging ? 10 : undefined,
  }

  const steerTip = steering
    ? t('queue.steering', '正在发送插话')
    : steerDisabled
      ? steerDisabledTip
      : t(
          'queue.steerTip',
          '在下一个安全执行边界交给 Agent，不停止当前执行；运行中可在输入框按 {{shortcut}} 直接插话',
          { shortcut: 'Ctrl+Enter' },
        )

  const attachments = attachmentCountOf(item.contextRefs)

  return (
    <li
      ref={setNodeRef}
      style={style}
      data-queue-index={index}
      className={cn(
        'group flex items-center justify-between gap-3 rounded-xl px-2.5 py-1.5 text-xs transition-colors select-none',
        'hover:bg-foreground/[0.04]',
        isDragging && 'bg-muted/80 shadow-md',
      )}
    >
      <div className="flex items-center gap-2.5 min-w-0 flex-1">
        <button
          {...attributes}
          {...listeners}
          onKeyDown={(e) => {
            if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return
            e.preventDefault()
            onMove(item.id, e.key === 'ArrowUp' ? -1 : 1)
          }}
          aria-label={t('queue.dragToSort', '拖动或按上下方向键调整顺序')}
          className="shrink-0 text-ink-3 hover:text-foreground cursor-grab active:cursor-grabbing transition-colors"
        >
          <GripVertical size={14} />
        </button>

        <span
          className="flex-1 min-w-0 truncate text-[13px] text-foreground font-normal leading-relaxed"
          title={item.text}
        >
          {item.text}
        </span>

        {/* 附件随行 — the count of refs that will be resolved when this runs. */}
        {attachments > 0 && (
          <span
            className="shrink-0 inline-flex items-center gap-0.5 rounded px-1 py-0.5 text-[10px] text-muted-foreground bg-foreground/[0.06]"
            title={t('queue.attachmentTip', '发送时会一并带上这些附件')}
          >
            <Paperclip size={9} />
            {t('queue.attachmentCount', '{{n}} 个附件', { n: attachments })}
          </span>
        )}

        <span className="shrink-0 text-[11px] text-muted-foreground tabular-nums">
          {waitedLabel(item.queuedAt, now, t)}
        </span>
      </div>

      <div className="shrink-0 flex items-center gap-1.5">
        {/* 插话 — hand it to the running turn without stopping it. */}
        <button
          type="button"
          onClick={() => onSteer(item.id, item.text)}
          disabled={steerDisabled || steering}
          aria-busy={steering}
          aria-label={t('queue.steer', '插话')}
          title={steerTip}
          className={cn(
            'inline-flex items-center gap-1 h-6 px-2 rounded-md border text-[11px] font-medium transition-all active:scale-95',
            steerDisabled || steering
              ? 'border-border/40 text-muted-foreground/60 cursor-not-allowed'
              : 'bg-foreground text-background border-transparent hover:bg-foreground/90',
          )}
        >
          {steering
            ? <Loader2 size={11} className="animate-spin" />
            : <CornerDownLeft size={11} className="stroke-[2.2]" />}
          <span>{t('queue.steer', '插话')}</span>
        </button>

        {/* 撤回 — back to the composer, not a separate inline editor. */}
        <button
          type="button"
          onClick={() => onWithdraw(item.id, item.text, item.contextRefs)}
          aria-label={t('queue.withdraw', '撤回到输入框编辑')}
          title={t('queue.withdrawTip', '撤回到输入框编辑')}
          className="flex items-center justify-center h-6 w-6 rounded-md text-muted-foreground hover:text-foreground hover:bg-muted/80 transition-colors"
        >
          <Undo2 size={13} />
        </button>

        {/* 移除 */}
        <button
          type="button"
          onClick={() => onRemove(item.id)}
          aria-label={t('common.delete', '删除')}
          title={t('queue.removeTip', '移除排队消息')}
          className="flex items-center justify-center h-6 w-6 rounded-md text-muted-foreground hover:text-destructive hover:bg-destructive/10 transition-colors"
        >
          <Trash2 size={13} />
        </button>
      </div>
    </li>
  )
}

const PAUSE_COPY: Record<string, { key: string; fallback: string }> = {
  interrupted: { key: 'queue.pauseInterrupted', fallback: '你中断了当前回答，队列已暂停' },
  error: { key: 'queue.pauseError', fallback: '上一条出错了，队列已暂停' },
  manual: { key: 'queue.pauseManual', fallback: '队列已暂停' },
}

interface QueuePanelProps {
  className?: string
  /** Pull a queued prompt back into the composer instead of replaying it later. */
  onWithdraw: (id: string, text: string, refs: ContextRef[]) => void
}

export function QueuePanel({ className, onWithdraw }: QueuePanelProps) {
  const { t } = useTranslation()
  const items = useQueueStore((s) => s.items)
  const paused = useQueueStore((s) => s.paused)
  const pauseReason = useQueueStore((s) => s.pauseReason)
  const snapshotRev = useQueueStore((s) => s.snapshotRev)
  const sessionId = useAgentStore((s) => s.sessionId)
  const send = useAgentStore((s) => s.send)
  const steer = useAgentStore((s) => s.steer)
  const isWorking = useAgentStore((s) => s.isWorking)
  const turnStatus = useAgentStore((s) => s.turnStatus)

  const [now, setNow] = useState(() => Date.now())
  const [steeringId, setSteeringId] = useState<string | null>(null)
  const [expanded, setExpanded] = useState(() => readQueueExpanded(sessionId))

  // The optimistic order. The backend snapshot is the authority, but the rows
  // would jump a frame late on every drag if we waited for it — so the panel
  // shows this first and the next `queue_state` corrects it.
  const itemsRef = useRef(items)
  useEffect(() => {
    itemsRef.current = items
  }, [items])

  // Actions we asked for but the backend has not confirmed yet. Deliberately
  // excludes 插话: its broadcast lands before the queue_remove one, so a steer
  // would read as a failed removal every single time.
  const pendingRef = useRef<{ kind: 'withdraw' | 'remove'; id: string }[]>([])
  const lastRev = useRef(snapshotRev)

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])

  useEffect(() => {
    setExpanded(readQueueExpanded(sessionId))
  }, [sessionId])

  useEffect(() => {
    if (snapshotRev === lastRev.current) return
    lastRev.current = snapshotRev
    const live = new Set(itemsRef.current.map((i) => i.id))
    const unconfirmed = pendingRef.current.filter((p) => live.has(p.id))
    if (unconfirmed.length === 0) return
    pendingRef.current = pendingRef.current.filter((p) => !unconfirmed.includes(p))
    toast.error(
      unconfirmed[0]!.kind === 'withdraw'
        ? t('queue.withdrawFailed', '撤回没有生效，队列已经变了')
        : t('queue.removeFailed', '移除没有生效，队列已经变了'),
    )
  }, [snapshotRev, t])

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
  )

  if (items.length === 0) return null

  const toggleExpanded = () => {
    const next = !expanded
    setExpanded(next)
    writeQueueExpanded(sessionId, next)
  }

  /** Show `next` immediately and push it to the backend. A failed send (socket
   *  closed) reverts — the backend is the authority, so an unconfirmed order
   *  should not linger. A no-op (`next` IS the current array) is skipped. */
  const commitOrder = (next: QueuedPrompt[]) => {
    if (next === itemsRef.current) return
    const prev = itemsRef.current
    itemsRef.current = next
    useQueueStore.setState({ items: next })
    if (!send('queue_reorder', { ids: next.map((i) => i.id) })) {
      itemsRef.current = prev
      useQueueStore.setState({ items: prev })
      toast.error(t('queue.reorderFailed', '顺序没有保存，已恢复原样'))
    }
  }

  const onDragEnd = (e: DragEndEvent) => {
    const { active, over } = e
    if (!over) return
    commitOrder(reorderQueued(itemsRef.current, String(active.id), String(over.id)))
  }

  /** One step up/down from the keyboard — the same move a drag would make. */
  const onMove = (id: string, dir: -1 | 1) => {
    const current = itemsRef.current
    const to = current.findIndex((i) => i.id === id) + dir
    if (to < 0 || to >= current.length) return
    commitOrder(reorderQueued(current, id, current[to]!.id))
  }

  /**
   * 插话: inject into the running turn at its next safe boundary. The point of
   * this action — and the thing it is NOT — is that the current run keeps going:
   * `urgent_interrupt: false` skips the hard preemption, so a tool that is
   * mid-call finishes before the new instruction is picked up.
   */
  const handleSteer = (id: string, text: string) => {
    if (steeringId !== null) return
    setSteeringId(id)
    try {
      if (!steer(text, QUEUE_STEER_OPTIONS)) {
        toast.error(t('queue.steerFailed', '插话没有发送成功，请再试一次'))
        return
      }
      if (!send('queue_remove', { id })) {
        toast.error(t('queue.removeFailed', '移除没有生效，队列已经变了'))
      }
    } finally {
      setSteeringId(null)
    }
  }

  const handleWithdraw = (id: string, text: string, refs: ContextRef[]) => {
    pendingRef.current.push({ kind: 'withdraw', id })
    if (!send('queue_remove', { id })) {
      pendingRef.current = pendingRef.current.filter((p) => !(p.kind === 'withdraw' && p.id === id))
      toast.error(t('queue.withdrawFailed', '撤回没有生效，队列已经变了'))
      return
    }
    onWithdraw(id, text, refs)
  }

  const handleRemove = (id: string) => {
    pendingRef.current.push({ kind: 'remove', id })
    if (!send('queue_remove', { id })) {
      pendingRef.current = pendingRef.current.filter((p) => !(p.kind === 'remove' && p.id === id))
      toast.error(t('queue.removeFailed', '移除没有生效，队列已经变了'))
    }
  }

  const steerDisabled = !isWorking
  const steerDisabledTip = turnStatus === 'waiting_user'
    ? t('queue.steerWaitingTip', '先处理 Agent 正在等待的请求，再发送插话')
    : t('queue.steerInactiveTip', '当前没有运行中的回合，消息将继续排队')

  return (
    <div className={cn('rounded-2xl border border-border/60 bg-popover/80 backdrop-blur-md px-3 py-2 shadow-sm space-y-1', className)}>
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={toggleExpanded}
          aria-expanded={expanded}
          aria-label={expanded
            ? t('queue.collapse', '收起排队消息')
            : t('queue.expand', '展开排队消息')}
          className="flex items-center gap-1.5 min-w-0 flex-1 rounded-md text-[11px] text-muted-foreground hover:text-foreground transition-colors"
        >
          <ChevronDown
            size={12}
            className={cn('shrink-0 transition-transform duration-200', !expanded && '-rotate-90')}
          />
          <span className="truncate">
            {t('queue.title', '{{n}} 条消息排队中', { n: items.length })}
          </span>
        </button>
      </div>

      {paused && (
        <div className="flex items-center gap-2 rounded-lg border border-warning/35 bg-warning/10 px-2 py-1">
          <span className="flex-1 text-[11px] text-warning">
            {(() => { const c = PAUSE_COPY[pauseReason ?? 'manual']; return t(c.key, c.fallback) })()}
          </span>
          <button
            onClick={() => send('queue_resume')}
            className="inline-flex items-center gap-1 rounded-md bg-warning/20 px-1.5 py-0.5 text-[10px] font-medium text-warning hover:bg-warning/30 transition-colors"
          >
            <PlayCircle size={11} />
            {t('queue.resume', '继续')}
          </button>
        </div>
      )}

      {expanded && (
        <DndContext
          sensors={sensors}
          collisionDetection={closestCenter}
          modifiers={[restrictToVerticalAxis]}
          onDragEnd={onDragEnd}
        >
          <SortableContext items={items.map((i) => i.id)} strategy={verticalListSortingStrategy}>
            <ul className="space-y-0.5 max-h-40 overflow-y-auto">
              {items.map((item, i) => (
                <QueueRow
                  key={item.id}
                  item={item}
                  index={i}
                  now={now}
                  steerDisabled={steerDisabled}
                  steerDisabledTip={steerDisabledTip}
                  steering={steeringId === item.id}
                  onSteer={handleSteer}
                  onWithdraw={handleWithdraw}
                  onRemove={handleRemove}
                  onMove={onMove}
                />
              ))}
            </ul>
          </SortableContext>
        </DndContext>
      )}
    </div>
  )
}
