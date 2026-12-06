/**
 * loopStatus.ts — Pure formatting helpers for Dream / Distill schedule countdowns,
 * IntervalSkipReason labels, and plain-language Critic mode explainers.
 */

export type IntervalSkipReason =
  | 'disabled'
  | 'write_gate'
  | 'project_too_young'
  | 'too_recent'
  | 'spawn_gap'
  | 'due'

export type CriticMode = 'off' | 'shadow' | 'enforce'

export interface NextDueView {
  key: 'off' | 'due' | 'minutes' | 'hours' | 'days'
  count?: number
  isDue: boolean
  fallbackZh: string
  fallbackEn: string
}

/** Format a Unix-seconds `nextDueAt` timestamp into a compact countdown descriptor. */
export function formatNextDue(
  nextDueAtSec: number,
  enabled: boolean,
  nowSec: number = Math.floor(Date.now() / 1000),
): NextDueView {
  if (!enabled || !nextDueAtSec) {
    return {
      key: 'off',
      isDue: false,
      fallbackZh: '自动调度未开启',
      fallbackEn: 'Auto schedule off',
    }
  }
  const diff = nextDueAtSec - nowSec
  if (diff <= 0) {
    return {
      key: 'due',
      isDue: true,
      fallbackZh: '已到期（下次心跳执行）',
      fallbackEn: 'Due now (runs on next tick)',
    }
  }
  if (diff < 3600) {
    const mins = Math.max(1, Math.ceil(diff / 60))
    return {
      key: 'minutes',
      count: mins,
      isDue: false,
      fallbackZh: `约 ${mins} 分钟后`,
      fallbackEn: `in ~${mins}m`,
    }
  }
  if (diff < 86400) {
    const hours = Math.ceil(diff / 3600)
    return {
      key: 'hours',
      count: hours,
      isDue: false,
      fallbackZh: `约 ${hours} 小时后`,
      fallbackEn: `in ~${hours}h`,
    }
  }
  const days = Math.ceil(diff / 86400)
  return {
    key: 'days',
    count: days,
    isDue: false,
    fallbackZh: `约 ${days} 天后`,
    fallbackEn: `in ~${days}d`,
  }
}

export interface SkipReasonView {
  reason: IntervalSkipReason | string
  tone: 'ok' | 'warn' | 'muted'
  labelKey: string
  detailKey: string
  fallbackLabelZh: string
  fallbackDetailZh: string
}

const SKIP_REASONS: Record<IntervalSkipReason, Omit<SkipReasonView, 'reason'>> = {
  due: {
    tone: 'ok',
    labelKey: 'evolutionPage.skipReason.due',
    detailKey: 'evolutionPage.skipDetail.due',
    fallbackLabelZh: '已就绪',
    fallbackDetailZh: '满足周期与写入条件，下次后台检查将执行',
  },
  disabled: {
    tone: 'muted',
    labelKey: 'evolutionPage.skipReason.disabled',
    detailKey: 'evolutionPage.skipDetail.disabled',
    fallbackLabelZh: '自动已关',
    fallbackDetailZh: '自动触发默认关闭，可手动点击立即执行',
  },
  write_gate: {
    tone: 'warn',
    labelKey: 'evolutionPage.skipReason.write_gate',
    detailKey: 'evolutionPage.skipDetail.write_gate',
    fallbackLabelZh: '写入已锁定',
    fallbackDetailZh: '记忆只读锁已开启（memory.disable_write），自动与手动写入都会跳过',
  },
  project_too_young: {
    tone: 'muted',
    labelKey: 'evolutionPage.skipReason.project_too_young',
    detailKey: 'evolutionPage.skipDetail.project_too_young',
    fallbackLabelZh: '积累期未满',
    fallbackDetailZh: '项目首次积累时长尚未达到设定周期，满周期后将首次运行',
  },
  too_recent: {
    tone: 'muted',
    labelKey: 'evolutionPage.skipReason.too_recent',
    detailKey: 'evolutionPage.skipDetail.too_recent',
    fallbackLabelZh: '周期冷却中',
    fallbackDetailZh: '距上次运行尚未满间隔天数，到期后自动触发',
  },
  spawn_gap: {
    tone: 'warn',
    labelKey: 'evolutionPage.skipReason.spawn_gap',
    detailKey: 'evolutionPage.skipDetail.spawn_gap',
    fallbackLabelZh: '节流保护',
    fallbackDetailZh: '刚刚触发过一次执行，短暂防抖后再允许下次调度',
  },
}

export function describeSkipReason(reason?: string): SkipReasonView {
  const normalized = (reason || 'disabled') as IntervalSkipReason
  const meta = SKIP_REASONS[normalized]
  if (meta) return { reason: normalized, ...meta }
  return {
    reason: normalized,
    tone: 'muted',
    labelKey: 'evolutionPage.skipReason.disabled',
    detailKey: 'evolutionPage.skipDetail.disabled',
    fallbackLabelZh: String(reason || '已跳过'),
    fallbackDetailZh: String(reason || ''),
  }
}

export interface CriticModeExplainer {
  mode: CriticMode
  titleKey: string
  descKey: string
  fallbackTitleZh: string
  fallbackDescZh: string
}

const CRITIC_EXPLAINERS: Record<CriticMode, Omit<CriticModeExplainer, 'mode'>> = {
  off: {
    titleKey: 'evolutionPage.criticExplain.offTitle',
    descKey: 'evolutionPage.criticExplain.offDesc',
    fallbackTitleZh: '关闭：不做完成前复核',
    fallbackDescZh: '目标通过物理验证后直接标记完成，不额外调用 Critic 复核。',
  },
  shadow: {
    titleKey: 'evolutionPage.criticExplain.shadowTitle',
    descKey: 'evolutionPage.criticExplain.shadowDesc',
    fallbackTitleZh: '影子模式（推荐）：只记录不拦停',
    fallbackDescZh: '目标完成前会独立评审交付证据并把结论记入下方台账，但不打断或改写任务结局，适合先观察准确度。',
  },
  enforce: {
    titleKey: 'evolutionPage.criticExplain.enforceTitle',
    descKey: 'evolutionPage.criticExplain.enforceDesc',
    fallbackTitleZh: '强制模式：不通过就退回修改',
    fallbackDescZh: '评审给出 REVISE 或 REJECT 时，会阻止目标直接完工并要求继续补齐证据或修复遗漏项。',
  },
}

export function describeCriticMode(mode: CriticMode): CriticModeExplainer {
  const m = CRITIC_EXPLAINERS[mode] ?? CRITIC_EXPLAINERS.shadow
  return { mode, ...m }
}
