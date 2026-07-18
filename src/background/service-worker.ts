// 后台 service worker：CC 抓取 / ASR 转写（M2）、DeepSeek 翻译、缓存。content 通过长连接 Port 请求，
// 后台边译边推（partial），支持 31 分钟长视频不超时。
// ASR 路线（BRIEF §2.3/§2.6）：无 CC → 回 need-asr 询问 → 收到 useAsr 请求后过预算闸 →
// 最低码率 mp4 → 中继签名地址 → DashScope 异步转写 → 复用同一条翻译/缓存/渲染链。

import {
  mergeCues,
  parseMasterPlaylist,
  parseMediaPlaylistSegments,
  parseVtt,
  pickEnglishTrack,
  type Cue,
} from '../lib/subtitle'
import { DEEPSEEK_DEFAULTS, parseGlossary, translateBatch, translateCues, type TranslateConfig } from '../lib/translate-deepseek'
import { cacheGet, cachePut } from '../lib/cache'
import { ASR_DEFAULTS, transcribe } from '../lib/asr-paraformer'
import { RT_DEFAULTS } from '../lib/asr-realtime'
import { buildRelayUrl } from '../lib/relay-sign'
import {
  DEFAULT_DAILY_LIMIT_CNY,
  estAsrCostCny,
  estRtCostCny,
  recordAsrUsage,
  RT_PRICE_CNY_PER_HOUR,
  wouldExceedBudget,
} from '../lib/budget'
import type { XVideoMeta } from '../lib/x-adapter'

chrome.runtime.onInstalled.addListener(() => {
  console.debug('[xsub] service worker installed')
})

interface ProcessMsg {
  type: 'process'
  meta: XVideoMeta
  /** true = 走 ASR 路线（花钱） */
  useAsr?: boolean
  /** ASR 触发方式：auto = 非静音观看≥5秒自动触发（受预算闸约束）；manual = 用户点按钮（明确同意，超限也放行） */
  trigger?: 'manual' | 'auto'
}

interface RtStartMsg {
  type: 'rt-start'
  durationMs: number
  trigger: 'manual' | 'auto'
}
interface RtTranslateMsg {
  type: 'rt-translate'
  seq: number
  /** i = 全局 cue 下标 */
  items: { i: number; t: string }[]
}
interface RtCacheMsg {
  type: 'rt-cache'
  key: string
  cues: Cue[]
  /** true = 实时会话正常收尾的完整结果；缺省 = 中途渐进落袋（残缺） */
  final?: boolean
}
interface RtUsageMsg {
  type: 'rt-usage'
  audioSeconds: number
}
type PortMsg = ProcessMsg | RtStartMsg | RtTranslateMsg | RtCacheMsg | RtUsageMsg

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'xsub') return
  // 实时会话的跨批上下文（每个连接一份）
  const rtTail: string[] = []
  port.onMessage.addListener((msg: PortMsg) => {
    if (msg?.type === 'process') void process(msg, port)
    else if (msg?.type === 'rt-start') void rtStart(msg, port)
    else if (msg?.type === 'rt-translate') void rtTranslate(msg, port, rtTail)
    else if (msg?.type === 'rt-cache') {
      // 空结果不入缓存（纯音乐/无人声视频缓存空数组会让字幕和按钮永久消失）
      if (msg.cues.length) void cachePut(msg.key, { source: 'asr', cues: msg.cues, createdAt: Date.now(), partial: !msg.final })
    }
    else if (msg?.type === 'rt-usage') void recordAsrUsage(msg.audioSeconds, (msg.audioSeconds / 3600) * RT_PRICE_CNY_PER_HOUR)
  })
})

// —— M4 实时路线 ——
// 浏览器 WebSocket 无法带 Authorization header，用 declarativeNetRequest 会话规则注入；
// URL 带一次性随机口令，只有含该口令的握手会被附加密钥，防止任意网页蹭用。

const RT_RULE_ID = 7301

async function armRtAuthRule(apiKey: string): Promise<string> {
  const nonce = crypto.randomUUID().replace(/-/g, '')
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [RT_RULE_ID],
    addRules: [
      {
        id: RT_RULE_ID,
        priority: 1,
        action: {
          type: 'modifyHeaders' as chrome.declarativeNetRequest.RuleActionType,
          requestHeaders: [
            {
              header: 'Authorization',
              operation: 'set' as chrome.declarativeNetRequest.HeaderOperation,
              value: `Bearer ${apiKey}`,
            },
          ],
        },
        condition: {
          urlFilter: `xsub=${nonce}`,
          // 锁定 DashScope 域名：即使口令外泄，其他域名的握手也拿不到密钥
          requestDomains: ['dashscope.aliyuncs.com'],
          resourceTypes: ['websocket' as chrome.declarativeNetRequest.ResourceType],
        },
      },
    ],
  })
  return `${RT_DEFAULTS.wsPath}?xsub=${nonce}`
}

