# 多参考图生视频 —— 线上服务端测试 curl

线上服务：`https://runwareai.1task.cn`
鉴权：客户端只填**服务 key**（桌面 `runwareai服务.txt`），走 `Authorization: Bearer` 头（方舟/OpenAI 标准，兼容旧 `X-API-Key`）；上游 key 服务端持有。

> 命令全部是**单行 + 双引号**，cmd.exe 直接粘（飞哥环境）。
> 把 `<服务KEY>` 换成 `runwareai服务.txt` 的内容（去掉尖括号）。
> 图片 URL 换成你自己的公网可访问 PNG/JPG（上游要能拉到）。

---

## 0. 先确认服务与鉴权（零成本，不计费）

```
curl.exe "https://runwareai.1task.cn/health"
```

关键字段：`"auth":"API_KEY"`、`"serviceKeyConfigured":true`、`"upstreamKeyConfigured":true`，且 `models` 列表含 `minimax-h3-lite`。这次改动是面板 + 转换层逻辑，版本号仍 1.2.0（没改）。

```
curl.exe -H "Authorization: Bearer <服务KEY>" "https://runwareai.1task.cn/v1/verify"
```

对了回 `{"ok":true,"authenticated":true}`。

---

## 1. 多参考图 —— 零成本转换预览（先跑这条看网关把协议转成什么）

```
curl.exe -X POST "https://runwareai.1task.cn/v1/preview" -H "Content-Type: application/json" -d "{\"model\":\"minimax-h3-lite\",\"content\":[{\"type\":\"text\",\"text\":\"Use Picture 1 as the exact character identity and Picture 2 as the background style, keep both consistent through the shot\"},{\"type\":\"image_url\",\"role\":\"reference_image\",\"image_url\":{\"url\":\"https://你的公网/character.png\"}},{\"type\":\"image_url\",\"role\":\"reference_image\",\"image_url\":{\"url\":\"https://你的公网/style.png\"}}],\"duration\":8}"
```

预期：`runwareTask.model = minimax:h3@lite`，`inputs.referenceImages` 是**2 张图的数组**，`resolution` 字段不存在（minimax 多参考图场景不给 resolution，靠上游默认尺寸），warnings 为空。

---

## 2. 多参考图 —— 实际提交任务（计费，跑完第 1 步确认无误再发）

```
curl.exe -X POST "https://runwareai.1task.cn/v1/contents/generations/tasks" -H "Content-Type: application/json" -H "Authorization: Bearer <服务KEY>" -d "{\"model\":\"minimax-h3-lite\",\"content\":[{\"type\":\"text\",\"text\":\"Use Picture 1 as the exact character identity and Picture 2 as the background style, keep both consistent through the shot\"},{\"type\":\"image_url\",\"role\":\"reference_image\",\"image_url\":{\"url\":\"https://你的公网/character.png\"}},{\"type\":\"image_url\",\"role\":\"reference_image\",\"image_url\":{\"url\":\"https://你的公网/style.png\"}}],\"duration\":8}"
```

返回 `{"id":"<uuid>"}`。

---

## 3. 查任务结果（拿第 2 步的 id，轮询）

```
curl.exe -H "Authorization: Bearer <服务KEY>" "https://runwareai.1task.cn/v1/contents/generations/tasks/<TASK_ID>"
```

轮询到 `status: succeeded`，`content.video_url` 是成片（Runware 临时链接，尽快转存）。

---

## 为什么多参考图不带 resolution？

MiniMax `h3@lite` 官方 Parameter Dependencies 规则 3：**给了 `resolution` 就必须配 `frameImages`**；参考图（`reference_image`）和首帧（`frameImages`）互斥。

所以多参考图场景 **不能带 resolution**——带了要么被网关清晰拒绝（`InvalidParameter.TaskTypeConstraint`），要么上游 400。尺寸交给上游按素材自适应（默认 480p 档）。这是我这次部署刚修的：`reference_image + resolution` 会返回清晰 400 而不是让上游报 `frameImages missing`。

如果你想明确指定尺寸，走首帧场景（`role:first_frame` + `resolution`）——那是官方允许的组合，网关会把无 role 的图自动提升为首帧。

---

## 参考图数量上限（minimax h3 lite）

| 输入类型 | 上限 |
|---|---|
| `reference_image` | 9 |
| `reference_video` | 6 |
| `reference_audio` | 3（须配图或视频）|

首帧/尾帧 `frameImages` 最多 2 张，且**不能和任何 `reference_*` 混用**。
