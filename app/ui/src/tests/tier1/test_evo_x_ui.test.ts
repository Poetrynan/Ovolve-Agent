import { describe, it, expect } from 'vitest'
import * as fs from 'node:fs'
import * as path from 'node:path'

import {
  findForbiddenJargon,
  groupPendingProposals,
  plainHealthLabel,
} from '@components/evolution/habitHelpers'
import type { Proposal } from '@store/evolutionStore'

function makeProposal(overrides: Partial<Proposal> = {}): Proposal {
  return {
    id: 'prop-1',
    signature: 'sig-1',
    kind: 'user_correction',
    toolName: 'run_command',
    targetFile: 'AGENTS.md',
    draft: '- Run targeted tests before finishing',
    rationale: '',
    hits: 2,
    status: 'pending',
    createdAt: 1700000000,
    decidedAt: 0,
    applied: false,
    ...overrides,
  }
}

describe('Ovolve Evo-X Phase 3 UI: Calm 2-Tab Habit Book & Zero-Jargon Guardrails', () => {
  it('1. groupPendingProposals silently filters blocked/decided drafts and merges duplicate IDs', () => {
    const grouped = groupPendingProposals([
      makeProposal({ id: 'p1', draft: '- Always run vitest after edits', hits: 2, status: 'pending' }),
      makeProposal({ id: 'p2', draft: '- Always run vitest after edits', hits: 3, status: 'pending' }),
      makeProposal({ id: 'p3', draft: '- Unsafe blocked rule', status: 'misevolution_blocked' }),
      makeProposal({ id: 'p4', draft: '- Already rejected', status: 'rejected' }),
      makeProposal({ id: 'p5', draft: '- Already accepted', status: 'accepted' }),
      makeProposal({ id: 'p6', draft: '- Quarantined item', status: 'quarantined' }),
    ])
    expect(grouped).toHaveLength(1)
    expect(grouped[0].groupedIds).toEqual(['p1', 'p2'])
    expect(grouped[0].totalHits).toBe(5)
  })

  it('2. plainHealthLabel translates internal states into calm everyday language', () => {
    expect(plainHealthLabel('effective', 'zh')).toEqual({ tone: 'effective', label: '实测有效' })
    expect(plainHealthLabel('verified', 'zh')).toEqual({ tone: 'effective', label: '实测有效' })
    expect(plainHealthLabel('ineffective', 'zh')).toEqual({ tone: 'review_needed', label: '建议停用' })
    expect(plainHealthLabel('refuted', 'zh')).toEqual({ tone: 'review_needed', label: '建议停用' })
    expect(plainHealthLabel(undefined, 'zh')).toEqual({ tone: 'observing', label: '观察中' })
    expect(plainHealthLabel('effective', 'en')).toEqual({ tone: 'effective', label: 'Proven helpful' })
  })

  it('3. EvolutionPage and HabitProposalCard expose zero academic/engineering jargon and use a 2-tab layout', () => {
    const uiRoot = path.resolve(__dirname, '../..')
    const evolutionSrc = fs.readFileSync(path.join(uiRoot, 'pages/EvolutionPage.tsx'), 'utf8')
    const cardSrc = fs.readFileSync(path.join(uiRoot, 'components/evolution/HabitProposalCard.tsx'), 'utf8')

    expect(findForbiddenJargon(evolutionSrc)).toEqual([])
    expect(findForbiddenJargon(cardSrc)).toEqual([])
    expect(evolutionSrc).toContain("type HabitTab = 'pending' | 'remembered'")
    expect(evolutionSrc).not.toContain('MciTrendChart')
  })
})