async function rtStart(msg: RtStartMsg, port: chrome.runtime.Port): Promise<void> {
  const send: Send = (m) => {
    try {
      port.postMessage(m)
    } catch {
      // 页面已卸载
    }
  }
  try {
    const cfg = await chrome.storage.local.get(['dashscopeKey', 'asrMode', 'asrRtModel'])
    const key = str(cfg.dashscopeKey)
    if (!key) {
      send({ type: 'error', message: '未配置百炼 API Key（右键扩展图标 → 选项）' })
      return
    }
    if (str(cfg.asrMode) === 'file') {
      send({ type: 'rt-ready', mode: 'file' })
      return
    }
    const est = estRtCostCny(msg.durationMs)
    const { limit, exceeded, usage } = await budgetState(est)
    if (exceeded && msg.trigger === 'auto') {
      send({
        type: 'error',
        message: `今日 ASR 预算已用完（已用 ¥${usage.estCostCny.toFixed(2)} / 上限 ¥${limit}），自动转写暂停，可手动点按钮继续`,
      })
      return
    }
    const url = await armRtAuthRule(key)
    send({ type: 'rt-ready', mode: 'realtime', url, model: str(cfg.asrRtModel) || RT_DEFAULTS.model })
  } catch (e) {
    send({ type: 'error', message: e instanceof Error ? e.message : String(e) })
  }
}

async function rtTranslate(msg: RtTranslateMsg, port: chrome.runtime.Port, tail: string[]): Promise<void> {
  const send: Send = (m) => {
    try {
      port.postMessage(m)
    } catch {
      // 页面已卸载
    }
  }
  const dsCfg = await loadDeepseekCfg()
  if (!dsCfg) {
    send({ type: 'rt-translated', seq: msg.seq, zh: null, error: '未配置 DeepSeek API Key' })
    return
  }
  try {
    const map = await translateBatch(msg.items, tail.slice(), dsCfg as TranslateConfig)
    tail.splice(0, tail.length, ...msg.items.slice(-3).map((s) => s.t))
    send({ type: 'rt-translated', seq: msg.seq, zh: [...map.entries()] })
  } catch (e) {
    send({ type: 'rt-translated', seq: msg.seq, zh: null, error: e instanceof Error ? e.message : String(e) })
  }
}

type Send = (m: unknown) => void

async function process(msg: ProcessMsg, port: chrome.runtime.Port): Promise<void> {
  const meta = msg.meta
  const send: Send = (m) => {
    try {
      port.postMessage(m)
    } catch {
      // 页面已卸载/端口已断,静默丢弃
    }
  }

  try {
    const key = `${meta.tweetId}/${meta.mediaId}`
    const hit = await cacheGet(key)
    if (hit?.partial) {
      // 残缺的实时转写缓存（会话中途断掉落袋的）：已有部分先上屏，但不短路后续流程，
      // 继续走 CC/ASR 把完整字幕补出来，否则这条视频会被残缺结果永久锁死
      console.debug('[xsub] cache partial(rt) hit:', key, `${hit.cues.length} 句，继续完整转写`)
      send({ type: 'cues-en', cues: hit.cues })
    } else if (hit) {
      const missing = hit.cues.filter((c) => !c.zh).length
      if (!missing) {
        console.debug('[xsub] cache hit:', key, '(零 API 调用)')
        send({ type: 'done', cues: hit.cues, cached: true })
        return
      }
      // 部分命中（上次中途关页/翻译未完）：已有内容立刻上屏，只续翻缺失段落，转写费不重花
      console.debug('[xsub] cache partial hit:', key, `续翻 ${missing}/${hit.cues.length}`)
      send({ type: 'cues-en', cues: hit.cues })
      await resumeTranslate(key, hit, send)
      return
    }

    // —— CC 路线（BRIEF §2.2）：成本≈0，永远先试 ——
    const ccCues = await tryCcRoute(meta, send)
    if (ccCues) {
      await translateAndCache(key, 'cc', ccCues, send)
      return
    }

    // —— 无 CC：转 ASR 路线（BRIEF §2.3/§2.7）——
    // 回 need-asr 并附预算状态：额度内 → content 端"非静音观看≥5秒"自动触发；
    // 超限 → 自动触发关闭、降级为手动按钮（BRIEF §2.6）
    if (!msg.useAsr) {
      const modeCfg = await chrome.storage.local.get(['asrMode'])
      const rt = str(modeCfg.asrMode) !== 'file' && !!meta.playlistUrl
      const est = rt ? estRtCostCny(meta.durationMs) : estAsrCostCny(meta.durationMs)
      const { limit, exceeded, usage } = await budgetState(est)
      send({
        type: 'need-asr',
        estCostCny: est,
        overBudget: exceeded,
        usedCny: usage.estCostCny,
        limitCny: limit,
        message: '该视频无 CC 字幕轨',
      })
      return
    }
    const asrCues = await runAsrRoute(meta, send, msg.trigger ?? 'manual')
    const usage = await recordAsrUsage(meta.durationMs / 1000, estAsrCostCny(meta.durationMs))
    console.debug(
      `[xsub] ASR 完成，本次约 ¥${estAsrCostCny(meta.durationMs).toFixed(2)}，今日累计 ¥${usage.estCostCny.toFixed(2)}`,
    )
    await translateAndCache(key, 'asr', asrCues, send, {
      asrCostCny: estAsrCostCny(meta.durationMs),
      asrDayCostCny: usage.estCostCny,
    })
  } catch (e) {
    // 失败可见(BRIEF §5.7):把具体原因送到字幕位置
    send({ type: 'error', message: e instanceof Error ? e.message : String(e) })
  }
}

