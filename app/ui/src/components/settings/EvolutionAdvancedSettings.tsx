/**
 * EvolutionAdvancedSettings — Quiet collapsible power-user controls tucked under
 * Settings → Personalization so the primary AI Habit Book stays radically calm.
 */
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronDown, ChevronRight, Clock, RefreshCw, ShieldCheck, Sliders } from 'lucide-react'
import { Button } from '@components/ui/button'
import { Switch } from '@components/ui/switch'
import { SegmentedControl, type Segment } from '@components/ui/SegmentedControl'
import { MciTrendChart } from '@components/evolution/MciTrendChart'
import { describeCriticMode, describeSkipReason, formatNextDue } from '@lib/loopStatus'
import { useEvolutionStore, type CriticMode } from '@store/evolutionStore'
import { SettingGroup } from '@components/settings/SettingRow'

export function EvolutionAdvancedSettings() {
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)

  const {
    loops,
    loopsSaving,
    loopRunning,
    fetchLoops,
    setLoops,
    runLoop,
    mciGoal,
    mciProbe,
    mciLoading,
    mciErrors,
    fetchMciHistory,
  } = useEvolutionStore()

  useEffect(() => {
    if (!expanded) return
    void fetchLoops()
    void fetchMciHistory()
  }, [expanded, fetchLoops, fetchMciHistory])

  const criticSegments: Array<Segment<CriticMode>> = [
    { id: 'off', label: t('evolutionPage.criticMode.off', '关闭') },
    { id: 'shadow', label: t('evolutionPage.criticMode.shadow', '影子') },
    { id: 'enforce', label: t('evolutionPage.criticMode.enforce', '强制') },
  ]

  const criticInfo = describeCriticMode(loops.critic.mode)

  const handleRun = async (kind: 'dream' | 'distill') => {
    setNotice(null)
    const res = await runLoop(kind)
    if (res.ok) {
      setNotice(
        kind === 'dream'
          ? t('evolutionPage.dreamRanOk', '已手动跑完一轮后台记忆整理')
          : t('evolutionPage.distillRanOk', '已手动提炼，新增 {{count}} 条候选', { count: res.created ?? 0 }),
      )
    } else if (res.skipped) {
      const skipView = describeSkipReason(res.reason || 'unknown')
      setNotice(t(skipView.detailKey, skipView.fallbackDetailZh))
    } else if (res.error) {
      setNotice(res.error)
    }
  }

  return (
    <SettingGroup
      title={t('settingsPage.evolutionAdvancedTitle', '后台自动整理（高级）')}
      description={t(
        'settingsPage.evolutionAdvancedDesc',
        '控制后台定期整理、完成前复核与趋势记录。普通日常使用保持默认即可。',
      )}
    >
      <div className="px-4 sm:px-5 py-3">
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="flex items-center justify-between w-full text-left text-xs font-medium text-foreground hover:text-primary transition-colors cursor-pointer"
        >
          <span className="inline-flex items-center gap-2">
            <Sliders className="w-3.5 h-3.5 text-muted-foreground" />
            <span>{expanded ? '收起后台整理设置' : '展开后台整理、复核与趋势设置'}</span>
          </span>
          {expanded ? (
            <ChevronDown className="w-4 h-4 text-muted-foreground" />
          ) : (
            <ChevronRight className="w-4 h-4 text-muted-foreground" />
          )}
        </button>

        {expanded && (
          <div className="mt-4 pt-3 border-t border-border/50 space-y-4 text-xs">
            {!loops.writeEnabled && (
              <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-amber-700 dark:text-amber-300">
                {t('evolutionPage.writeGateBanner', '记忆写入已锁定，自动与手动整理都会跳过。')}
              </div>
            )}

            {notice && (
              <div className="rounded-lg border border-border/60 bg-muted/40 px-3 py-2 text-foreground">
                {notice}
              </div>
            )}

            {/* Dream & Distill schedule rows */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {(['dream', 'distill'] as const).map((kind) => {
                const block = loops[kind]
                const status = kind === 'dream' ? loops.dreamStatus : loops.distillStatus
                const title = kind === 'dream' ? '定期整理记忆（Dream）' : '定期提炼习惯（Distill）'
                return (
                  <div key={kind} className="rounded-xl border border-border/60 bg-card/60 p-3 space-y-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-foreground">{title}</span>
                      <Switch
                        checked={block.auto}
                        disabled={loopsSaving}
                        onCheckedChange={(checked) => void setLoops({ [kind]: { auto: checked } })}
                      />
                    </div>
                    <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                      <span className="inline-flex items-center gap-1">
                        <Clock className="w-3 h-3" />
                        <span>
                          {(() => {
                            const due = formatNextDue(status.nextDueAt, block.auto)
                            return t(`evolutionPage.nextDue.${due.key}`, {
                              count: due.count,
                              defaultValue: due.fallbackZh,
                            })
                          })()}
                        </span>
                      </span>
                      <label className="inline-flex items-center gap-1">
                        <span>每</span>
                        <input
                          type="number"
                          min={1}
                          max={90}
                          value={block.interval_days}
                          disabled={loopsSaving}
                          onChange={(e) => {
                            const n = Math.max(1, Math.min(90, Number(e.target.value) || 7))
                            void setLoops({ [kind]: { interval_days: n } })
                          }}
                          className="w-12 rounded border border-border bg-background px-1.5 py-0.5 text-center text-foreground"
                        />
                        <span>天</span>
                      </label>
                    </div>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={loopRunning !== null || !loops.writeEnabled}
                      onClick={() => void handleRun(kind)}
                      className="h-7 text-[11px] gap-1.5 w-full"
                    >
                      <RefreshCw className={loopRunning === kind ? 'w-3 h-3 animate-spin' : 'w-3 h-3'} />
                      <span>{kind === 'dream' ? '立即整理记忆' : '立即提炼习惯'}</span>
                    </Button>
                  </div>
                )
              })}
            </div>

            {/* Critic review mode */}
            <div className="rounded-xl border border-border/60 bg-card/60 p-3 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 font-semibold text-foreground">
                  <ShieldCheck className="w-3.5 h-3.5 text-primary" />
                  <span>{t('evolutionPage.criticTitle', '完成前独立复核')}</span>
                </span>
                <SegmentedControl
                  layoutId="settings-critic-mode"
                  segments={criticSegments}
                  value={loops.critic.mode}
                  onChange={(m) => void setLoops({ critic: { mode: m } })}
                />
              </div>
              <p className="text-[11px] text-muted-foreground leading-relaxed">
                {t(criticInfo.descKey, criticInfo.titleKey)}
              </p>
            </div>

            {/* Quiet MCI trend */}
            <div className="rounded-xl border border-border/60 bg-card/60 p-3">
              <MciTrendChart
                goal={mciGoal}
                probe={mciProbe}
                loading={mciLoading}
                errors={mciErrors}
              />
            </div>
          </div>
        )}
      </div>
    </SettingGroup>
  )
}
