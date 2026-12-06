/**
 * PluginsPanel — the 插件 tab of the Capabilities page.
 *
 * A plugin is a bundle (a directory + plugin.json) that contributes skills and
 * sub-agents under one identity and one on/off switch. Supports browsing
 * installed plugins, installing local directories, and browsing curated plugins
 * from `/api/skills/marketplace?type=plugin`.
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  Blocks, Plus, Loader2, AlertTriangle, Trash2, Sparkles, Bot, PackageOpen,
  FolderOpen, FileCode, UploadCloud, ShieldCheck, Search, X, Store, Download,
  CheckCircle2, Scale, ExternalLink, Archive, RotateCcw, ChevronDown, ChevronUp,
} from 'lucide-react'
import { usePluginStore, type Plugin } from '@store/pluginStore'
import { Button } from '@components/ui/button'
import { Input } from '@components/ui/input'
import { Switch } from '@components/ui/switch'
import { Badge } from '@components/ui/badge'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@components/ui/dialog'
import { cn } from '@/lib/utils'
import { API_BASE, apiFetch } from '@lib/api'
import { LicenseAttributionBlock } from './LicenseAttributionBlock'

type PluginStatusFilter = 'all' | 'enabled' | 'disabled' | 'broken'

interface StorePluginItem {
  id: string
  name: string
  title?: string
  description?: string
  category?: string
  author?: string
  license?: string
  licenseSource?: string
  source?: string
  commitSha?: string
  archived?: boolean
  provenance?: string
  type?: string
}

function PluginResourceRow({
  plugin,
  onSelect,
  onDelete,
}: {
  plugin: Plugin
  onSelect: (p: Plugin) => void
  onDelete: (p: Plugin) => void
}) {
  const { t } = useTranslation()
  const { setEnabled } = usePluginStore()
  const enabled = plugin.status !== 'disabled'
  const broken = plugin.status === 'broken'

  return (
    <div
      className={cn(
        'grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-3 px-4 py-3 transition-colors hover:bg-muted/35',
        broken && 'bg-destructive/5',
        !enabled && !broken && 'opacity-65 bg-muted/15',
      )}
    >
      <div
        className={cn(
          'w-9 h-9 rounded-xl flex items-center justify-center shrink-0 border',
          broken
            ? 'bg-destructive/10 border-destructive/30 text-destructive'
            : enabled
            ? 'bg-purple-500/10 border-purple-500/20 text-purple-600 dark:text-purple-400'
            : 'bg-muted border-border/40 text-muted-foreground',
        )}
        aria-hidden="true"
      >
        <Blocks className="w-4 h-4" />
      </div>

      <div
        role="button"
        tabIndex={0}
        onClick={() => onSelect(plugin)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            onSelect(plugin)
          }
        }}
        className="min-w-0 cursor-pointer rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <div className="flex items-center gap-1.5 flex-wrap min-w-0">
          <span className="text-[13px] font-semibold text-foreground truncate">
            {plugin.name}
          </span>
          {plugin.version && (
            <span className="text-[10px] font-mono text-muted-foreground/75">
              v{plugin.version}
            </span>
          )}
          {plugin.apiVersion && (
            <span
              className="text-[9px] font-mono text-muted-foreground/70 px-1 py-px rounded border border-border/40"
              title={t('capabilitiesPage.plugins.apiVersionHint',
                '这个插件按宿主接口的 v{{v}} 规范编写', { v: plugin.apiVersion })}
            >
              API v{plugin.apiVersion}
            </span>
          )}
          {broken ? (
            <Badge variant="outline" className="text-[9px] font-semibold px-1.5 py-0 rounded-md bg-destructive/15 text-destructive border-destructive/30">
              {t('capabilitiesPage.plugins.broken')}
            </Badge>
          ) : !enabled ? (
            <Badge variant="outline" className="text-[9px] font-semibold px-1.5 py-0 rounded-md bg-muted text-muted-foreground border-border/50">
              已停用
            </Badge>
          ) : null}
        </div>
        <div className="mt-0.5 flex items-center gap-3 min-w-0">
          <p className="text-xs text-muted-foreground truncate flex-1">
            {plugin.error ? plugin.error : (plugin.description || '暂无描述')}
          </p>
          <div className="hidden sm:flex items-center gap-2 shrink-0 text-[10px] font-mono text-muted-foreground/80">
            <span className="inline-flex items-center gap-1">
              <Sparkles className="w-3 h-3 text-amber-500" />
              {plugin.skills.length}
            </span>
            <span className="inline-flex items-center gap-1">
              <Bot className="w-3 h-3 text-sky-500" />
              {plugin.subagents.length}
            </span>
          </div>
        </div>
      </div>

      <div className="shrink-0 flex items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
        <Switch
          checked={enabled}
          onCheckedChange={(v) => setEnabled(plugin.name, v)}
          aria-label={t('capabilitiesPage.plugins.toggle')}
        />
        <button
          type="button"
          onClick={() => onDelete(plugin)}
          aria-label="卸载插件"
          title={enabled ? '停用并从 AI 运行时卸载' : '已停用'}
          className="p-1.5 rounded-lg text-muted-foreground hover:text-destructive hover:bg-destructive/10 transition-colors cursor-pointer"
        >
          <Trash2 className="w-3.5 h-3.5" />
        </button>
      </div>
    </div>
  )
}

export function PluginsPanel({ installTrigger = 0 }: { installTrigger?: number } = {}) {
  const { t } = useTranslation()
  const { plugins, loaded, loading, error, fetchPlugins, importPlugin, setEnabled } = usePluginStore()
  const [activeView, setActiveView] = useState<'installed' | 'store'>('installed')
  const [searchQuery, setSearchQuery] = useState('')
  const [statusFilter, setStatusFilter] = useState<PluginStatusFilter>('all')
  const [installPanelOpen, setInstallPanelOpen] = useState(false)
  const [path, setPath] = useState('')
  const [importing, setImporting] = useState(false)
  const [isDragging, setIsDragging] = useState(false)
  const [selectedPlugin, setSelectedPlugin] = useState<Plugin | null>(null)
  const [pluginToDelete, setPluginToDelete] = useState<Plugin | null>(null)
  const [uninstalling, setUninstalling] = useState(false)

  // Plugin catalog (store) state
  const [storeItems, setStoreItems] = useState<StorePluginItem[]>([])
  const [storeLoading, setStoreLoading] = useState(false)
  const [storeError, setStoreError] = useState<string | null>(null)
  const [installingId, setInstallingId] = useState<string | null>(null)
  const [selectedStoreItem, setSelectedStoreItem] = useState<StorePluginItem | null>(null)

  useEffect(() => {
    if (!loaded) void fetchPlugins()
  }, [loaded, fetchPlugins])

  const fetchStore = useCallback(async (q?: string) => {
    setStoreLoading(true)
    setStoreError(null)
    try {
      const qs = new URLSearchParams({ type: 'plugin' })
      if (q && q.trim()) qs.set('q', q.trim())
      const res = await apiFetch(`${API_BASE}/api/skills/marketplace?${qs.toString()}`)
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const data = await res.json()
      setStoreItems(Array.isArray(data?.catalog) ? data.catalog : [])
    } catch (e: unknown) {
      setStoreError(e instanceof Error ? e.message : String(e))
    } finally {
      setStoreLoading(false)
    }
  }, [])

  useEffect(() => {
    if (activeView === 'store') {
      void fetchStore(searchQuery)
    }
  }, [activeView, fetchStore])

  const handleInstallStorePlugin = async (item: StorePluginItem) => {
    setInstallingId(item.id)
    setStoreError(null)
    try {
      const res = await apiFetch(`${API_BASE}/api/skills/marketplace/install`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ skill_id: item.id }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok || !data?.ok) {
        throw new Error(data?.error || '安装失败')
      }
      await fetchPlugins()
    } catch (e: unknown) {
      setStoreError(e instanceof Error ? e.message : String(e))
    } finally {
      setInstallingId(null)
    }
  }

  const handlePickDirectory = async () => {
    try {
      const p = await (window as any).electronAPI?.invoke('file:pickDirectory')
      if (p) {
        setPath(p)
      }
    } catch {
      // ignore
    }
  }

  const handlePickFile = async () => {
    try {
      const p = await (window as any).electronAPI?.invoke('file:pickFile', [
        { name: 'Plugin Manifest (plugin.json)', extensions: ['json'] },
        { name: 'All Files (*.*)', extensions: ['*'] },
      ])
      if (p) {
        const dir = p.replace(/[/\\][^/\\]+$/, '')
        setPath(dir || p)
      }
    } catch {
      // ignore
    }
  }

  useEffect(() => {
    if (installTrigger > 0) {
      setActiveView('installed')
      setInstallPanelOpen(true)
      void handlePickDirectory()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [installTrigger])

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault()
    setIsDragging(false)
    const file = e.dataTransfer.files?.[0]
    if (file && (file as any).path) {
      let p = (file as any).path
      if (p.endsWith('plugin.json')) {
        p = p.replace(/[/\\][^/\\]+$/, '')
      }
      setPath(p)
    }
  }

  const doImport = async () => {
    if (!path.trim()) return
    setImporting(true)
    const ok = await importPlugin(path.trim())
    setImporting(false)
    if (ok) setPath('')
  }

  const statusCounts = useMemo(() => {
    let enabled = 0
    let disabled = 0
    let broken = 0
    for (const p of plugins) {
      if (p.status === 'broken') broken += 1
      else if (p.status === 'disabled') disabled += 1
      else enabled += 1
    }
    return { all: plugins.length, enabled, disabled, broken }
  }, [plugins])

  const filteredPlugins = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    return plugins.filter((p) => {
      if (statusFilter === 'enabled' && (p.status === 'disabled' || p.status === 'broken')) return false
      if (statusFilter === 'disabled' && p.status !== 'disabled') return false
      if (statusFilter === 'broken' && p.status !== 'broken') return false
      if (!q) return true
      return (
        p.name.toLowerCase().includes(q) ||
        (p.description || '').toLowerCase().includes(q) ||
        p.skills.some((s) => s.toLowerCase().includes(q)) ||
        p.subagents.some((s) => s.toLowerCase().includes(q))
      )
    })
  }, [plugins, searchQuery, statusFilter])

  const showInstallBox = installPanelOpen || plugins.length === 0

  return (
    <div className="space-y-4">
      {/* Unified Toolbar: Search + Installed/Catalog Toggle + Local Install Toggle */}
      <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5">
        <div className="relative flex-1 min-w-0">
          <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground/60" />
          <Input
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && activeView === 'store') void fetchStore(searchQuery)
            }}
            placeholder={
              activeView === 'installed'
                ? t('capabilitiesPage.plugins.searchInstalled', '搜索已安装插件、技能或子智能体...')
                : t('capabilitiesPage.plugins.searchStore', '搜索插件目录...')
            }
            className="pl-9 pr-8 rounded-xl bg-card/70 border-border/50 text-xs h-9 shadow-2xs"
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => setSearchQuery('')}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>

        <div className="flex items-center p-0.5 rounded-xl bg-muted/40 border border-border/40 shrink-0">
          <button
            type="button"
            onClick={() => setActiveView('installed')}
            className={cn(
              'px-3 py-1.5 rounded-lg text-xs font-semibold transition-all select-none cursor-pointer whitespace-nowrap',
              activeView === 'installed'
                ? 'bg-background text-foreground shadow-xs'
                : 'text-muted-foreground hover:text-foreground',
            )}
          >
            {t('capabilitiesPage.plugins.tabInstalled', '已安装')} ({plugins.length})
          </button>
          <button
            type="button"
            onClick={() => setActiveView('store')}
            className={cn(
              'px-3 py-1.5 rounded-lg text-xs font-semibold transition-all select-none cursor-pointer whitespace-nowrap flex items-center gap-1.5',
              activeView === 'store'
                ? 'bg-background text-foreground shadow-xs'
                : 'text-muted-foreground hover:text-foreground',
            )}
          >
            <Store className="w-3.5 h-3.5" />
            {t('capabilitiesPage.plugins.tabStore', '插件目录')}
          </button>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <Button
            variant="outline"
            size="sm"
            onClick={() => (activeView === 'installed' ? void fetchPlugins() : void fetchStore(searchQuery))}
            className="rounded-xl px-2.5 h-8 text-xs border-border/50 bg-card/70 text-muted-foreground hover:text-foreground"
            title={t('common.refresh', '刷新')}
          >
            <RotateCcw className={cn('w-3.5 h-3.5', (loading || storeLoading) && 'animate-spin')} />
          </Button>
          {activeView === 'installed' && plugins.length > 0 && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => setInstallPanelOpen((v) => !v)}
              className="rounded-xl px-3 h-8 text-xs border-border/60 bg-card/70 gap-1.5"
            >
              <PackageOpen className="w-3.5 h-3.5" />
              <span>{t('capabilitiesPage.plugins.localInstallToggle', '本地导入')}</span>
              {installPanelOpen ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
            </Button>
          )}
        </div>
      </div>

      {activeView === 'installed' ? (
        <div className="space-y-3.5">
          {/* Status Filter Pills */}
          {plugins.length > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-2 px-0.5">
              <div className="flex flex-wrap items-center gap-1 p-0.5 rounded-xl bg-muted/40 border border-border/40">
                {([
                  { id: 'all', label: '全部' },
                  { id: 'enabled', label: '已启用' },
                  { id: 'disabled', label: '已停用' },
                  ...(statusCounts.broken > 0 ? [{ id: 'broken' as const, label: '异常' }] : []),
                ] as Array<{ id: PluginStatusFilter; label: string }>).map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setStatusFilter(opt.id)}
                    className={cn(
                      'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[11px] font-medium transition-colors cursor-pointer select-none',
                      statusFilter === opt.id
                        ? 'bg-background text-foreground shadow-2xs font-semibold'
                        : 'text-muted-foreground hover:text-foreground',
                    )}
                  >
                    <span>{opt.label}</span>
                    <span className="text-[10px] font-mono tabular-nums opacity-70">
                      {statusCounts[opt.id]}
                    </span>
                  </button>
                ))}
              </div>
              <span className="text-[11px] font-mono text-muted-foreground">
                {statusCounts.enabled} / {plugins.length} 已启用
              </span>
            </div>
          )}

          {/* Collapsible Install-from-path / Folder Picker / Drag-Drop */}
          {showInstallBox && (
            <div className="p-4 rounded-2xl border border-border bg-card space-y-3.5 shadow-2xs">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <PackageOpen className="w-4 h-4 text-muted-foreground" />
                  <h3 className="text-sm font-bold text-foreground">{t('capabilitiesPage.plugins.installTitle')}</h3>
                </div>
                <span className="text-[11px] text-muted-foreground">
                  支持点击选择或直接拖入插件目录
                </span>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <button
                  type="button"
                  onClick={handlePickDirectory}
                  className="flex items-center gap-3 p-3 rounded-xl border border-dashed border-border hover:border-foreground/40 bg-muted/20 hover:bg-muted/40 transition-all group cursor-pointer text-left shadow-2xs"
                >
                  <div className="w-9 h-9 rounded-lg bg-muted text-foreground flex items-center justify-center shrink-0 group-hover:scale-105 transition-transform border border-border">
                    <FolderOpen className="w-4.5 h-4.5" />
                  </div>
                  <div className="min-w-0">
                    <div className="text-xs font-bold text-foreground">选择插件目录</div>
                    <div className="text-[10.5px] text-muted-foreground truncate">包含 plugin.json 的文件夹</div>
                  </div>
                </button>

                <button
                  type="button"
                  onClick={handlePickFile}
                  className="flex items-center gap-3 p-3 rounded-xl border border-dashed border-border hover:border-foreground/40 bg-muted/20 hover:bg-muted/40 transition-all group cursor-pointer text-left shadow-2xs"
                >
                  <div className="w-9 h-9 rounded-lg bg-muted text-foreground flex items-center justify-center shrink-0 group-hover:scale-105 transition-transform border border-border">
                    <FileCode className="w-4.5 h-4.5" />
                  </div>
                  <div className="min-w-0">
                    <div className="text-xs font-bold text-foreground">选择 plugin.json</div>
                    <div className="text-[10.5px] text-muted-foreground truncate">自动定位插件所在根目录</div>
                  </div>
                </button>
              </div>

              <div
                onDragOver={(e) => {
                  e.preventDefault()
                  setIsDragging(true)
                }}
                onDragLeave={() => setIsDragging(false)}
                onDrop={handleDrop}
                className={cn(
                  'p-2.5 rounded-xl border transition-all space-y-2',
                  isDragging ? 'border-foreground bg-muted/40' : 'border-border bg-muted/20',
                )}
              >
                <div className="flex items-center justify-between text-[11px] font-medium text-muted-foreground px-1">
                  <span className="flex items-center gap-1.5">
                    <UploadCloud className="w-3.5 h-3.5 text-muted-foreground" />
                    <span>已选路径（支持直接拖入文件/文件夹，亦可粘贴）：</span>
                  </span>
                  {path && (
                    <button
                      type="button"
                      onClick={() => setPath('')}
                      className="text-muted-foreground hover:text-foreground text-[10.5px] hover:underline cursor-pointer"
                    >
                      清空
                    </button>
                  )}
                </div>
                <div className="flex gap-2">
                  <Input
                    value={path}
                    onChange={(e) => setPath(e.target.value)}
                    placeholder="点击上方按钮选择目录，或拖拽插件目录/文件至此处..."
                    onKeyDown={(e) => e.key === 'Enter' && doImport()}
                    className="rounded-xl bg-background border-border text-xs h-9 font-mono"
                  />
                  <Button
                    onClick={doImport}
                    disabled={!path.trim() || importing}
                    className="rounded-xl px-5 font-semibold text-xs bg-foreground hover:bg-foreground/90 text-background shrink-0 h-9"
                  >
                    {importing
                      ? <><Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" /> {t('capabilitiesPage.plugins.installing')}</>
                      : <><Plus className="h-3.5 w-3.5 mr-1.5" /> {t('capabilitiesPage.plugins.installBtn')}</>}
                  </Button>
                </div>
              </div>

              <p className="text-[10px] text-muted-foreground/70 leading-relaxed">
                {t('capabilitiesPage.plugins.installHint')}
              </p>
              {error && (
                <p className="text-xs text-destructive flex items-center gap-1.5">
                  <AlertTriangle className="h-3.5 w-3.5" /> {error}
                </p>
              )}
            </div>
          )}

          {loading && plugins.length === 0 ? (
            <div className="flex items-center justify-center py-10 text-muted-foreground">
              <Loader2 className="w-5 h-5 animate-spin text-foreground" />
            </div>
          ) : plugins.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-border bg-card/40 px-6 py-10 text-center space-y-3">
              <div className="w-11 h-11 rounded-2xl bg-muted flex items-center justify-center mx-auto text-muted-foreground border border-border">
                <Blocks className="w-5 h-5" />
              </div>
              <h4 className="text-sm font-bold text-foreground">{t('capabilitiesPage.plugins.emptyTitle')}</h4>
              <p className="text-xs text-muted-foreground max-w-md mx-auto leading-relaxed">
                {t('capabilitiesPage.plugins.emptyHint')}
              </p>
              <Button
                variant="outline"
                size="sm"
                onClick={() => setActiveView('store')}
                className="rounded-xl text-xs gap-1.5"
              >
                <Store className="w-3.5 h-3.5" />
                <span>浏览插件目录</span>
              </Button>
            </div>
          ) : filteredPlugins.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-border bg-card/40 px-6 py-10 text-center space-y-2">
              <p className="text-xs font-medium text-foreground">没有匹配的已安装插件</p>
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  setSearchQuery('')
                  setStatusFilter('all')
                }}
                className="rounded-xl text-xs"
              >
                重置筛选
              </Button>
            </div>
          ) : (
            <div className="rounded-2xl border border-border/70 bg-card overflow-hidden divide-y divide-border/40 shadow-2xs">
              {filteredPlugins.map((p) => (
                <PluginResourceRow
                  key={p.name}
                  plugin={p}
                  onSelect={setSelectedPlugin}
                  onDelete={setPluginToDelete}
                />
              ))}
            </div>
          )}
        </div>
      ) : (
        /* ── Plugin Catalog (Store) View ── */
        <div className="space-y-3">
          {storeError && (
            <div className="p-3 rounded-xl bg-destructive/10 border border-destructive/30 text-destructive text-xs flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>{storeError}</span>
            </div>
          )}

          {storeLoading ? (
            <div className="py-12 text-center text-muted-foreground flex flex-col items-center gap-2">
              <Loader2 className="w-5 h-5 animate-spin text-foreground" />
              <span className="text-xs">加载插件目录...</span>
            </div>
          ) : storeItems.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-border bg-card/40 px-6 py-10 text-center space-y-2">
              <p className="text-xs font-medium text-foreground">暂无匹配的目录插件</p>
              <p className="text-[11px] text-muted-foreground">
                也可以切回「已安装」通过本地目录导入包含 plugin.json 的插件包。
              </p>
            </div>
          ) : (
            <div className="rounded-2xl border border-border/70 bg-card overflow-hidden divide-y divide-border/40 shadow-2xs">
              {storeItems.map((item) => {
                const isInstalled = plugins.some((p) => p.name === item.name || p.name === item.id)
                const isInstalling = installingId === item.id
                return (
                  <div
                    key={item.id}
                    className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-3 px-4 py-3 transition-colors hover:bg-muted/35"
                  >
                    <div className="w-9 h-9 rounded-xl bg-purple-500/10 border border-purple-500/20 text-purple-600 dark:text-purple-400 flex items-center justify-center shrink-0">
                      <Blocks className="w-4 h-4" />
                    </div>
                    <div
                      role="button"
                      tabIndex={0}
                      onClick={() => setSelectedStoreItem(item)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault()
                          setSelectedStoreItem(item)
                        }
                      }}
                      className="min-w-0 cursor-pointer"
                    >
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="text-[13px] font-semibold text-foreground truncate">
                          {item.title || item.name}
                        </span>
                        {item.category && (
                          <Badge variant="outline" className="text-[9px] px-1.5 py-0 text-muted-foreground">
                            {item.category}
                          </Badge>
                        )}
                        {item.license && (
                          <span className="inline-flex items-center gap-0.5 text-[10px] font-mono text-muted-foreground/80">
                            <Scale className="w-2.5 h-2.5" />
                            {String(item.license).split(' (')[0]}
                          </span>
                        )}
                        {item.archived && (
                          <span className="inline-flex items-center gap-0.5 text-[10px] text-amber-600 dark:text-amber-400">
                            <Archive className="w-2.5 h-2.5" />
                            已归档
                          </span>
                        )}
                        {item.commitSha && (
                          <span className="text-[10px] font-mono text-muted-foreground/60">
                            @{String(item.commitSha).slice(0, 7)}
                          </span>
                        )}
                      </div>
                      <p className="mt-0.5 text-xs text-muted-foreground truncate">
                        {item.description || '暂无描述'}
                      </p>
                    </div>
                    <div className="shrink-0">
                      {isInstalled ? (
                        <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-600 dark:text-emerald-400 bg-emerald-500/10 px-2.5 py-1 rounded-xl border border-emerald-500/25">
                          <CheckCircle2 className="w-3.5 h-3.5" />
                          已安装
                        </span>
                      ) : (
                        <Button
                          size="sm"
                          disabled={isInstalling || item.provenance === 'unknown'}
                          onClick={() => void handleInstallStorePlugin(item)}
                          className="h-7.5 rounded-xl px-3 text-[11px] font-semibold bg-foreground text-background hover:bg-foreground/90"
                        >
                          {isInstalling ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin mr-1" />
                          ) : (
                            <Download className="w-3.5 h-3.5 mr-1" />
                          )}
                          <span>{isInstalling ? '安装中' : '安装'}</span>
                        </Button>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      )}

      {/* Store Plugin Detail Dialog */}
      <Dialog open={!!selectedStoreItem} onOpenChange={(open) => !open && setSelectedStoreItem(null)}>
        <DialogContent className="sm:max-w-lg rounded-2xl p-6">
          {selectedStoreItem && (
            <>
              <DialogHeader>
                <DialogTitle className="flex items-center gap-2 text-base font-bold">
                  <Blocks className="w-4 h-4 text-purple-500" />
                  <span>{selectedStoreItem.title || selectedStoreItem.name}</span>
                </DialogTitle>
                <DialogDescription className="text-xs leading-relaxed">
                  {selectedStoreItem.description || '暂无描述信息'}
                </DialogDescription>
              </DialogHeader>
              <div className="space-y-3 py-2 text-xs">
                <LicenseAttributionBlock
                  license={selectedStoreItem.license}
                  licenseSource={selectedStoreItem.licenseSource}
                  author={selectedStoreItem.author}
                  upstream={selectedStoreItem.source}
                  upstreamHref={selectedStoreItem.source ? `https://${selectedStoreItem.source}` : undefined}
                  commitSha={selectedStoreItem.commitSha}
                  archived={selectedStoreItem.archived}
                />
                {selectedStoreItem.source && (
                  <a
                    href={`https://${selectedStoreItem.source}`}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1.5 text-xs font-mono text-primary hover:underline"
                  >
                    <span>{selectedStoreItem.source}</span>
                    <ExternalLink className="w-3 h-3" />
                  </a>
                )}
              </div>
              <DialogFooter className="flex justify-end gap-2">
                <Button variant="outline" size="sm" className="rounded-xl text-xs" onClick={() => setSelectedStoreItem(null)}>
                  关闭
                </Button>
                {!plugins.some((p) => p.name === selectedStoreItem.name || p.name === selectedStoreItem.id) && (
                  <Button
                    size="sm"
                    disabled={installingId === selectedStoreItem.id || selectedStoreItem.provenance === 'unknown'}
                    onClick={() => void handleInstallStorePlugin(selectedStoreItem)}
                    className="rounded-xl text-xs font-semibold bg-foreground text-background"
                  >
                    {installingId === selectedStoreItem.id ? <Loader2 className="w-3.5 h-3.5 animate-spin mr-1" /> : <Download className="w-3.5 h-3.5 mr-1" />}
                    <span>安装插件</span>
                  </Button>
                )}
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>

      {/* Plugin Detail Dialog */}
      <Dialog open={!!selectedPlugin} onOpenChange={(open) => { if (!open) setSelectedPlugin(null) }}>
        <DialogContent className="sm:max-w-xl max-h-[85vh] flex flex-col p-6 overflow-hidden">
          {selectedPlugin && (
            <>
              <DialogHeader className="space-y-2 pb-2">
                <div className="flex items-center gap-2">
                  <div className="w-8 h-8 rounded-xl bg-purple-500/15 text-purple-600 dark:text-purple-400 border border-purple-500/30 flex items-center justify-center shrink-0">
                    <Blocks className="w-4 h-4" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <DialogTitle className="text-base font-bold flex items-center gap-2 flex-wrap">
                      <span>{selectedPlugin.name}</span>
                      {selectedPlugin.version && (
                        <span className="text-xs font-mono font-normal text-muted-foreground">v{selectedPlugin.version}</span>
                      )}
                      {selectedPlugin.apiVersion && (
                        <span className="text-[10px] font-mono text-muted-foreground/70 px-1 py-px rounded border border-border/40">
                          API v{selectedPlugin.apiVersion}
                        </span>
                      )}
                      <Badge
                        variant="outline"
                        className={cn(
                          'text-[10px] font-semibold px-2 py-0.5 rounded-full',
                          selectedPlugin.status === 'loaded'
                            ? 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/20'
                            : selectedPlugin.status === 'disabled'
                            ? 'bg-muted text-muted-foreground border-border/40'
                            : 'bg-destructive/10 text-destructive border-destructive/20'
                        )}
                      >
                        {selectedPlugin.status === 'loaded' ? '已启用' : selectedPlugin.status === 'disabled' ? '已禁用' : '异常'}
                      </Badge>
                    </DialogTitle>
                  </div>
                </div>
                <DialogDescription className="text-xs text-muted-foreground leading-relaxed pt-1">
                  {selectedPlugin.description || '暂无描述信息'}
                </DialogDescription>
              </DialogHeader>

              <div className="flex-1 overflow-y-auto space-y-4 py-2 pr-1">
                {/* Meta details */}
                <div className="bg-muted/40 rounded-xl p-3 space-y-2 text-xs">
                  <div className="flex items-center justify-between">
                    <span className="text-muted-foreground">插件路径</span>
                    <span className="font-mono text-[11px] text-foreground/80 truncate max-w-[280px]" title={selectedPlugin.root}>
                      {selectedPlugin.root}
                    </span>
                  </div>
                  {selectedPlugin.author && (
                    <div className="flex items-center justify-between">
                      <span className="text-muted-foreground">开发者</span>
                      <span className="text-foreground/80 font-medium">{selectedPlugin.author}</span>
                    </div>
                  )}
                  {selectedPlugin.homepage && (
                    <div className="flex items-center justify-between">
                      <span className="text-muted-foreground">主页</span>
                      <a href={selectedPlugin.homepage} target="_blank" rel="noreferrer" className="text-primary hover:underline text-[11px] truncate max-w-[280px]">
                        {selectedPlugin.homepage}
                      </a>
                    </div>
                  )}
                </div>

                {/* Where this plugin came from. Renders nothing when the plugin
                    declares no licence and ships no licence file. */}
                <LicenseAttributionBlock
                  license={selectedPlugin.license}
                  author={selectedPlugin.author}
                  copyright={selectedPlugin.copyright}
                  upstream={selectedPlugin.upstream || selectedPlugin.homepage}
                  licenseFromFile={selectedPlugin.licenseFromFile}
                />

                {/* Skills section */}
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-xs font-semibold text-foreground">
                    <span className="flex items-center gap-1.5">
                      <Sparkles className="w-3.5 h-3.5 text-amber-500" />
                      包含技能 ({selectedPlugin.skills.length})
                    </span>
                    <span className="text-[10px] text-muted-foreground font-mono">
                      声明: {selectedPlugin.declaredSkills}
                    </span>
                  </div>
                  {selectedPlugin.skills.length > 0 ? (
                    <div className="flex flex-wrap gap-1.5 p-2.5 rounded-xl bg-muted/20 border border-border/40">
                      {selectedPlugin.skills.map((s) => (
                        <Badge key={s} variant="secondary" className="text-[11px] font-mono px-2 py-0.5">
                          {s}
                        </Badge>
                      ))}
                    </div>
                  ) : (
                    <div className="text-xs text-muted-foreground/60 italic p-2">未包含或未加载技能</div>
                  )}
                </div>

                {/* Subagents section */}
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-xs font-semibold text-foreground">
                    <span className="flex items-center gap-1.5">
                      <Bot className="w-3.5 h-3.5 text-sky-500" />
                      包含子智能体 ({selectedPlugin.subagents.length})
                    </span>
                    <span className="text-[10px] text-muted-foreground font-mono">
                      声明: {selectedPlugin.declaredSubagents}
                    </span>
                  </div>
                  {selectedPlugin.subagents.length > 0 ? (
                    <div className="flex flex-wrap gap-1.5 p-2.5 rounded-xl bg-muted/20 border border-border/40">
                      {selectedPlugin.subagents.map((sub) => (
                        <Badge key={sub} variant="secondary" className="text-[11px] font-mono px-2 py-0.5">
                          {sub}
                        </Badge>
                      ))}
                    </div>
                  ) : (
                    <div className="text-xs text-muted-foreground/60 italic p-2">未包含或未加载子智能体</div>
                  )}
                </div>

                {/* Errors or unsupported keys */}
                {selectedPlugin.error && (
                  <div className="p-3 rounded-xl bg-destructive/10 border border-destructive/20 text-destructive text-xs space-y-1">
                    <div className="font-semibold flex items-center gap-1">
                      <AlertTriangle className="w-3.5 h-3.5" /> 错误信息
                    </div>
                    <div className="text-[11px] font-mono leading-relaxed">{selectedPlugin.error}</div>
                  </div>
                )}
                {selectedPlugin.unsupported.length > 0 && (
                  <div className="p-2.5 rounded-xl bg-amber-500/10 border border-amber-500/20 text-amber-600 dark:text-amber-400 text-xs">
                    未支持的声明项: {selectedPlugin.unsupported.join(', ')}
                  </div>
                )}
              </div>

              <DialogFooter className="pt-3 border-t border-border/40 flex items-center justify-between sm:justify-between">
                <Button
                  variant="destructive"
                  size="sm"
                  className="rounded-xl text-xs"
                  onClick={() => {
                    const target = selectedPlugin
                    setSelectedPlugin(null)
                    setPluginToDelete(target)
                  }}
                >
                  <Trash2 className="w-3.5 h-3.5 mr-1" />
                  卸载插件
                </Button>
                <div className="flex items-center gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    className="rounded-xl text-xs"
                    onClick={() => setSelectedPlugin(null)}
                  >
                    关闭
                  </Button>
                  <Button
                    size="sm"
                    className="rounded-xl text-xs"
                    onClick={() => {
                      setEnabled(selectedPlugin.name, selectedPlugin.status === 'disabled')
                      setSelectedPlugin({
                        ...selectedPlugin,
                        status: selectedPlugin.status === 'disabled' ? 'loaded' : 'disabled',
                      })
                    }}
                  >
                    {selectedPlugin.status === 'disabled' ? '启用插件' : '禁用插件'}
                  </Button>
                </div>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>

      {/* Cascading Uninstall Dialog */}
      <Dialog open={!!pluginToDelete} onOpenChange={(open) => !open && setPluginToDelete(null)}>
        <DialogContent className="max-w-md rounded-2xl">
          <DialogHeader>
            <div className="flex items-center gap-2 text-amber-500">
              <AlertTriangle className="w-5 h-5" />
              <DialogTitle className="text-sm font-bold text-foreground">从 AI 运行时卸载插件</DialogTitle>
            </div>
            <div className="text-xs text-muted-foreground mt-2 leading-relaxed space-y-2">
              <p>
                确定要停用并卸载插件 <span className="font-mono font-bold text-foreground">"{pluginToDelete?.name}"</span> 吗？
              </p>
              <div className="p-3 rounded-xl bg-muted/40 border border-border/50 text-xs leading-relaxed space-y-1.5">
                <div className="font-semibold text-foreground flex items-center gap-1.5">
                  <ShieldCheck className="w-3.5 h-3.5 text-emerald-500" />
                  <span>安全卸载（不删除卡片）保障：</span>
                </div>
                <p className="text-muted-foreground">
                  卸载该插件将从 AI 运行时中彻底注销其所包含的 <strong>{pluginToDelete?.skills.length || 0} 个技能</strong> 与 <strong>{pluginToDelete?.subagents.length || 0} 个子智能体</strong>，不再为 AI 所用。
                </p>
                <p className="text-muted-foreground">
                  <strong>该插件卡片仍会保留在列表中</strong>，您可以随时通过开关一键重新启用。
                </p>
              </div>
            </div>
          </DialogHeader>
          <DialogFooter className="mt-4 flex justify-end gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() => setPluginToDelete(null)}
              disabled={uninstalling}
              className="rounded-xl text-xs"
            >
              取消
            </Button>
            <Button
              variant="destructive"
              size="sm"
              onClick={async () => {
                if (!pluginToDelete) return
                setUninstalling(true)
                try {
                  await setEnabled(pluginToDelete.name, false)
                  setPluginToDelete(null)
                } finally {
                  setUninstalling(false)
                }
              }}
              disabled={uninstalling}
              className="rounded-xl text-xs font-semibold gap-1"
            >
              {uninstalling ? <Loader2 className="w-3.5 h-3.5 animate-spin mr-1" /> : <Trash2 className="w-3.5 h-3.5 mr-1" />}
              <span>{uninstalling ? '正在卸载...' : '确认卸载（停用）'}</span>
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
