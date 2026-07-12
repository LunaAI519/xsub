// DashScope 录音文件识别客户端测试：提交→轮询→取结果全链路 mock，不打真实 API。
// 结果结构依据 2026-07-07 官方文档（fixtures/dashscope-transcription.json，doc 派生样本，
// 首次真实转写成功后应换成脱敏真实响应）。
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { transcribe, type AsrConfig } from '../src/lib/asr-paraformer'

const transcriptionFixture = readFileSync(
  join(__dirname, 'fixtures/dashscope-transcription.json'),
  'utf-8',
)

const cfg = (fetchFn: typeof fetch): AsrConfig => ({
  apiKey: 'test-key',
  model: 'paraformer-v2',
  fetchFn,
  pollIntervalMs: 1,
  maxPolls: 5,
})

function seqFetch(handlers: ((url: string, init?: RequestInit) => Response)[]): typeof fetch {
  let i = 0
  return (async (url: RequestInfo | URL, init?: RequestInit) => {
    const h = handlers[Math.min(i, handlers.length - 1)]
    i++
    return h(String(url), init)
  }) as typeof fetch
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

describe('transcribe', () => {
  it('提交→轮询→取结果：返回排序后的句级时间戳', async () => {
    const seen: { url: string; init?: RequestInit }[] = []
    const fetchFn = seqFetch([
      (url, init) => {
        seen.push({ url, init })
        return json({ output: { task_id: 't-1', task_status: 'PENDING' } })
      },
      () => json({ output: { task_status: 'RUNNING' } }),
      () =>
        json({
          output: {
            task_status: 'SUCCEEDED',
            results: [{ subtask_status: 'SUCCEEDED', transcription_url: 'https://oss.test/r.json' }],
          },
        }),
      () => new Response(transcriptionFixture, { status: 200 }),
    ])

    const elapsed: number[] = []
    const sentences = await transcribe('https://relay.test/a/x?exp=1&sig=s', cfg(fetchFn), (s) =>
      elapsed.push(s),
    )

    // 提交请求：异步头 + 模型名 + 文件地址（2026-07-07 文档核对的调用形态）
    const submit = seen[0]
    expect(submit.url).toBe('https://dashscope.aliyuncs.com/api/v1/services/audio/asr/transcription')
    expect(new Headers(submit.init?.headers).get('X-DashScope-Async')).toBe('enable')
    const body = JSON.parse(String(submit.init?.body)) as {
      model: string
      input: { file_urls: string[] }
      parameters: { language_hints: string[] }
    }
    expect(body.model).toBe('paraformer-v2')
    expect(body.input.file_urls).toEqual(['https://relay.test/a/x?exp=1&sig=s'])
    expect(body.parameters.language_hints).toEqual(['en'])

    expect(sentences).toEqual([
      { beginTimeMs: 120, endTimeMs: 3480, text: 'Hello everyone and welcome back.' },
      { beginTimeMs: 3600, endTimeMs: 8200, text: 'Today we are going to talk about AI agents.' },
      { beginTimeMs: 8900, endTimeMs: 11000, text: "Let's get started." },
    ])
    expect(elapsed.length).toBeGreaterThan(0)
  })

  it('任务 FAILED：抛出含原因的错误（失败可见）', async () => {
    const fetchFn = seqFetch([
      () => json({ output: { task_id: 't-2', task_status: 'PENDING' } }),
      () => json({ output: { task_status: 'FAILED', code: 'InvalidFile', message: 'download failed' } }),
    ])
    await expect(transcribe('u', cfg(fetchFn))).rejects.toThrow(/FAILED.*InvalidFile.*download failed/)
  })

  it('整体 SUCCEEDED 但子任务失败：按失败处理（文档明示需看 subtask_status）', async () => {
    const fetchFn = seqFetch([
      () => json({ output: { task_id: 't-3', task_status: 'PENDING' } }),
      () =>
        json({
          output: {
            task_status: 'SUCCEEDED',
            results: [{ subtask_status: 'FAILED', code: 'FILE_403', message: 'fetch 403' }],
          },
        }),
    ])
    await expect(transcribe('u', cfg(fetchFn))).rejects.toThrow(/子任务失败.*FILE_403/)
  })

  it('提交被拒（如 key 无效）：立即抛错不轮询', async () => {
    const fetchFn = seqFetch([
      () => json({ code: 'InvalidApiKey', message: 'Invalid API-key provided.' }, 401),
    ])
    await expect(transcribe('u', cfg(fetchFn))).rejects.toThrow(/HTTP 401.*InvalidApiKey/)
  })

  it('结果无句子：报"结果为空"而非静默', async () => {
    const fetchFn = seqFetch([
      () => json({ output: { task_id: 't-4', task_status: 'PENDING' } }),
      () =>
        json({
          output: {
            task_status: 'SUCCEEDED',
            results: [{ subtask_status: 'SUCCEEDED', transcription_url: 'https://oss.test/e.json' }],
          },
        }),
      () => json({ transcripts: [{ sentences: [] }] }),
    ])
    await expect(transcribe('u', cfg(fetchFn))).rejects.toThrow(/结果为空/)
  })

  it('超过轮询上限：报超时', async () => {
    const fetchFn = seqFetch([
      () => json({ output: { task_id: 't-5', task_status: 'PENDING' } }),
      () => json({ output: { task_status: 'RUNNING' } }),
    ])
    await expect(transcribe('u', { ...cfg(fetchFn), maxPolls: 3 })).rejects.toThrow(/超时.*t-5/)
  })
})
