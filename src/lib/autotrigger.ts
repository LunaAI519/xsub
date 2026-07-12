// M3 自动触发的纯逻辑（BRIEF §2.7）：
// ASR 路线自动条件 = 视频非静音 && 连续播放累计 ≥5 秒 && 未命中缓存。
// 该阈值用于过滤信息流"划过型"播放（X 信息流自动播放是静音的，天然不会触发）。

/** 自动转写的观看时长门槛（毫秒） */
export const AUTO_ASR_WATCH_MS = 5000

/**
 * 播放累计器：喂 timeupdate 的 currentTime，累计"真实连续播放"的时长。
 * 拖进度条（跳变）与倒退不计入；静音期间不计入。
 */
export class WatchAccumulator {
  private lastTimeSec: number | null = null
  private accMs = 0
  private fired = false

  /** 每次 timeupdate 调用；跨过门槛的那一次返回 true（只返回一次） */
  addProgress(currentTimeSec: number, muted: boolean): boolean {
    const last = this.lastTimeSec
    this.lastTimeSec = currentTimeSec
    if (this.fired || muted || last == null) return false
    const deltaMs = (currentTimeSec - last) * 1000
    // timeupdate 正常间隔 ≈250ms；>2s 视为拖动跳变，≤0 视为回退，都不算连续播放
    if (deltaMs <= 0 || deltaMs > 2000) return false
    this.accMs += deltaMs
    if (this.accMs >= AUTO_ASR_WATCH_MS) {
      this.fired = true
      return true
    }
    return false
  }

  get watchedMs(): number {
    return this.accMs
  }
}

/**
 * 串行队列：每标签页并发转写 ≤1（BRIEF §2.7），其余排队。
 * 页面卸载时队列随 content script 消失 = 未开始任务自动取消；
 * 已在跑的任务由后台继续并落缓存（渐进落袋，钱不白花）。
 */
export class SerialQueue {
  private chain: Promise<void> = Promise.resolve()
  private size = 0

  /** 当前排在前面的任务数（0 = 立即执行） */
  get pending(): number {
    return this.size
  }

  enqueue(job: () => Promise<void>): Promise<void> {
    this.size++
    const run = this.chain.then(job).finally(() => {
      this.size--
    })
    // 队列不因单个任务失败而断链
    this.chain = run.catch(() => {})
    return run
  }
}
