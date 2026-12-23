# CloudWork

**基于 [`tiann/hapi`](https://github.com/tiann/hapi) 的多机 AI Agent 研发协同与实验结果管理增强版**：面向同时使用多台工作站 / GPU 服务器的科研与工程团队，在自托管 Web 界面与移动端统一管理 **Antigravity (`agy`) / Codex / Claude Code** 会话，重点增强了 **Antigravity 原生对话分叉与跨 Agent 分支**、**聊天内文件与多媒体预览**、**飞书单机器人多机多项目卡片提醒** 以及 **实验结果与音视频报告发布中心（`/view/`）**。

---

## 基于什么构建（Upstream & Credits）

本项目基于以下开源项目与实践进行二次开发与工程化整合：

| 组件 | 上游项目 / 协议 | 在 CloudWork 中的作用 |
| --- | --- | --- |
| **核心会话引擎 & Web UI** | [**tiann/hapi**](https://github.com/tiann/hapi) `v0.37.3`（GNU AGPL-3.0） | 多机 AI Agent 会话同步、权限审批、文件浏览、Git Diff 与 Web 前端（详见 [UPSTREAM_HAPI_README.md](./UPSTREAM_HAPI_README.md)） |
| **反向代理与 HTTPS** | [**Caddy**](https://caddyserver.com/)（Apache-2.0） | 统一路由 HAPI Hub、实验结果中心 `/view/` 与可选入口页 `/portal/`，提供自动 TLS |
| **飞书机器人推送模式** | 参考 [**cc-connect**](https://github.com/chenhg5/cc-connect) 飞书自建应用接入模式 | 使用飞书开放平台 `tenant_access_token` + `im/v1/messages`（同时兼容群自定义机器人 Webhook）实现单机器人多机多环境卡片提醒 |

> **开源协议声明**：核心代码基于 `tiann/hapi`（GNU AGPL-3.0）二次开发，本仓库整体继续遵循 [LICENSE](./LICENSE)（GNU AGPL-3.0）并保留上游 [NOTICE](./NOTICE)。

---

## 系统架构

```mermaid
flowchart LR
    U["桌面浏览器 / 手机 PWA"] -->|HTTPS| C["自托管网关 Caddy"]
    H -. "飞书交互卡片提醒" .-> F["飞书开放平台 / 群机器人"]
    F -. "任务完成 / 审批提醒" .-> U

    subgraph Server["自托管服务端（单台 Linux / 局域网主机）"]
        C --> H["定制版 HAPI Hub<br/>127.0.0.1:13006"]
        C --> V["实验结果与文件中心 /view/<br/>127.0.0.1:18085"]
        C --> P["可选入口页 /portal/<br/>cloudwork/portal/"]
    end

    subgraph N1["工作站节点"]
        R1["HAPI Runner<br/>agy / codex / claude"] -->|Outbound WS| C
        PUB1["hapi-publish"] -->|HTTPS POST| C
    end

    subgraph N2["GPU 计算节点"]
        R2["HAPI Runner<br/>agy / codex / claude"] -->|Outbound WS| C
        PUB2["hapi-publish"] -->|HTTPS POST| C
    end
```

---

## 核心功能

### 1. Antigravity (`agy`) 原生对话分叉（Fork）与跨 Agent 分支（Branch）
- **尾部原生 Fork**：通过 ACP 标准 `session/fork` 在当前对话末尾分叉出独立子会话（不中断父会话），完整复制上下文与 HAPI 消息记录。
- **任意历史节点原生 Fork**：在 `AcpSdkBackend` 中捕获每轮 ACP `agent_message_chunk` / `agent_thought_chunk` 的 `messageId`，通过 `_meta.jetbrains.air.fork.messageId` 与 HAPI 严格前缀裁剪语义 1:1 对齐，并跨会话重开与二次 Fork 持久化 `agyLastTurnMessageId`（兼容 `agy 1.5.25+` / `1.6.2+`）。
- **跨 Agent Portable Branch**：支持在 `Antigravity (agy) ↔ Codex ↔ Claude Code` 之间按任意历史消息边界创建分支对话，并在前端分支弹窗按目标机器动态拉取 AGY 模型列表。
- **IDE / CLI 双目录透明路由 Shim**（[cloudwork/shims/agy](./cloudwork/shims/agy)）：自动识别会话归属 `antigravity`（VS Code 插件）还是 `antigravity-cli`，在 `session/(resume|load|fork)` 时透明切换 `--app-data-dir`。

### 2. 聊天内文件直开、Artifact 只读白名单与多媒体预览
- **工作区 `file://` 链接直开**：将聊天与 Markdown 预览中指向当前工作区或当前会话 `brain/` 的 `file://` 链接安全路由至 HAPI 内置文件页（工作区外路径与越权访问仍严格 fail-closed 拦截）。
- **Antigravity `brain/<agySessionId>` 只读白名单**：`ReadFile` / `ListDirectory` / `StatFiles` 按当前活跃会话的 `agySessionId` 精确放行其专属 artifact 目录（跨会话目录与写操作仍严格拒绝）。
- **PDF / 音频 / 视频内嵌预览**：HAPI 文件页支持直接预览 `.pdf` 并播放 `.mp3 / .wav / .ogg / .m4a / .flac / .mp4 / .webm / .mov`。

### 3. 飞书单机器人多机多环境卡片提醒
- **Hub 侧统一通道**（[hub/src/feishu/channel.ts](./hub/src/feishu/channel.ts)）：所有接入机器、所有项目会话统一走一个飞书机器人，无需为每个项目单独建应用。
- **双模式支持**：
  - **自建应用 Open API 模式**（参考 `cc-connect`）：配置 `FEISHU_APP_ID` + `FEISHU_APP_SECRET` + `FEISHU_RECEIVE_ID`（支持 `open_id` 私聊与 `chat_id` 群聊，自动缓存并过期刷新 `tenant_access_token`）；
  - **自定义群机器人 Webhook 模式**：配置 `FEISHU_WEBHOOK_URL`（可选 HMAC-SHA256 加签密钥 `FEISHU_WEBHOOK_SECRET`）。
- **4 类高信噪比交互卡片**：
  - 🟢 **任务完成 · 等待输入**（自动抽取最后一条助手回复摘要或 `AGENT_NOTIFY_SUMMARY`）
  - 🟠 **需要权限审批 / 等待用户回答**（展示工具名与命令/问题详情）
  - 🔴 **模型异常 · 执行中断**（展示错误类型与报错片段）
  - 🔵 **会话已结束**
- **精确环境标记与直达按钮**：卡片标题自带 `[服务器别名]`（通过 `FEISHU_HOST_ALIASES` 映射），卡片内标注 **服务器 / 环境与项目（含 Git worktree 分支）/ Agent 与模型思考强度 / 会话标题 / 完整目录路径**，附带 **「打开会话」** 按钮一键直跳对应会话。支持 `FEISHU_BACKGROUND_ONLY=true` 在活跃浏览网页时静默。

### 4. 实验结果与文件中心（`/view/`）+ `hapi-publish` + Agent Skill
- **零依赖 Node.js 22 展示服务**（[cloudwork/viewer/server.mjs](./cloudwork/viewer/server.mjs)）：
  - 统一鉴权（浏览器 30 天 `HttpOnly` Cookie 登录 + API Bearer Token）；
  - 支持单文件与整目录（`tar.gz`，自动校验防路径穿越与符号链接逃逸）发布；
  - **HTTP 206 Byte-Range 分片流式传输**：桌面与移动端拖动音频/视频进度条顺畅无卡顿；
  - 零外部 CDN 依赖，自动按格式渲染：`.html`（内嵌预览 + 新窗口全屏直开）、`.md`（渲染/源码切换 + 相对媒体加载）、`.csv/.tsv`（表格/源码切换）、`.pdf`、图片、音视频与代码文本；
  - 自动按保留天数（默认 30 天）和总容量上限（默认 5 GB）清理旧归档。
- **一键发布 CLI**（[cloudwork/bin/hapi-publish](./cloudwork/bin/hapi-publish)）：各计算节点单命令上传文件或报告目录并返回直达链接。
- **实验临时结果展示 Skill**（[cloudwork/skills/exp-report-publish/SKILL.md](./cloudwork/skills/exp-report-publish/SKILL.md)）：规范 Agent 优先抽取改动变化显著的样例（提升 + 退化 + 边界案例）与各类别分层抽样（10–30 条），含音视频时强制封装为零外链自包含 HTML 对比页并自动发布。
- **轻量入口页**（[cloudwork/portal/index.html](./cloudwork/portal/index.html)）：可选静态首页，聚合 AI 对话工作台、实验结果与文件中心及自定义监控链接（如 TensorBoard / MLflow）。

---

## 目录说明

```text
.
├── cli/ hub/ shared/ web/          # 定制版 HAPI 源码（基于 tiann/hapi v0.37.3）
├── cloudwork/
│   ├── viewer/server.mjs           # 零依赖实验结果与文件中心 (/view/)
│   ├── bin/hapi-publish            # 跨机文件/目录发布 CLI
│   ├── portal/index.html           # 可选统一入口页 (/portal/)
│   ├── shims/agy                   # Antigravity IDE/CLI 双目录透明 ACP 路由
│   ├── skills/exp-report-publish/  # 实验临时结果抽样与 HTML 报告发布 Skill
│   └── deploy/                     # Caddyfile / env / systemd 脱敏配置模板
├── LICENSE                         # GNU AGPL-3.0
├── NOTICE                          # 上游声明
└── UPSTREAM_HAPI_README.md         # 上游 tiann/hapi 原始 README
```

---

## 快速部署指南

### 前置依赖
- **构建机（任一 Linux x64 机器）**：[Bun](https://bun.sh/) `>= 1.4`
- **自托管服务端**：Linux x64（Ubuntu/Debian 推荐）、Node.js `>= 20`、Caddy（推荐启用自动 HTTPS；纯局域网场景可按需监听本地端口）
- **计算节点（工作站 / GPU 服务器）**：Python 3、需要使用的 CLI（`agy` / `codex` / `claude`）

---

### 第 1 步：编译定制版 HAPI 单文件二进制

```bash
git clone https://github.com/trimonster233/CloudWork.git
cd CloudWork
bun install

# 下载 tunwg（若已有现成二进制可放至 shared/tools/tunwg/tunwg-x64-linux）
bun run download:tunwg

# 构建前端、生成内嵌资源并编译 Linux x64 单文件可执行程序
bun run build:single-exe

# 产物位于：cli/dist-exe/bun-linux-x64-baseline/hapi
./cli/dist-exe/bun-linux-x64-baseline/hapi --version
```

> 可选：运行核心改动验证测试：
> ```bash
> bun run typecheck:cli && bun run typecheck:hub && bun run typecheck:web
> (cd hub && bun test src/feishu/channel.test.ts src/sync/agyFork.test.ts src/sync/branchConversation.test.ts)
> (cd cli && bun x vitest run src/agy/conversationHistory.test.ts src/modules/common/pathSecurity.test.ts)
> (cd web && bun x vitest run src/lib/remark-file-path-links.test.ts src/lib/markdown-href-policy.test.ts src/lib/file-markdown-preview.test.ts)
> ```

---

### 第 2 步：部署自托管服务端（Hub + Viewer + Caddy）

1. **安装二进制与服务文件**
   ```bash
   sudo install -m 755 hapi /usr/local/bin/hapi
   sudo mkdir -p /opt/cloudwork/{hapi/data,viewer/data} /var/www/cloudwork-portal

   # 拷贝实验结果中心与可选入口页
   sudo cp cloudwork/viewer/server.mjs /opt/cloudwork/viewer/server.mjs
   sudo cp cloudwork/portal/index.html /var/www/cloudwork-portal/index.html
   ```

2. **配置环境变量（权限务必 `600`）**
   ```bash
   cp cloudwork/deploy/hub.env.example /opt/cloudwork/hapi/hub.env
   cp cloudwork/deploy/viewer.env.example /opt/cloudwork/viewer/viewer.env
   chmod 600 /opt/cloudwork/hapi/hub.env /opt/cloudwork/viewer/viewer.env
   ```
   将文件中的 `https://cloudwork.example.com` 替换为你的域名或局域网访问地址，并用 `openssl rand -hex 24` 生成强随机 Token。

3. **配置 `Caddy`**
   ```bash
   sudo cp cloudwork/deploy/Caddyfile.example /etc/caddy/Caddyfile
   # 编辑 /etc/caddy/Caddyfile，将 cloudwork.example.com 替换为你的域名（或局域网监听端口）
   sudo caddy validate --config /etc/caddy/Caddyfile
   ```

4. **注册并启动 systemd 服务**
   ```bash
   sudo cp cloudwork/deploy/systemd/hapi-hub.service /etc/systemd/system/
   sudo cp cloudwork/deploy/systemd/hapi-viewer.service /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl enable --now hapi-hub hapi-viewer caddy
   ```

---

### 第 3 步：接入工作站 / GPU 计算节点

在每台需要纳管的机器上执行：

1. **安装定制版 `hapi` 与 `hapi-publish`**
   ```bash
   mkdir -p ~/.local/bin ~/.hapi
   install -m 755 hapi ~/.local/bin/hapi
   install -m 755 cloudwork/bin/hapi-publish ~/.local/bin/hapi-publish

   # 可选：若该机器同时使用 VS Code Antigravity 插件与 CLI，安装透明路由 shim
   mkdir -p ~/.hapi/shims
   install -m 755 cloudwork/shims/agy ~/.hapi/shims/agy
   ```

2. **配置连接信息并启动 HAPI Runner**
   ```bash
   cp cloudwork/deploy/work-hub.env.example ~/.hapi/work-hub.env
   chmod 600 ~/.hapi/work-hub.env
   # 编辑 ~/.hapi/work-hub.env，填入你的服务端地址与 CLI_API_TOKEN

   set -a && source ~/.hapi/work-hub.env && set +a
   hapi runner start --workspace-root /path/to/your/workspace
   ```

3. **可选：安装实验报告发布 Skill**
   ```bash
   mkdir -p ~/.gemini/config/skills/exp-report-publish
   cp cloudwork/skills/exp-report-publish/SKILL.md ~/.gemini/config/skills/exp-report-publish/SKILL.md
   ```

4. **验证实验报告发布**
   ```bash
   hapi-publish ./path/to/report.md --title "消融实验汇总" --project demo
   ```

---

### 第 4 步：配置飞书单机器人统一提醒

在服务端 `/opt/cloudwork/hapi/hub.env` 中任选以下一种模式配置后重启 `sudo systemctl restart hapi-hub`：

- **方式 A：飞书自建应用（推荐，与 `cc-connect` 一致，支持私聊机器人直接收卡片）**
  1. 在飞书开放平台创建企业自建应用，开启「机器人」能力，开通 `im:message:send_as_bot` 权限并发布版本；
  2. 在 `hub.env` 中填写：
     ```env
     FEISHU_APP_ID=cli_xxxxxxxxxxxxxxxx
     FEISHU_APP_SECRET=xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
     FEISHU_RECEIVE_ID=ou_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
     FEISHU_NOTIFICATION=true
     FEISHU_BACKGROUND_ONLY=false
     FEISHU_HOST_ALIASES=raw-hostname-1=workstation,raw-hostname-2=gpu-node-1
     ```
- **方式 B：飞书群自定义机器人 Webhook（快速接入）**
  1. 在飞书群设置 → 群机器人 → 添加「自定义机器人」，复制 Webhook URL（建议开启签名校验）；
  2. 在 `hub.env` 中填写：
     ```env
     FEISHU_WEBHOOK_URL=https://open.feishu.cn/open-apis/bot/v2/hook/xxxxxxxx
     FEISHU_WEBHOOK_SECRET=your_optional_signing_secret
     FEISHU_NOTIFICATION=true
     FEISHU_HOST_ALIASES=raw-hostname-1=workstation,raw-hostname-2=gpu-node-1
     ```

启动后在日志中看到 `[Hub] Feishu: enabled (app)` 或 `(webhook)` 即生效。

---

### 第 5 步：移动端使用

- **PWA 添加到主屏幕**：
  - **iOS**：使用自带 Safari 打开你的 CloudWork 地址，输入 Token 登录后点底部分享 →「添加到主屏幕」。
  - **Android**：使用 Chrome / Edge 打开同一地址，点右上角菜单 `⋮` →「添加到主屏幕」。
- 启用标准 HTTPS 域名后，还可配合浏览器的 Web Push / Passkey 以及上游 HAPI 移动端客户端使用。

---

## 安全与合规说明

1. **强随机密钥与文件权限**：`CLI_API_TOKEN` 与 `VIEWER_TOKEN` 请使用至少 24 位随机字符串（如 `openssl rand -hex 24`）；所有 `.env` 文件设为 `chmod 600`，切勿提交至版本库。
2. **优先启用 HTTPS 或仅在受信任局域网内运行**：公网部署时请绑定自有域名并通过 Caddy 启用自动 TLS，避免 Token 与代码内容明文传输。
3. **最小暴露面**：内部服务端口（`13006`、`18085`）仅绑定 `127.0.0.1`，统一经反向代理对外提供服务。
4. **合规使用**：请在自有或获授权的服务器与网络环境中部署使用，遵守所在机构的网络安全与数据管理规范。
