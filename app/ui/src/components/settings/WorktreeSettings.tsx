// src/components/settings/WorktreeSettings.tsx
// 隔离工作区：并行对话各自检出的一份代码。上面是三个开关，下面是清单与清理入口。
import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  AlertTriangle, Check, FolderGit2, GitBranch, Loader2, RefreshCw, X,
} from 'lucide-react'
import { Button } from '@components/ui/button'
import { Switch } from '@components/ui/switch'
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from '@components/ui/select'
import { SettingGroup, SettingRow } from '@components/settings/SettingRow'
import { API_BASE, apiFetch } from '@lib/api'
import {
  fetchWorktreeOverview,
  releaseWorktree,
  type WorktreeOverviewGroup,
} from '@lib/gitApi'
import { cn } from '@lib/utils'

interface WorktreePrefs {
  fetchUpstreamBeforeCreate: boolean
  autoRemoveEnabled: boolean
  autoRemoveLimit: number
}

const PREFS_IDLE: WorktreePrefs = {
  fetchUpstreamBeforeCreate: false,
  autoRemoveEnabled: true,
  autoRemoveLimit: 15,
}

/** The keep-count menu. A limit stored outside these numbers (an older config
 *  file, a hand-edit) is appended rather than snapped, so the control can never
 *  display a value that isn't the one in effect. */
const KEEP_CHOICES = [5, 10, 15, 20, 30, 50]

const LIMIT_MIN = 1
const LIMIT_MAX = 100

/** `D:\\a\\Ovolve Agent` → `Ovolve Agent` — the folder the user recognises. */
function folderName(p: string): string {
  const parts = String(p || '').split(/[\\/]+/).filter(Boolean)
  return parts[parts.length - 1] || p
}

