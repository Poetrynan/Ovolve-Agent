import { describe, it, expect, beforeEach } from 'vitest'
import { buildWidgetHtml } from '@/lib/widgetBridge'
import { useWidgetStateStore } from '@/store/widgetStateStore'
import { parseMarkdownSegments } from '@/components/ui/chat/MarkdownContent'

describe('Gen UI / Widget Runtime', () => {
  beforeEach(() => {
    useWidgetStateStore.setState({
      widgetStates: {},
      activeWidgetKey: null,
      fullscreenWidgetKey: null,
    })
  })

  describe('buildWidgetHtml', () => {
    it('generates a sandboxed HTML document with CSP and theme', () => {
      const html = buildWidgetHtml({
        fragment: '<div id="test">Hello Ovolve Widget</div>',
        title: 'Test Metrics',
        theme: 'dark',
        initialState: { counter: 42 },
      })

      expect(html).toContain('<!doctype html>')
      expect(html).toContain('data-theme="dark"')
      expect(html).toContain('<title>Test Metrics</title>')
      expect(html).toContain('Content-Security-Policy')
      expect(html).toContain('<div id="test">Hello Ovolve Widget</div>')
      expect(html).toContain('id="ovolve-widget-initial-state"')
      expect(html).toContain('"counter":42')
    })

    it('escapes script tags inside initial state JSON to avoid breakout', () => {
      const html = buildWidgetHtml({
        fragment: '<p>Content</p>',
        theme: 'light',
        initialState: { attack: '</script><script>alert(1)</script>' },
      })

      expect(html).not.toContain('</script><script>')
      expect(html).toContain('\\u003c/script>')
    })
  })

  describe('useWidgetStateStore', () => {
    it('stores and retrieves widget state correctly', () => {
      const ok = useWidgetStateStore.getState().setWidgetState('widget-1', {
        modelContent: { step: 3, selectedTab: 'summary' },
        privateContent: { zoom: 1.5 },
      })

      expect(ok).toBe(true)
      const stored = useWidgetStateStore.getState().getWidgetState('widget-1')
      expect(stored).toBeDefined()
      expect(stored?.modelContent).toEqual({ step: 3, selectedTab: 'summary' })
      expect(stored?.privateContent).toEqual({ zoom: 1.5 })
      expect(typeof stored?.updatedAt).toBe('number')

      expect(useWidgetStateStore.getState().getLatestModelContent()).toEqual({
        step: 3,
        selectedTab: 'summary',
      })
    })

    it('clears active model content', () => {
      useWidgetStateStore.getState().setWidgetState('widget-2', {
        modelContent: { active: true },
      })
      expect(useWidgetStateStore.getState().getLatestModelContent()).toEqual({ active: true })

      useWidgetStateStore.getState().clearActiveModelContent()
      expect(useWidgetStateStore.getState().getLatestModelContent()).toBeNull()
    })

    it('rejects state exceeding 16 KiB limit', () => {
      const hugeString = 'x'.repeat(17 * 1024)
      const ok = useWidgetStateStore.getState().setWidgetState('widget-overflow', {
        modelContent: { big: hugeString },
      })

      expect(ok).toBe(false)
      expect(useWidgetStateStore.getState().getWidgetState('widget-overflow')).toBeUndefined()
    })

    it('manages fullscreen widget key', () => {
      useWidgetStateStore.getState().setFullscreenWidget('widget-fs-1')
      expect(useWidgetStateStore.getState().fullscreenWidgetKey).toBe('widget-fs-1')

      useWidgetStateStore.getState().setFullscreenWidget(null)
      expect(useWidgetStateStore.getState().fullscreenWidgetKey).toBeNull()
    })
  })

  describe('parseMarkdownSegments', () => {
    it('returns a single text segment when no directive is present', () => {
      const text = 'Here is regular response text.\nSecond line.'
      const segs = parseMarkdownSegments(text)
      expect(segs).toHaveLength(1)
      expect(segs[0]).toEqual({ type: 'text', content: text })
    })

    it('parses ::widget directive between text segments', () => {
      const raw = [
        'Before the widget',
        '::widget{"path":"/scratch/widgets/cpu.html","title":"CPU Monitor"}',
        'After the widget',
      ].join('\n')

      const segs = parseMarkdownSegments(raw)
      expect(segs).toHaveLength(3)
      expect(segs[0]).toEqual({ type: 'text', content: 'Before the widget' })
      expect(segs[1]).toEqual({
        type: 'widget',
        rawJson: '{"path":"/scratch/widgets/cpu.html","title":"CPU Monitor"}',
      })
      expect(segs[2]).toEqual({ type: 'text', content: 'After the widget' })
    })

    it('supports legacy ::visualize syntax', () => {
      const raw = '::visualize{"path":"/scratch/test.html","title":"Legacy"}'
      const segs = parseMarkdownSegments(raw)
      expect(segs).toHaveLength(1)
      expect(segs[0]).toEqual({
        type: 'widget',
        rawJson: '{"path":"/scratch/test.html","title":"Legacy"}',
      })
    })
  })
})
