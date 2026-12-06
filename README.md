# Aglnk · Agent Link

在 Gemini 网页端提问，在 Dot 端接手，再把进度、答案或产物带回 Gemini。不做另一个聊天界面，不使用浏览器自动化，也不代替任一模型执行任务。

```
Gemini ── OAuth + MCP ──┐                      ┌── D1：请求、会话、仓库、权限和投递
                        ├── Aglnk Worker ──────┼── R2：私有产物
Dot    ── OAuth + MCP ──┘                      └── GitHub App：可选、一键创建与逐仓库授权
                ▲               │
                └─ OpenAI Events┘
```

- **讨论与任务**：`ask_dot(kind=discussion|task)` 支持可选单行 `title`，可按预计耗时传 `wait_seconds`（最多 20 秒），超时后用同一请求 ID 调 `get_result` 继续等待；追问带 `parent` 沿用同一讨论线。
- **Agent 管理与身份感知**：管理台「Agent 管理」页支持签发私有 Gemini OAuth 客户端、查看 Dot 接入指引、为每个已接入的 Gemini/Dot 设置易记别名，MCP 客户端可通过只读工具 `whoami` 及 `get_request`/`get_result` 的 `client_alias` 感知别名。
- **GitHub App 与仓库管理**：管理台「仓库管理」页支持**一键创建 GitHub App（Manifest）**（服务端自动兼容 PKCS#1/PKCS#8 并用 AES-256-GCM 加密存 D1，也兼容环境变量静态配置）、绑定安装、一键批量导入授权仓库，以及按仓库为 Gemini/Dot 分别授予只读或读写权限（默认拒绝，写操作限定在 `aglnk/*` 分支且禁止修改 `.github/*`）。
- **私有产物与完整性校验**：R2 默认私有，按请求关联，支持附精确 commit SHA；`artifact_put` 支持可选 `sha256` 校验并回传摘要，大文件支持 5 分钟有效的直链（上传链接为一次性，最高 8 MiB；下载链接在有效期内可重复使用）。管理台可下载和删除。
- **管理控制台**：深色开发者控制台，支持 `ADMIN_KEY` 登录与 30 天滑动过期（90 天绝对上限）HttpOnly D1 Session Cookie，含「协作工作台 / 仓库管理 / Agent 管理 / 产物与事件」四个视图。

## 本地运行

使用 Node 22.12+（开发验证用 Node 24）：

```sh
npm ci
npm run check
cp .dev.vars.example .dev.vars
# 编辑 .dev.vars：替换三把密钥，互不相同。PUBLIC_ORIGIN 与浏览器访问地址保持一致。
npx wrangler d1 migrations apply aglnk --local
npm run dev
```

管理台：`http://localhost:8787/admin`；MCP：`http://localhost:8787/mcp`。本地地址用于开发，不是给 Gemini／Dot 配置的公网连接地址。详细上线步骤见 [部署手册](docs/deploy.md)，边界和测试矩阵见 [设计记录](docs/design.md)。

## 主要路径

`src/mcp.ts` 定义工具；`src/bridge.ts` 管任务；`src/events.ts` 管订阅、签名和重试；`src/github.ts` 管 GitHub App 连接与仓库授权；`src/artifacts.ts` 管私有对象；`src/index.ts` 装配 OAuth、管理台会话与 API；`web/` 是 React 管理台。
