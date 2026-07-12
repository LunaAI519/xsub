// 预算护栏与成本记账（BRIEF §2.6）：按日累计 ASR 音频秒数与估算费用，存 chrome.storage.local。
// M2 起生效，不等 M3。超每日上限（默认 ¥2，可配）→ ASR 请求前拒绝并提示；M3 自动触发同样先过此闸。
// 单价：paraformer-v2 录音文件识别 0.288 元/小时（2026-07-07 文档核对；按语音内容时长计费，
// 本地用视频总时长估算，属保守上限——实际扣费只会更少）。

export const PRICE_CNY_PER_HOUR = 0.288
/** paraformer-realtime-v2 实时识别单价（2026-07-08 官方价格页：0.00024 元/秒；另有每月 36000 秒免费额度） */
export const RT_PRICE_CNY_PER_HOUR = 0.864
export const DEFAULT_DAILY_LIMIT_CNY = 2

export interface DailyUsage {
  /** YYYY-MM-DD（本地时区） */
  date: string
  asrSeconds: number
  estCostCny: number
}

/** 存储抽象：生产走 chrome.storage.local，测试注入内存实现 */
export interface UsageStore {
  get(key: string): Promise<Record<string, unknown>>
  set(items: Record<string, unknown>): Promise<void>
}

const KEY = 'asrDailyUsage'

function chromeStore(): UsageStore {
  return {
    get: (key) => chrome.storage.local.get(key),
    set: (items) => chrome.storage.local.set(items),
  }
}

export function todayStr(now: Date = new Date()): string {
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

/** 按视频时长估算本次转写成本（保守上限） */
export function estAsrCostCny(durationMs: number): number {
  return (durationMs / 3600_000) * PRICE_CNY_PER_HOUR
}

/** 实时路线的成本估算 */
export function estRtCostCny(durationMs: number): number {
  return (durationMs / 3600_000) * RT_PRICE_CNY_PER_HOUR
}

/** 读取当日用量；跨日自动归零 */
export async function getUsage(store: UsageStore = chromeStore(), now?: Date): Promise<DailyUsage> {
  const stored = (await store.get(KEY))[KEY] as DailyUsage | undefined
  const today = todayStr(now)
  if (stored && stored.date === today) return stored
  return { date: today, asrSeconds: 0, estCostCny: 0 }
}

export async function recordAsrUsage(
  seconds: number,
  estCostCny: number,
  store: UsageStore = chromeStore(),
  now?: Date,
): Promise<DailyUsage> {
  const usage = await getUsage(store, now)
  const next: DailyUsage = {
    date: usage.date,
    asrSeconds: usage.asrSeconds + seconds,
    estCostCny: usage.estCostCny + estCostCny,
  }
  await store.set({ [KEY]: next })
  return next
}

/** 本次转写（预估 nextCostCny）执行后是否会超当日上限 */
export async function wouldExceedBudget(
  nextCostCny: number,
  limitCny: number = DEFAULT_DAILY_LIMIT_CNY,
  store: UsageStore = chromeStore(),
  now?: Date,
): Promise<{ exceeded: boolean; usage: DailyUsage }> {
  const usage = await getUsage(store, now)
  return { exceeded: usage.estCostCny + nextCostCny > limitCny, usage }
}
