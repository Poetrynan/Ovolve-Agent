// src/components/chat/TurnRewindDialog.tsx
// Undo ONE turn's file changes. Three buckets, and only one of them blocks:
//
//   将恢复 / 将删除 — the file still holds exactly what the turn left there.
//   已忽略          — we never had the content (too large to snapshot). Listed,
//                     not restored, and NOT a reason to refuse the rest.
//   不能安全撤销    — we have the content, but the file changed after the turn.
//                     One of these refuses the whole request: a half-reverted
//                     tree matches no state that ever existed.
//
// The same dialog also offers 重新应用, because an undo you cannot take back is
// just a slower delete.
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AlertTriangle, CheckCircle2, FileText, Loader2, RotateCcw, SkipForward, Undo2 } from 'lucide-react'
import { API_BASE, apiFetch } from '@lib/api'
import { cn } from '@lib/utils'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@components/ui/dialog'
import { useGitStore } from '@store/gitStore'

export type RewindAction = 'restore' | 'delete' | 'skip' | 'unsafe' | 'unchanged'

export interface RewindFile {
  path: string
  action: RewindAction
  reason?: string
  existsNow: boolean
  bytes?: number
}

export interface RewindPlan {
  turnId: string
  files: RewindFile[]
  summary: { restore: number; delete: number; skip: number; unsafe: number; unchanged: number }
  canApply: boolean
  rewoundAt?: { rewindId: string; state: string; createdAt: number }
}

/** The three lists the dialog shows, in the order it shows them. */
export function groupRewindFiles(files: RewindFile[]): {
  restore: RewindFile[]
  remove: RewindFile[]
  skipped: RewindFile[]
  unsafe: RewindFile[]
} {
  return {
    restore: files.filter((f) => f.action === 'restore'),
    remove: files.filter((f) => f.action === 'delete'),
    skipped: files.filter((f) => f.action === 'skip'),
    unsafe: files.filter((f) => f.action === 'unsafe'),
  }
}

/** Reason → locale key. Unknown reasons still render as a sentence, never blank. */
export function rewindReasonKey(reason?: string): string {
  switch (reason) {
    case 'tooLarge':
      return 'rewind.reasonTooLarge'
    case 'directory':
      return 'rewind.reasonDirectory'
    case 'noPostImage':
      return 'rewind.reasonNoPostImage'
    case 'externalModified':
      return 'rewind.reasonExternalModified'
    case 'unreadable':
      return 'rewind.reasonUnreadable'
    default:
      return 'rewind.reasonUnknown'
  }
}

/** `D:\repo\src\a.ts` → `src\a.ts` — the tail is what identifies a file. */
export function shortRewindPath(target: string, keep = 3): string {
  const parts = String(target || '').split(/[\\/]/).filter(Boolean)
  return parts.length <= keep ? parts.join('\\') : '…\\' + parts.slice(-keep).join('\\')
}

interface TurnRewindDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  sessionId: string
  /** 0-based index of the user message that started this turn. */
  ordinal: number
  onDone?: () => void
}

type Phase = 'loading' | 'preview' | 'applying' | 'applied' | 'error'

