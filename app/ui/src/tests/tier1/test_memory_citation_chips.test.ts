import { describe, expect, it } from 'vitest'
import { extractMemCitationsFromText } from '@components/chat/MemoryCitationChips'

describe('extractMemCitationsFromText', () => {
  it('returns the original text when there is no citation block', () => {
    const raw = 'hello world'
    expect(extractMemCitationsFromText(raw)).toEqual({ cleanText: raw, citations: [] })
  })

  it('strips the block and parses file:line notes', () => {
    const raw = [
      'Done.',
      '<mem-citation>',
      '<citation_entries>',
      'MEMORY.md:12-14|note=[user prefers Chinese]',
      'notes/a.md:3|note=[workspace root]',
      '</citation_entries>',
      '</mem-citation>',
    ].join('\n')
    const { cleanText, citations } = extractMemCitationsFromText(raw)
    expect(cleanText).toBe('Done.')
    expect(citations).toHaveLength(2)
    expect(citations[0]).toMatchObject({ file: 'MEMORY.md', lineStart: 12, lineEnd: 14, note: 'user prefers Chinese' })
    expect(citations[1]).toMatchObject({ file: 'notes/a.md', lineStart: 3, lineEnd: 3 })
  })
})
