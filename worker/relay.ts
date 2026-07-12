// Cloudflare Worker 中继（BRIEF §2.3）：大陆区 DashScope 访问不了 video.twimg.com，
// 本 Worker 部署在你自己的域名子域，替 DashScope 代取音频文件。
// 路由：GET|HEAD /a/<base64url(twimg地址)>?exp=<unix秒>&sig=<hex HMAC-SHA256(secret, "<b64>:<exp>")>
// 三重防滥用：签名校验、过期校验、目标域白名单（仅 video.twimg.com）。
// Secret 存 Worker 环境变量 RELAY_SECRET（wrangler secret put RELAY_SECRET），与扩展 options 页一致。

export interface Env {
  RELAY_SECRET: string
}

const ALLOWED_HOSTS = new Set(['video.twimg.com'])

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('method not allowed', { status: 405 })
    }
    if (!env.RELAY_SECRET) {
      return new Response('relay misconfigured: RELAY_SECRET unset', { status: 500 })
    }

    const url = new URL(request.url)
    const m = url.pathname.match(/^\/a\/([A-Za-z0-9_-]+)$/)
    if (!m) return new Response('not found', { status: 404 })
    const b64 = m[1]
    const exp = url.searchParams.get('exp') ?? ''
    const sig = url.searchParams.get('sig') ?? ''

    if (!/^\d+$/.test(exp) || Number(exp) * 1000 < Date.now()) {
      return new Response('expired', { status: 403 })
    }
    const expected = await hmacHex(env.RELAY_SECRET, `${b64}:${exp}`)
    if (!timingSafeEqualHex(sig, expected)) {
      return new Response('bad signature', { status: 403 })
    }

    let target: URL
    try {
      target = new URL(fromBase64Url(b64))
    } catch {
      return new Response('bad target', { status: 400 })
    }
    if (target.protocol !== 'https:' || !ALLOWED_HOSTS.has(target.hostname)) {
      return new Response('target not allowed', { status: 403 })
    }

    // 透传 Range（大文件分段拉取），其余请求头不带（不泄露调用方信息）
    const headers = new Headers()
    const range = request.headers.get('Range')
    if (range) headers.set('Range', range)

    const upstream = await fetch(target.href, { method: request.method, headers })
    // 流式转发，body 不落地
    const out = new Headers()
    for (const h of ['Content-Type', 'Content-Length', 'Content-Range', 'Accept-Ranges']) {
      const v = upstream.headers.get(h)
      if (v) out.set(h, v)
    }
    return new Response(upstream.body, { status: upstream.status, headers: out })
  },
}

function fromBase64Url(s: string): string {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/')
  const bin = atob(b64.padEnd(b64.length + ((4 - (b64.length % 4)) % 4), '='))
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)))
}

async function hmacHex(secret: string, message: string): Promise<string> {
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

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}
