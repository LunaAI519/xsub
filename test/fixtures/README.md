# fixtures — 脱敏的真实 X 响应样本

adapter 与 subtitle 的单元测试全部跑在本目录的真实样本上（fixture 驱动开发）。
**X 改版维修流程**：更新 fixture → `npm test` → 修 `src/lib/x-adapter.ts`。

## 样本清单

1. `tweet-detail.json` — 打开一条**带视频**推文详情页时的 TweetDetail 响应
2. `home-timeline.json` — 首页信息流（含至少一条视频推文）的 HomeTimeline 响应
3. `dashscope-transcription.json` — DashScope 转写结果结构样本（transcripts → sentences → begin_time/end_time 毫秒）
4. `*.m3u8` / `subtitle.vtt` — 播放列表与 CC 字幕轨样本

## 脱敏清单（入库前必做，git 历史也不能有）

删除或替换以下内容：

- 请求头相关一律不要（cookie、authorization、x-csrf-token、guest token）——只要**响应体 JSON**
- 导出者账户相关字段：关注状态、书签/点赞状态、`viewer` 相关对象
- 所有用户对象的 name / screen_name / bio / 头像等身份字段替换为合成值（测试只依赖结构与推文/媒体 ID，不依赖用户身份）
- 不要包含私信、受保护账户内容
