// DeepSeek 翻译协议测试：分批、索引校验、重试与降级（fetch 全部 mock，不打真实 API）。
import { describe, expect, it } from 'vitest'
import type { Cue } from '../src/lib/subtitle'
import {
  BATCH_SIZE,
  buildBatches,
  parseGlossary,
  translateCues,
  type TranslateConfig,
} from '../src/lib/translate-deepseek'

const cue = (i: number): Cue => ({ s: i * 1000, e: i * 1000 + 900, en: `sentence ${i}` })

function mockResponse(content: unknown): Response {
  return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(content) } }] }), {
    status: 200,
  })
}

const baseCfg = (fetchFn: typeof fetch): TranslateConfig => ({
  apiKey: 'test-key',
  baseUrl: 'https://api.example.test',
  model: 'test-model',
  glossary: {},
  fetchFn,
})

describe('buildBatches', () => {
  it('每批约 80 段（BRIEF §2.4）', () => {
    const batches = buildBatches(Array.from({ length: 200 }, (_, i) => i))
    expect(batches.map((b) => b.length)).toEqual([BATCH_SIZE, BATCH_SIZE, 200 - 2 * BATCH_SIZE])
  })
})

describe('translateCues', () => {
  it('正常翻译：全部段落拿到 zh，进度回调按批触发', async () => {
    const calls: string[] = []
    const fetchFn = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as {
        messages: { role: string; content: string }[]
      }
      const user = JSON.parse(body.messages[1].content) as {
        segments: { i: number; t: string }[]
        context: string[]
      }
      calls.push(`batch:${user.segments.length};ctx:${user.context.length}`)
      return mockResponse({ segments: user.segments.map((s) => ({ i: s.i, zh: `译-${s.t}` })) })
    }) as typeof fetch

    const cues = Array.from({ length: 100 }, (_, i) => cue(i))
    const progress: number[] = []
    const out = await translateCues(cues, baseCfg(fetchFn), (done) => progress.push(done))

    expect(out).toHaveLength(100)
    expect(out.every((c) => c.zh?.startsWith('译-'))).toBe(true)
    // 首批 20 段（快速首屏），之后每批 80
    expect(progress).toEqual([20, 100])
    // 第二批携带上一批末尾 3 段上下文
    expect(calls).toEqual(['batch:20;ctx:0', 'batch:80;ctx:3'])
  })

  it('索引缺失触发重试，重试成功后正常返回', async () => {
    let n = 0
    const fetchFn = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      n++
      const user = JSON.parse(
        (JSON.parse(String(init?.body)) as { messages: { content: string }[] }).messages[1].content,
      ) as { segments: { i: number; t: string }[] }
      if (n === 1) return mockResponse({ segments: [] }) // 第一次:缺索引
      return mockResponse({ segments: user.segments.map((s) => ({ i: s.i, zh: `zh${s.i}` })) })
    }) as typeof fetch

    const out = await translateCues([cue(0), cue(1)], baseCfg(fetchFn))
    expect(out.map((c) => c.zh)).toEqual(['zh0', 'zh1'])
    expect(n).toBe(2)
  })

  it('整批连续失败且逐段降级也全军覆没 → 抛错（失败可见，不静默保留原文）', async () => {
    const fetchFn = (async () => new Response('err', { status: 500 })) as typeof fetch
    await expect(translateCues([cue(0), cue(1)], baseCfg(fetchFn))).rejects.toThrow('翻译持续失败')
  })

  it('401/402/403（key 无效/欠费）→ 不做无谓重试，立刻报明确原因', async () => {
    let calls = 0
    const fetchFn = (async () => {
      calls++
      return new Response('insufficient balance', { status: 402 })
    }) as typeof fetch
    await expect(translateCues([cue(0)], baseCfg(fetchFn))).rejects.toThrow('检查 API Key 与余额')
    expect(calls).toBe(1)
  })

  it('偶发单段失败 → 保留该段英文，其余正常，不抛错', async () => {
    let n = 0
    const fetchFn = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      n++
      const user = JSON.parse(
        (JSON.parse(String(init?.body)) as { messages: { content: string }[] }).messages[1].content,
      ) as { segments: { i: number; t: string }[] }
      // 整批的 3 次尝试都失败 → 逐段降级:第 1 段成功,第 2 段失败
      if (user.segments.length > 1) return new Response('err', { status: 500 })
      if (user.segments[0].t === 'sentence 1') return new Response('err', { status: 500 })
      return mockResponse({ segments: [{ i: 0, zh: '成功' }] })
    }) as typeof fetch
    const out = await translateCues([cue(0), cue(1)], baseCfg(fetchFn))
    expect(out[0].zh).toBe('成功')
    expect(out[1].zh).toBe('sentence 1')
    expect(n).toBeGreaterThan(3)
  })
})

describe('parseGlossary', () => {
  it('每行 英文=中文，容忍空行与空白', () => {
    expect(parseGlossary('agent=智能体\n\n token = token值 \nbad-line')).toEqual({
      agent: '智能体',
      token: 'token值',
    })
    expect(parseGlossary(undefined)).toEqual({})
  })
})
