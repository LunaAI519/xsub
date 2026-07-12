// 实时识别 WebSocket 协议测试：假 WebSocket 驱动，协议 JSON 依据 2026-07-08 官方文档。
import { describe, expect, it } from 'vitest'
import { RealtimeAsr, type RtSentence } from '../src/lib/asr-realtime'

class FakeWs {
  sent: (string | Uint8Array)[] = []
  readyState = 0
  onopen: (() => void) | null = null
  onmessage: ((ev: { data: string }) => void) | null = null
  onerror: (() => void) | null = null
  onclose: (() => void) | null = null
  constructor(public url: string) {}
  send(d: string | Uint8Array): void {
    this.sent.push(d)
  }
  close(): void {
    this.readyState = 3
    this.onclose?.()
  }
  openNow(): void {
    this.readyState = 1
    this.onopen?.()
  }
  emit(obj: unknown): void {
    this.onmessage?.({ data: JSON.stringify(obj) })
  }
}

function setup() {
  let ws!: FakeWs
  const sentences: RtSentence[] = []
  const rt = new RealtimeAsr(
    {
      url: 'wss://fake.test/api-ws/v1/inference/?xsub=nonce',
      model: 'paraformer-realtime-v2',
      sampleRate: 16000,
      wsFactory: (u) => {
        ws = new FakeWs(u)
        return ws as unknown as WebSocket
      },
    },
    (s) => sentences.push(s),
  )
  return { rt, get ws() { return ws }, sentences }
}

describe('RealtimeAsr', () => {
  it('run-task 结构符合文档，task-started 后握手完成', async () => {
    const t = setup()
    const opened = t.rt.open()
    t.ws.openNow()
    const runTask = JSON.parse(String(t.ws.sent[0])) as {
      header: { action: string; task_id: string; streaming: string }
      payload: { task_group: string; function: string; model: string; parameters: Record<string, unknown>; input: object }
    }
    expect(runTask.header.action).toBe('run-task')
    expect(runTask.header.streaming).toBe('duplex')
    expect(runTask.header.task_id).toMatch(/^[0-9a-f]{32}$/)
    expect(runTask.payload.task_group).toBe('audio')
    expect(runTask.payload.function).toBe('recognition')
    expect(runTask.payload.model).toBe('paraformer-realtime-v2')
    expect(runTask.payload.parameters).toMatchObject({ format: 'pcm', sample_rate: 16000, language_hints: ['en'] })
    expect(runTask.payload.input).toEqual({})

    t.ws.emit({ header: { event: 'task-started' }, payload: {} })
    await expect(opened).resolves.toBeUndefined()
  })

  it('只回调整句：跳过中间结果与心跳包，毫秒时间戳透传', async () => {
    const t = setup()
    const opened = t.rt.open()
    t.ws.openNow()
    t.ws.emit({ header: { event: 'task-started' }, payload: {} })
    await opened

    t.ws.emit({ header: { event: 'result-generated' }, payload: { output: { sentence: { begin_time: 170, end_time: null, text: 'hello wor', sentence_end: false } } } })
    t.ws.emit({ header: { event: 'result-generated' }, payload: { output: { sentence: { begin_time: 0, end_time: 0, text: '', heartbeat: true, sentence_end: true } } } })
    t.ws.emit({ header: { event: 'result-generated' }, payload: { output: { sentence: { begin_time: 170, end_time: 2350, text: 'Hello world.', sentence_end: true } } } })

    expect(t.sentences).toEqual([{ s: 170, e: 2350, text: 'Hello world.' }])
  })

  it('finish 发 finish-task 并等 task-finished', async () => {
    const t = setup()
    const opened = t.rt.open()
    t.ws.openNow()
    t.ws.emit({ header: { event: 'task-started' }, payload: {} })
    await opened

    t.rt.sendAudio(new Uint8Array(8))
    const fin = t.rt.finish()
    const finishMsg = JSON.parse(String(t.ws.sent.at(-1))) as { header: { action: string } }
    expect(finishMsg.header.action).toBe('finish-task')
    t.ws.emit({ header: { event: 'task-finished' }, payload: { output: {}, usage: null } })
    await expect(fin).resolves.toBeUndefined()
    // 二进制帧原样发送
    expect(t.ws.sent.some((d) => d instanceof Uint8Array)).toBe(true)
  })

  it('task-failed：握手拒绝并带上错误码，之后 sendAudio 抛错', async () => {
    const t = setup()
    const opened = t.rt.open()
    t.ws.openNow()
    t.ws.emit({ header: { event: 'task-failed', error_code: 'UNSUPPORTED_FORMAT', error_message: 'bad audio' }, payload: {} })
    await expect(opened).rejects.toThrow(/UNSUPPORTED_FORMAT bad audio/)
    expect(() => t.rt.sendAudio(new Uint8Array(4))).toThrow(/UNSUPPORTED_FORMAT/)
  })
})
