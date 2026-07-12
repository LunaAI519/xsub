// M3 自动触发纯逻辑测试：观看累计（过滤拖动/静音/划过）与串行队列。
import { describe, expect, it } from 'vitest'
import { AUTO_ASR_WATCH_MS, SerialQueue, WatchAccumulator } from '../src/lib/autotrigger'

describe('WatchAccumulator', () => {
  it('非静音连续播放累计 ≥5 秒触发一次，且只触发一次', () => {
    const w = new WatchAccumulator()
    let fired = 0
    // 模拟 timeupdate：每 250ms 一次
    for (let t = 0; t <= 6; t += 0.25) {
      if (w.addProgress(t, false)) fired++
    }
    expect(fired).toBe(1)
    // 继续播放不再触发
    expect(w.addProgress(7, false)).toBe(false)
  })

  it('静音播放不累计（信息流划过型播放天然不触发）', () => {
    const w = new WatchAccumulator()
    for (let t = 0; t <= 30; t += 0.25) {
      expect(w.addProgress(t, true)).toBe(false)
    }
    expect(w.watchedMs).toBe(0)
  })

  it('拖进度条的跳变与回退不计入连续播放', () => {
    const w = new WatchAccumulator()
    w.addProgress(0, false)
    w.addProgress(0.25, false)
    expect(w.watchedMs).toBeCloseTo(250)
    w.addProgress(300, false) // 拖到 5 分钟处：跳变不算
    expect(w.watchedMs).toBeCloseTo(250)
    w.addProgress(100, false) // 倒退：不算
    expect(w.watchedMs).toBeCloseTo(250)
    // 从新位置继续正常播放，继续累计
    w.addProgress(100.25, false)
    expect(w.watchedMs).toBeCloseTo(500)
  })

  it('静音看 3 秒后取消静音，只从取消静音起累计', () => {
    const w = new WatchAccumulator()
    for (let t = 0; t <= 3; t += 0.25) w.addProgress(t, true)
    let fired = false
    for (let t = 3.25; t <= 7.75 && !fired; t += 0.25) fired = w.addProgress(t, false)
    expect(fired).toBe(false) // 才累计 4.5 秒
    expect(w.addProgress(8, false) || w.addProgress(8.25, false)).toBe(true)
  })

  it(`门槛常量为 5 秒（BRIEF §2.7）`, () => {
    expect(AUTO_ASR_WATCH_MS).toBe(5000)
  })
})

describe('SerialQueue', () => {
  it('严格串行：后一个任务等前一个完成', async () => {
    const q = new SerialQueue()
    const order: string[] = []
    const slow = q.enqueue(async () => {
      await new Promise((r) => setTimeout(r, 20))
      order.push('a')
    })
    const fast = q.enqueue(async () => {
      order.push('b')
    })
    expect(q.pending).toBe(2)
    await Promise.all([slow, fast])
    expect(order).toEqual(['a', 'b'])
    expect(q.pending).toBe(0)
  })

  it('单个任务失败不断链，后续任务照常执行', async () => {
    const q = new SerialQueue()
    const failed = q.enqueue(async () => {
      throw new Error('boom')
    })
    let ran = false
    const next = q.enqueue(async () => {
      ran = true
    })
    await expect(failed).rejects.toThrow('boom')
    await next
    expect(ran).toBe(true)
  })
})
