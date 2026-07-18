// m3u8 / VTT 解析、碎句合并、时间轴对齐。纯逻辑，不碰 X 结构。
// 解析依据：2026-07-06 真实样本（test/fixtures/master-playlist.m3u8、subtitle.vtt）。

export interface Cue {
  /** 起点，毫秒 */
  s: number
  /** 终点，毫秒 */
  e: number
  en: string
  zh?: string
}

export interface MergeOptions {
  maxGapMs: number
  maxChars: number
  maxJoin: number
}

/** BRIEF §2.4 保守合并规则：间隔 <500ms、合并后 ≤90 字符、一次最多 2 句 */
export const DEFAULT_MERGE: MergeOptions = { maxGapMs: 500, maxChars: 90, maxJoin: 2 }

/**
 * 碎句预合并：ASR 句子破碎，直翻观感差；CC 路线同样适用。
 * 合并 cue 取首句起点、末句终点，文本以空格相接。
 */
export function mergeCues(cues: Cue[], opts: MergeOptions = DEFAULT_MERGE): Cue[] {
  const out: Cue[] = []
  let joined = 1
  for (const cue of cues) {
    const prev = out[out.length - 1]
    const merged = prev ? `${prev.en} ${cue.en}` : cue.en
    if (
      prev &&
      joined < opts.maxJoin &&
      cue.s - prev.e < opts.maxGapMs &&
      merged.length <= opts.maxChars
    ) {
      prev.e = cue.e
      prev.en = merged
      joined++
    } else {
      out.push({ ...cue })
      joined = 1
    }
  }
  return out
}

/** timeupdate 同步用：二分查找当前时间命中的 cue，未命中返回 null（BRIEF §2.5） */
export function findCueAt(cues: Cue[], timeMs: number): Cue | null {
  let lo = 0
  let hi = cues.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const c = cues[mid]
    if (timeMs < c.s) hi = mid - 1
    else if (timeMs >= c.e) lo = mid + 1
    else return c
  }
  return null
}

export interface SubtitleTrack {
  lang: string
  name: string
  /** 相对地址，调用方负责按主清单 URL 拼接 */
  uri: string
}

// #EXT-X-MEDIA 属性是逗号分隔，但引号内可以含逗号，需按属性对匹配
const ATTR_RE = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g

function parseAttrs(line: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  for (const m of line.matchAll(ATTR_RE)) attrs[m[1]] = m[2].replace(/^"|"$/g, '')
  return attrs
}

/** 解析 m3u8 主清单中的 #EXT-X-MEDIA:TYPE=SUBTITLES 轨道（BRIEF §2.2） */
export function parseMasterPlaylist(m3u8: string): SubtitleTrack[] {
  const tracks: SubtitleTrack[] = []
  for (const line of m3u8.split(/\r?\n/)) {
    if (!line.startsWith('#EXT-X-MEDIA:')) continue
    const attrs = parseAttrs(line.slice('#EXT-X-MEDIA:'.length))
    if (attrs.TYPE !== 'SUBTITLES' || !attrs.URI) continue
    tracks.push({ lang: attrs.LANGUAGE ?? '', name: attrs.NAME ?? '', uri: attrs.URI })
  }
  return tracks
}

/**
 * 只选英语字幕轨；没有英语轨返回 null（转 ASR 路线转写真实语音）。
 * 绝不能回退到 tracks[0]：非英语轨（中文/日文/X 自动翻译轨）会让 cue.en 变成非英文，
 * 双语层「中文在上、英文在下」就变成上下两行都是中文。
 */
export function pickEnglishTrack(tracks: SubtitleTrack[]): SubtitleTrack | null {
  return tracks.find((t) => t.lang.toLowerCase().startsWith('en')) ?? null
}

/** 字幕子清单 → .vtt 分段地址列表（顺序即播放顺序） */
export function parseMediaPlaylistSegments(m3u8: string): string[] {
  return m3u8
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'))
}

const TIME_RE = /(?:(\d+):)?(\d{1,2}):(\d{1,2})[.,](\d{1,3})/

function parseTime(t: string): number | null {
  const m = t.match(TIME_RE)
  if (!m) return null
  const [, h, mm, ss, ms] = m
  return (Number(h ?? 0) * 3600 + Number(mm) * 60 + Number(ss)) * 1000 + Number(ms.padEnd(3, '0'))
}

/** 解析 WebVTT 为 cue 列表。X 的自动字幕带 <X-word-ms …> 词级标签，一并剥掉。 */
export function parseVtt(vtt: string): Cue[] {
  const cues: Cue[] = []
  for (const block of vtt.replace(/^﻿/, '').split(/\r?\n\r?\n/)) {
    const lines = block.split(/\r?\n/).filter(Boolean)
    const timeIdx = lines.findIndex((l) => l.includes('-->'))
    if (timeIdx < 0) continue
    const [start, end] = lines[timeIdx].split('-->')
    const s = parseTime(start)
    const e = parseTime(end)
    if (s == null || e == null) continue
    const text = lines
      .slice(timeIdx + 1)
      .join(' ')
      .replace(/<[^>]*>/g, '')
      .replace(/\s+/g, ' ')
      .trim()
    if (text) cues.push({ s, e, en: text })
  }
  return cues
}
