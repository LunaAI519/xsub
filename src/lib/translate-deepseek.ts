// DeepSeek 全文语境翻译（OpenAI 兼容 chat/completions），JSON 对齐协议（BRIEF §2.4）。
// 2026-07-06 官方文档核对：端点 https://api.deepseek.com/chat/completions；
// deepseek-chat 将于 2026-07-24 停用，默认模型选 deepseek-v4-flash（可在 options 页改）；
// JSON 模式 = response_format {type:'json_object'}，提示词须含 "json" 字样，偶发空响应需重试。

import type { Cue } from './subtitle'

export interface TranslateConfig {
  apiKey: string
  baseUrl: string
  model: string
  glossary: Record<string, string>
  /** 测试注入用，缺省用全局 fetch */
  fetchFn?: typeof fetch
}

export const DEEPSEEK_DEFAULTS = {
  baseUrl: 'https://api.deepseek.com',
  model: 'deepseek-v4-flash',
}

/** 每批约 80 段（BRIEF §2.4） */
export const BATCH_SIZE = 80
/** 首批缩小,让第一屏中文尽快到达 */
export const FIRST_BATCH_SIZE = 20
/** 携带上一批末尾 3 段作为上下文 */
const CONTEXT_TAIL = 3
const MAX_RETRY = 2

export function buildBatches<T>(items: T[], size = BATCH_SIZE): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

function systemPrompt(glossary: Record<string, string>): string {
  return [
    '你是专业字幕译者，把英文视频字幕逐段翻译为简体中文。要求：',
    '1. 口语自然、简短，适合叠在视频上阅读；',
    `2. 术语全文一致，严格遵守术语表：${JSON.stringify(glossary)}；`,
    '3. 数字与专有名词零改动；',
    '4. 上下文语境来自输入里的 context 字段，只翻译 segments；',
    '5. 只输出 json，格式：{"segments":[{"i":0,"zh":"译文"}]}，i 与输入一一对应，不得增删。',
  ].join('\n')
}

/** 翻译一批，返回 i→zh 的映射；索引不完整或解析失败即抛错（由上层重试/降级） */
export async function translateBatch(
  segments: { i: number; t: string }[],
  context: string[],
  cfg: TranslateConfig,
): Promise<Map<number, string>> {
  const doFetch = cfg.fetchFn ?? fetch
  const res = await doFetch(`${cfg.baseUrl.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${cfg.apiKey}`,
    },
    body: JSON.stringify({
      model: cfg.model,
      temperature: 0.2,
      response_format: { type: 'json_object' },
      max_tokens: 8000,
      messages: [
        { role: 'system', content: systemPrompt(cfg.glossary) },
        { role: 'user', content: JSON.stringify({ context, segments, glossary: cfg.glossary }) },
      ],
    }),
  })
  if (!res.ok) throw new Error(`DeepSeek HTTP ${res.status}`)
  const data = (await res.json()) as { choices?: { message?: { content?: string } }[] }
  const content = data.choices?.[0]?.message?.content
  if (!content) throw new Error('DeepSeek 返回空内容')

  const parsed = JSON.parse(content) as { segments?: { i?: number; zh?: string }[] }
  if (!Array.isArray(parsed.segments)) throw new Error('返回缺少 segments 数组')
  const map = new Map<number, string>()
  for (const s of parsed.segments) {
    if (typeof s.i === 'number' && typeof s.zh === 'string' && s.zh) map.set(s.i, s.zh)
  }
  // 校验索引完整性（BRIEF §2.4）
  for (const seg of segments) {
    if (!map.has(seg.i)) throw new Error(`返回缺少第 ${seg.i} 段译文`)
  }
  return map
}

/**
 * 分批全文翻译。整批重试 ≤2 次，仍失败降级逐段；逐段也失败则保留英文（失败可见，不静默丢字幕）。
 * onBatch 在每批完成后回调（含该批译好的 cue），供边译边显与进度展示。
 */
export async function translateCues(
  cues: Cue[],
  cfg: TranslateConfig,
  onBatch?: (done: number, total: number, batch: Cue[]) => void,
): Promise<Cue[]> {
  const result = cues.map((c) => ({ ...c }))
  const batches = result.length
    ? [result.slice(0, FIRST_BATCH_SIZE), ...buildBatches(result.slice(FIRST_BATCH_SIZE))]
    : []
  let prevTail: string[] = []
  let done = 0

  for (const batch of batches) {
    const segments = batch.map((c, j) => ({ i: j, t: c.en }))
    let map: Map<number, string> | null = null
    let lastError = ''

    for (let attempt = 0; attempt <= MAX_RETRY && !map; attempt++) {
      try {
        map = await translateBatch(segments, prevTail, cfg)
      } catch (e) {
        map = null
        lastError = e instanceof Error ? e.message : String(e)
        // key 无效/欠费/无权限:重试和降级都没意义,立刻上报(失败可见,BRIEF §5.7)
        if (/HTTP (401|402|403)/.test(lastError)) {
          throw new Error(`DeepSeek 拒绝请求（${lastError}），检查 API Key 与余额`)
        }
      }
    }
    if (!map) {
      // 降级逐段翻译;整批一段都没译出来就是系统性故障,报错而不是静默保留原文
      map = new Map()
      let ok = 0
      for (const seg of segments) {
        try {
          const one = await translateBatch([{ i: 0, t: seg.t }], prevTail, cfg)
          map.set(seg.i, one.get(0) ?? seg.t)
          ok++
        } catch (e) {
          lastError = e instanceof Error ? e.message : String(e)
          map.set(seg.i, seg.t)
        }
      }
      if (ok === 0) throw new Error(`翻译持续失败：${lastError}`)
    }

    batch.forEach((c, j) => {
      c.zh = map.get(j) ?? c.en
    })
    prevTail = batch.slice(-CONTEXT_TAIL).map((c) => c.en)
    done += batch.length
    onBatch?.(done, result.length, batch)
  }
  return result
}

/** options 页术语表文本（每行 英文=中文）→ 对象 */
export function parseGlossary(text: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  if (typeof text !== 'string') return out
  for (const line of text.split('\n')) {
    const idx = line.indexOf('=')
    if (idx > 0) {
      const k = line.slice(0, idx).trim()
      const v = line.slice(idx + 1).trim()
      if (k && v) out[k] = v
    }
  }
  return out
}
