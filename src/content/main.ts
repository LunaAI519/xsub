// 隔离世界 content script：接收 MAIN world 转发的 GraphQL 响应 → x-adapter 归一化建索引；
// 检测 <video>，播放时匹配元数据 → 请后台跑 CC+翻译流水线 → overlay 渲染同步字幕。
import {
  extractVideoMetas,
  findOverlayContainer,
  findTweetIdForVideo,
  type XVideoMeta,
} from '../lib/x-adapter'
import { findCueAt, type Cue } from '../lib/subtitle'
import { SerialQueue, WatchAccumulator } from '../lib/autotrigger'
import { RealtimeAsr } from '../lib/asr-realtime'
import { pcmChunks } from '../lib/pcm'
import { streamAudioPcm } from './audio-stream'
import './overlay.css'

// 每标签页转写并发 ≤1（BRIEF §2.7）；页面卸载队列即消失 = 未开始任务自动取消
const asrQueue = new SerialQueue()

// ---------- 元数据索引（来自 MAIN world 拦截） ----------

const metasByTweet = new Map<string, XVideoMeta[]>()

interface HookMessage {
  type: string
  url: string
  body?: string
}

window.addEventListener('message', (e: MessageEvent<HookMessage>) => {
  // 只信任同窗口、同源消息（BRIEF §2 架构图：postMessage 校验 origin）
  if (e.source !== window || e.origin !== window.location.origin) return
  const d = e.data
  if (!d || typeof d.type !== 'string') return

  if (d.type === 'xsub:graphql-response' && typeof d.body === 'string') {
    try {
      const metas = extractVideoMetas(JSON.parse(d.body))
      for (const meta of metas) {
        const list = metasByTweet.get(meta.tweetId) ?? []
        if (!list.some((m) => m.mediaId === meta.mediaId)) list.push(meta)
        metasByTweet.set(meta.tweetId, list)
      }
      if (metas.length) {
        console.info('[xsub] metas captured:', metas.map((m) => m.tweetId))
        // 数据常比播放来得晚（详情页自动播放竞态）：到货即通知所有等数据的视频重试
        document.dispatchEvent(new CustomEvent('xsub:metas-updated'))
      }
    } catch {
      // 非 JSON 或结构异常,忽略这一条
    }
  }
})

// ---------- 视频控制器 ----------

const attached = new WeakSet<HTMLVideoElement>()

