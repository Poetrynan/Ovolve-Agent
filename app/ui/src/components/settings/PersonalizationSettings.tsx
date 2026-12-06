/**
 * ZCode-like personalization: edit workspace USER.md (user profile / preferences).
 * Draft survives unmount via module-level store so a failed save can be retried.
 */
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { create } from 'zustand'
import { User, Loader2, Save } from 'lucide-react'
import { API_BASE, apiFetch } from '@lib/api'
import { Button } from '@components/ui/button'
import { SettingGroup, SettingRow } from '@components/settings/SettingRow'

interface DraftState {
  baseline: string
  draft: string
  filePath: string
  activeFile: string
  loaded: boolean
  setLoaded: (file: string, content: string, filePath: string) => void
  setDraft: (content: string) => void
  markSaved: (content: string) => void
}

const useDraft = create<DraftState>((set, get) => ({
  baseline: '',
  draft: '',
  filePath: '',
  activeFile: 'USER.md',
  loaded: false,
  setLoaded: (file, content, filePath) => {
    const sameFile = get().activeFile === file
    const dirty = sameFile && get().draft !== get().baseline && get().loaded
    set({
      activeFile: file,
      baseline: content,
      draft: dirty && get().baseline === content ? get().draft : content,
      filePath,
      loaded: true,
    })
  },
  setDraft: (content) => set({ draft: content }),
  markSaved: (content) => set({ baseline: content, draft: content }),
}))

type IdentityFile = 'USER.md' | 'SOUL.md' | 'IDENTITY.md'

export function PersonalizationSettings() {
  const { t } = useTranslation()
  const { baseline, draft, filePath, loaded, setLoaded, setDraft, markSaved } = useDraft()
  const [file, setFile] = useState<IdentityFile>('USER.md')
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError(null)
    apiFetch(`${API_BASE}/api/identity?file=${encodeURIComponent(file)}`)
      .then(async (r) => {
        const d = await r.json().catch(() => ({}))
        if (!r.ok) throw new Error(d?.error || `HTTP ${r.status}`)
        if (!cancelled) setLoaded(file, String(d.content ?? ''), String(d.path ?? ''))
      })
      .catch((e: any) => {
        if (!cancelled) setError(e?.message || String(e))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => { cancelled = true }
  }, [file, setLoaded])

  const dirty = draft !== baseline
  const save = async () => {
    setSaving(true)
    setError(null)
    try {
      const r = await apiFetch(`${API_BASE}/api/identity`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ file, content: draft }),
      })
      const d = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(d?.error || `HTTP ${r.status}`)
      markSaved(String(d.content ?? draft))
    } catch (e: any) {
      setError(e?.message || String(e))
    } finally {
      setSaving(false)
    }
  }

  return (
    <SettingGroup
      title={t('settingsPage.personalizationTitle', '个性化')}
      description={t(
        'settingsPage.personalizationDesc',
        '写入工作区 USER.md / SOUL.md：告诉 Agent 你是谁、它该如何行事。',
      )}
    >
      <div className="px-4 sm:px-5 pt-3 flex items-center gap-2">
        {(['USER.md', 'SOUL.md', 'IDENTITY.md'] as IdentityFile[]).map((f) => (
          <button
            key={f}
            type="button"
            onClick={() => setFile(f)}
            className={
              file === f
                ? 'h-7 px-2.5 rounded-lg text-[11px] font-semibold bg-card border border-border/60 shadow-2xs'
                : 'h-7 px-2.5 rounded-lg text-[11px] text-muted-foreground hover:text-foreground hover:bg-muted/40'
            }
          >
            {f}
          </button>
        ))}
      </div>
      <SettingRow
        icon={User}
        title={
          file === 'USER.md'
            ? t('settingsPage.personalizationEditorTitle', '用户画像 (USER.md)')
            : file === 'SOUL.md'
              ? t('settingsPage.soulEditorTitle', '人格与原则 (SOUL.md)')
              : t('settingsPage.identityEditorTitle', 'Agent 身份 (IDENTITY.md)')
        }
        description={
          filePath
            ? t('settingsPage.personalizationPath', '文件：{{path}}', { path: filePath })
            : t('settingsPage.personalizationPathPending', '加载工作区画像…')
        }
        control={
          <Button
            size="sm"
            className="h-8 text-xs gap-1.5"
            disabled={!dirty || saving || loading}
            onClick={() => void save()}
          >
            {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
            {t('common.save', '保存')}
          </Button>
        }
      />
      <div className="px-4 sm:px-5 pb-4 space-y-2">
        {error && (
          <div className="text-xs text-destructive rounded-lg border border-destructive/25 bg-destructive/10 px-3 py-2">
            {error}
          </div>
        )}
        {loading ? (
          <div className="flex items-center gap-2 text-xs text-muted-foreground py-6 justify-center">
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
            {t('common.loading', '加载中…')}
          </div>
        ) : (
          <textarea
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            rows={14}
            spellCheck={false}
            className="w-full rounded-xl border border-border/60 bg-background/80 px-3 py-2.5 text-xs font-mono leading-relaxed resize-y focus:outline-none focus:ring-1 focus:ring-ring/40 min-h-[220px]"
            aria-label={file}
          />
        )}
        <div className="flex items-center justify-between text-[10px] text-muted-foreground font-mono">
          <span>{dirty ? t('settingsPage.personalizationDirty', '有未保存修改') : t('settingsPage.personalizationClean', '已与磁盘一致')}</span>
          <span>{draft.length} chars</span>
        </div>
      </div>
    </SettingGroup>
  )
}
