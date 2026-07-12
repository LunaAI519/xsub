import { describe, expect, it } from 'vitest'
import { findCueAt, mergeCues, type Cue } from '../src/lib/subtitle'

const cue = (s: number, e: number, en: string): Cue => ({ s, e, en })

describe('mergeCues（BRIEF §2.4 保守合并规则）', () => {
  it('间隔 <500ms 且长度允许时合并两句，取首句起点、末句终点', () => {
    const out = mergeCues([cue(0, 1000, 'Hello'), cue(1200, 2000, 'world')])
    expect(out).toEqual([cue(0, 2000, 'Hello world')])
  })

  it('间隔 ≥500ms 不合并', () => {
    const out = mergeCues([cue(0, 1000, 'Hello'), cue(1500, 2000, 'world')])
    expect(out).toHaveLength(2)
  })

  it('合并后超过 90 字符不合并', () => {
    const long = 'a'.repeat(88)
    const out = mergeCues([cue(0, 1000, long), cue(1100, 2000, 'bb')])
    expect(out).toHaveLength(2)
  })

  it('一次最多合并 2 句：第三句另起新 cue', () => {
    const out = mergeCues([cue(0, 500, 'a'), cue(600, 1000, 'b'), cue(1100, 1500, 'c')])
    expect(out).toEqual([cue(0, 1000, 'a b'), cue(1100, 1500, 'c')])
  })

  it('空输入返回空数组，且不修改原始 cue', () => {
    expect(mergeCues([])).toEqual([])
    const input = [cue(0, 1000, 'Hello'), cue(1200, 2000, 'world')]
    mergeCues(input)
    expect(input[0]).toEqual(cue(0, 1000, 'Hello'))
  })
})

describe('findCueAt（二分查找）', () => {
  const cues = [cue(0, 1000, 'a'), cue(1500, 2500, 'b'), cue(3000, 4000, 'c')]

  it('命中区间返回对应 cue（含起点、不含终点）', () => {
    expect(findCueAt(cues, 0)?.en).toBe('a')
    expect(findCueAt(cues, 1999)?.en).toBe('b')
    expect(findCueAt(cues, 2500)).toBeNull()
  })

  it('间隙与越界返回 null', () => {
    expect(findCueAt(cues, 1200)).toBeNull()
    expect(findCueAt(cues, 9999)).toBeNull()
    expect(findCueAt([], 0)).toBeNull()
  })
})
