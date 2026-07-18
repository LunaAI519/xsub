// m3u8 / VTT 解析测试，跑在真实样本上（AIDevCon 31 分钟视频的字幕轨）。
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { parseMasterPlaylist, parseMediaPlaylistSegments, parseVtt, pickEnglishTrack } from '../src/lib/subtitle'

const fixture = (name: string) =>
  readFileSync(new URL(`fixtures/${name}`, import.meta.url), 'utf-8')

describe('parseMasterPlaylist（真实主清单）', () => {
  it('识别出英文 SUBTITLES 轨（引号内含逗号的属性不截断）', () => {
    const tracks = parseMasterPlaylist(fixture('master-playlist.m3u8'))
    expect(tracks).toHaveLength(1)
    expect(tracks[0].lang).toBe('en')
    expect(tracks[0].name).toBe('en (auto-generated)')
    expect(tracks[0].uri).toBe('/amplify_video/2073476181492461569/pl/s0/etgNzGfVkdn0tnIR.m3u8')
  })

  it('无字幕轨的清单返回空数组', () => {
    expect(parseMasterPlaylist('#EXTM3U\n#EXT-X-VERSION:6\n')).toEqual([])
  })
})

describe('pickEnglishTrack（只认英语轨，不回退 tracks[0]）', () => {
  it('多轨时选中英语轨', () => {
    const tracks = [
      { lang: 'zh-cn', name: '中文', uri: '/zh.m3u8' },
      { lang: 'en', name: 'English', uri: '/en.m3u8' },
    ]
    expect(pickEnglishTrack(tracks)?.uri).toBe('/en.m3u8')
  })

  it('en-US 等扩展标签也算英语', () => {
    expect(pickEnglishTrack([{ lang: 'en-US', name: '', uri: '/en.m3u8' }])?.lang).toBe('en-US')
  })

  it('只有中文/日文轨时返回 null（转 ASR，保证英文行是真实语音）', () => {
    const tracks = [
      { lang: 'zh-Hans', name: '中文（自动翻译）', uri: '/zh.m3u8' },
      { lang: 'ja', name: '日本語', uri: '/ja.m3u8' },
    ]
    expect(pickEnglishTrack(tracks)).toBeNull()
  })

  it('空轨列表返回 null', () => {
    expect(pickEnglishTrack([])).toBeNull()
  })
})

describe('parseMediaPlaylistSegments（真实字幕子清单）', () => {
  it('取出 .vtt 分段地址', () => {
    const segs = parseMediaPlaylistSegments(fixture('subtitle-playlist.m3u8'))
    expect(segs).toEqual(['/subtitles/amplify_video/2073476181492461569/0/34kFJfwl5ET9cEL5.vtt'])
  })
})

describe('parseVtt（真实 31 分钟自动字幕，155KB）', () => {
  const cues = parseVtt(fixture('subtitle.vtt'))

  it('首条 cue 时间与文本正确，X-word-ms 词级标签被剥掉', () => {
    expect(cues[0]).toEqual({
      s: 0,
      e: 1960,
      en: "and hope you're all having a wonderful day so",
    })
  })

  it('覆盖全片：cue 数量成规模、时间单调不减、末条接近 31 分钟', () => {
    expect(cues.length).toBeGreaterThan(400)
    for (let i = 1; i < cues.length; i++) expect(cues[i].s).toBeGreaterThanOrEqual(cues[i - 1].s)
    expect(cues[cues.length - 1].e).toBeGreaterThan(30 * 60 * 1000)
  })

  it('所有文本无残留标签、无空串', () => {
    for (const c of cues) {
      expect(c.en).not.toMatch(/[<>]/)
      expect(c.en.length).toBeGreaterThan(0)
    }
  })
})