function attach(video: HTMLVideoElement): void {
  if (attached.has(video)) return
  attached.add(video)

  let cues: Cue[] = []
  let started = false
  let overlay: HTMLElement | null = null
  let cueEl: HTMLElement | null = null
  let zhEl: HTMLElement | null = null
  let enEl: HTMLElement | null = null
  let statusShowing = false
  let asrBtn: HTMLButtonElement | null = null
  const watch = new WatchAccumulator()
  let armedAsr: { meta: XVideoMeta; est: number } | null = null
  let lastBudgetPrompt: { meta: XVideoMeta; est: number; reason: string } | null = null

  const clearAsrBtn = () => {
    asrBtn?.remove()
    asrBtn = null
  }

  const ensureOverlay = () => {
    if (overlay && overlay.isConnected) return
    const container = findOverlayContainer(video)
    if (getComputedStyle(container).position === 'static') container.style.position = 'relative'
    overlay = document.createElement('div')
    overlay.className = 'xsub-overlay'
    cueEl = document.createElement('div')
    cueEl.className = 'xsub-cue'
    cueEl.style.display = 'none'
    zhEl = document.createElement('div')
    zhEl.className = 'xsub-zh'
    enEl = document.createElement('div')
    enEl.className = 'xsub-en'
    cueEl.append(zhEl, enEl)
    overlay.appendChild(cueEl)
    container.appendChild(overlay)
  }

  const showStatus = (text: string) => {
    ensureOverlay()
    clearAsrBtn()
    statusShowing = true
    cueEl!.classList.add('xsub-status')
    zhEl!.textContent = text
    enEl!.style.display = 'none'
    cueEl!.style.display = ''
  }

  // 带按钮的转写提示：armed 状态给「立即转写」，超预算给「仍要转写」（BRIEF §2.6）
  const showAsrPrompt = (meta: XVideoMeta, estCostCny: number, reason: string, btnLabel = '仍要转写') => {
    showStatus(`xsub：${reason}`)
    asrBtn = document.createElement('button')
    asrBtn.className = 'xsub-btn'
    asrBtn.textContent = `${btnLabel}（约 ¥${Math.max(estCostCny, 0.01).toFixed(2)}）`
    asrBtn.addEventListener('click', (ev) => {
      ev.stopPropagation()
      ev.preventDefault()
      clearAsrBtn()
      lastBudgetPrompt = null
      armedAsr = null
      startAsr(meta, 'manual')
    })
    cueEl!.appendChild(asrBtn)
    // 信息流里无 CC 视频很多，10 秒自动收起；再次点播放会重新出现
    const btn = asrBtn
    setTimeout(() => {
      if (asrBtn === btn && statusShowing) {
        clearAsrBtn()
        statusShowing = false
        cueEl!.style.display = 'none'
      }
    }, 10_000)
  }

  // ASR 进队列跑：并发 ≤1，其余排队。默认实时路线（M4），失败自动回退文件路线
  const startAsr = (meta: XVideoMeta, trigger: 'manual' | 'auto') => {
    if (asrQueue.pending > 0) showStatus('xsub：排队中（另一条视频正在转写）…')
    void asrQueue.enqueue(() => runAsr(meta, trigger)).catch(() => {})
  }

  type RtMsg = {
    type?: string
    mode?: string
    url?: string
    model?: string
    message?: string
    seq?: number
    zh?: [number, string][] | null
    error?: string
  }

  const runAsr = async (meta: XVideoMeta, trigger: 'manual' | 'auto'): Promise<void> => {
    if (!chrome.runtime?.id) {
      showStatus('xsub：扩展已更新，刷新页面后生效')
      return
    }
    if (!meta.playlistUrl) return process(meta, true, trigger) // 没有 m3u8 就没有音频轨，只能走文件路线
    let port: chrome.runtime.Port
    try {
      port = chrome.runtime.connect({ name: 'xsub' })
    } catch {
      return process(meta, true, trigger)
    }
    const handlers = new Map<string, (m: RtMsg) => void>()
    port.onMessage.addListener((m: RtMsg) => handlers.get(m?.type ?? '')?.(m))
    const ready = new Promise<RtMsg>((resolve) => {
      handlers.set('rt-ready', resolve)
      handlers.set('error', (m) => resolve({ mode: 'error', message: m.message }))
    })
    port.postMessage({ type: 'rt-start', durationMs: meta.durationMs, trigger })
    const ans = await ready
    if (ans.mode === 'error') {
      showStatus(`xsub 失败：${ans.message ?? '未知错误'}`)
      port.disconnect()
      return
    }
    if (ans.mode !== 'realtime' || !ans.url) {
      port.disconnect()
      return process(meta, true, trigger) // 用户选了文件模式
    }
    try {
      await runRealtime(meta, port, ans.url, ans.model ?? 'paraformer-realtime-v2', handlers)
      port.disconnect()
    } catch (e) {
      console.info('[xsub] 实时路线失败，回退文件转写:', e)
      showStatus('xsub：实时转写失败，改用文件转写…')
      port.disconnect()
      return process(meta, true, trigger)
    }
  }

  // M4 实时管线：音频轨 4 倍速送流 → 整句实时上屏 → 分批翻译替换 → 渐进缓存
  const runRealtime = async (
    meta: XVideoMeta,
    port: chrome.runtime.Port,
    url: string,
    model: string,
    handlers: Map<string, (m: RtMsg) => void>,
  ): Promise<void> => {
    const masterUrl = meta.playlistUrl
    if (!masterUrl) throw new Error('无 m3u8 音频轨')
    const key = `${meta.tweetId}/${meta.mediaId}`
    showStatus('xsub：实时转写启动…')
    const live: Cue[] = []
    cues = live // rAF 同步直接读这份，句子一到就能显示
    let audioSec = 0
    let aborted = false
    let seq = 0
    let pendingStart = 0
    const zhWaiting = new Set<number>()
    const post = (m: unknown) => {
      try {
        port.postMessage(m)
      } catch {
        // 端口已断（SW 重启等）,不影响本地显示
      }
    }

    handlers.set('rt-translated', (m) => {
      if (typeof m.seq !== 'number') return
      zhWaiting.delete(m.seq)
      if (m.zh) {
        for (const [i, z] of m.zh) if (live[i]) live[i] = { ...live[i], zh: z }
      } else {
        console.info('[xsub] 实时翻译批失败(保留英文):', m.error)
      }
      post({ type: 'rt-cache', key, cues: live.slice() }) // 渐进落袋
    })
    const flushTranslate = () => {
      if (pendingStart >= live.length) return
      const items: { i: number; t: string }[] = []
      for (let i = pendingStart; i < live.length; i++) items.push({ i, t: live[i].en })
      pendingStart = live.length
      seq++
      zhWaiting.add(seq)
      post({ type: 'rt-translate', seq, items })
    }
    const flushTimer = setInterval(flushTranslate, 6000)

    const rt = new RealtimeAsr({ url, model, sampleRate: 16000 }, (s) => {
      live.push({ s: s.s, e: Math.max(s.e, s.s + 500), en: s.text })
      statusShowing = false
      if (live.length === 1) flushTranslate() // 首句中文尽快到
    })
    try {
      await rt.open()
      // 3200 样本/帧 = 200ms 音频 6.4KB（文档建议 1-16KB），每 50ms 发一帧 ≈ 4 倍速送流
      for await (const piece of streamAudioPcm(masterUrl)) {
        for (const chunk of pcmChunks(piece.pcm, 3200)) {
          rt.sendAudio(chunk)
          await new Promise((r) => setTimeout(r, 50))
        }
        audioSec += piece.durSec
        if (!video.isConnected) {
          // 视频已从页面移除：停止送流省钱，已转写部分已在缓存
          rt.abort()
          aborted = true // abort 后 finish() 仍正常返回，不能把截断结果标成完整
          break
        }
      }
      await rt.finish()
      flushTranslate()
      // 等翻译批次回完（上限 30 秒），存最终版
      const deadline = Date.now() + 30_000
      while (zhWaiting.size && Date.now() < deadline) await new Promise((r) => setTimeout(r, 500))
      post({ type: 'rt-cache', key, cues: live.slice(), final: !aborted })
      console.info('[xsub] 实时转写完成:', live.length, '句，音频', Math.round(audioSec), '秒')
    } finally {
      clearInterval(flushTimer)
      if (audioSec > 0) post({ type: 'rt-usage', audioSeconds: audioSec })
    }
  }

  // 双语显示:中文主行在上,英文副行在下;中文未就绪时只显示英文
  const showCue = (cue: Cue | null) => {
    if (!cueEl) return
    if (cue) {
      statusShowing = false
      clearAsrBtn()
      cueEl.classList.remove('xsub-status')
      // 防御：en 缺失/非字符串时宁可只显示中文单行，也不能渲染出 "undefined"
      const zh = typeof cue.zh === 'string' && cue.zh && cue.zh !== cue.en ? cue.zh : null
      const en = typeof cue.en === 'string' ? cue.en : ''
      zhEl!.textContent = zh ?? en
      enEl!.textContent = zh ? en : ''
      enEl!.style.display = zh && en ? '' : 'none'
      cueEl.style.display = ''
    } else if (!statusShowing) {
      cueEl.style.display = 'none'
    }
  }

  const process = (meta: XVideoMeta, useAsr = false, trigger: 'manual' | 'auto' = 'manual'): Promise<void> => {
    // 扩展被重载/更新后,旧页面里的本脚本已失效:提示刷新,不再抛 context invalidated
    if (!chrome.runtime?.id) {
      showStatus('xsub：扩展已更新，刷新页面后生效')
      return Promise.resolve()
    }
    showStatus('xsub 处理中…')
    let port: chrome.runtime.Port
    try {
      port = chrome.runtime.connect({ name: 'xsub' })
    } catch {
      showStatus('xsub：扩展已更新，刷新页面后生效')
      return Promise.resolve()
    }
    let settle: () => void = () => {}
    const finished = new Promise<void>((resolve) => {
      settle = resolve
    })
    port.onDisconnect.addListener(() => settle())
    port.onMessage.addListener(
      (m: {
        type: string
        message?: string
        cues?: Cue[]
        done?: number
        total?: number
        cached?: boolean
        estCostCny?: number
        asrCostCny?: number
        asrDayCostCny?: number
        overBudget?: boolean
        usedCny?: number
        limitCny?: number
      }) => {
        if (m.type === 'status' && m.message) {
          showStatus(`xsub：${m.message}`)
        } else if (m.type === 'need-asr') {
          // 注意：这里必须保持 started=true，否则 timeupdate 重试会无限重问后台（提示狂闪）
          const est = m.estCostCny ?? 0
          if (m.overBudget) {
            // 超预算：自动触发关闭，降级手动按钮（BRIEF §2.6）；存档供重播时再现按钮
            const reason = `今日转写预算已用完（¥${(m.usedCny ?? 0).toFixed(2)}/¥${m.limitCny ?? 2}），自动转写暂停`
            lastBudgetPrompt = { meta, est, reason }
            showAsrPrompt(meta, est, reason)
          } else {
            // 额度内：武装自动触发（连续观看满 5 秒自动开始），同时给「立即转写」按钮免等待
            armedAsr = { meta, est }
            showAsrPrompt(meta, est, '无 CC 字幕，看满 5 秒自动转写', '立即转写')
          }
          port.disconnect()
        } else if (m.type === 'cues-en' && m.cues) {
          // 英文先上屏,中文分批替换
          cues = m.cues
          statusShowing = false
          showCue(null)
        } else if (m.type === 'cues-update' && m.cues) {
          // 缓存续翻路径:后台每补一批就推全量
          cues = m.cues
          statusShowing = false
        } else if (m.type === 'partial' && m.cues && typeof m.done === 'number') {
          const offset = m.done - m.cues.length
          if (cues.length >= m.done) {
            for (let j = 0; j < m.cues.length; j++) cues[offset + j] = m.cues[j]
          } else {
            cues = cues.concat(m.cues) // 兜底:未收到过英文全量
          }
          statusShowing = false
          console.debug(`[xsub] 翻译进度 ${m.done}/${m.total}`)
        } else if (m.type === 'done' && m.cues) {
          cues = m.cues
          statusShowing = false
          showCue(null)
          console.debug(m.cached ? '[xsub] cache hit（零 API 调用）' : '[xsub] 翻译完成', cues.length)
          // 成本可见（BRIEF §2.6）：ASR 完成后短暂显示本次费用，有字幕时会被正常 cue 顶掉
          if (typeof m.asrCostCny === 'number') {
            showStatus(
              `xsub：本次转写约 ¥${m.asrCostCny.toFixed(2)}（今日累计 ¥${(m.asrDayCostCny ?? m.asrCostCny).toFixed(2)}）`,
            )
            setTimeout(() => {
              if (statusShowing && cueEl) {
                statusShowing = false
                cueEl.style.display = 'none'
              }
            }, 4000)
          }
          port.disconnect()
          settle()
        } else if (m.type === 'error') {
          // 失败可见:原因显示在字幕位置(BRIEF §5.7)。错误常驻等用户处理（无 CC 已改走 need-asr 流程）
          showStatus(`xsub 失败：${m.message ?? '未知错误'}`)
          port.disconnect()
          settle()
        }
      },
    )
    port.postMessage({ type: 'process', meta, useAsr, trigger })
    return finished
  }

  const pickMeta = (list: XVideoMeta[]): XVideoMeta => {
    // 同推文多视频时按时长就近匹配
    const durMs = video.duration * 1000
    if (Number.isFinite(durMs) && durMs > 0) {
      const sorted = [...list].sort(
        (a, b) => Math.abs(a.durationMs - durMs) - Math.abs(b.durationMs - durMs),
      )
      return sorted[0]
    }
    return list[0]
  }

  let noMetaHintShown = false
  const start = () => {
    if (started) return
    const tweetId = findTweetIdForVideo(video)
    if (!tweetId) return
    const list = metasByTweet.get(tweetId)
    if (!list?.length) {
      console.info(
        '[xsub] 播放中但未捕获到该推文元数据:',
        tweetId,
        '| 已捕获的推文:',
        [...metasByTweet.keys()].join(',') || '（一条都没有，hook 可能没抓到响应）',
      )
      return // 不标记 started;数据到货事件与 timeupdate 会持续重试
    }
    const meta = pickMeta(list)
    started = true
    if (meta.lang !== 'en') {
      console.info('[xsub] 非英文推文,跳过:', tweetId, meta.lang)
      return
    }
    console.info('[xsub] 开始处理:', tweetId, meta.playlistUrl ? '有m3u8' : '无m3u8')
    void process(meta)
  }

  video.addEventListener('play', start)
  // 超预算按钮被自动收起后，重新播放时再现（started 已锁定，不会重问后台）
  video.addEventListener('play', () => {
    if (lastBudgetPrompt && !asrBtn && !cues.length && !armedAsr) {
      showAsrPrompt(lastBudgetPrompt.meta, lastBudgetPrompt.est, lastBudgetPrompt.reason)
    }
  })
  if (!video.paused) start()
  // 数据比播放晚到的竞态：到货即重试（修复"详情页打开后毫无反应"）
  document.addEventListener('xsub:metas-updated', () => {
    if (!started && video.isConnected) start()
  })
  // 兜底提示：播放 8 秒还没等到数据，别再无声无息（失败可见，BRIEF §5.7）
  // 注意必须覆盖"挂载时已在自动播放"的视频，不能只挂 play 事件（那正是竞态本态）
  let hintTimer = 0
  const armNoMetaHint = () => {
    if (noMetaHintShown || started) return
    clearTimeout(hintTimer)
    hintTimer = window.setTimeout(() => {
      if (started || noMetaHintShown || video.paused || !video.isConnected) return
      noMetaHintShown = true
      showStatus('xsub：没拿到这条视频的数据（按 F12 看 Console 里 xsub 开头的行）')
      setTimeout(() => {
        if (statusShowing && cueEl && !asrBtn) {
          statusShowing = false
          cueEl.style.display = 'none'
        }
      }, 8000)
    }, 8000)
  }
  video.addEventListener('play', armNoMetaHint)
  if (!video.paused) armNoMetaHint()

  // 逐帧同步(≈16ms),避免 timeupdate 每秒仅 4 次带来的字幕滞后
  let rafId = 0
  const sync = () => {
    if (cues.length) showCue(findCueAt(cues, video.currentTime * 1000))
    rafId = requestAnimationFrame(sync)
  }
  const stopSync = () => cancelAnimationFrame(rafId)
  video.addEventListener('play', () => {
    stopSync()
    rafId = requestAnimationFrame(sync)
  })
  video.addEventListener('pause', stopSync)
  video.addEventListener('emptied', stopSync)
  // 暂停状态下拖进度条也要刷新当前字幕
  video.addEventListener('seeked', () => {
    if (cues.length) showCue(findCueAt(cues, video.currentTime * 1000))
  })

  // 自动触发（BRIEF §2.7）：无 CC 且额度内时已武装，非静音连续播放累计满 5 秒开转
  // （X 信息流自动播放是静音的，划过型播放天然不会触发扣费）
  video.addEventListener('timeupdate', () => {
    if (!started) start() // 持续重试:数据到货即开工
    // 详情页是用户专门点开的，静音观看也算数（静音看视频恰恰最需要字幕）；
    // 信息流仍要求非静音，过滤划过型自动播放（BRIEF §2.7）
    const mutedCounts = video.muted && !/\/status\//.test(location.pathname)
    if (armedAsr && watch.addProgress(video.currentTime, mutedCounts)) {
      const a = armedAsr
      armedAsr = null
      console.debug('[xsub] 非静音观看满 5 秒，自动转写:', a.meta.tweetId)
      startAsr(a.meta, 'auto')
    }
  })
  if (!video.paused) rafId = requestAnimationFrame(sync)

  // 全屏跟随:X 全屏的是播放器容器,overlay 已在其中;若全屏元素不含 overlay 则搬进去
  document.addEventListener('fullscreenchange', () => {
    const fs = document.fullscreenElement
    if (fs && overlay && fs.contains(video) && !fs.contains(overlay)) {
      fs.appendChild(overlay)
    }
  })
}

// ---------- 生命周期:扫描页面中的 <video>（X 是 SPA,持续观察） ----------

let scanScheduled = false
function scheduleScan(): void {
  if (scanScheduled) return
  scanScheduled = true
  setTimeout(() => {
    scanScheduled = false
    document.querySelectorAll('video').forEach((v) => attach(v))
  }, 300)
}

new MutationObserver(scheduleScan).observe(document.documentElement, {
  childList: true,
  subtree: true,
})
scheduleScan()

console.info('[xsub] content script loaded')
