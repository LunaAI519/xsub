// 全项目唯一允许了解 X 内部结构的文件（BRIEF §1.3）——含 GraphQL JSON 与页面 DOM 两类知识。
// X 改版维修流程：更新 test/fixtures/ → npm test → 修本文件。
// 结构依据：真实 TweetDetail / HomeTimeline 响应（已脱敏入 fixtures）。

/** 归一化后的视频元数据，下游各模块只认识这个结构 */
export interface XVideoMeta {
  tweetId: string
  mediaId: string
  durationMs: number
  /** 推文语言字段（如 "en"），拿不到时为 null */
  lang: string | null
  /** mp4 直链变体，按码率升序 */
  variants: { url: string; bitrate: number; contentType: string }[]
  /** m3u8 主清单地址（CC 路线入口），无则 null */
  playlistUrl: string | null
}

/**
 * 从拦截到的 GraphQL 响应 JSON 中递归提取全部视频元数据。
 * 不依赖具体操作名的外层包装（TweetDetail/HomeTimeline/…通用）：
 * 凡是带 rest_id + legacy.extended_entities.media[].video_info 的节点都算一条。
 */
export function extractVideoMetas(graphqlJson: unknown): XVideoMeta[] {
  const out: XVideoMeta[] = []
  const seen = new Set<string>()
  walk(graphqlJson)
  return out

  function walk(node: unknown): void {
    if (Array.isArray(node)) {
      for (const v of node) walk(v)
      return
    }
    if (!node || typeof node !== 'object') return
    const obj = node as Record<string, unknown>
    if (typeof obj.rest_id === 'string' && obj.legacy && typeof obj.legacy === 'object') {
      collect(obj.rest_id, obj.legacy as Record<string, unknown>)
    }
    for (const v of Object.values(obj)) walk(v)
  }

  function collect(tweetId: string, legacy: Record<string, unknown>): void {
    const ee = legacy.extended_entities as { media?: unknown[] } | undefined
    if (!Array.isArray(ee?.media)) return
    const lang = typeof legacy.lang === 'string' ? legacy.lang : null
    for (const raw of ee.media) {
      if (!raw || typeof raw !== 'object') continue
      const media = raw as Record<string, unknown>
      const vi = media.video_info as Record<string, unknown> | undefined
      if (!vi || typeof vi !== 'object') continue
      const mediaId = typeof media.id_str === 'string' ? media.id_str : ''
      const key = `${tweetId}/${mediaId}`
      if (seen.has(key)) continue
      seen.add(key)

      const variants: XVideoMeta['variants'] = []
      let playlistUrl: string | null = null
      for (const vRaw of Array.isArray(vi.variants) ? vi.variants : []) {
        const v = vRaw as Record<string, unknown>
        if (typeof v.url !== 'string') continue
        if (v.content_type === 'application/x-mpegURL') {
          playlistUrl = v.url
        } else if (v.content_type === 'video/mp4') {
          variants.push({
            url: v.url,
            bitrate: typeof v.bitrate === 'number' ? v.bitrate : 0,
            contentType: 'video/mp4',
          })
        }
      }
      variants.sort((a, b) => a.bitrate - b.bitrate)

      out.push({
        tweetId,
        mediaId,
        durationMs: typeof vi.duration_millis === 'number' ? vi.duration_millis : 0,
        lang,
        variants,
        playlistUrl,
      })
    }
  }
}

/**
 * DOM 知识：从 <video> 元素定位所属推文 ID。
 * 信息流内联 = 所在 article 内第一个 /status/ 链接（时间戳链接）；详情页兜底 = 地址栏。
 */
export function findTweetIdForVideo(video: Element): string | null {
  const article = video.closest('article')
  if (article) {
    for (const a of Array.from(article.querySelectorAll('a[href]'))) {
      const m = a.getAttribute('href')?.match(/\/status\/(\d+)/)
      if (m) return m[1]
    }
  }
  const m = window.location.pathname.match(/\/status\/(\d+)/)
  return m ? m[1] : null
}

/** DOM 知识：字幕 overlay 挂载容器。优先 X 播放器组件外层，找不到退回 video 父元素。 */
export function findOverlayContainer(video: HTMLVideoElement): HTMLElement {
  const player = video.closest<HTMLElement>(
    '[data-testid="videoPlayer"], [data-testid="videoComponent"]',
  )
  return player ?? video.parentElement ?? video
}
