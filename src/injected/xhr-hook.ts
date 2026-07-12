// MAIN world（Chrome 111+ 原生支持）：hook window.fetch 与 XMLHttpRequest，
// 只捕获 /i/api/graphql/ 响应与 *.vtt 请求地址，原样转发给隔离世界（content/main.ts）。
// 本文件不解析 X 数据结构——那是 src/lib/x-adapter.ts 的事（BRIEF §1.3）。

export const MSG_GRAPHQL = 'xsub:graphql-response'
export const MSG_VTT_URL = 'xsub:vtt-url'

const GRAPHQL_PATH = '/i/api/graphql/'

function post(type: string, url: string, body?: string): void {
  try {
    window.postMessage({ type, url, body }, window.location.origin)
  } catch {
    // 响应不可序列化或过大时放弃这一条，不影响页面
  }
}

function inspectUrl(url: string, getBody: () => Promise<string> | string | null): void {
  if (url.includes(GRAPHQL_PATH)) {
    Promise.resolve(getBody())
      .then((body) => body && post(MSG_GRAPHQL, url, body))
      .catch(() => {})
  } else if (url.split('?')[0].endsWith('.vtt')) {
    // CC 兜底（BRIEF §2.2）：用户手动开 CC 时播放器会请求 .vtt，记下地址即可
    post(MSG_VTT_URL, url)
  }
}

const origFetch = window.fetch
window.fetch = async function (this: unknown, ...args: Parameters<typeof fetch>) {
  const res = await origFetch.apply(this, args)
  try {
    const input = args[0]
    const url =
      typeof input === 'string' ? input : input instanceof Request ? input.url : input.href
    inspectUrl(url, () => res.clone().text())
  } catch {
    // hook 自身出错绝不影响页面请求
  }
  return res
}

const origOpen = XMLHttpRequest.prototype.open
XMLHttpRequest.prototype.open = function (
  this: XMLHttpRequest,
  ...args: [string, string | URL, boolean, (string | null)?, (string | null)?]
) {
  try {
    const url = String(args[1])
    this.addEventListener('load', () => {
      inspectUrl(url, () => (typeof this.responseText === 'string' ? this.responseText : null))
    })
  } catch {
    // 同上，静默
  }
  return origOpen.apply(this, args)
} as typeof XMLHttpRequest.prototype.open

console.debug('[xsub] MAIN world hook installed')
