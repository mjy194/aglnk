# Aglnk · Agent Link

在 Gemini 网页端提问，在 Dot 端接手，再把进度、答案或产物带回 Gemini。不做另一个聊天界面，不使用浏览器自动化，也不代替任一模型执行任务。

```
Gemini ── OAuth + MCP ──┐                      ┌── D1：请求、权限和投递
                        ├── Aglnk Worker ──────┼── R2：私有产物
Dot    ── OAuth + MCP ──┘                      └── GitHub App：可选、逐仓库授权
                ▲               │
                └─ OpenAI Events┘
```

- **讨论**：`ask_dot(kind=discussion)` 通知 Dot。Gemini 可按预计耗时传 `wait_seconds`，每次最多 20 秒。超时后，用同一个请求 ID 调 `get_result` 可再等。追问带 `parent`，沿用同一条讨论线。
- **执行任务**：`ask_dot(kind=task)` 直接排队并通知已订阅的 Dot。Dot 按所有者已有的权限执行，并遵循执行端的确认规则。
- **GitHub**：Dot 沿用自己的 GitHub 权限；Gemini 默认无仓库访问权。管理台可以按 OAuth 客户端和仓库授权只读或读写。读写包括源文件、分支、提交、diff、草稿 PR、Issues；Gemini 不能通过本服务直接合并 PR、强推或改 GitHub 工作流。
- **产物**：R2 默认私有，按请求关联，并可附精确 commit SHA；小文件用 MCP，文件传输用五分钟链接（上传最高 8 MiB）。管理台可下载和删除。
- **目前的验证**：Cloudflare 本地运行时里的 HTTP MCP、两路 OAuth、签名 webhook、D1、R2 和模拟 GitHub。尚未在真实 Gemini、Dot 或 GitHub App 上完成联调。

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

`src/mcp.ts` 定义工具；`src/bridge.ts` 管任务；`src/events.ts` 管订阅、签名和重试；`src/github.ts` 检查仓库授权；`src/artifacts.ts` 管私有对象；`src/index.ts` 装配 OAuth 和管理 API；`web/` 是 React 管理台。