export function TurnRewindDialog({
  open,
  onOpenChange,
  sessionId,
  ordinal,
  onDone,
}: TurnRewindDialogProps) {
  const { t } = useTranslation()
  const [phase, setPhase] = useState<Phase>('loading')
  const [plan, setPlan] = useState<RewindPlan | null>(null)
  const [error, setError] = useState('')
  const [rewindId, setRewindId] = useState('')
  const [result, setResult] = useState<{ restore: number; remove: number; skipped: number } | null>(null)

  const base = `${API_BASE}/api/sessions/${encodeURIComponent(sessionId)}/turn-rewind`

  const load = useCallback(async () => {
    setPhase('loading')
    setError('')
    setResult(null)
    try {
      const res = await apiFetch(`${base}?ordinal=${encodeURIComponent(String(ordinal))}`)
      if (!res.ok) throw new Error(String(res.status))
      const data = (await res.json()) as RewindPlan
      setPlan(data)
      // Reopening a turn that is already undone must offer 重新应用 with the
      // original rewind id — otherwise the button would post an empty handle.
      setRewindId(data.rewoundAt?.rewindId || '')
      setPhase('preview')
    } catch (e: any) {
      setError(String(e?.message || e))
      setPhase('error')
    }
  }, [base, ordinal])

  useEffect(() => {
    if (!open) return
    void load()
  }, [open, load])

  const groups = useMemo(() => groupRewindFiles(plan?.files || []), [plan])

  const apply = async () => {
    setPhase('applying')
    try {
      const res = await apiFetch(base, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ordinal }),
      })
      const data: any = await res.json()
      if (!data?.applied) {
        setPlan(data?.plan || plan)
        setError(data?.reason === 'unsafe' ? '' : String(data?.reason || ''))
        setPhase(data?.reason === 'unsafe' ? 'preview' : 'error')
        return
      }
      setRewindId(String(data.rewindId || ''))
      setResult({
        restore: (data.restored || []).length,
        remove: (data.deleted || []).length,
        skipped: (data.skipped || []).length,
      })
      setPhase('applied')
      useGitStore.getState().refresh?.()
      onDone?.()
    } catch (e: any) {
      setError(String(e?.message || e))
      setPhase('error')
    }
  }

  const reapply = async () => {
    setPhase('applying')
    try {
      const res = await apiFetch(`${base}/reapply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rewindId }),
      })
      const data: any = await res.json()
      if (!data?.applied) {
        setError(String(data?.reason || ''))
        setPhase('error')
        return
      }
      setResult(null)
      useGitStore.getState().refresh?.()
      onDone?.()
      await load()
    } catch (e: any) {
      setError(String(e?.message || e))
      setPhase('error')
    }
  }

  const busy = phase === 'loading' || phase === 'applying'
  const alreadyUndone = Boolean(plan?.rewoundAt)

  const sections: Array<{ key: string; label: string; files: RewindFile[]; tone: 'safe' | 'skip' | 'danger' }> = [
    {
      key: 'restore',
      label: t('rewind.willRestore', { n: groups.restore.length, defaultValue: '将恢复 {{n}} 个文件' }),
      files: groups.restore,
      tone: 'safe',
    },
    {
      key: 'remove',
      label: t('rewind.willDelete', { n: groups.remove.length, defaultValue: '将删除 {{n}} 个新建文件' }),
      files: groups.remove,
      tone: 'safe',
    },
    {
      key: 'skipped',
      label: t('rewind.ignored', { n: groups.skipped.length, defaultValue: '已忽略 {{n}} 个' }),
      files: groups.skipped,
      tone: 'skip',
    },
    {
      key: 'unsafe',
      label: t('rewind.unsafe', { n: groups.unsafe.length, defaultValue: '不能安全撤销 {{n}} 个' }),
      files: groups.unsafe,
      tone: 'danger',
    },
  ]

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!busy) onOpenChange(next) }}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{t('rewind.title', { defaultValue: '撤销这一轮的文件改动' })}</DialogTitle>
          <DialogDescription>
            {t('rewind.description', {
              defaultValue: '撤销前会重新检查每个文件。只要有一个文件不能安全撤销，就一个文件都不会写。',
            })}
          </DialogDescription>
        </DialogHeader>

        <div className="max-h-[52vh] overflow-y-auto pr-1 space-y-3">
          {phase === 'loading' && (
            <div className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" />
              {t('rewind.loading', { defaultValue: '正在检查文件…' })}
            </div>
          )}

          {phase === 'applied' && result && (
            <div className="flex items-start gap-2 rounded-lg border border-success/30 bg-success/10 px-3 py-2 text-sm">
              <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-success" />
              <div className="space-y-0.5">
                <p className="font-medium text-foreground">
                  {t('rewind.done', {
                    restore: result.restore,
                    remove: result.remove,
                    defaultValue: '已撤销：恢复 {{restore}} 个，删除 {{remove}} 个',
                  })}
                </p>
                {result.skipped > 0 && (
                  <p className="text-xs text-muted-foreground">
                    {t('rewind.doneSkipped', {
                      n: result.skipped,
                      defaultValue: '有 {{n}} 个文件没有存下原内容，保持原样。',
                    })}
                  </p>
                )}
              </div>
            </div>
          )}

          {phase === 'error' && (
            <div className="flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{error || t('rewind.failed', { defaultValue: '撤销失败，没有写入任何文件。' })}</span>
            </div>
          )}

          {(phase === 'preview' || phase === 'applying') && alreadyUndone && (
            <div className="flex items-start gap-2 rounded-lg border border-success/30 bg-success/10 px-3 py-2 text-sm">
              <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-success" />
              <span>{t('rewind.alreadyUndone', { defaultValue: '这一轮的改动已经撤销。' })}</span>
            </div>
          )}

          {(phase === 'preview' || phase === 'applying') && plan && !alreadyUndone && (
            <>
              {plan.summary.unsafe > 0 && (
                <div className="flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                  <span>
                    {t('rewind.blocked', { defaultValue: '存在不能安全撤销的文件，未写入任何文件。' })}
                    <span className="mt-0.5 block text-xs opacity-80">
                      {t('rewind.blockedHint', {
                        defaultValue: '把这些文件恢复到任务结束时的样子，或先在编辑器里放弃对它们的改动，再回来撤销。',
                      })}
                    </span>
                  </span>
                </div>
              )}

              {sections.map((section) =>
                section.files.length === 0 ? null : (
                  <section key={section.key} className="space-y-1">
                    <h3
                      className={cn(
                        'text-xs font-medium',
                        section.tone === 'danger'
                          ? 'text-destructive'
                          : section.tone === 'skip'
                            ? 'text-muted-foreground'
                            : 'text-foreground',
                      )}
                    >
                      {section.label}
                    </h3>
                    <ul className="space-y-0.5">
                      {section.files.map((f) => (
                        <li
                          key={f.path}
                          className="flex items-center gap-2 rounded-md px-2 py-1 text-xs hover:bg-muted/50"
                        >
                          {section.tone === 'skip' ? (
                            <SkipForward className="h-3 w-3 shrink-0 text-muted-foreground" />
                          ) : section.tone === 'danger' ? (
                            <AlertTriangle className="h-3 w-3 shrink-0 text-destructive" />
                          ) : (
                            <FileText className="h-3 w-3 shrink-0 text-muted-foreground" />
                          )}
                          <span className="min-w-0 flex-1 truncate font-mono" title={f.path}>
                            {shortRewindPath(f.path)}
                          </span>
                          {f.reason ? (
                            <span className="shrink-0 text-[11px] text-muted-foreground">
                              {t(rewindReasonKey(f.reason), {
                                defaultValue: f.reason,
                              })}
                            </span>
                          ) : null}
                        </li>
                      ))}
                    </ul>
                  </section>
                ),
              )}

              {plan.summary.restore + plan.summary.delete === 0 && plan.summary.unsafe === 0 && (
                <p className="text-sm text-muted-foreground">
                  {t('rewind.nothingToUndo', { defaultValue: '这一轮没有可以撤销的文件改动。' })}
                </p>
              )}
            </>
          )}
        </div>

        <DialogFooter className="gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={() => onOpenChange(false)}
            className="inline-flex h-8 items-center rounded-md border border-border/60 px-3 text-xs hover:bg-muted/60 disabled:opacity-50"
          >
            {t('common.cancel', { defaultValue: '取消' })}
          </button>

          {phase === 'applied' || alreadyUndone ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => void reapply()}
              className="inline-flex h-8 items-center gap-1.5 rounded-md bg-foreground px-3 text-xs font-medium text-background hover:bg-foreground/90 disabled:opacity-50"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              {t('rewind.reapply', { defaultValue: '重新应用' })}
            </button>
          ) : (
            <button
              type="button"
              disabled={busy || !plan?.canApply || (plan?.summary.restore ?? 0) + (plan?.summary.delete ?? 0) === 0}
              onClick={() => void apply()}
              className="inline-flex h-8 items-center gap-1.5 rounded-md bg-destructive px-3 text-xs font-medium text-destructive-foreground hover:bg-destructive/90 disabled:opacity-50"
            >
              {phase === 'applying' ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Undo2 className="h-3.5 w-3.5" />
              )}
              {t('rewind.confirm', { defaultValue: '确认撤销' })}
            </button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
