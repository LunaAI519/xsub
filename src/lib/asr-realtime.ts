// DashScope Paraformer 实时语音识别 WebSocket 客户端（M4）。
// 2026-07-08 官方文档核对（help.aliyun.com/zh/model-studio/paraformer-client-events 等）：
//   连接：wss://dashscope.aliyuncs.com/api-ws/v1/inference/（SDK 默认域名）
//   鉴权：握手 header Authorization: Bearer <key>——浏览器 WebSocket 发不了自定义 header，
//         由 SW 用 declarativeNetRequest 按「带随机口令的 URL」注入（见 service-worker）
//   流程：run-task → task-started → 发单声道音频二进制帧 → result-generated（sentence_end=true 为整句，
//         begin_time/end_time 毫秒）→ finish-task → task-finished；task-failed 错误码在 header 层
//   约束：帧 1-16KB、建议 100ms 一发；超 1 分钟无有效音频服务端断连；仅单声道
//   计费：0.00024 元/秒（0.864 元/h），每月免费 36000 秒

export interface RtSentence {
  /** 毫秒，相对音频起点 = 视频时间轴 */
  s: number
  e: number
  text: string
}

export interface RtConfig {
  /** 完整 wss 地址（含防蹭用的随机口令 query） */
  url: string
  model: string
  sampleRate: number
  /** 测试注入 */
  wsFactory?: (url: string) => WebSocket
  /** 等 task-started / task-finished 的超时毫秒 */
  handshakeTimeoutMs?: number
}

export const RT_DEFAULTS = {
  wsPath: 'wss://dashscope.aliyuncs.com/api-ws/v1/inference/',
  model: 'paraformer-realtime-v2',
  sampleRate: 16000,
}

interface ServerEvent {
  header?: { event?: string; error_code?: string; error_message?: string }
  payload?: {
    output?: {
      sentence?: {
        begin_time?: number
        end_time?: number | null
        text?: string
        heartbeat?: boolean
        sentence_end?: boolean
      }
    }
  }
}

/** 实时识别会话：open → sendAudio×N → finish；整句经 onSentence 回调 */
export class RealtimeAsr {
  private ws: WebSocket | null = null
  private taskId = crypto.randomUUID().replace(/-/g, '')
  private taskDone: Promise<void> | null = null
  private failed: string | null = null

  constructor(
    private cfg: RtConfig,
    private onSentence: (s: RtSentence) => void,
  ) {}

  /** 建连并完成 run-task/task-started 握手 */
  open(): Promise<void> {
    const make = this.cfg.wsFactory ?? ((u: string) => new WebSocket(u))
    const ws = make(this.cfg.url)
    this.ws = ws
    const timeout = this.cfg.handshakeTimeoutMs ?? 15000

    let onStarted: () => void
    let onFail: (e: Error) => void
    const started = new Promise<void>((res, rej) => {
      onStarted = res
      onFail = rej
    })
    let onFinished: () => void
    this.taskDone = new Promise<void>((res) => {
      onFinished = res
    })

    const timer = setTimeout(() => onFail(new Error('实时识别握手超时')), timeout)

    ws.onopen = () => {
      ws.send(
        JSON.stringify({
          header: { action: 'run-task', task_id: this.taskId, streaming: 'duplex' },
          payload: {
            task_group: 'audio',
            task: 'asr',
            function: 'recognition',
            model: this.cfg.model,
            parameters: {
              format: 'pcm',
              sample_rate: this.cfg.sampleRate,
              language_hints: ['en'],
            },
            input: {},
          },
        }),
      )
    }
    ws.onerror = () => {
      this.failed = this.failed ?? 'WebSocket 连接失败（网络或鉴权）'
      onFail(new Error(this.failed))
      onFinished()
    }
    ws.onclose = () => {
      onFinished()
    }
    ws.onmessage = (ev: MessageEvent) => {
      if (typeof ev.data !== 'string') return
      let msg: ServerEvent
      try {
        msg = JSON.parse(ev.data) as ServerEvent
      } catch {
        return
      }
      const event = msg.header?.event
      if (event === 'task-started') {
        clearTimeout(timer)
        onStarted()
      } else if (event === 'result-generated') {
        const s = msg.payload?.output?.sentence
        // 只取整句（sentence_end=true），跳过中间结果与心跳空包
        if (s && s.sentence_end && !s.heartbeat && s.text?.trim()) {
          this.onSentence({
            s: typeof s.begin_time === 'number' ? s.begin_time : 0,
            e: typeof s.end_time === 'number' && s.end_time != null ? s.end_time : (s.begin_time ?? 0),
            text: s.text.trim(),
          })
        }
      } else if (event === 'task-finished') {
        onFinished()
        ws.close()
      } else if (event === 'task-failed') {
        this.failed = `${msg.header?.error_code ?? ''} ${msg.header?.error_message ?? ''}`.trim() || '实时识别任务失败'
        clearTimeout(timer)
        onFail(new Error(this.failed))
        onFinished()
        ws.close()
      }
    }
    return started
  }

  /** 发送一帧 PCM（须 1-16KB；调用方控制节奏） */
  sendAudio(chunk: Uint8Array): void {
    if (this.failed) throw new Error(this.failed)
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(chunk as Uint8Array<ArrayBuffer>)
  }

  /** 发 finish-task 并等 task-finished（或失败/断连） */
  async finish(): Promise<void> {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(
        JSON.stringify({
          header: { action: 'finish-task', task_id: this.taskId, streaming: 'duplex' },
          payload: { input: {} },
        }),
      )
    }
    await this.taskDone
    if (this.failed) throw new Error(this.failed)
  }

  /** 中途放弃（页面卸载/用户跳走） */
  abort(): void {
    try {
      this.ws?.close()
    } catch {
      // 已断开则忽略
    }
  }
}
