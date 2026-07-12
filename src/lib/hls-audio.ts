// HLS 音频轨解析（M4 流式听写的音频源）。纯逻辑，不碰 X 结构之外的知识：
// 结构依据 test/fixtures/master-playlist-audio.m3u8 / audio-playlist.m3u8（2026-07-08 真实样本）。
// X 的音频轨是 fMP4：EXT-X-MAP 初始化段 + 3 秒一个的 .m4s 分段，二者按序拼接即为可解码流。

const ATTR_RE = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g

function parseAttrs(line: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  for (const m of line.matchAll(ATTR_RE)) attrs[m[1]] = m[2].replace(/^"|"$/g, '')
  return attrs
}

export interface AudioTrack {
  groupId: string
  /** 从 GROUP-ID（如 audio-32000）里解析出的码率，解析不出记 0 */
  bitrate: number
  /** 相对地址，调用方按主清单 URL 拼接 */
  uri: string
}

/** 主清单 → 音频轨列表（按码率升序，转写选最低的就够） */
export function parseAudioTracks(masterM3u8: string): AudioTrack[] {
  const tracks: AudioTrack[] = []
  for (const line of masterM3u8.split(/\r?\n/)) {
    if (!line.startsWith('#EXT-X-MEDIA:')) continue
    const attrs = parseAttrs(line.slice('#EXT-X-MEDIA:'.length))
    if (attrs.TYPE !== 'AUDIO' || !attrs.URI) continue
    const m = (attrs['GROUP-ID'] ?? '').match(/(\d+)\s*$/)
    tracks.push({
      groupId: attrs['GROUP-ID'] ?? '',
      bitrate: m ? Number(m[1]) : 0,
      uri: attrs.URI,
    })
  }
  return tracks.sort((a, b) => a.bitrate - b.bitrate)
}

export interface Fmp4Playlist {
  /** EXT-X-MAP 初始化段地址（相对），无则 null */
  initUri: string | null
  /** 分段地址列表（相对，播放顺序） */
  segments: string[]
  /** 每段时长秒（EXTINF），与 segments 对齐 */
  durationsSec: number[]
}

/** 音频子清单 → 初始化段 + 分段列表 */
export function parseFmp4Playlist(m3u8: string): Fmp4Playlist {
  let initUri: string | null = null
  const segments: string[] = []
  const durationsSec: number[] = []
  let pendingDur = 0
  for (const raw of m3u8.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    if (line.startsWith('#EXT-X-MAP:')) {
      initUri = parseAttrs(line.slice('#EXT-X-MAP:'.length)).URI ?? null
    } else if (line.startsWith('#EXTINF:')) {
      pendingDur = Number(line.slice('#EXTINF:'.length).split(',')[0]) || 0
    } else if (!line.startsWith('#')) {
      segments.push(line)
      durationsSec.push(pendingDur)
      pendingDur = 0
    }
  }
  return { initUri, segments, durationsSec }
}
