// 预算护栏测试：内存 store 注入，不依赖 chrome.storage。
import { describe, expect, it } from 'vitest'
import {
  estAsrCostCny,
  getUsage,
  PRICE_CNY_PER_HOUR,
  recordAsrUsage,
  todayStr,
  wouldExceedBudget,
  type UsageStore,
} from '../src/lib/budget'

function memStore(): UsageStore {
  const data: Record<string, unknown> = {}
  return {
    get: async (key) => ({ [key]: data[key] }),
    set: async (items) => {
      Object.assign(data, items)
    },
  }
}

describe('estAsrCostCny', () => {
  it('按 0.288 元/小时估算（2026-07-07 文档单价）', () => {
    expect(estAsrCostCny(3600_000)).toBeCloseTo(PRICE_CNY_PER_HOUR)
    // 31 分钟金标准视频 ≈ ¥0.15
    expect(estAsrCostCny(31 * 60_000)).toBeCloseTo(0.1488, 3)
  })
})

describe('记账与跨日重置', () => {
  it('同日累计', async () => {
    const store = memStore()
    await recordAsrUsage(600, 0.05, store)
    const usage = await recordAsrUsage(1200, 0.1, store)
    expect(usage.asrSeconds).toBe(1800)
    expect(usage.estCostCny).toBeCloseTo(0.15)
  })

  it('跨日自动归零', async () => {
    const store = memStore()
    const day1 = new Date('2026-07-07T10:00:00')
    const day2 = new Date('2026-07-08T10:00:00')
    await recordAsrUsage(3600, 1.5, store, day1)
    const usage = await getUsage(store, day2)
    expect(usage).toEqual({ date: todayStr(day2), asrSeconds: 0, estCostCny: 0 })
  })
})

describe('wouldExceedBudget', () => {
  it('未超限放行，超限拦截', async () => {
    const store = memStore()
    await recordAsrUsage(3600, 1.9, store)
    expect((await wouldExceedBudget(0.05, 2, store)).exceeded).toBe(false)
    expect((await wouldExceedBudget(0.2, 2, store)).exceeded).toBe(true)
  })

  it('拦截时返回当日已用量供提示', async () => {
    const store = memStore()
    await recordAsrUsage(7200, 2.1, store)
    const { exceeded, usage } = await wouldExceedBudget(0.01, 2, store)
    expect(exceeded).toBe(true)
    expect(usage.estCostCny).toBeCloseTo(2.1)
  })
})
