# xsub

English | [中文](README.md)

Open-source Chrome extension (Manifest V3): automatically overlays Chinese subtitles on English videos while you browse x.com.

![Bilingual subtitles](docs/img/subtitles.png)

- Video has CC captions → grabbed directly (cost ≈ 0)
- No CC → speech recognition via Alibaba Cloud DashScope, with real-time streaming (first subtitle in seconds) or file transcription
- Translation by DeepSeek with full-context awareness — your own API keys, you control the cost
- Budget guard: daily transcription cap (default ¥2), auto-pauses when exceeded, manual override available

**Status: v0.4.2, stable** (CC capture / file transcription / real-time streaming / budget guard). PRs and issues welcome.

> **5-minute quick start**: only watching videos that already have **CC captions**? Just install and fill in one DeepSeek API key. The DashScope key and Worker relay are only needed to transcribe videos **without CC** (advanced, see the config table below).

Real-world cost: videos with CC are nearly free (translation only, a few cents); without CC, a 31-min video costs about ¥0.15 and an 83-min one about ¥0.4; re-watching hits the local cache at zero cost.

## Install

Requires Chrome 111+.

**Option A: download the package (recommended)**

1. Grab `xsub-vX.X.X.zip` from [Releases](https://github.com/LunaAI519/xsub/releases/latest) and unzip it
2. Open `chrome://extensions`, enable "Developer mode"
3. "Load unpacked" → select the unzipped folder

**Option B: build from source** (Node.js 20.19+ or 22.12+)

```bash
git clone https://github.com/LunaAI519/xsub.git
cd xsub
npm install && npm run build
```

Then load the `dist/` folder as in Option A, steps 2–3.

## Configuration

Extension details page → "Extension options":

| Setting | Purpose | When needed |
|---|---|---|
| DeepSeek API Key | Subtitle translation | Required ([platform.deepseek.com](https://platform.deepseek.com)) |
| DashScope API Key | Speech recognition for videos without CC | Only for no-CC videos ([DashScope console](https://bailian.console.aliyun.com)) |
| Relay URL + Secret | Cloudflare Worker audio relay | Same as above; 5-min setup guide in [worker/README.md](worker/README.md) |

<img src="docs/img/options.png" alt="Options page" width="480">

## Privacy

Zero telemetry, zero data collection. Audio and subtitle text go only to **your own** Alibaba Cloud and DeepSeek accounts; this project never touches or collects any data. Keys live only in local `chrome.storage.local`.

About permissions: `optional_host_permissions: ["https://*/*"]` in the manifest exists solely to reach **the relay domain you configure yourself** (user-defined, unknowable at install time). It stays inactive unless you set up a relay.

## Disclaimer

- Not an official X project; no affiliation with X Corp.
- Relies on non-public interfaces; may break whenever X changes its site.
- Users are responsible for complying with local laws and platform terms.
- Subtitles are AI-generated, for reference and personal learning only.

## Related

- [video-to-brain](https://github.com/LunaAI519/video-to-brain) — send a video to a Telegram bot, get structured AI notes in Obsidian
- [motion-skill](https://github.com/LunaAI519/motion-skill) — Claude Code skill: one reference image to a retro-collage animated video
- More at [imluna.ai](https://imluna.ai)

## License

MIT © Luna ([imluna.ai](https://imluna.ai))
