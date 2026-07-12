// M4 底层模块测试：音频轨解析跑在真实 fixtures 上，PCM 重采样跑合成信号。
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseAudioTracks, parseFmp4Playlist } from '../src/lib/hls-audio'
import { pcmChunks, toPcm16kMono, TARGET_SAMPLE_RATE } from '../src/lib/pcm'

const fx = (name: string) => readFileSync(join(__dirname, 'fixtures', name), 'utf-8')

describe('parseAudioTracks（真实 master 样本）', () => {
  it('提取三条音频轨并按码率升序', () => {
    const tracks = parseAudioTracks(fx('master-playlist-audio.m3u8'))
    expect(tracks.map((t) => t.bitrate)).toEqual([32000, 64000, 128000])
    expect(tracks[0].uri).toContain('/pl/mp4a/32000/')
  })
})

describe('parseFmp4Playlist（真实音频子清单样本）', () => {
  it('提取 MAP 初始化段与 .m4s 分段及时长', () => {
    const pl = parseFmp4Playlist(fx('audio-playlist.m3u8'))
    expect(pl.initUri).toContain('/aud/mp4a/0/0/32000/')
    expect(pl.segments.length).toBeGreaterThan(5)
    expect(pl.segments.every((s) => s.endsWith('.m4s'))).toBe(true)
    expect(pl.durationsSec[0]).toBeCloseTo(3)
    expect(pl.durationsSec.length).toBe(pl.segments.length)
  })
})

describe('toPcm16kMono', () => {
  it('44.1kHz 双声道 → 16kHz 单声道，长度按比例', () => {
    const n = 44100 // 1 秒
    const left = new Float32Array(n).fill(0.5)
    const right = new Float32Array(n).fill(-0.5)
    const out = toPcm16kMono([left, right], 44100)
    expect(out.length).toBe(TARGET_SAMPLE_RATE)
    // 双声道平均 = 0
    expect(Math.abs(out[100])).toBeLessThan(2)
  })

  it('超出 [-1,1] 的样本被限幅不溢出', () => {
    const ch = new Float32Array(1600).fill(1.5)
    const out = toPcm16kMono([ch], 16000)
    expect(out[0]).toBe(0x7fff)
  })

  it('16k 输入原样直通（长度不变，幅值正确）', () => {
    const ch = new Float32Array(16000).fill(0.25)
    const out = toPcm16kMono([ch], 16000)
    expect(out.length).toBe(16000)
    expect(out[500]).toBe(Math.round(0.25 * 0x7fff))
  })
})

describe('pcmChunks', () => {
  it('定长切片，尾片可短，字节数守恒', () => {
    const pcm = new Int16Array(10000)
    const chunks = [...pcmChunks(pcm, 3200)]
    expect(chunks.length).toBe(4)
    expect(chunks[3].byteLength).toBe((10000 - 3200 * 3) * 2)
    expect(chunks.reduce((s, c) => s + c.byteLength, 0)).toBe(pcm.byteLength)
  })
})
