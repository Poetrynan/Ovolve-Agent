import { useEffect, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import {
  Target, Timer, Zap, RotateCcw, Plus,
} from 'lucide-react'
import { useGoalStore } from '@store/goalStore'
import { useCronStore } from '@store/cronStore'
import GoalsPage from '@pages/GoalsPage'
import CronPage from '@pages/CronPage'
import { cn } from '@/lib/utils'
import { Button } from '@components/ui/button'

const TABS = [
  { id: 'goals', label: '目标', icon: Target },
  { id: 'cron', label: '定时任务', icon: Timer },
] as const

type TabId = (typeof TABS)[number]['id']
const TAB_IDS = TABS.map((x) => x.id) as readonly string[]
const DEFAULT_TAB: TabId = 'goals'

const TAB_DESCRIPTIONS: Record<TabId, string> = {
  goals: '编排长期多阶段目标，由多智能体闭环协同推进、验收与复盘。',
  cron: '创建周期性定时任务，或排队在算力空闲时后台自动调度执行。',
}

export default function AutomationPage() {
  const navigate = useNavigate()
  const { tab } = useParams<{ tab?: string }>()

  const { goals, fetchGoals } = useGoalStore()
  const { crons, fetchCrons } = useCronStore()

  const [refreshing, setRefreshing] = useState(false)
  const [goalCreateTrigger, setGoalCreateTrigger] = useState(0)
  const [cronCreateTrigger, setCronCreateTrigger] = useState(0)

  useEffect(() => {
    void fetchGoals()
    void fetchCrons()
  }, [fetchGoals, fetchCrons])

  const handleRefresh = async () => {
    setRefreshing(true)
    await Promise.allSettled([
      fetchGoals(),
      fetchCrons(),
    ])
    setRefreshing(false)
  }

  const active: TabId = (tab && TAB_IDS.includes(tab) ? tab : DEFAULT_TAB) as TabId

  const renderTopRightAction = () => {
    switch (active) {
      case 'goals':
        return (
          <Button
            size="sm"
            onClick={() => setGoalCreateTrigger((n) => n + 1)}
            className="bg-foreground text-background hover:bg-foreground/90 font-medium px-3.5 py-1.5 rounded-xl text-xs flex items-center gap-1.5 shadow-none cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>新建目标</span>
          </Button>
        )
      case 'cron':
        return (
          <Button
            size="sm"
            onClick={() => setCronCreateTrigger((n) => n + 1)}
            className="bg-foreground text-background hover:bg-foreground/90 font-medium px-3.5 py-1.5 rounded-xl text-xs flex items-center gap-1.5 shadow-none cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>创建定时任务</span>
          </Button>
        )
    }
  }

  const tabCount: Record<TabId, number> = {
    goals: goals.length,
    cron: crons.length,
  }

  return (
    <div className="h-full w-full overflow-y-auto [scrollbar-gutter:stable]">
      <div className="max-w-5xl mx-auto py-6 px-6 sm:px-8 space-y-6 animate-fade-in">
        {/* Sticky Header: Clean, Frosted, Tactile */}
        <div className="sticky top-0 z-20 bg-background/95 backdrop-blur-md pb-4 pt-1 border-b border-border/60 space-y-3.5">
          {/* Top Row: Page Title + Global Actions */}
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <div className="p-1.5 rounded-lg bg-primary/10 text-primary border border-primary/20 shadow-2xs">
                <Zap size={18} className="stroke-[2.2]" />
              </div>
              <div>
                <h1 className="text-lg sm:text-xl font-bold tracking-tight text-foreground">
                  自动化
                </h1>
                <p className="text-[11px] text-muted-foreground">
                  {TAB_DESCRIPTIONS[active]}
                </p>
              </div>
            </div>

            {/* Right Controls: Refresh + Contextual Tab Action */}
            <div className="flex items-center gap-2 self-start sm:self-auto select-none">
              <button
                type="button"
                onClick={handleRefresh}
                title="全局刷新"
                className="h-8 w-8 rounded-lg border border-border/80 bg-card shadow-2xs flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-muted transition-colors cursor-pointer"
              >
                <RotateCcw className={cn('w-3.5 h-3.5', refreshing && 'animate-spin')} />
              </button>

              {renderTopRightAction()}
            </div>
          </div>

          {/* Navigation Tabs: Tactile Pill Bar */}
          <div className="flex flex-wrap items-center gap-1.5 p-1 rounded-xl bg-muted/50 border border-border/60 select-none">
            {TABS.map(({ id, label, icon: Icon }) => {
              const isCurrent = id === active
              const count = tabCount[id]
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => navigate(`/automation/${id}`, { replace: true })}
                  className={cn(
                    'flex items-center gap-2 px-3 py-1.5 rounded-lg text-xs font-medium transition-all select-none cursor-pointer shrink-0',
                    isCurrent
                      ? 'bg-card text-foreground font-semibold shadow-2xs border border-border/70'
                      : 'text-muted-foreground hover:text-foreground hover:bg-background/40 border border-transparent'
                  )}
                >
                  <Icon className={cn('w-3.5 h-3.5', isCurrent ? 'text-primary' : 'text-muted-foreground/80')} />
                  <span>{label}</span>
                  {count !== undefined && count !== null && (
                    <span className={cn(
                      'text-[10px] font-mono px-1.5 py-0.5 rounded-full tabular-nums',
                      isCurrent ? 'bg-primary/10 text-primary font-semibold' : 'bg-muted text-muted-foreground'
                    )}>
                      {count}
                    </span>
                  )}
                </button>
              )
            })}
          </div>
        </div>

        {/* Active Tab Content */}
        <div className="pt-1">
          {active === 'goals' && (
            <GoalsPage embedded openCreateTrigger={goalCreateTrigger} />
          )}

          {active === 'cron' && (
            <CronPage embedded openCreateTrigger={cronCreateTrigger} />
          )}
        </div>
      </div>
    </div>
  )
}