/** CC 路线：有字幕轨返回 cue 列表；确认无字幕轨返回 null（转 ASR）；网络类失败直接抛（失败可见） */
async function tryCcRoute(meta: XVideoMeta, send: Send): Promise<Cue[] | null> {
  if (!meta.playlistUrl) return null
  send({ type: 'status', message: '抓取字幕轨…' })
  const master = await fetchText(meta.playlistUrl)
  const tracks = parseMasterPlaylist(master)
  // 只认英语轨：非英语轨（含 X 自动翻译轨）会让英文行变成非英文，宁可转 ASR 路线
  const track = pickEnglishTrack(tracks)
  if (!track) return null

  const base = meta.playlistUrl
  const mediaPl = await fetchText(new URL(track.uri, base).href)
  let cues: Cue[] = []
  for (const seg of parseMediaPlaylistSegments(mediaPl)) {
    cues = cues.concat(parseVtt(await fetchText(new URL(seg, base).href)))
  }
  cues = mergeCues(cues)
  if (!cues.length) return null // 空轨等同无 CC，还有 ASR 这条路可走
  return cues
}

/** 读取每日上限并判断本次转写是否会超 */
async function budgetState(estCny: number) {
  const cfg = await chrome.storage.local.get(['dailyBudgetCny'])
  const limit = Number(cfg.dailyBudgetCny) > 0 ? Number(cfg.dailyBudgetCny) : DEFAULT_DAILY_LIMIT_CNY
  const { exceeded, usage } = await wouldExceedBudget(estCny, limit)
  return { limit, exceeded, usage }
}

/** ASR 路线：预算闸（只拦自动触发）→ 中继签名 → DashScope 转写 → cue 列表 */
async function runAsrRoute(meta: XVideoMeta, send: Send, trigger: 'manual' | 'auto'): Promise<Cue[]> {
  const cfg = await chrome.storage.local.get([
    'dashscopeKey',
    'relayUrl',
    'relaySecret',
    'asrModel',
  ])
  const dashscopeKey = str(cfg.dashscopeKey)
  const relayUrl = str(cfg.relayUrl)
  const relaySecret = str(cfg.relaySecret)
  if (!dashscopeKey || !relayUrl || !relaySecret) {
    const missing = [
      !dashscopeKey && '百炼 API Key',
      !relayUrl && '中继地址',
      !relaySecret && '中继 Secret',
    ]
      .filter(Boolean)
      .join('、')
    throw new Error(`未配置：${missing}（右键扩展图标 → 选项）`)
  }

  // 预算闸（BRIEF §2.6）：只拦自动触发；手动点击 = 用户看着预估费用明确同意，放行
  const est = estAsrCostCny(meta.durationMs)
  const { limit, exceeded, usage } = await budgetState(est)
  if (exceeded && trigger === 'auto') {
    throw new Error(
      `今日 ASR 预算已用完（已用 ¥${usage.estCostCny.toFixed(2)} / 上限 ¥${limit}），自动转写暂停，可手动点按钮继续`,
    )
  }
  if (exceeded) {
    console.debug(`[xsub] 超预算手动放行：已用 ¥${usage.estCostCny.toFixed(2)} / 上限 ¥${limit}`)
  }

  // 音频源：最低码率 mp4（variants 已按码率升序，BRIEF §2.3）
  const variant = meta.variants[0]
  if (!variant) throw new Error('拿不到视频 mp4 直链，无法转写')
  const signedUrl = await buildRelayUrl(relayUrl, variant.url, relaySecret)

  const durMin = Math.round(meta.durationMs / 60000)
  // 转写耗时经验 8~25 倍速于实际时长；提示区间与超时上限都按时长伸缩（83 分钟视频不被一刀切掐死）
  const estMinLo = Math.max(1, Math.round(durMin / 25))
  const estMinHi = Math.max(3, Math.round(durMin / 8))
  const maxPolls = Math.max(300, Math.ceil((meta.durationMs / 1000 / 2) * 0.5))
  send({ type: 'status', message: `提交语音转写（约 ¥${est.toFixed(2)}）…` })
  const sentences = await transcribe(
    signedUrl,
    {
      apiKey: dashscopeKey,
      model: str(cfg.asrModel) || ASR_DEFAULTS.model,
      maxPolls,
    },
    (elapsedSec) =>
      send({
        type: 'status',
        message: `语音转写中… 已等待 ${elapsedSec} 秒${durMin >= 5 ? `（${durMin} 分钟视频预计 ${estMinLo}-${estMinHi} 分钟，完成后自动缓存，可先干别的）` : ''}`,
      }),
  )
  return mergeCues(sentences.map((s) => ({ s: s.beginTimeMs, e: s.endTimeMs, en: s.text })))
}

