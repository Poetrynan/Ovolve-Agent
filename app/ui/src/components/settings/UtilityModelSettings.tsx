// src/components/settings/UtilityModelSettings.tsx
// 极速小模型 (Utility Model) 路由设置
// 专供高频辅助任务（工具意图解释、会话标题提炼、提示词润色等）。
// 严格要求用户明确手动配置服务商与模型 ID，绝不擅自默认代选。

import { useState, useEffect, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import {
  Zap,
  Gauge,
  Sparkles,
  Bot,
  Sliders,
  Check,
  Loader2,
  Clock,
  ShieldCheck,
  AlertCircle,
  Play,
  RotateCcw,
} from 'lucide-react'
import { SettingRow, SettingGroup } from '@components/settings/SettingRow'
import { Switch } from '@components/ui/switch'
import { Slider } from '@components/ui/slider'
import { Input } from '@components/ui/input'
import { Button } from '@components/ui/button'
import { Badge } from '@components/ui/badge'
import { useModelStore } from '@store/modelStore'
import { API_BASE, apiFetch } from '@lib/api'
import { toast } from '@components/ui/sonner'
import { cn } from '@lib/utils'

export interface UtilityModelConfig {
  enabled: boolean
  providerId: string
  modelId: string
  temperature: number
  maxTokens: number
  timeoutMs: number
  tasks: {
    toolExplanation: boolean
    sessionTitle: boolean
    promptPolishing: boolean
    memorySummary: boolean
  }
}

export const DEFAULT_UTILITY_CONFIG: UtilityModelConfig = {
  enabled: false, // 默认不启用，绝不擅自代选
  providerId: '',
  modelId: '',
  temperature: 0.1,
  maxTokens: 150,
  timeoutMs: 3000,
  tasks: {
    toolExplanation: true,
    sessionTitle: true,
    promptPolishing: true,
    memorySummary: false,
  },
}

export function UtilityModelSettings() {
  const { t } = useTranslation()
  const providers = useModelStore((s) => s.providers)

  // 状态
  const [config, setConfig] = useState<UtilityModelConfig>(DEFAULT_UTILITY_CONFIG)
  const [loaded, setLoaded] = useState(false)
  const [saving, setSaving] = useState(false)
  const [savedOk, setSavedOk] = useState(false)
  const [isManualInput, setIsManualInput] = useState(false)

  // 测速状态
  const [testing, setTesting] = useState(false)
  const [latencyResult, setLatencyResult] = useState<{
    ok: boolean
    latencyMs?: number
    error?: string
    modelName?: string
  } | null>(null)

  // 当前已启用的服务商列表
  const enabledProviders = useMemo(() => {
    return Object.entries(providers).filter(([_, p]) => p.enabled)
  }, [providers])

  // 当前选中服务商的模型列表
  const availableModelsForProvider = useMemo(() => {
    if (!config.providerId || !providers[config.providerId]) return []
    const prov = providers[config.providerId]
    return Object.keys(prov.models || {})
  }, [config.providerId, providers])

  // 是否已完整配置了模型
  const isConfigured = Boolean(config.enabled && config.providerId && config.modelId)

  // 加载已保存设置
  useEffect(() => {
    let unmounted = false
    void (async () => {
      try {
        const res = await apiFetch(`${API_BASE}/api/settings`)
        if (res.ok) {
          const data = await res.json()
          const um = data.settings?.utility_model || data.settings?.utilityModel
          if (um && !unmounted) {
            const pId = um.provider_id || um.providerId || um.custom_provider_id || ''
            const mId = um.model_id || um.modelId || um.custom_model_id || ''
            setConfig({
              enabled: Boolean(um.enabled),
              providerId: pId,
              modelId: mId,
              temperature: typeof um.temperature === 'number' ? um.temperature : 0.1,
              maxTokens: typeof um.max_tokens === 'number' ? um.max_tokens : (typeof um.maxTokens === 'number' ? um.maxTokens : 150),
              timeoutMs: typeof um.timeout_ms === 'number' ? um.timeout_ms : (typeof um.timeoutMs === 'number' ? um.timeoutMs : 3000),
              tasks: {
                toolExplanation: um.tasks?.toolExplanation ?? true,
                sessionTitle: um.tasks?.sessionTitle ?? true,
                promptPolishing: um.tasks?.promptPolishing ?? true,
                memorySummary: um.tasks?.memorySummary ?? false,
              },
            })
          }
        }
      } catch {
        // fail-open
      } finally {
        if (!unmounted) setLoaded(true)
      }
    })()
    return () => {
      unmounted = true
    }
  }, [])

  // 保存设置并持久化
  const persistConfig = async (newCfg: UtilityModelConfig) => {
    setConfig(newCfg)
    setSaving(true)
    setSavedOk(false)
    try {
      const res = await apiFetch(`${API_BASE}/api/settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          utility_model: {
            enabled: newCfg.enabled,
            provider_id: newCfg.providerId,
            model_id: newCfg.modelId,
            temperature: newCfg.temperature,
            max_tokens: newCfg.maxTokens,
            timeout_ms: newCfg.timeoutMs,
            tasks: newCfg.tasks,
          },
        }),
      })
      if (res.ok) {
        setSavedOk(true)
        setTimeout(() => setSavedOk(false), 2000)
      } else {
        toast.error('保存小模型设置失败')
      }
    } catch {
      toast.error('网络连接错误，无法保存小模型设置')
    } finally {
      setSaving(false)
    }
  }

  // 极速基准测速
  const handleTestLatency = async () => {
    if (!isConfigured) {
      toast.warning('请先选择服务商并指定模型 ID')
      return
    }
    if (testing) return
    setTesting(true)
    setLatencyResult(null)
    const startTime = performance.now()

    try {
      const res = await apiFetch(`${API_BASE}/api/utility/explain`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          toolName: 'command_executor',
          args: { command: 'git status' },
          confirmReason: '延迟基准测速探针',
        }),
      }).catch(() => null)

      const elapsed = Math.round(performance.now() - startTime)

      if (res && res.ok) {
        const data = await res.json()
        setLatencyResult({
          ok: true,
          latencyMs: data.elapsed_ms || elapsed,
          modelName: data.model || `${config.providerId}:${config.modelId}`,
        })
        const finalTime = data.elapsed_ms || elapsed
        if (finalTime <= 1000) {
          toast.success(`测速成功：${finalTime}ms (达标 < 1s 黄金标准)`)
        } else {
          toast.warning(`测速完成：${finalTime}ms (响应稍慢，建议选用更小参数模型)`)
        }
      } else {
        setLatencyResult({
          ok: false,
          error: '请求失败，请检查服务商 API 凭据或模型 ID',
        })
        toast.error('小模型测速失败，请检查 API 配置')
      }
    } catch (err: any) {
      setLatencyResult({
        ok: false,
        error: err?.message || '测速超时或网络异常',
      })
      toast.error('测速失败')
    } finally {
      setTesting(false)
    }
  }

  return (
    <SettingGroup
      title="极速小模型分流 (Utility Model)"
      description="为工具调用意图解释（Qoder 风格“🪄 解释”）、会话标题提炼等高频任务指定专用轻量模型。必须由用户自行指定服务商与模型 ID，未配置前系统绝不擅自代选或发起调用。"
      className="mt-6"
    >
      {/* 1. 总开关 */}
      <SettingRow
        icon={Zap}
        title="启用极速小模型分流"
        description="开启后，轻量级辅助任务将路由至下方由你指定的小模型。若未指定，系统使用本地确定性安全规则。"
        control={
          <div className="flex items-center gap-2">
            {saving && <Loader2 className="w-3.5 h-3.5 animate-spin text-muted-foreground" />}
            {savedOk && <Check className="w-3.5 h-3.5 text-emerald-500 animate-fade-in" />}
            <Switch
              checked={config.enabled}
              onCheckedChange={(val) => persistConfig({ ...config, enabled: val })}
              aria-label="启用极速小模型分流"
            />
          </div>
        }
      />

      {/* 展开配置区 */}
      {config.enabled && (
        <div className="space-y-4 p-4 sm:p-5 bg-muted/20 border-t border-border/40 animate-fade-in">
          {/* 配置状态栏 */}
          <div className="flex items-center justify-between pb-1">
            <span className="text-xs font-semibold text-foreground flex items-center gap-1.5">
              <Sliders className="w-3.5 h-3.5 text-primary" />
              <span>小模型配置（用户手动指定）</span>
            </span>
            {isConfigured ? (
              <Badge variant="outline" className="text-[11px] font-mono border-emerald-500/40 text-emerald-500 bg-emerald-500/10">
                生效中: {config.providerId}:{config.modelId}
              </Badge>
            ) : (
              <Badge variant="outline" className="text-[11px] font-mono border-amber-500/40 text-amber-500 bg-amber-500/10">
                ⚠️ 未配置（请在下方手动选择）
              </Badge>
            )}
          </div>

          {!isConfigured && (
            <div className="p-3 rounded-lg border border-amber-500/30 bg-amber-500/5 text-xs text-amber-600 dark:text-amber-400 leading-relaxed flex items-start gap-2">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <div>
                <p className="font-medium">尚未配置小模型：</p>
                <p className="text-[11px] text-muted-foreground mt-0.5">
                  请在下方明确选择你要使用的服务商与模型 ID（例如本地 Ollama 的 qwen2.5-coder、Gemini 的 flash、OpenAI 的 gpt-4o-mini 等）。未完成配置前，系统不会发起任何额外模型调用。
                </p>
              </div>
            </div>
          )}

          {/* 2. 用户明确选择服务商与模型 ID */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 p-3.5 rounded-xl bg-background border border-border/60">
            {/* 服务商选择 */}
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-foreground block">
                1. 选择提供商 (Provider) <span className="text-destructive">*</span>
              </label>
              <select
                value={config.providerId}
                onChange={(e) => {
                  const newPid = e.target.value
                  persistConfig({
                    ...config,
                    providerId: newPid,
                    modelId: '', // 切换提供商后清空模型，由用户自己重选
                  })
                  setIsManualInput(false)
                }}
                className="w-full h-8 px-2.5 rounded-lg border border-border/60 bg-muted/30 text-xs font-medium text-foreground focus:outline-none focus:ring-1 focus:ring-primary"
              >
                <option value="">-- 请选择已启用的提供商 --</option>
                {enabledProviders.map(([id, p]) => (
                  <option key={id} value={id}>
                    {p.name} ({id})
                  </option>
                ))}
              </select>
            </div>

            {/* 模型选择 / 输入 */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <label className="text-xs font-medium text-foreground block">
                  2. 指定模型 ID (Model ID) <span className="text-destructive">*</span>
                </label>
                {availableModelsForProvider.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setIsManualInput(!isManualInput)}
                    className="text-[10px] text-primary hover:underline"
                  >
                    {isManualInput ? '从预设列表选' : '手动输入 ID'}
                  </button>
                )}
              </div>

              {!isManualInput && availableModelsForProvider.length > 0 ? (
                <select
                  value={config.modelId}
                  onChange={(e) => {
                    if (e.target.value === '__custom__') {
                      setIsManualInput(true)
                    } else {
                      persistConfig({ ...config, modelId: e.target.value })
                    }
                  }}
                  className="w-full h-8 px-2.5 rounded-lg border border-border/60 bg-muted/30 text-xs font-mono text-foreground focus:outline-none focus:ring-1 focus:ring-primary"
                >
                  <option value="">-- 从该提供商已开通模型中挑选 --</option>
                  {availableModelsForProvider.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                  <option value="__custom__">✍️ 手动输入其他模型 ID...</option>
                </select>
              ) : (
                <Input
                  value={config.modelId}
                  onChange={(e) => setConfig((prev) => ({ ...prev, modelId: e.target.value }))}
                  onBlur={() => persistConfig(config)}
                  placeholder="例如: gpt-4o-mini 或 gemini-2.0-flash 或 qwen2.5-coder:7b"
                  className="h-8 text-xs font-mono"
                />
              )}
            </div>
          </div>

          {/* 3. 专属超参数控制 (对标图片要求: temp 0.1, max_tokens 150) */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-2 border-t border-border/40">
            {/* Temperature */}
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium text-foreground">
                  采样温度 (Temperature):{' '}
                  <span className="font-mono text-primary font-semibold">
                    {config.temperature.toFixed(2)}
                  </span>
                </span>
                <span className="text-[10px] text-muted-foreground">推荐 0.10</span>
              </div>
              <div className="flex items-center gap-3">
                <Slider
                  min={0.0}
                  max={1.0}
                  step={0.05}
                  value={[config.temperature]}
                  onValueChange={([v]) => setConfig((prev) => ({ ...prev, temperature: v }))}
                  onValueCommit={([v]) => persistConfig({ ...config, temperature: v })}
                  className="flex-1"
                />
              </div>
              <p className="text-[10px] text-muted-foreground/75 leading-tight">
                低温度（0.1）能锁定解释与分析的客观性与确定性，防止幻觉发散。
              </p>
            </div>

            {/* Max Tokens */}
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium text-foreground">
                  最大输出 Token (Max Tokens)
                </span>
                <span className="text-[10px] text-muted-foreground">推荐 150</span>
              </div>
              <div className="flex items-center gap-2">
                <Input
                  type="number"
                  min={50}
                  max={512}
                  value={config.maxTokens}
                  onChange={(e) =>
                    setConfig((prev) => ({
                      ...prev,
                      maxTokens: Math.max(50, Math.min(512, Number(e.target.value) || 150)),
                    }))
                  }
                  onBlur={() => persistConfig(config)}
                  className="h-8 w-24 text-xs font-mono text-center"
                />
                <div className="flex items-center gap-1">
                  {[100, 150, 250].map((tVal) => (
                    <button
                      key={tVal}
                      type="button"
                      onClick={() => persistConfig({ ...config, maxTokens: tVal })}
                      className={cn(
                        'px-2 py-1 rounded text-[10px] font-mono transition-colors border',
                        config.maxTokens === tVal
                          ? 'bg-primary text-primary-foreground border-primary'
                          : 'bg-background hover:bg-muted text-muted-foreground border-border/60'
                      )}
                    >
                      {tVal}
                    </button>
                  ))}
                </div>
              </div>
              <p className="text-[10px] text-muted-foreground/75 leading-tight">
                限制输出词元（约 150），保证在 500ms~1s 内疾速返回。
              </p>
            </div>
          </div>

          {/* 4. 生效任务范围 */}
          <div className="space-y-2 pt-2 border-t border-border/40">
            <span className="text-xs font-semibold text-foreground block">
              分流任务范围 (Applicable Tasks)
            </span>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              {/* Task 1: 工具意图解释 */}
              <label className="flex items-center justify-between p-2.5 rounded-lg border border-border/50 bg-background/60 hover:bg-muted/40 cursor-pointer transition-colors">
                <div className="space-y-0.5 pr-2">
                  <div className="text-xs font-medium text-foreground flex items-center gap-1.5">
                    <ShieldCheck className="w-3.5 h-3.5 text-amber-500" />
                    <span>工具调用安全意图解释</span>
                  </div>
                  <div className="text-[10px] text-muted-foreground">
                    在权限确认卡片中点击 [🪄 解释] 时使用
                  </div>
                </div>
                <Switch
                  checked={config.tasks.toolExplanation}
                  onCheckedChange={(v) =>
                    persistConfig({
                      ...config,
                      tasks: { ...config.tasks, toolExplanation: v },
                    })
                  }
                />
              </label>

              {/* Task 2: 会话标题生成 */}
              <label className="flex items-center justify-between p-2.5 rounded-lg border border-border/50 bg-background/60 hover:bg-muted/40 cursor-pointer transition-colors">
                <div className="space-y-0.5 pr-2">
                  <div className="text-xs font-medium text-foreground flex items-center gap-1.5">
                    <Bot className="w-3.5 h-3.5 text-blue-500" />
                    <span>会话标题极速提炼</span>
                  </div>
                  <div className="text-[10px] text-muted-foreground">
                    对话首轮异步 500ms 内定名，不卡界面
                  </div>
                </div>
                <Switch
                  checked={config.tasks.sessionTitle}
                  onCheckedChange={(v) =>
                    persistConfig({
                      ...config,
                      tasks: { ...config.tasks, sessionTitle: v },
                    })
                  }
                />
              </label>

              {/* Task 3: 输入提示词润色 */}
              <label className="flex items-center justify-between p-2.5 rounded-lg border border-border/50 bg-background/60 hover:bg-muted/40 cursor-pointer transition-colors">
                <div className="space-y-0.5 pr-2">
                  <div className="text-xs font-medium text-foreground flex items-center gap-1.5">
                    <Sparkles className="w-3.5 h-3.5 text-purple-500" />
                    <span>提示词润色与建议</span>
                  </div>
                  <div className="text-[10px] text-muted-foreground">
                    输入框随打随润，毫秒级流式补全
                  </div>
                </div>
                <Switch
                  checked={config.tasks.promptPolishing}
                  onCheckedChange={(v) =>
                    persistConfig({
                      ...config,
                      tasks: { ...config.tasks, promptPolishing: v },
                    })
                  }
                />
              </label>

              {/* Task 4: 后台记忆摘要 */}
              <label className="flex items-center justify-between p-2.5 rounded-lg border border-border/50 bg-background/60 hover:bg-muted/40 cursor-pointer transition-colors">
                <div className="space-y-0.5 pr-2">
                  <div className="text-xs font-medium text-foreground flex items-center gap-1.5">
                    <Clock className="w-3.5 h-3.5 text-emerald-500" />
                    <span>后台微型记忆归纳</span>
                  </div>
                  <div className="text-[10px] text-muted-foreground">
                    静默归纳事实关键要点，默认关闭
                  </div>
                </div>
                <Switch
                  checked={config.tasks.memorySummary}
                  onCheckedChange={(v) =>
                    persistConfig({
                      ...config,
                      tasks: { ...config.tasks, memorySummary: v },
                    })
                  }
                />
              </label>
            </div>
          </div>

          {/* 5. 极速基准测速栏 */}
          <div className="pt-3 border-t border-border/40 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <Button
                size="sm"
                variant="outline"
                onClick={handleTestLatency}
                disabled={testing || !isConfigured}
                className="h-8 px-3 rounded-lg text-xs font-medium gap-1.5 hover:bg-muted"
              >
                {testing ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin text-primary" />
                    <span>测速中...</span>
                  </>
                ) : (
                  <>
                    <Play className="w-3.5 h-3.5 fill-current text-primary" />
                    <span>⚡ 测算小模型响应延迟</span>
                  </>
                )}
              </Button>

              {latencyResult?.ok && (
                <Badge
                  variant="outline"
                  className={cn(
                    'h-7 px-2.5 text-xs font-mono gap-1 animate-fade-in',
                    (latencyResult.latencyMs || 0) <= 1000
                      ? 'border-emerald-500/40 text-emerald-500 bg-emerald-500/10'
                      : 'border-amber-500/40 text-amber-500 bg-amber-500/10'
                  )}
                >
                  <Gauge className="w-3 h-3" />
                  <span>{latencyResult.latencyMs}ms</span>
                  <span>
                    {(latencyResult.latencyMs || 0) <= 1000 ? '· 极速达标' : '· 响应稍慢'}
                  </span>
                </Badge>
              )}
            </div>

            <span className="text-[11px] text-muted-foreground">
              {isConfigured ? '目标基准：响应时间 < 1,000ms' : '请先选择服务商与模型后测速'}
            </span>
          </div>
        </div>
      )}
    </SettingGroup>
  )
}
