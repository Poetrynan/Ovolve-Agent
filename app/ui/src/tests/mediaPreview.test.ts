import { describe, it, expect } from 'vitest'
import {
  extensionOf,
  mediaKindForExtension,
  classifyMedia,
  buildFileUrl,
  buildFileEndpointPath,
  resolveMediaSrc,
  extractMediaRefs,
} from '@/lib/mediaPreview'

describe('mediaPreview logic', () => {
  describe('extensionOf & mediaKindForExtension', () => {
    it('extracts extensions stripping query and hash', () => {
      expect(extensionOf('https://example.com/image.png?v=123#frag')).toBe('png')
      expect(extensionOf('C:\\path\\to\\file.PDF')).toBe('pdf')
      expect(extensionOf('video.mp4')).toBe('mp4')
      expect(extensionOf('audio.FLAC')).toBe('flac')
      expect(extensionOf('no_ext')).toBe('')
      expect(extensionOf('')).toBe('')
      expect(extensionOf('D:\\a.b\\c')).toBe('')
    })

    it('identifies media kinds correctly', () => {
      expect(mediaKindForExtension('png')).toBe('image')
      expect(mediaKindForExtension('jpg')).toBe('image')
      expect(mediaKindForExtension('webp')).toBe('image')
      expect(mediaKindForExtension('pdf')).toBe('pdf')
      expect(mediaKindForExtension('mp4')).toBe('video')
      expect(mediaKindForExtension('webm')).toBe('video')
      expect(mediaKindForExtension('mp3')).toBe('audio')
      expect(mediaKindForExtension('wav')).toBe('audio')
      expect(mediaKindForExtension('exe')).toBeNull()
      expect(mediaKindForExtension('ts')).toBeNull()
    })
  })

  describe('classifyMedia', () => {
    it('classifies regular file paths and URLs', () => {
      expect(classifyMedia('https://example.com/preview.png')).toBe('image')
      expect(classifyMedia('D:\\docs\\spec.pdf')).toBe('pdf')
      expect(classifyMedia('/var/videos/demo.mp4')).toBe('video')
      expect(classifyMedia('track.mp3')).toBe('audio')
      expect(classifyMedia('package.json')).toBeNull()
      expect(classifyMedia('')).toBeNull()
    })

    it('classifies data URIs by mime type', () => {
      expect(classifyMedia('data:image/png;base64,iVBORw0KGgo=')).toBe('image')
      expect(classifyMedia('data:application/pdf;base64,JVBERi0=')).toBe('pdf')
      expect(classifyMedia('data:video/mp4;base64,AAAA')).toBe('video')
      expect(classifyMedia('data:audio/wav;base64,UklGR')).toBe('audio')
      expect(classifyMedia('data:text/plain;charset=utf-8,hello')).toBeNull()
    })
  })

  describe('buildFileUrl & buildFileEndpointPath', () => {
    it('builds file:/// URLs with proper encoding', () => {
      expect(buildFileUrl('D:\\images\\my photo.png')).toBe('file:///D:/images/my%20photo.png')
      expect(buildFileUrl('file:///D:/already/file.png')).toBe('file:///D:/already/file.png')
      expect(buildFileUrl('/home/user/shot.jpg')).toBe('file:///home/user/shot.jpg')
    })

    it('builds /api/files endpoint path with URI encoded path', () => {
      expect(buildFileEndpointPath('D:\\images\\photo.png')).toBe('/api/files?path=D%3A%2Fimages%2Fphoto.png')
      expect(buildFileEndpointPath('/home/user/report.pdf')).toBe('/api/files?path=%2Fhome%2Fuser%2Freport.pdf')
    })
  })

  describe('resolveMediaSrc', () => {
    it('resolves http and data URIs directly', () => {
      expect(resolveMediaSrc('https://cdn.example.com/logo.svg')).toEqual({
        srcType: 'http',
        src: 'https://cdn.example.com/logo.svg',
      })
      expect(resolveMediaSrc('data:image/png;base64,123')).toEqual({
        srcType: 'data',
        src: 'data:image/png;base64,123',
      })
    })

    it('resolves local files to endpoint with fileUrl fallback', () => {
      const res = resolveMediaSrc('C:\\work\\chart.png')
      expect(res).toEqual({
        srcType: 'endpoint',
        src: '/api/files?path=C%3A%2Fwork%2Fchart.png',
        fileUrl: 'file:///C:/work/chart.png',
      })

      const tilde = resolveMediaSrc('~/.ovolve/cua_shots/screen.png')
      expect(tilde?.srcType).toBe('endpoint')
    })

    it('marks workspace relative paths as unresolved', () => {
      expect(resolveMediaSrc('src/assets/logo.png')).toEqual({
        srcType: 'unresolved',
        src: 'src/assets/logo.png',
      })
    })

    it('returns null for non-media strings', () => {
      expect(resolveMediaSrc('some text without media')).toBeNull()
      expect(resolveMediaSrc('C:\\work\\file.txt')).toBeNull()
    })
  })

  describe('extractMediaRefs', () => {
    it('extracts @file: and @image: mentions', () => {
      const text = [
        'User attached some files:',
        '@file:D:\\data\\report.pdf',
        '@image:C:\\Users\\Ovolve\\Pictures\\screenshot.png',
      ].join('\n')

      const refs = extractMediaRefs(text)
      expect(refs).toHaveLength(2)
      expect(refs[0]).toMatchObject({
        kind: 'pdf',
        filename: 'report.pdf',
      })
      expect(refs[1]).toMatchObject({
        kind: 'image',
        filename: 'screenshot.png',
      })
    })

    it('extracts Windows and POSIX absolute paths from general text', () => {
      const text = '生成的图表位于 C:\\workspace\\chart.png，另存为 /tmp/backup.png。'
      const refs = extractMediaRefs(text)
      expect(refs).toHaveLength(2)
      expect(refs[0].filename).toBe('chart.png')
      expect(refs[0].kind).toBe('image')
      expect(refs[1].filename).toBe('backup.png')
    })

    it('extracts http media links', () => {
      const text = 'Check out https://assets.ovolve.ai/demo.mp4 for video.'
      const refs = extractMediaRefs(text)
      expect(refs).toHaveLength(1)
      expect(refs[0].kind).toBe('video')
      expect(refs[0].resolved.srcType).toBe('http')
    })

    it('skips relative paths and bare filenames', () => {
      const text = 'See ./output.png, ../photo.jpg, and bare_file.pdf'
      const refs = extractMediaRefs(text)
      expect(refs).toHaveLength(0)
    })

    it('deduplicates references and caps at 8 items', () => {
      const lines: string[] = []
      // 10 distinct images + 2 duplicates
      for (let i = 1; i <= 10; i++) {
        lines.push(`D:\\images\\img_${i}.png`)
      }
      lines.push('D:\\images\\img_1.png')
      lines.push('D:\\images\\img_2.png')

      const refs = extractMediaRefs(lines.join('\n'))
      expect(refs).toHaveLength(8)
      expect(refs[0].filename).toBe('img_1.png')
      expect(refs[7].filename).toBe('img_8.png')
    })
  })
})
