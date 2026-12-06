/**
 * MciTrendChart — MCI 两条曲线（真实任务 / 离线探针）。
 *
 * 方案 §E6「展示 MCI 两条曲线」的落地件。设计上刻意做了三件事：
 *
 * 1. **同一 Y 轴**（几何在 `lib/mciSeries.shared_extent`）。两条线各自归一化
 *    会让人以为真实任务已追平离线探针，那是这套指标最危险的误读。
 * 2. **口径写在脸上**。每行都标"这笔数据从哪来"，因为 goal 含任务难度波动、
 *    probe 不含；只看数字会得出相反的结论。
 * 3. **单条失败不牵连另一条**。"真实任务还没有采样"是极常见的新装状态，
 *    不能因此把离线探针的曲线也藏起来。
 *
 * 无 Emoji、无装饰图标，与进化页其余部分保持一致。
 */
import { useMemo } from 'react'
import { cn } from '@/lib/utils'
import {
  MCI_SERIES_SPECS,
  build_path,
  format_delta,
  format_mci,
  latest_delta,
  shared_extent,
  type MciPoint,
  type MciSourceId,
} from '@lib/mciSeries'

const VIEW_W = 300
const VIEW_H = 96

/** 两条线用不同色相而非深浅：深/浅同色系在低对比主题下会糊成一条。 */
const STROKE: Record<MciSourceId, string> = {
  goal: 'text-primary',
  probe: 'text-emerald-600 dark:text-emerald-400',
}

const DOT: Record<MciSourceId, string> = {
  goal: 'bg-primary',
  probe: 'bg-emerald-500',
}

interface Props {
  goal: MciPoint[]
  probe: MciPoint[]
  loading?: boolean
  errors?: Partial<Record<MciSourceId, string>>
}

export function MciTrendChart({ goal, probe, loading, errors }: Props) {
  const byId: Record<MciSourceId, MciPoint[]> = useMemo(
    () => ({ goal, probe }),
    [goal, probe],
  )

  const extent = useMemo(() => shared_extent([goal, probe]), [goal, probe])
  const paths = useMemo(
    () => ({
      goal: build_path(goal, VIEW_W, VIEW_H, extent),
      probe: build_path(probe, VIEW_W, VIEW_H, extent),
    }),
    [goal, probe, extent],
  )

  const totalPoints = goal.length + probe.length

  return (
    <div className="rounded-xl border border-border/80 bg-card shadow-2xs p-3.5 space-y-3">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <h4 className="text-xs font-bold tracking-tight text-foreground">MCI 能力曲线</h4>
          <p className="text-[10px] text-muted-foreground/80 mt-0.5">
            两条口径共用同一纵轴，可直接比较高度；横向是采样先后，不是等距时间
          </p>
        </div>
        {loading && (
          <span className="text-[10px] text-muted-foreground font-mono">加载中…</span>
        )}
      </div>

      {totalPoints === 0 ? (
        <div className="rounded-lg border border-dashed border-border/60 bg-muted/20 px-3 py-4 space-y-1.5">
          <p className="text-xs font-medium text-foreground">还没有 MCI 采样</p>
          <p className="text-[11px] text-muted-foreground leading-relaxed">
            真实任务曲线需要至少一个目标跑到终态（成功或最终失败）；离线探针曲线需要跑一次自检。
            两条都空说明系统还没积累到可以评估的样本 —— 这是"还没有数据"，不是"能力为零"。
          </p>
        </div>
      ) : (
        <>
          {/* 图例 + 读数：数字是曲线的正文，图只是形状 */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            {MCI_SERIES_SPECS.map((spec) => {
              const pts = byId[spec.id]
              const latest = pts.length ? pts[pts.length - 1] : null
              const delta = latest_delta(pts)
              const err = errors?.[spec.id]
              return (
                <div
                  key={spec.id}
                  className="rounded-lg border border-border/60 bg-muted/20 px-2.5 py-2 space-y-1"
                >
                  <div className="flex items-center gap-1.5">
                    <span className={cn('w-1.5 h-1.5 rounded-full shrink-0', DOT[spec.id])} />
                    <span className="text-[11px] font-semibold text-foreground">{spec.label}</span>
                    <span
                      className={cn(
                        'ml-auto text-[13px] font-bold font-mono tabular-nums',
                        latest ? 'text-foreground' : 'text-muted-foreground/50',
                      )}
                    >
                      {format_mci(latest?.mci)}
                    </span>
                  </div>
                  <div className="flex items-center gap-2 text-[10px] text-muted-foreground/80 font-mono tabular-nums">
                    <span>{delta === null ? '单点无趋势' : `${format_delta(delta)} 较首个采样`}</span>
                    {latest?.sampleSize ? <span>样本 {latest.sampleSize}</span> : null}
                  </div>
                  {/* 口径说明：不说清楚，读者会把两条线的差值当成"退步" */}
                  <p className="text-[10px] text-muted-foreground/70 leading-relaxed">{spec.hint}</p>
                  {err && (
                    <p className="text-[10px] text-destructive/90">拉取失败：{err}</p>
                  )}
                </div>
              )
            })}
          </div>

          <div className="relative rounded-lg border border-border/50 bg-background/40 overflow-hidden">
            <svg
              viewBox={`0 0 ${VIEW_W} ${VIEW_H}`}
              className="w-full h-24 block"
              role="img"
              aria-label={`MCI 曲线：真实任务 ${goal.length} 个采样点，离线探针 ${probe.length} 个采样点`}
            >
              {/* 基准网格（25% / 50% / 75%）。不画满 4 条：小尺寸下网格比数据更抢眼。 */}
              {[0.25, 0.5, 0.75].map((f) => (
                <line
                  key={f}
                  x1={0}
                  x2={VIEW_W}
                  y1={8 + (VIEW_H - 16) * f}
                  y2={8 + (VIEW_H - 16) * f}
                  className="stroke-border/40"
                  strokeWidth={1}
                  vectorEffect="non-scaling-stroke"
                />
              ))}

              {(['probe', 'goal'] as MciSourceId[]).map((id) =>
                paths[id] ? (
                  <path
                    key={id}
                    d={paths[id]}
                    fill="none"
                    strokeWidth={1.75}
                    vectorEffect="non-scaling-stroke"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    className={cn(STROKE[id], 'stroke-current')}
                  />
                ) : null,
              )}
            </svg>
            {/* 纵轴读数放在图外角上：放进 viewBox 会被曲线穿过 */}
            <div className="absolute top-1 left-2 text-[10px] font-mono text-muted-foreground/60 tabular-nums">
              {format_mci(extent.max)}
            </div>
            <div className="absolute bottom-1 left-2 text-[10px] font-mono text-muted-foreground/60 tabular-nums">
              {format_mci(extent.min)}
            </div>
          </div>
        </>
      )}
    </div>
  )
}