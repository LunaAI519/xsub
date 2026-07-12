// content 侧音频拉流（M4）：X 音频轨（fMP4 分段）→ 解码 → 16k 单声道 PCM 流。
// 只能跑在 content script（需要 AudioContext 与页面同源 CORS 取 twimg 分段），SW 里没有解码器。
// 解析逻辑在 lib/hls-audio（有单测），这里只做取流与解码的胶水。

import { parseAudioTracks, parseFmp4Playlist } from '../lib/hls-audio'
import { toPcm16kMono } from '../lib/pcm'

export interface PcmPiece {
  pcm: Int16Array
  /** 本段在整条音频里的起点（秒） */
  startSec: number
  durSec: number
}

/** 预取窗口：边解码边把后面几段拉回来，取流不成为瓶颈 */
const PREFETCH = 6

async function fetchBytes(url: string): Promise<ArrayBuffer> {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`音频分段抓取失败 HTTP ${res.status}`)
  return res.arrayBuffer()
}

async function fetchText(url: string): Promise<string> {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`清单抓取失败 HTTP ${res.status}`)
  return res.text()
}

function concat(a: ArrayBuffer, b: ArrayBuffer): ArrayBuffer {
  const out = new Uint8Array(a.byteLength + b.byteLength)
  out.set(new Uint8Array(a), 0)
  out.set(new Uint8Array(b), a.byteLength)
  return out.buffer
}

/**
 * 逐段产出 PCM。fMP4 每个 .m4s 需拼上 EXT-X-MAP 初始化段才可解码，
 * decodeAudioData 对「init+单段」拼接流的解码是 Chrome 支持的常见做法；
 * 若某段解码失败则跳过该段（3 秒空洞，转写容忍）。
 */
export async function* streamAudioPcm(masterPlaylistUrl: string): AsyncGenerator<PcmPiece> {
  const master = await fetchText(masterPlaylistUrl)
  const tracks = parseAudioTracks(master)
  if (!tracks.length) throw new Error('该视频没有独立音频轨')
  const trackUrl = new URL(tracks[0].uri, masterPlaylistUrl).href
  const pl = parseFmp4Playlist(await fetchText(trackUrl))
  if (!pl.initUri || !pl.segments.length) throw new Error('音频轨清单缺初始化段或分段')

  const init = await fetchBytes(new URL(pl.initUri, trackUrl).href)
  const ctx = new AudioContext({ sampleRate: 16000 })
  try {
    // 滚动预取窗口
    const pending: Promise<ArrayBuffer>[] = []
    const urlAt = (i: number) => new URL(pl.segments[i], trackUrl).href
    for (let i = 0; i < Math.min(PREFETCH, pl.segments.length); i++) {
      pending.push(fetchBytes(urlAt(i)))
    }
    let startSec = 0
    for (let i = 0; i < pl.segments.length; i++) {
      const segBytes = await pending.shift()!
      const next = i + PREFETCH
      if (next < pl.segments.length) pending.push(fetchBytes(urlAt(next)))

      const durSec = pl.durationsSec[i] || 3
      try {
        const buf = await ctx.decodeAudioData(concat(init, segBytes))
        const channels: Float32Array[] = []
        for (let c = 0; c < buf.numberOfChannels; c++) channels.push(buf.getChannelData(c))
        yield { pcm: toPcm16kMono(channels, buf.sampleRate), startSec, durSec }
      } catch {
        console.info('[xsub] 音频分段解码失败，跳过:', i)
      }
      startSec += durSec
    }
  } finally {
    void ctx.close()
  }
}
