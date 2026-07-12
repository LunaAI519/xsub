// 中继签名测试：扩展端 relay-sign 与 worker/relay.ts 的校验逻辑必须互相咬合。
// 这里用与 Worker 相同的解码/HMAC 算法做"对端验证"，防止两边各改一版签名对不上。
import { describe, expect, it } from 'vitest'
import { buildRelayUrl, hmacHex, toBase64Url } from '../src/lib/relay-sign'

// —— 复刻 worker/relay.ts 的解码逻辑（对端） ——
function workerFromBase64Url(s: string): string {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/')
  const bin = atob(b64.padEnd(b64.length + ((4 - (b64.length % 4)) % 4), '='))
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)))
}

const TWIMG = 'https://video.twimg.com/ext_tw_video/123/pu/vid/avc1/480x270/abcDEF-_.mp4?tag=12'

describe('toBase64Url', () => {
  it('Worker 端能解回原始地址（roundtrip）', () => {
    expect(workerFromBase64Url(toBase64Url(TWIMG))).toBe(TWIMG)
  })

  it('输出仅含 URL 安全字符（可直接入路径段）', () => {
    expect(toBase64Url(TWIMG)).toMatch(/^[A-Za-z0-9_-]+$/)
  })
})

describe('buildRelayUrl', () => {
  it('地址结构与签名可被 Worker 校验逻辑验证', async () => {
    const url = new URL(await buildRelayUrl('https://xsub.example.test/', TWIMG, 'top-secret'))
    const m = url.pathname.match(/^\/a\/([A-Za-z0-9_-]+)$/)
    expect(m).not.toBeNull()
    const b64 = m![1]
    const exp = url.searchParams.get('exp')!
    const sig = url.searchParams.get('sig')!

    // 对端校验三件套：目标可解、未过期、签名一致
    expect(workerFromBase64Url(b64)).toBe(TWIMG)
    expect(Number(exp) * 1000).toBeGreaterThan(Date.now())
    expect(sig).toBe(await hmacHex('top-secret', `${b64}:${exp}`))
  })

  it('secret 不同则签名不同（防公开代理）', async () => {
    const a = new URL(await buildRelayUrl('https://r.test', TWIMG, 'secret-a', 100))
    const b = new URL(await buildRelayUrl('https://r.test', TWIMG, 'secret-b', 100))
    expect(a.searchParams.get('sig')).not.toBe(b.searchParams.get('sig'))
  })
})
