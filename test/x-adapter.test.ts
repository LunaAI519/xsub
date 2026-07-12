// adapter 单测全部跑在脱敏真实样本上（BRIEF §2.1）。
// X 改版维修流程：更新 fixtures → 本文件红了 → 修 x-adapter.ts。
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { extractVideoMetas } from '../src/lib/x-adapter'

const fixture = (name: string) =>
  JSON.parse(readFileSync(new URL(`fixtures/${name}`, import.meta.url), 'utf-8')) as unknown

describe('extractVideoMetas · TweetDetail（31 分钟 AIDevCon 金标准样本）', () => {
  const metas = extractVideoMetas(fixture('tweet-detail.json'))

  it('整个详情页（38 条推文的会话）只有 1 条视频', () => {
    expect(metas).toHaveLength(1)
  })

  it('tweetId / mediaId / 时长 / 语言与真实值一致', () => {
    const m = metas[0]
    expect(m.tweetId).toBe('2073478027795726822')
    expect(m.mediaId).toBe('2073476181492461569')
    expect(m.durationMs).toBe(1866348)
    expect(m.lang).toBe('en')
  })

  it('拿到 m3u8 主清单地址与按码率升序的 mp4 变体', () => {
    const m = metas[0]
    expect(m.playlistUrl).toContain('.m3u8')
    expect(m.variants.map((v) => v.bitrate)).toEqual([256000, 832000, 2176000, 10368000])
    expect(m.variants.every((v) => v.contentType === 'video/mp4')).toBe(true)
  })
})

describe('extractVideoMetas · HomeTimeline（信息流）', () => {
  const metas = extractVideoMetas(fixture('home-timeline.json'))

  it('提取出全部 10 条视频，无重复', () => {
    expect(metas).toHaveLength(10)
    const keys = metas.map((m) => `${m.tweetId}/${m.mediaId}`)
    expect(new Set(keys).size).toBe(keys.length)
  })

  it('语言字段可用于过滤（样本里同时有 en 与 zh）', () => {
    const langs = new Set(metas.map((m) => m.lang))
    expect(langs.has('en')).toBe(true)
    expect(langs.has('zh')).toBe(true)
  })

  it('每条都有可用的播放地址（m3u8 或 mp4 至少其一）', () => {
    for (const m of metas) {
      expect(m.playlistUrl !== null || m.variants.length > 0).toBe(true)
      expect(m.tweetId).toMatch(/^\d+$/)
      expect(m.mediaId).toMatch(/^\d+$/)
    }
  })

  it('对非法输入返回空数组而不抛错', () => {
    expect(extractVideoMetas(null)).toEqual([])
    expect(extractVideoMetas('x')).toEqual([])
    expect(extractVideoMetas({ data: [] })).toEqual([])
  })
})
