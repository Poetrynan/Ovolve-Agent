/**
 * Pure presentation helpers for the user-facing AI Habit Book (EvolutionPage).
 * Keeps user-facing copy completely free of academic or internal engineering jargon.
 */
import type { Proposal } from '@store/evolutionStore'

export interface GroupedProposal {
  representative: Proposal
  groupedIds: string[]
  totalHits: number
}

const BLOCKED_OR_TERMINAL_STATUSES = new Set([
  'accepted',
  'rejected',
  'misevolution_blocked',
  'quarantined',
  'deprecated',
  'revoked',
])

/**
 * Filters out non-pending / backend-blocked drafts silently and merges duplicate drafts
 * while preserving every underlying DB proposal ID so Approve/Ignore settles the entire group.
 */
export function groupPendingProposals(proposals: readonly Proposal[]): GroupedProposal[] {
  const map = new Map<string, GroupedProposal>()
  for (const p of proposals) {
    const status = String(p.status || 'pending').toLowerCase()
    if (BLOCKED_OR_TERMINAL_STATUSES.has(status) || status !== 'pending') continue
    const cleanDraft = String(p.userAdvice || p.draft || '').trim()
    if (!cleanDraft) continue
    const key = `${p.targetFile || 'AGENTS.md'}::${cleanDraft.toLowerCase()}`
    const existing = map.get(key)
    if (existing) {
      existing.groupedIds.push(p.id)
      existing.totalHits += Math.max(1, Number(p.hits || 1))
    } else {
      map.set(key, {
        representative: { ...p },
        groupedIds: [p.id],
        totalHits: Math.max(1, Number(p.hits || 1)),
      })
    }
  }
  return Array.from(map.values())
}

export interface PlainHealthBadge {
  tone: 'effective' | 'observing' | 'review_needed'
  label: string
}

/**
 * Translates backend effect / belief states into calm, everyday Chinese/English labels.
 */
export function plainHealthLabel(effect?: string, lang = 'zh'): PlainHealthBadge {
  const isEn = lang.startsWith('en')
  const norm = String(effect || '').trim().toLowerCase()
  if (norm === 'effective' || norm === 'verified' || norm === 'supported') {
    return { tone: 'effective', label: isEn ? 'Proven helpful' : '实测有效' }
  }
  if (norm === 'ineffective' || norm === 'refuted' || norm === 'review_needed') {
    return { tone: 'review_needed', label: isEn ? 'Consider forgetting' : '建议停用' }
  }
  return { tone: 'observing', label: isEn ? 'Observing' : '观察中' }
}

/** Academic / internal engineering terms that MUST NEVER leak into primary user-facing UI. */
export const FORBIDDEN_USER_JARGON = [
  'NO_OP',
  'Pareto',
  'causalBeta',
  'causal_beta',
  'RVD',
  'FGSE',
  'PolicyKey',
  'EVOMAL',
  'SteppingStone',
  'DoppelVet',
] as const

export function findForbiddenJargon(text: string): string[] {
  const s = String(text || '')
  return FORBIDDEN_USER_JARGON.filter((term) => s.includes(term))
}
