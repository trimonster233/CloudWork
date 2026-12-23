---
name: exp-report-publish
description: >-
  Publish temporary experimental results, evaluation comparisons, ablation
  outputs, audio/video/image samples, or readable reports (HTML, Markdown,
  CSV, logs, text) to the CloudWork Viewer (/view/) via hapi-publish. Use
  whenever presenting temporary experiment results—especially when results
  include audio or video (package as a self-contained interactive HTML
  comparison page) or need curated key-sample selection (changed/diff cases
  plus stratified samples across categories).
---

# 实验临时结果整理与发布规范（exp-report-publish）

本 Skill 用于将**实验临时结果**（评测对比、消融样例、音视频/图像生成与处理效果、指标表与分析报告等）整理为浏览器与手机均可直接打开的固定视图，并通过 `hapi-publish` 发布到自托管的 CloudWork 实验结果展示中心（`HAPI_VIEWER_URL`，例如 `https://cloudwork.example.com/view/`）。

## 1. 关键样例抽取原则（严禁全量倾倒）

实验临时结果展示以“快速判断改动效果与暴露问题”为目标，**禁止把整个测试集或数百上千条生成结果全量打包**：

1. **优先抽取“改动有明显变化”的样例（Diff-First）**：
   - 同时包含 **Top 提升样例（Improved）** 与 **退化 / 失败样例（Regressed / Failure）**，不得只挑好结果。
   - 若存在明显边界或困难样本（长句、噪声、遮挡、极端姿态/音色等），抽取 2–3 条作为 Hard Case。
2. **按类别均衡分层抽样（Stratified by Category）**：
   - 按任务自然类别（类别标签、说话人/音色、场景、语种、情绪、子数据集等）每类抽取 **2–5 条**代表样例。
   - 单份临时报告默认总样例数控制在 **10–30 条**（用户明确指定数量时按要求执行）。
3. **显式记录抽样口径**：
   - 在报告顶部写明总样本数、筛选标准与各类抽样条数（例如：`共抽样 18 / 1200 条：Top-5 提升 + Top-3 退化 + 5 个类别各随机抽 2 条，seed=42`）。

## 2. 按内容类型选择固定展示形式

| 内容类型 | 推荐封装形式 | 核心要求 |
| --- | --- | --- |
| **含音频 / 视频** | **自包含 HTML 目录**（`index.html` + `media/`） | 必须优先做成 HTML 对比页；内嵌 `<audio controls preload="metadata">` / `<video controls preload="metadata" playsinline>` |
| **多图对比 / 交互图表** | **自包含 HTML 目录** 或 `report.md` + `plots/` | 指标多、维度多时优先 HTML；纯文字+静态图可用 Markdown |
| **实验总结 / 分析文档** | 单文件 `.md`（含本地图则打包目录） | Viewer 自动渲染 Markdown 表格、代码块与相对路径媒体 |
| **指标表 / 原始日志 / 文本** | 直接发布 `.csv` / `.tsv` / `.txt` / `.log` / `.json` | Viewer 自动提供 CSV 表格视图与代码/文本高亮视图 |

### 音视频 HTML 报告制作规范

当临时结果包含**音频**或**视频**时，组装独立目录（如 `/tmp/exp-report-<slug>/`）：

```text
/tmp/exp-report-<slug>/
├── index.html          # 自包含单页（内联 CSS/JS，严禁依赖外部 CDN）
└── media/
    ├── s01_ref.wav
    ├── s01_base.wav
    └── s01_ours.wav
```

`index.html` 必须满足：
- **零外部 CDN 依赖**：所有 CSS 与 JS 内联，确保离线、局域网及移动端均可快速加载。
- **顶部概览区**：实验名称、模型/commit/checkpoint、总体量化指标对比表、抽样口径说明。
- **类别与变化过滤器**：提供一键筛选按钮（如「全部 / 显著提升 / 退化样本 / 各类别」）。
- **并排对比卡片/表格**：每条样例清晰列出 ID、类别标签、变化标记（提升/退化/持平）、逐条指标与 `delta`、输入文本/Prompt，以及并排的 `Reference / Baseline / Ours` 播放器；使用相对路径 `media/...`。
- **媒体体量控制**：长音频/视频仅截取关键片段（通常 5–20 秒）；视频优先转码为浏览器通用的 H.264 + AAC `.mp4`（如 `ffmpeg -y -i in.mp4 -c:v libx264 -pix_fmt yuv420p -c:a aac -movflags +faststart out.mp4`）；音频用 `.wav`（短片段）或 `.mp3`/`.opus`，单份临时报告总大小尽量控制在 **50 MB 以内**。
- **单媒体互斥播放（推荐）**：在页面 JS 中监听 `play` 事件，点击新音频/视频时自动暂停其他正在播放的媒体，避免多条叠音。

## 3. 发布命令与跨机路由

`hapi-publish` 会自动从环境变量或 `~/.hapi/work-hub.env` 读取 `HAPI_VIEWER_URL`（或 `HAPI_API_URL`）与 `CLI_API_TOKEN`：

```bash
# 发布目录（推荐用于 HTML + media/ 或 Markdown + plots/）
hapi-publish /tmp/exp-report-tts-v2 \
  --title "TTS v2 消融音质对比（18条关键样例）" \
  --project my-tts \
  --tags "audio,ablation" \
  --entry index.html \
  --summary "WER -1.4%, MOS +0.23；含 Top-5 提升、Top-3 退化及 5 说话人分层抽样"

# 发布单个文件（.md / .html / .csv / .txt / .log / .png / .pdf 等）
hapi-publish /path/to/summary.md --title "实验汇总" --project my-proj
```

- **可访问自托管 Viewer 的节点**：原地抽样组装后直接运行 `hapi-publish`。
- **离线计算节点**：先在节点上完成抽样与轻量化压缩，再将精简后的小包同步至可访问 Viewer 的机器发布。
- 发布完成后可清理 `/tmp/exp-report-*` 临时目录（**禁止删除原始实验输出目录**）。

## 4. 回复交付格式

发布完成后，在给用户的回复中：
1. 直接给出 `hapi-publish` 返回的可点击链接（HTML 报告可附 `rawUrl` 方便一键全屏打开）。
2. 用 2–4 行交代：总体指标变化、抽样口径（总数/提升/退化/类别分布）以及值得重点关注的具体样例编号。
