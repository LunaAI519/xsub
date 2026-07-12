// 阿里云百炼（DashScope）录音文件识别，句级时间戳，异步任务：提交 URL → 轮询 → 取结果。
// 2026-07-07 官方文档核对（help.aliyun.com/zh/model-studio/paraformer-recorded-speech-recognition-restful-api）：
//   提交：POST https://dashscope.aliyuncs.com/api/v1/services/audio/asr/transcription
//         头 Authorization: Bearer <key>、X-DashScope-Async: enable
//         体 {model, input:{file_urls:[…]}, parameters:{language_hints:[…]}}
//   轮询：GET https://dashscope.aliyuncs.com/api/v1/tasks/{task_id}（文档建议 2~5 秒间隔）
//   结果：results[].transcription_url → OSS JSON，transcripts[].sentences[].{begin_time,end_time,text}（毫秒）
//   约束：file_urls 仅收公网可访问地址（故须走中继）；结果链接 24h 有效。
// 官方另建议新业务迁移 Fun-ASR/Qwen-ASR——模型名走配置项，届时改 options 不改代码（BRIEF §8）。

export interface AsrConfig {
  apiKey: string
  /** 模型名走配置项不硬编码（BRIEF §8 风险登记） */
  model: string
  /** 测试注入用，缺省用全局 fetch */
  fetchFn?: typeof fetch
  /** 轮询间隔毫秒，默认 2000（文档建议 2~5 秒，取下限求快） */
  pollIntervalMs?: number
  /** 轮询上限，默认 300 次（10 分钟），防止任务悬死 */
  maxPolls?: number
}

export interface AsrSentence {
  beginTimeMs: number
  endTimeMs: number
  text: string
}

export const ASR_DEFAULTS = {
  baseUrl: 'https://dashscope.aliyuncs.com/api/v1',
  model: 'paraformer-v2',
  pollIntervalMs: 2000,
  maxPolls: 300,
}

interface SubmitResponse {
  output?: { task_id?: string; task_status?: string }
  code?: string
  message?: string
}

interface TaskResponse {
  output?: {
    task_status?: string
    results?: { subtask_status?: string; transcription_url?: string; message?: string; code?: string }[]
    message?: string
    code?: string
  }
  code?: string
  message?: string
}

interface TranscriptionFile {
  transcripts?: { sentences?: { begin_time?: number; end_time?: number; text?: string }[] }[]
}

/**
 * 转写一个公网可访问的音视频文件地址（须为中继签名地址），返回句级时间戳列表。
 * onStatus 回调轮询进度（已等待秒数），供 UI 显示"转写中…"。
 */
export async function transcribe(
  fileUrl: string,
  cfg: AsrConfig,
  onStatus?: (elapsedSec: number) => void,
): Promise<AsrSentence[]> {
  const doFetch = cfg.fetchFn ?? fetch
  const interval = cfg.pollIntervalMs ?? ASR_DEFAULTS.pollIntervalMs
  const maxPolls = cfg.maxPolls ?? ASR_DEFAULTS.maxPolls

  // —— 提交异步任务 ——
  const submitRes = await doFetch(`${ASR_DEFAULTS.baseUrl}/services/audio/asr/transcription`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${cfg.apiKey}`,
      'Content-Type': 'application/json',
      'X-DashScope-Async': 'enable',
    },
    body: JSON.stringify({
      model: cfg.model,
      input: { file_urls: [fileUrl] },
      parameters: { language_hints: ['en'] },
    }),
  })
  const submitData = (await submitRes.json()) as SubmitResponse
  if (!submitRes.ok || !submitData.output?.task_id) {
    throw new Error(
      `ASR 提交失败 HTTP ${submitRes.status}：${submitData.code ?? ''} ${submitData.message ?? ''}`.trim(),
    )
  }
  const taskId = submitData.output.task_id

  // —— 轮询任务状态 ——
  for (let i = 0; i < maxPolls; i++) {
    await sleep(interval)
    onStatus?.(Math.round(((i + 1) * interval) / 1000))

    const pollRes = await doFetch(`${ASR_DEFAULTS.baseUrl}/tasks/${taskId}`, {
      headers: { Authorization: `Bearer ${cfg.apiKey}` },
    })
    const task = (await pollRes.json()) as TaskResponse
    if (!pollRes.ok) {
      throw new Error(`ASR 查询失败 HTTP ${pollRes.status}：${task.message ?? ''}`.trim())
    }
    const status = task.output?.task_status
    if (status === 'SUCCEEDED') {
      // 多子任务时整体可能 SUCCEEDED 而子任务失败，须看 subtask_status（文档明示）
      const result = task.output?.results?.[0]
      if (!result || result.subtask_status !== 'SUCCEEDED' || !result.transcription_url) {
        throw new Error(
          `ASR 子任务失败：${result?.code ?? ''} ${result?.message ?? '无结果'}`.trim(),
        )
      }
      return fetchTranscription(result.transcription_url, doFetch)
    }
    if (status === 'FAILED' || status === 'CANCELED' || status === 'UNKNOWN') {
      throw new Error(`ASR 任务失败（${status}）：${task.output?.code ?? ''} ${task.output?.message ?? ''}`.trim())
    }
    // PENDING / RUNNING → 继续轮询
  }
  throw new Error(`ASR 超时：轮询 ${maxPolls} 次仍未完成（task ${taskId}）`)
}

async function fetchTranscription(url: string, doFetch: typeof fetch): Promise<AsrSentence[]> {
  const res = await doFetch(url)
  if (!res.ok) throw new Error(`ASR 结果下载失败 HTTP ${res.status}`)
  const data = (await res.json()) as TranscriptionFile
  const out: AsrSentence[] = []
  for (const tr of data.transcripts ?? []) {
    for (const s of tr.sentences ?? []) {
      if (typeof s.begin_time === 'number' && typeof s.end_time === 'number' && s.text?.trim()) {
        out.push({ beginTimeMs: s.begin_time, endTimeMs: s.end_time, text: s.text.trim() })
      }
    }
  }
  if (!out.length) throw new Error('ASR 结果为空（视频可能没有可识别的语音）')
  out.sort((a, b) => a.beginTimeMs - b.beginTimeMs)
  return out
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

// 备选接口预留（BRIEF §2.3）：SiliconFlow SenseVoice 直传，无时间戳，仅 ≤5 分钟短视频粗对齐。
// 默认不实现。