async function loadDeepseekCfg() {
  const cfg = await chrome.storage.local.get(['deepseekKey', 'deepseekModel', 'glossary'])
  const apiKey = str(cfg.deepseekKey)
  if (!apiKey) return null
  return {
    apiKey,
    baseUrl: DEEPSEEK_DEFAULTS.baseUrl,
    model: str(cfg.deepseekModel) || DEEPSEEK_DEFAULTS.model,
    glossary: parseGlossary(cfg.glossary),
  }
}

/**
 * CC/ASR 共用的翻译→缓存→完成收尾。
 * 每步成果立刻落袋（用户可能不会一口气看完就关掉）：
 * 英文先入缓存（ASR 转写费永不白花），翻译每批就地更新缓存，中途关页面已翻部分都在。
 */
async function translateAndCache(
  key: string,
  source: 'cc' | 'asr',
  cues: Cue[],
  send: Send,
  extra: Record<string, unknown> = {},
): Promise<void> {
  // 先把英文存进缓存：从这一刻起关掉页面也不亏
  await cachePut(key, { source, cues, createdAt: Date.now() })
  const dsCfg = await loadDeepseekCfg()
  if (!dsCfg) {
    send({ type: 'error', message: '未配置 DeepSeek API Key（右键扩展图标 → 选项）' })
    return
  }
  // 英文立即上屏，中文翻到哪批替换到哪批（零等待）
  send({ type: 'cues-en', cues })
  const progress = cues.map((c) => ({ ...c }))
  const createdAt = Date.now()
  const translated = await translateCues(cues, dsCfg, (done, total, batch) => {
    send({ type: 'partial', done, total, cues: batch })
    const offset = done - batch.length
    for (let j = 0; j < batch.length; j++) progress[offset + j] = { ...batch[j] }
    void cachePut(key, { source, cues: progress, createdAt }).catch(() => {})
  })

  await cachePut(key, { source, cues: translated, createdAt })
  console.debug('[xsub] translated & cached:', key, source, translated.length, 'cues')
  send({ type: 'done', cues: translated, cached: false, ...extra })
}

/** 缓存部分命中：只翻缺中文的段落，每批就地更新缓存与页面 */
async function resumeTranslate(
  key: string,
  hit: { source: 'cc' | 'asr'; cues: Cue[]; createdAt: number },
  send: Send,
): Promise<void> {
  const cues = hit.cues.map((c) => ({ ...c }))
  const missingIdx = cues.map((c, i) => (c.zh ? -1 : i)).filter((i) => i >= 0)
  const dsCfg = await loadDeepseekCfg()
  if (!dsCfg) {
    // 没法续翻也别浪费缓存：有什么显示什么
    send({ type: 'done', cues, cached: true })
    return
  }
  const subset = missingIdx.map((i) => ({ ...cues[i] }))
  const translated = await translateCues(subset, dsCfg, (done, _total, batch) => {
    const offset = done - batch.length
    for (let j = 0; j < batch.length; j++) cues[missingIdx[offset + j]] = { ...batch[j] }
    send({ type: 'cues-update', cues })
    void cachePut(key, { source: hit.source, cues, createdAt: hit.createdAt }).catch(() => {})
  })
  translated.forEach((c, j) => {
    cues[missingIdx[j]] = { ...c }
  })
  await cachePut(key, { source: hit.source, cues, createdAt: hit.createdAt })
  console.debug('[xsub] resume translated:', key, `补翻 ${translated.length} 段`)
  send({ type: 'done', cues, cached: false })
}

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : ''
}

async function fetchText(url: string): Promise<string> {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`抓取失败 HTTP ${res.status}：${url.slice(0, 80)}`)
  return res.text()
}
