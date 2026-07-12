// 扩展端生成中继签名地址（BRIEF §2.3）。签名算法与 worker/relay.ts 必须保持一致：
// 消息 = "<base64url(twimg地址)>:<exp unix秒>"，HMAC-SHA256(secret) 的 hex。
// 扩展自身从不请求中继——签好的地址交给 DashScope，由百炼服务器来取。

/** 默认有效期 6 小时：覆盖 DashScope 排队+转写（上限 12h 音频），过期即失效防公开代理 */
export const DEFAULT_TTL_SEC = 6 * 3600

export function toBase64Url(s: string): string {
  const bytes = new TextEncoder().encode(s)
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message))
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/** 把 twimg 音视频地址包装成带签名的中继地址 */
export async function buildRelayUrl(
  relayBaseUrl: string,
  twimgUrl: string,
  secret: string,
  ttlSec: number = DEFAULT_TTL_SEC,
): Promise<string> {
  const b64 = toBase64Url(twimgUrl)
  const exp = Math.floor(Date.now() / 1000) + ttlSec
  const sig = await hmacHex(secret, `${b64}:${exp}`)
  return `${relayBaseUrl.replace(/\/$/, '')}/a/${b64}?exp=${exp}&sig=${sig}`
}
