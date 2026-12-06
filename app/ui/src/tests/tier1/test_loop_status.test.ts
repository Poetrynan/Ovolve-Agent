import { describe, expect, it } from 'vitest'
import {
  describeCriticMode,
  describeSkipReason,
  formatNextDue,
  type IntervalSkipReason,
} from '@/lib/loopStatus'

describe('loopStatus helpers', () => {
  it('formats next-due countdown across off, due, minutes, hours, and days', () => {
    const now = 1_700_000_000
    expect(formatNextDue(now + 3600, false, now)).toMatchObject({ key: 'off', isDue: false })
    expect(formatNextDue(0, true, now)).toMatchObject({ key: 'off', isDue: false })
    expect(formatNextDue(now - 5, true, now)).toMatchObject({ key: 'due', isDue: true })
    expect(formatNextDue(now + 1200, true, now)).toMatchObject({ key: 'minutes', count: 20, isDue: false })
    expect(formatNextDue(now + 3 * 3600, true, now)).toMatchObject({ key: 'hours', count: 3, isDue: false })
    expect(formatNextDue(now + 5 * 86400, true, now)).toMatchObject({ key: 'days', count: 5, isDue: false })
  })

  it('describes every IntervalSkipReason with tone and translation keys', () => {
    const all: IntervalSkipReason[] = [
      'disabled',
      'write_gate',
      'project_too_young',
      'too_recent',
      'spawn_gap',
      'due',
    ]
    for (const reason of all) {
      const view = describeSkipReason(reason)
      expect(view.reason).toBe(reason)
      expect(view.labelKey).toBe(`evolutionPage.skipReason.${reason}`)
      expect(view.fallbackLabelZh.length).toBeGreaterThan(0)
    }
    expect(describeSkipReason('write_gate').tone).toBe('warn')
    expect(describeSkipReason('due').tone).toBe('ok')
    expect(describeSkipReason('too_recent').tone).toBe('muted')
  })

  it('provides plain-language critic explainers for off, shadow, and enforce', () => {
    expect(describeCriticMode('off').titleKey).toBe('evolutionPage.criticExplain.offTitle')
    expect(describeCriticMode('shadow').titleKey).toBe('evolutionPage.criticExplain.shadowTitle')
    expect(describeCriticMode('enforce').titleKey).toBe('evolutionPage.criticExplain.enforceTitle')
  })
})
