import { describe, it, expect, beforeEach } from 'vitest'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { extractHits } from '@/components/ui/chat/toolRenderers'
import { CitationPill, resolveSearchHit } from '@/components/ui/chat/CitationPill'
import { renderWithCitations } from '@/components/ui/chat/MarkdownContent'
import { useAgentStore } from '@/store/agentStore'

describe('CitationPill & extractHits', () => {
  beforeEach(() => {
    useAgentStore.setState({
      toolCalls: [],
    })
  })

  describe('extractHits', () => {
    it('returns empty array on null or undefined', () => {
      expect(extractHits(null)).toEqual([])
      expect(extractHits(undefined)).toEqual([])
    })

    it('extracts hits from structured XML tags', () => {
      const xml = `
        <web_search_result no="1">
          <website_title>Ovolve Documentation</website_title>
          <website_link>https://docs.ovolve.ai/guide</website_link>
          <snippet>Comprehensive guide for Ovolve platform.</snippet>
        </web_search_result>
        <web_search_result no="2">
          <website_title>Deep Learning Research</website_title>
          <website_link>https://arxiv.org/abs/1234.5678</website_link>
          <snippet>New advances in transformer architectures.</snippet>
        </web_search_result>
      `
      const hits = extractHits(xml)
      expect(hits).toHaveLength(2)
      expect(hits[0]).toEqual({
        no: 1,
        title: 'Ovolve Documentation',
        url: 'https://docs.ovolve.ai/guide',
        domain: 'docs.ovolve.ai',
        snippet: 'Comprehensive guide for Ovolve platform.',
      })
      expect(hits[1]).toEqual({
        no: 2,
        title: 'Deep Learning Research',
        url: 'https://arxiv.org/abs/1234.5678',
        domain: 'arxiv.org',
        snippet: 'New advances in transformer architectures.',
      })
    })

    it('extracts hits from Markdown list format', () => {
      const md = `
**1. [TypeScript 5.0 Release](https://devblogs.microsoft.com/typescript/announcing-typescript-5-0/)**
> **Summary**: Decorators, const type parameters, and faster builds.

**2. [Vite Guide](https://vitejs.dev/guide/)**
> **Summary**: Next generation frontend tooling.
      `
      const hits = extractHits(md)
      expect(hits).toHaveLength(2)
      expect(hits[0].no).toBe(1)
      expect(hits[0].title).toBe('TypeScript 5.0 Release')
      expect(hits[0].url).toBe('https://devblogs.microsoft.com/typescript/announcing-typescript-5-0/')
      expect(hits[0].snippet).toBe('Decorators, const type parameters, and faster builds.')
      expect(hits[0].domain).toBe('devblogs.microsoft.com')
    })

    it('falls back to raw URL extraction', () => {
      const raw = 'Check out this website: https://example.com/test for more details.'
      const hits = extractHits(raw)
      expect(hits).toHaveLength(1)
      expect(hits[0].url).toBe('https://example.com/test')
      expect(hits[0].domain).toBe('example.com')
    })
  })

  describe('resolveSearchHit', () => {
    it('finds hit by no in reverse tool calls', () => {
      const toolCalls = [
        {
          toolName: 'web_search',
          result: `<web_search_result no="1"><website_link>https://first.com</website_link><website_title>First</website_title></web_search_result>`,
        },
        {
          toolName: 'web_search',
          result: `<web_search_result no="1"><website_link>https://latest.com</website_link><website_title>Latest</website_title></web_search_result>`,
        },
      ]
      const hit = resolveSearchHit(toolCalls, 1)
      expect(hit).toBeDefined()
      expect(hit?.url).toBe('https://latest.com')
      expect(hit?.title).toBe('Latest')
    })

    it('returns undefined if toolCalls is empty or no match', () => {
      expect(resolveSearchHit([], 1)).toBeUndefined()
    })
  })

  describe('CitationPill component', () => {
    it('renders index number inside citation button', () => {
      const html = renderToStaticMarkup(
        React.createElement(CitationPill, { index: 3 })
      )
      expect(html).toContain('3')
      expect(html).toContain('disabled=""')
    })

    it('renders hovercard tooltip with domain, title, and link when href is supplied', () => {
      const html = renderToStaticMarkup(
        React.createElement(CitationPill, {
          index: 1,
          href: 'https://github.com/facebook/react',
          title: 'React Library',
          snippet: 'The library for web and native user interfaces.',
        })
      )
      expect(html).toContain('1')
      expect(html).toContain('github.com')
      expect(html).toContain('React Library')
      expect(html).toContain('The library for web and native user interfaces.')
      expect(html).toContain('打开链接')
    })
  })

  describe('renderWithCitations', () => {
    it('returns plain string unchanged when no citation brackets exist', () => {
      const res = renderWithCitations('Simple text without citations.')
      expect(res).toBe('Simple text without citations.')
    })

    it('replaces [1] and [2] in text with CitationPill elements', () => {
      const res = renderWithCitations('According to recent research [1], performance increased [2].')
      const html = renderToStaticMarkup(React.createElement('div', null, res))
      expect(html).toContain('According to recent research')
      expect(html).toContain('performance increased')
      expect(html).toContain('1')
      expect(html).toContain('2')
    })
  })
})
