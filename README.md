# runware2api

**Runware 视频生成 → 火山方舟 Seedance 协议网关**（单端口、零依赖、中转鉴权）。

对外说方舟 Seedance 协议（`model` 字段选上游视频模型），内部转成 Runware `videoInference`。客户端只持有服务 key，上游 Runware key 由服务端环境变量持有，客户端全程不接触。

## 特性

- 对外统一方舟 Seedance 契约：`POST /v1/contents/generations/tasks` → `{id}`，`GET .../tasks/{id}` 查任务
- 多模型：`seedance-2-5` / `minimax-h3-lite` / `minimax-h3`（也接受 Runware AIR ID 直传）
- 全模态输入：文本 / 首帧图 / 参考图 / 参考视频 / 参考音频 → 视频
- 中转鉴权：客户端 `Authorization: Bearer`（服务 key，方舟/OpenAI 标准）→ 服务端用 env 的 `RUNWARE_API_KEY` 转发
- 产物闸门 + 错误重铸：上游报成功但无产物 URL 不判 succeeded；错误映射回方舟错误码
- Web 控制台：填服务 key 校验后进入，含样例加载 / 零成本预览 / 提交 / 查询
- 零 npm 依赖：原生 Node HTTP 服务，镜像小、启动快

## 快速开始

```bash
cp .env.example .env      # 填入 SERVICE_API_KEY 与 RUNWARE_API_KEY
docker compose up -d
```

打开 `http://127.0.0.1:39100/`（或配好反代后的域名），填服务 key 进入控制台。

本地直跑（不建镜像）：

```bash
PORT=3000 SERVICE_API_KEY=xxx RUNWARE_API_KEY=yyy node server.mjs
```

## 端点

| 端点 | 说明 |
|---|---|
| `GET /health` | 健康检查（含模型列表、鉴权配置布尔值，不回显 key） |
| `GET /v1/verify` | 服务 key 校验（零成本、不连上游） |
| `POST /v1/preview` | 纯转换预览（零成本、不连上游） |
| `POST /v1/contents/generations/tasks` | 创建任务 → `{id}`（需 `Authorization: Bearer`） |
| `GET /v1/contents/generations/tasks/{id}` | 查询任务 → canonical task（需 `Authorization: Bearer`） |
| `POST /v1/webhook` | 回调接收（仅记录，幂等） |

## 鉴权模型

```
客户端 --Authorization: Bearer(服务key)--> 本网关 --env RUNWARE_API_KEY--> Runware
```

- 服务 key（`SERVICE_API_KEY`）：调用方在 `Authorization: Bearer <服务KEY>` 头传，错 key 401（兼容旧 `X-API-Key`）
- 上游 key（`RUNWARE_API_KEY`）：服务端 env 持有，不进镜像、不落盘、不回显
- 未配上游 key 时回退 BYOK（`X-Runware-Key` 头透传），供本地开发

## 镜像与部署

push 到 `main` 触发 `.github/workflows/docker.yml`：构建镜像并推到 `ghcr.io/rsfree/runware2api:latest`。

服务器部署：

```bash
echo "$GHCR_TOKEN" | docker login ghcr.io -u <github-username> --password-stdin
docker compose pull && docker compose up -d
```

若 ghcr.io 仓库为私有，拉镜像需 `read:packages` 权限的 token；公开则免登录。

## 请求示例

文生视频（minimax-h3-lite，计费）：

```bash
curl.exe -X POST "https://<your-domain>/v1/contents/generations/tasks" -H "Content-Type: application/json" -H "Authorization: Bearer <服务KEY>" -d "{\"model\":\"minimax-h3-lite\",\"content\":[{\"type\":\"text\",\"text\":\"a cat running in the park\"}],\"resolution\":\"480p\",\"duration\":5}"
```

全模态（图+视频+音频 → 视频）：

```bash
curl.exe -X POST "https://<your-domain>/v1/contents/generations/tasks" -H "Content-Type: application/json" -H "Authorization: Bearer <服务KEY>" -d "{\"model\":\"minimax-h3-lite\",\"content\":[{\"type\":\"text\",\"text\":\"use Picture 1 as identity, Video 1 for performance, Audio 1 as dialogue\"},{\"type\":\"image_url\",\"image_url\":{\"url\":\"https://.../face.png\"},\"role\":\"reference_image\"},{\"type\":\"video_url\",\"video_url\":{\"url\":\"https://.../perf.mp4\"},\"role\":\"reference_video\"},{\"type\":\"audio_url\",\"audio_url\":{\"url\":\"https://.../voice.mp3\"},\"role\":\"reference_audio\"}],\"resolution\":\"480p\",\"duration\":8}"
```

查结果（轮询到 `status: succeeded`，取 `content.video_url`）：

```bash
curl.exe -H "Authorization: Bearer <服务KEY>" "https://<your-domain>/v1/contents/generations/tasks/<TASK_ID>"
```

## 边界

- 所有生成任务是异步的，必须轮询查询端点；产物是 Runware 临时链接，业务侧应尽快转存。
- 本服务不持有配额/计费账本，成本由上游 Runware 账户承担（账户需有付款记录或 ≥$5 额度）。
- 单实例内存台账（task id → model）；多副本需外置存储，否则查询结果可能落不到创建时的上下文。
- 并发探活、失败换号、多 key 池化**未实现**——当前是单 key 中转。
