// @vitest-environment jsdom
// 渲染层集成测试：双语字幕必须「中文主行在上、英文副行在下」（README/文章承诺的效果）。
// 走真实 main.ts：postMessage 注入元数据 → play 事件 → 假 Port 推 done(cues) → seeked 触发显示。

import { describe, it, expect, beforeEach, vi } from 'vitest'

interface FakePort {
  onMessage: { addListener: (fn: (m: unknown) => void) => void }
  onDisconnect: { addListener: (fn: () => void) => void }
  postMessage: (m: unknown) => void
  disconnect: () => void
  emit: (m: unknown) => void
  sent: unknown[]
}

function makePort(): FakePort {
  const listeners: ((m: unknown) => void)[] = []
  const port: FakePort = {
    sent: [],
    onMessage: { addListener: (fn) => listeners.push(fn) },
    onDisconnect: { addListener: () => {} },
    postMessage: (m) => port.sent.push(m),
    disconnect: () => {},
    emit: (m) => listeners.forEach((fn) => fn(m)),
  }
  return port
}

const GRAPHQL_BODY = JSON.stringify({
  data: {
    tweetResult: {
      result: {
        rest_id: '123',
        legacy: {
          lang: 'en',
          extended_entities: {
            media: [
              {
                id_str: 'm1',
                video_info: {
                  duration_millis: 10000,
                  variants: [
                    { content_type: 'video/mp4', url: 'https://video.twimg.com/x.mp4', bitrate: 256000 },
                    { content_type: 'application/x-mpegURL', url: 'https://video.twimg.com/x.m3u8' },
                  ],
                },
              },
            ],
          },
        },
      },
    },
  },
})

async function boot(): Promise<{ port: FakePort; video: HTMLVideoElement }> {
  const port = makePort()
  vi.stubGlobal('chrome', {
    runtime: {
      id: 'test-ext',
      connect: () => port,
    },
  })
  vi.stubGlobal('requestAnimationFrame', () => 0)

  document.body.innerHTML = `
    <article>
      <a href="/someone/status/123">timestamp</a>
      <div data-testid="videoPlayer"><video></video></div>
    </article>`

  await import('../src/content/main')
  // main.ts 扫描 <video> 有 300ms 防抖，等它 attach 完再驱动事件
  await new Promise((r) => setTimeout(r, 400))

  window.dispatchEvent(
    new MessageEvent('message', {
      data: { type: 'xsub:graphql-response', body: GRAPHQL_BODY },
      origin: window.location.origin,
      source: window as unknown as MessageEventSource,
    }),
  )

  const video = document.querySelector('video')!
  video.dispatchEvent(new Event('play'))
  return { port, video }
}

describe('字幕渲染层（双语显示）', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
    vi.resetModules()
  })

  it('done 全量双语 cues：中文在上，英文副行可见', async () => {
    const { port, video } = await boot()
    expect(port.sent.some((m) => (m as { type?: string }).type === 'process')).toBe(true)

    port.emit({
      type: 'done',
      cached: true,
      cues: [{ s: 0, e: 5000, en: 'Hello world, this is English.', zh: '你好世界，这是中文。' }],
    })

    Object.defineProperty(video, 'currentTime', { value: 1, configurable: true })
    video.dispatchEvent(new Event('seeked'))

    const zh = document.querySelector<HTMLElement>('.xsub-zh')!
    const en = document.querySelector<HTMLElement>('.xsub-en')!
    expect(zh.textContent).toBe('你好世界，这是中文。')
    expect(en.textContent).toBe('Hello world, this is English.')
    expect(en.style.display).not.toBe('none')
  })

  it('cues-en 英文先行：翻译未到前只显示英文', async () => {
    const { port, video } = await boot()
    port.emit({ type: 'cues-en', cues: [{ s: 0, e: 5000, en: 'Only English for now.' }] })

    Object.defineProperty(video, 'currentTime', { value: 1, configurable: true })
    video.dispatchEvent(new Event('seeked'))

    const zh = document.querySelector<HTMLElement>('.xsub-zh')!
    const en = document.querySelector<HTMLElement>('.xsub-en')!
    expect(zh.textContent).toBe('Only English for now.')
    expect(en.style.display).toBe('none')
  })

  it('partial 分批替换：英文行保留，中文行更新', async () => {
    const { port, video } = await boot()
    port.emit({
      type: 'cues-en',
      cues: [
        { s: 0, e: 4000, en: 'First sentence.' },
        { s: 5000, e: 9000, en: 'Second sentence.' },
      ],
    })
    port.emit({ type: 'partial', done: 1, total: 2, cues: [{ s: 0, e: 4000, en: 'First sentence.', zh: '第一句。' }] })
    port.emit({ type: 'partial', done: 2, total: 2, cues: [{ s: 5000, e: 9000, en: 'Second sentence.', zh: '第二句。' }] })

    Object.defineProperty(video, 'currentTime', { value: 6, configurable: true })
    video.dispatchEvent(new Event('seeked'))

    const zh = document.querySelector<HTMLElement>('.xsub-zh')!
    const en = document.querySelector<HTMLElement>('.xsub-en')!
    expect(zh.textContent).toBe('第二句。')
    expect(en.textContent).toBe('Second sentence.')
    expect(en.style.display).not.toBe('none')
  })

  it('防御：缓存脏数据缺 en 字段时只显示中文单行，不渲染 "undefined"', async () => {
    const { port, video } = await boot()
    port.emit({
      type: 'done',
      cached: true,
      cues: [{ s: 0, e: 5000, zh: '只有中文，没有英文字段。' }],
    })

    Object.defineProperty(video, 'currentTime', { value: 1, configurable: true })
    video.dispatchEvent(new Event('seeked'))

    const zh = document.querySelector<HTMLElement>('.xsub-zh')!
    const en = document.querySelector<HTMLElement>('.xsub-en')!
    expect(zh.textContent).toBe('只有中文，没有英文字段。')
    expect(zh.textContent).not.toContain('undefined')
    expect(en.textContent).not.toContain('undefined')
    expect(en.style.display).toBe('none')
  })

  it('防御：zh 与 en 相同（源轨非英文）时只显示单行，不重复堆两行', async () => {
    const { port, video } = await boot()
    port.emit({
      type: 'done',
      cached: true,
      cues: [{ s: 0, e: 5000, en: '中文内容', zh: '中文内容' }],
    })

    Object.defineProperty(video, 'currentTime', { value: 1, configurable: true })
    video.dispatchEvent(new Event('seeked'))

    const en = document.querySelector<HTMLElement>('.xsub-en')!
    expect(en.style.display).toBe('none')
  })
})
