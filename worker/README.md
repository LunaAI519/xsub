# 音频中继 Worker（M2 必选组件）

**为什么需要它**：阿里云百炼（DashScope）的服务器访问不了 `video.twimg.com`，
所以扩展不直接把 X 的视频地址交给百炼，而是交一个"带签名的中继地址"，
由部署在你自己 Cloudflare 账户、绑定你自有域名的 Worker 代取文件。

三重防滥用（防止变成公开代理）：HMAC-SHA256 签名校验、过期时间校验、
目标域白名单（仅放行 `video.twimg.com`）。

## 部署（一次性，约 5 分钟）

前提：有 Cloudflare 账户，且账户里有一个自己的域名（Worker 必须绑自定义域，
`workers.dev` 域名在中国大陆不可达，百炼取不到文件）。

```bash
cd worker
# 1. 把 wrangler.jsonc 里 routes.pattern 改成你自己的子域（如 xsub.你的域名.com）
# 2. 部署
npx wrangler deploy
# 3. 生成并写入签名 Secret（随机长字符串即可）
openssl rand -hex 24        # 复制输出
npx wrangler secret put RELAY_SECRET   # 粘贴进去
```

然后到扩展「选项」页，把**中继地址**（`https://xsub.你的域名.com`）和
**同一个 Secret** 填进去保存。

## 验证

```bash
# 直接访问应 404；带错误签名访问 /a/xxx 应 403 —— 都对就说明防滥用生效
curl -s -o /dev/null -w "%{http_code}\n" https://xsub.你的域名.com/
```