export function WorktreeSettings() {
  const { t } = useTranslation()
  const [prefs, setPrefs] = useState<WorktreePrefs>(PREFS_IDLE)
  const [stored, setStored] = useState<WorktreePrefs>(PREFS_IDLE)
  const [loaded, setLoaded] = useState(false)
  const [saving, setSaving] = useState(false)
  const [savedOk, setSavedOk] = useState(false)
  const [prefErr, setPrefErr] = useState<string | null>(null)

  const [groups, setGroups] = useState<WorktreeOverviewGroup[] | null>(null)
  const [listBusy, setListBusy] = useState(false)
  const [listErr, setListErr] = useState<string | null>(null)
  const [removing, setRemoving] = useState<string | null>(null)
  const [confirming, setConfirming] = useState<string | null>(null)
  const [listMsg, setListMsg] = useState<string | null>(null)

  useEffect(() => {
    apiFetch(`${API_BASE}/api/settings`)
      .then((r) => r.json())
      .then((d) => {
        const w = (d && d.settings && d.settings.worktree) || {}
        let n = Math.floor(Number(w.autoRemoveLimit))
        if (!Number.isFinite(n)) n = PREFS_IDLE.autoRemoveLimit
        n = Math.min(LIMIT_MAX, Math.max(LIMIT_MIN, n))
        const next: WorktreePrefs = {
          fetchUpstreamBeforeCreate: w.fetchUpstreamBeforeCreate === true,
          autoRemoveEnabled: w.autoRemoveEnabled !== false,
          autoRemoveLimit: n,
        }
        setPrefs(next); setStored(next)
      })
      .catch(() => setPrefErr(t('settingsPage.worktree.loadFailed', '读不到设置，先按当前默认显示')))
      .finally(() => setLoaded(true))
  }, [t])

  const refreshList = useCallback(async () => {
    setListBusy(true); setListErr(null)
    try {
      setGroups(await fetchWorktreeOverview(true))
    } catch {
      setListErr(t('settingsPage.worktree.listFailed', '暂时读不到隔离工作区'))
    } finally {
      setListBusy(false)
    }
  }, [t])

  useEffect(() => { void refreshList() }, [refreshList])

  const save = async () => {
    setSaving(true); setPrefErr(null)
    try {
      const r = await apiFetch(`${API_BASE}/api/settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ worktree: prefs }),
      })
      if (!r.ok) {
        const d = await r.json().catch(() => ({}))
        setPrefErr(d.error || t('settingsPage.saveFailed', '保存失败'))
      } else {
        setStored(prefs)
        setSavedOk(true)
        setTimeout(() => setSavedOk(false), 2000)
      }
    } catch {
      setPrefErr(t('settingsPage.saveFailedOffline', '保存失败，请检查后端是否运行中'))
    }
    setSaving(false)
  }

  const dirty = loaded && (
    prefs.fetchUpstreamBeforeCreate !== stored.fetchUpstreamBeforeCreate
    || prefs.autoRemoveEnabled !== stored.autoRemoveEnabled
    || prefs.autoRemoveLimit !== stored.autoRemoveLimit
  )

  const release = async (path: string, repo: string) => {
    setRemoving(path); setListMsg(null); setConfirming(null)
    try {
      const { keptBranch } = await releaseWorktree(path, repo)
      setListMsg(keptBranch
        ? t('settingsPage.worktree.releasedKept', '目录已清理，未合并的分支保留。')
        : t('settingsPage.worktree.releasedClean', '目录与分支都已清理。'))
      setGroups(await fetchWorktreeOverview(true))
    } catch (e: any) {
      setListMsg(e?.message || t('settingsPage.worktree.releaseFailed', '清理失败'))
    } finally {
      setRemoving(null)
    }
  }

  const total = (groups ?? []).reduce((n, g) => n + g.entries.length, 0)
  const keepOptions = KEEP_CHOICES.includes(prefs.autoRemoveLimit)
  ? KEEP_CHOICES
  : [...KEEP_CHOICES, prefs.autoRemoveLimit].sort((a, b) => a - b)

  const since = (ms: number): string => {
    if (!ms) return ''
    const sec = Math.max(0, (Date.now() - ms) / 1000)
    if (sec < 60) return t('settingsPage.worktree.justNow', { defaultValue: '刚刚' })
    if (sec < 3600) return t('settingsPage.worktree.minutesAgo', { defaultValue: '{{n}} 分钟前', n: Math.round(sec / 60) })
    if (sec < 86400) return t('settingsPage.worktree.hoursAgo', { defaultValue: '{{n}} 小时前', n: Math.round(sec / 3600) })
    if (sec < 86400 * 7) return t('settingsPage.worktree.daysAgo', { defaultValue: '{{n}} 天前', n: Math.round(sec / 86400) })
    return new Date(ms).toLocaleDateString()
  }

  return (
    <div className="space-y-6">
      <SettingGroup title={t('settingsPage.worktree.groupTitle', '并行任务')}>
        <SettingRow
          title={t('settingsPage.worktree.fetchTitle', '新建前先取最新代码')}
          description={t('settingsPage.worktree.fetchDesc',
            '新建隔离对话时，先把起点分支的远端更新取下来，从最新的代码分叉。离线或取不到时会直接用本地基线，不拦住创建。')}
          control={
            <Switch
              checked={prefs.fetchUpstreamBeforeCreate}
              disabled={!loaded || saving}
              aria-label={t('settingsPage.worktree.fetchTitle', '新建前先取最新代码')}
              onCheckedChange={(v) => setPrefs({ ...prefs, fetchUpstreamBeforeCreate: v })}
            />
          }
        />
        <SettingRow
          title={t('settingsPage.worktree.cleanupTitle', '自动清理旧的工作区')}
          description={t('settingsPage.worktree.cleanupDesc',
            '每次新建隔离对话后，按项目只保留最近若干份，更早的、已经没有对话在用的会自动清理。没提交的改动会先存档，分支不会被删。')}
          control={
            <Switch
              checked={prefs.autoRemoveEnabled}
              disabled={!loaded || saving}
              aria-label={t('settingsPage.worktree.cleanupTitle', '自动清理旧的工作区')}
              onCheckedChange={(v) => setPrefs({ ...prefs, autoRemoveEnabled: v })}
            />
          }
        />
        <SettingRow
          title={t('settingsPage.worktree.keepTitle', '每个项目保留份数')}
          description={t('settingsPage.worktree.keepDesc', '超出份数时，从最旧的那份开始清理。')}
          control={
            <Select
              value={String(prefs.autoRemoveLimit)}
              disabled={!loaded || saving || !prefs.autoRemoveEnabled}
              onValueChange={(v) => setPrefs({ ...prefs, autoRemoveLimit: Number(v) })}
            >
              <SelectTrigger className="w-[130px] h-9 text-xs" aria-label={t('settingsPage.worktree.keepTitle', '每个项目保留份数')}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {keepOptions.map((n) => (
                  <SelectItem key={n} value={String(n)} className="text-xs">
                    {t('settingsPage.worktree.keepValue', { defaultValue: '{{n}} 份', n })}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          }
        />
        <div className="px-4 sm:px-5 py-3 flex items-center justify-end gap-2 border-t border-border/30">
          {prefErr && <span className="text-xs text-destructive mr-auto">{prefErr}</span>}
          {savedOk && (
            <span className="text-xs text-emerald-600 dark:text-emerald-400 mr-auto flex items-center gap-1">
              <Check size={12} />
              {t('settingsPage.worktree.saved', '已保存，立即生效')}
            </span>
          )}
          <Button size="sm" className="h-8 text-xs" onClick={() => void save()} disabled={saving || !loaded || !dirty}>
            {saving && <Loader2 size={12} className="mr-1.5 animate-spin" />}
            {t('settingsPage.worktree.save', '保存工作区设置')}
          </Button>
        </div>
      </SettingGroup>

      <SettingGroup
        title={t('settingsPage.worktree.managedTitle', '已隔离的工作区')}
        description={t('settingsPage.worktree.managedDesc', '并行对话各自的那份代码，按项目归在这里。')}
      >
        <div className="px-4 sm:px-5 py-3 flex items-center gap-2">
          <span className="text-[11px] text-muted-foreground">
            {groups === null
              ? t('common.loading', '加载中…')
              : t('settingsPage.worktree.total', { defaultValue: '{{n}} 份 · {{m}} 个项目', n: total, m: groups.length })}
          </span>
          <Button
            variant="outline"
            size="sm"
            className="h-8 text-xs ml-auto rounded-lg"
            onClick={() => { void refreshList() }}
            disabled={listBusy}
          >
            <RefreshCw size={12} className={cn('mr-1.5', listBusy && 'animate-spin')} />
            {t('settingsPage.worktree.refresh', '刷新')}
          </Button>
        </div>

        {listErr && (
          <div className="px-4 sm:px-5 pb-3 flex items-center gap-2">
            <p className="text-[11px] text-destructive flex-1">{listErr}</p>
            <Button variant="outline" size="sm" className="h-7 text-xs" onClick={() => { void refreshList() }}>
              {t('settingsPage.worktree.retry', '重试')}
            </Button>
          </div>
        )}

        {listMsg && (
          <p className="px-4 sm:px-5 pb-3 text-[11px] text-muted-foreground">{listMsg}</p>
        )}

        {!listErr && groups !== null && total === 0 && (
          <div className="px-4 py-9 text-center space-y-2">
            <FolderGit2 size={22} className="mx-auto text-muted-foreground/50" />
            <p className="text-xs font-medium text-foreground">
              {t('settingsPage.worktree.emptyTitle', '还没有隔离的工作区')}
            </p>
            <p className="text-[11px] text-muted-foreground leading-relaxed max-w-sm mx-auto">
              {t('settingsPage.worktree.emptyDesc',
                '新建一个隔离对话后，它的那份代码会出现在这里，包括分支、基线和还没提交的改动。')}
            </p>
          </div>
        )}

        {(groups ?? []).map((g) => (
          <div key={g.repo} className="px-4 sm:px-5 py-3.5 space-y-2 border-t border-border/30">
            <div className="flex items-center gap-2 min-w-0">
              <FolderGit2 className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              <span className="text-xs font-semibold text-foreground truncate" title={g.repo}>
                {folderName(g.repo)}
              </span>
              {g.repoBranch && (
                <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-muted/60 text-muted-foreground shrink-0">
                  {g.repoBranch}
                </span>
              )}
              <span className="ml-auto text-[10px] text-muted-foreground shrink-0">
                {t('settingsPage.worktree.groupCount', { defaultValue: '{{n}} 份', n: g.entries.length })}
              </span>
            </div>
            {(g.operation || g.repoDirty) && (
              <p className="flex items-start gap-1.5 text-[11px] text-warning leading-relaxed">
                <AlertTriangle size={12} className="mt-0.5 shrink-0" />
                {g.operation
                  ? t('settingsPage.worktree.busy', { defaultValue: '这个项目正在{{op}}中，暂时合不回去。', op: g.operation })
                  : t('settingsPage.worktree.projectDirty', '项目目录里有未提交的改动。')}
              </p>
            )}
            <div className="rounded-xl border border-border/50 divide-y divide-border/40 overflow-hidden">
              {g.entries.map((e) => {
                const removable = e.orphan || !e.exists
                return (
                  <div key={e.path} className="px-3 py-2.5 flex items-start gap-3">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <GitBranch className="h-3 w-3 shrink-0 text-muted-foreground" />
                        <span
                          className={cn('text-[11px] font-mono truncate', e.exists ? 'text-foreground' : 'text-muted-foreground')}
                          title={e.path}
                        >
                          {e.branch || folderName(e.path)}
                        </span>
                        {e.orphan && (
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-muted text-muted-foreground shrink-0">
                            {t('settingsPage.worktree.orphan', '已无对话使用')}
                          </span>
                        )}
                      </div>
                      <p className="text-[11px] text-muted-foreground truncate">
                        {e.title || t('settingsPage.worktree.unnamed', '未命名对话')}
                      </p>
                      <div className="flex items-center gap-2 flex-wrap text-[10px] text-muted-foreground">
                        <span>{t('settingsPage.worktree.base', { defaultValue: '基线 {{b}}', b: e.base || '—' })}</span>
                        {e.ahead > 0 && (
                          <span className="text-success">
                            {t('settingsPage.worktree.ahead', { defaultValue: '领先 {{n}} 个提交', n: e.ahead })}
                          </span>
                        )}
                        {e.dirtyCount > 0 && (
                          <span className="text-warning">
                            {t('settingsPage.worktree.dirty', { defaultValue: '{{n}} 处未提交', n: e.dirtyCount })}
                          </span>
                        )}
                        {!e.exists && (
                          <span className="text-warning">
                            {t('settingsPage.worktree.gone', '目录已不存在，改动仍在分支上')}
                          </span>
                        )}
                        {e.createdAtMs > 0 && <span className="ml-auto">{since(e.createdAtMs)}</span>}
                      </div>
                    </div>
                    <div className="shrink-0">
                      {removable ? (
                        confirming === e.path ? (
                          <div className="flex items-center gap-1.5">
                            <Button
                              variant="destructive"
                              size="sm"
                              className="h-7 text-[11px] px-2.5"
                              onClick={() => { void release(e.path, g.repo) }}
                              disabled={removing !== null}
                            >
                              {removing === e.path && <Loader2 size={11} className="mr-1 animate-spin" />}
                              {t('settingsPage.worktree.confirm', '确认清理')}
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              className="h-7 text-[11px] px-2"
                              onClick={() => setConfirming(null)}
                            >
                              <X size={11} className="mr-1" />
                              {t('common.cancel', '取消')}
                            </Button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setConfirming(e.path)}
                            className="text-[11px] px-2 py-1 rounded-md bg-muted text-muted-foreground hover:bg-muted/70 transition-colors flex items-center gap-1 cursor-pointer"
                          >
                            <X size={11} />
                            {t('settingsPage.worktree.release', '清理')}
                          </button>
                        )
                      ) : (
                        <span
                          className="text-[10px] text-muted-foreground/60"
                          title={t('settingsPage.worktree.inUseHint', '这个对话还在用，不能清理')}
                        >
                          {t('settingsPage.worktree.inUse', '使用中')}
                        </span>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
        ))}
      </SettingGroup>
    </div>
  )
}
