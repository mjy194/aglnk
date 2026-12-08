import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createAdminSessionController, initialSessionSnapshot, type MutationOutcome, type SessionSnapshot } from "./session";
import { createRoot } from "react-dom/client";
import { appName, automaticWakeLimit } from "../src/model";
import {
  type AdminState,
  type ArtifactRow,
  type ClientRow,
  type GeminiCredentials,
  type GitHubInstallationsPayload,
  type GitHubRemoteRepo,
  type PolicyMode,
  type PolicyRow,
  type RepoRow,
  type ReportRow,
  type RequestStatus,
  type ThreadGroup,
  copyText,
  firstLine,
  formatBytes,
  formatRelative,
  formatRemaining,
  formatTime,
  shortId
} from "./types";
import "./style.css";

type ViewId = "workbench" | "repos" | "access" | "diagnostics";

const STATUS_META: Record<RequestStatus, { label: string; cls: string; pulse?: boolean }> = {
  queued: { label: "排队中", cls: "badge-warn", pulse: true },
  running: { label: "执行中", cls: "badge-info", pulse: true },
  done: { label: "已完成", cls: "badge-ok" },
  failed: { label: "已失败", cls: "badge-danger" },
  timed_out: { label: "已超时", cls: "badge-warn" },
  review: { label: "待审核", cls: "badge-muted" },
  rejected: { label: "已拒绝", cls: "badge-muted" }
};
const QUEUE_DELIVERY_LABEL = {
  pending: "通知待投递 / 重试中",
  sent: "通知已送达，等待 Dot 领取",
  dead: "通知投递失败",
  unavailable: "无可用的 Dot 订阅"
};

function CopyChip({ value, label, onCopied }: { value: string; label?: string; onCopied: (msg: string) => void }) {
  return (
    <button
      type="button"
      className="copy-chip"
      title={`点击复制：${value}`}
      onClick={async () => {
        if (await copyText(value)) onCopied(`已复制 ${label ?? shortId(value)}`);
      }}
    >
      {label ?? shortId(value)}
    </button>
  );
}

function UnlockView({
  keyValue,
  setKeyValue,
  working,
  error,
  onUnlock
}: {
  keyValue: string;
  setKeyValue: (v: string) => void;
  working: boolean;
  error: string;
  onUnlock: () => void;
}) {
  const [showKey, setShowKey] = useState(false);

  return (
    <div className="unlock-wrap">
      <div className="unlock-card">
        <div className="brand-mark">
          <span className="brand-dot" />
          <span>{appName}</span>
        </div>
        <h1>管理台登录</h1>
        <p>输入管理员密钥解锁。登录态通过 HttpOnly Cookie 保持 30 天并自动滑动续期，支持浏览器密码管理器自动填充。</p>
        {error && (
          <div className="alert alert-danger" role="alert">
            <span>{error}</span>
          </div>
        )}
        <form
          method="post"
          action="/admin/api/login"
          onSubmit={e => {
            e.preventDefault();
            onUnlock();
          }}
        >
          <input
            className="sr-only"
            type="text"
            name="username"
            value="admin"
            autoComplete="username"
            readOnly
            tabIndex={-1}
          />
          <div className="field">
            <label htmlFor="admin-password">管理员密钥（ADMIN_KEY）</label>
            <div className="input-group">
              <input
                id="admin-password"
                name="password"
                className="input mono"
                type={showKey ? "text" : "password"}
                required
                autoFocus
                autoComplete="current-password"
                spellCheck={false}
                placeholder="粘贴 ADMIN_KEY"
                value={keyValue}
                onChange={e => setKeyValue(e.target.value)}
              />
              <button type="button" className="btn" onClick={() => setShowKey(v => !v)}>
                {showKey ? "隐藏" : "显示"}
              </button>
            </div>
          </div>
          <button className="btn btn-primary" style={{ width: "100%" }} disabled={working || !keyValue.trim()}>
            {working ? "验证中..." : "登录管理台"}
          </button>
        </form>
      </div>
    </div>
  );
}

export function WorkbenchView({
  threads,
  clientById,
  reportsByReq,
  artifactsByReq,
  selectedThread,
  setSelectedThread,
  working,
  onFail,
  onWake,
  onDownloadArtifact,
  onDeleteArtifact,
  onCopied
}: {
  threads: ThreadGroup[];
  clientById: Map<string, ClientRow>;
  reportsByReq: Map<string, ReportRow[]>;
  artifactsByReq: Map<string, ArtifactRow[]>;
  selectedThread: string | null;
  setSelectedThread: (thread: string) => void;
  working: boolean;
  onFail: (id: string, reason: string) => Promise<MutationOutcome>;
  onWake: (id: string) => Promise<MutationOutcome>;
  onDownloadArtifact: (row: ArtifactRow) => Promise<void>;
  onDeleteArtifact: (id: string) => Promise<MutationOutcome>;
  onCopied: (msg: string) => void;
}) {
  const [filter, setFilter] = useState<"all" | "active" | "failed">("all");
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [failingId, setFailingId] = useState<string | null>(null);
  const [failReason, setFailReason] = useState("管理员标记失败");
  const [deletingArtId, setDeletingArtId] = useState<string | null>(null);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return threads.filter(t => {
      if (filter === "active" && !t.hasActive) return false;
      if (filter === "failed" && !t.hasFailed) return false;
      if (!q) return true;
      return (
        t.title.toLowerCase().includes(q) ||
        t.thread.toLowerCase().includes(q) ||
        t.items.some(
          r =>
            r.id.toLowerCase().includes(q) ||
            (r.title ?? "").toLowerCase().includes(q) ||
            r.body.toLowerCase().includes(q) ||
            (r.result ?? "").toLowerCase().includes(q)
        )
      );
    });
  }, [threads, filter, query]);

  const activeGroup = useMemo(
    () => filtered.find(t => t.thread === selectedThread) ?? filtered[0] ?? null,
    [filtered, selectedThread]
  );

  return (
    <div className="workbench">
      <aside className="sidebar">
        <div className="sidebar-head">
          <div className="filter-pills">
            {(
              [
                ["all", `全部会话 (${threads.length})`],
                ["active", `进行中 (${threads.filter(t => t.hasActive).length})`],
                ["failed", `失败 / 超时 (${threads.filter(t => t.hasFailed).length})`]
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                className={`pill ${filter === id ? "active" : ""}`}
                onClick={() => setFilter(id)}
              >
                {label}
              </button>
            ))}
          </div>
          <input
            className="input"
            type="search"
            placeholder="搜索会话内容、结果或 ID..."
            value={query}
            onChange={e => setQuery(e.target.value)}
          />
        </div>

        <div className="thread-list">
          {filtered.length === 0 ? (
            <div className="empty">暂无匹配的协作会话。</div>
          ) : (
            filtered.map(group => {
              const meta = STATUS_META[group.latest.status] ?? { label: group.latest.status, cls: "badge-muted" };
              const isSelected = activeGroup?.thread === group.thread;
              return (
                <button
                  key={group.thread}
                  type="button"
                  className={`thread-item ${isSelected ? "selected" : ""}`}
                  onClick={() => setSelectedThread(group.thread)}
                >
                  <div className="thread-top">
                    <span className={`badge ${meta.cls}`}>
                      {meta.pulse && <span className="pulse-dot" />}
                      {meta.label}
                    </span>
                    <span className="meta-time">{formatRelative(group.updatedAt)}</span>
                  </div>
                  <div className="thread-title">{group.title}</div>
                  <div className="thread-foot">
                    <span>{group.items.length} 轮</span>
                    {group.artifactCount > 0 && <span>· {group.artifactCount} 个产物</span>}
                    <span className="mono">· #{shortId(group.thread)}</span>
                  </div>
                </button>
              );
            })
          )}
        </div>
      </aside>

      <section className="detail-panel">
        {!activeGroup ? (
          <div className="empty">从左侧选择一条协作会话，查看完整多轮时间线与产物。</div>
        ) : (
          <>
            <div className="detail-head">
              <div>
                <h2>{activeGroup.title}</h2>
                <div className="meta-left" style={{ marginTop: 6 }}>
                  <span className="badge badge-muted">共 {activeGroup.items.length} 轮</span>
                  <CopyChip value={activeGroup.thread} label={`thread:${shortId(activeGroup.thread)}`} onCopied={onCopied} />
                  <CopyChip
                    value={activeGroup.first.client}
                    label={
                      clientById.get(activeGroup.first.client)?.alias?.trim()
                        ? `${clientById.get(activeGroup.first.client)!.alias!.trim()} · ${shortId(activeGroup.first.client)}`
                        : `gemini:${shortId(activeGroup.first.client)}`
                    }
                    onCopied={onCopied}
                  />
                  <span className="meta-time">最近更新：{formatTime(activeGroup.updatedAt)}</span>
                </div>
              </div>
            </div>

            <div className="timeline">
              {activeGroup.items.slice().reverse().map((r, idx) => {
                const meta = STATUS_META[r.status] ?? { label: r.status, cls: "badge-muted" };
                const isActive = r.status === "queued" || r.status === "running";
                const reports = reportsByReq.get(r.id)?.slice().sort((a, b) => b.created - a.created) ?? [];
                const arts = artifactsByReq.get(r.id) ?? [];
                const isLongBody = r.body.length > 260;
                const isLongRes = (r.result?.length ?? 0) > 260;
                const bodyOpen = Boolean(expanded[`b:${r.id}`]);
                const resOpen = Boolean(expanded[`r:${r.id}`]);

                return (
                  <article key={r.id} className="turn-card">
                    <div className="turn-head">
                      <div className="meta-left">
                        <span className="badge badge-muted">第 {activeGroup.items.length - idx} 轮</span>
                        <span className={`badge ${meta.cls}`}>
                          {meta.pulse && <span className="pulse-dot" />}
                          {meta.label}
                        </span>
                        {r.status === "queued" && r.delivery_state && (
                          <span className="badge badge-muted">{QUEUE_DELIVERY_LABEL[r.delivery_state]}</span>
                        )}
                        {r.status === "queued" && r.automatic_wakes === automaticWakeLimit && (
                          <span className="badge badge-warn">自动补发次数已用完</span>
                        )}
                        <span className="badge badge-muted">{r.kind === "task" ? "任务" : "讨论"}</span>
                        {r.title?.trim() && r.title.trim() !== activeGroup.title && <span className="badge badge-muted">{r.title.trim()}</span>}
                        <CopyChip value={r.id} label={`#${shortId(r.id)}`} onCopied={onCopied} />
                        <span className="meta-time">{formatTime(r.created)}</span>
                      </div>
                      <div className="row-actions">
                        {(r.status === "queued" || r.status === "timed_out") && (
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={working || r.wake_available === 0 || r.delivery_state === "unavailable"}
                            title={r.wake_available === 0 ? "当前无可用的 Dot 订阅" : undefined}
                            onClick={() => void onWake(r.id)}
                          >
                            重新唤醒
                          </button>
                        )}
                        {isActive && failingId !== r.id && (
                          <button
                            type="button"
                            className="btn btn-sm btn-danger"
                            disabled={working}
                            onClick={() => {
                              setFailingId(r.id);
                              setFailReason("管理员标记失败");
                            }}
                          >
                            标记失败
                          </button>
                        )}
                      </div>
                    </div>

                    {r.result && (
                      <div>
                        <div className="block-bar">
                          <span className="block-label">最终结果</span>
                          <div className="row-actions">
                            {isLongRes && (
                              <button
                                type="button"
                                className="btn btn-sm btn-ghost"
                                onClick={() => setExpanded(p => ({ ...p, [`r:${r.id}`]: !p[`r:${r.id}`] }))}
                              >
                                {resOpen ? "收起" : "展开全文"}
                              </button>
                            )}
                            <button
                              type="button"
                              className="btn btn-sm btn-ghost"
                              onClick={async () => {
                                if (await copyText(r.result!)) onCopied("已复制结果");
                              }}
                            >
                              复制
                            </button>
                          </div>
                        </div>
                        <div
                          className={`text-block result-block ${r.status === "failed" || r.status === "timed_out" ? "failed" : ""} ${
                            isLongRes && !resOpen ? "clamped" : ""
                          }`}
                        >
                          {r.result}
                        </div>
                      </div>
                    )}

                    {reports.length > 0 && (
                      <div>
                        <div className="block-bar">
                          <span className="block-label">Dot 进度汇报（{reports.length}）</span>
                        </div>
                        <div className="progress-list">
                          {reports.map(rep => (
                            <div key={rep.id} className="progress-row">
                              <span>{rep.body}</span>
                              <span className="meta-time" style={{ whiteSpace: "nowrap" }}>
                                {formatTime(rep.created)}
                              </span>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    <div>
                      <div className="block-bar">
                        <span className="block-label">Gemini 发起</span>
                        <div className="row-actions">
                          {isLongBody && (
                            <button
                              type="button"
                              className="btn btn-sm btn-ghost"
                              onClick={() => setExpanded(p => ({ ...p, [`b:${r.id}`]: !p[`b:${r.id}`] }))}
                            >
                              {bodyOpen ? "收起" : "展开全文"}
                            </button>
                          )}
                          <button
                            type="button"
                            className="btn btn-sm btn-ghost"
                            onClick={async () => {
                              if (await copyText(r.body)) onCopied("已复制请求正文");
                            }}
                          >
                            复制
                          </button>
                        </div>
                      </div>
                      <div className={`text-block ${isLongBody && !bodyOpen ? "clamped" : ""}`}>{r.body}</div>
                    </div>

                    {arts.length > 0 && (
                      <div>
                        <div className="block-bar">
                          <span className="block-label">本轮挂载产物（{arts.length}）</span>
                        </div>
                        <div className="artifact-strip">
                          {arts.map(a => (
                            <div key={a.id} className="artifact-pill">
                              <div className="meta-left">
                                <span className="mono">{a.name}</span>
                                <span className="meta-time">{formatBytes(a.bytes)}</span>
                                {a.git_sha && (
                                  <CopyChip value={a.git_sha} label={shortId(a.git_sha, 8)} onCopied={onCopied} />
                                )}
                              </div>
                              <div className="row-actions">
                                <button
                                  type="button"
                                  className="btn btn-sm"
                                  disabled={working}
                                  onClick={() => void onDownloadArtifact(a)}
                                >
                                  下载
                                </button>
                                {deletingArtId === a.id ? (
                                  <>
                                    <button
                                      type="button"
                                      className="btn btn-sm btn-danger-solid"
                                      disabled={working}
                                      onClick={async () => {
                                        const outcome = await onDeleteArtifact(a.id);
                                        if (outcome !== "failed") setDeletingArtId(null);
                                      }}
                                    >
                                      确认删除
                                    </button>
                                    <button
                                      type="button"
                                      className="btn btn-sm"
                                      onClick={() => setDeletingArtId(null)}
                                    >
                                      取消
                                    </button>
                                  </>
                                ) : (
                                  <button
                                    type="button"
                                    className="btn btn-sm btn-danger"
                                    disabled={working}
                                    onClick={() => setDeletingArtId(a.id)}
                                  >
                                    删除
                                  </button>
                                )}
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {failingId === r.id && (
                      <div className="inline-confirm">
                        <p>注意：此操作仅在网关内将该请求标记为失败，已领取的执行端任务不会自动停止。</p>
                        <div className="input-group">
                          <input
                            className="input"
                            maxLength={500}
                            placeholder="失败原因（可选）"
                            value={failReason}
                            onChange={e => setFailReason(e.target.value)}
                          />
                          <button
                            type="button"
                            className="btn btn-sm btn-danger-solid"
                            disabled={working}
                            onClick={async () => {
                              const outcome = await onFail(r.id, failReason.trim() || "管理员标记失败");
                              if (outcome !== "failed") setFailingId(null);
                            }}
                          >
                            确认标记失败
                          </button>
                          <button type="button" className="btn btn-sm" onClick={() => setFailingId(null)}>
                            取消
                          </button>
                        </div>
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          </>
        )}
      </section>
    </div>
  );
}


function ClientCard({
  client,
  policies,
  lastSeenMs,
  isMostRecent,
  working,
  onSaveAlias,
  onRevoke,
  onCopied
}: {
  client: ClientRow;
  policies: PolicyRow[];
  lastSeenMs: number | null;
  isMostRecent: boolean;
  working: boolean;
  onSaveAlias: (client: string, alias: string) => Promise<MutationOutcome>;
  onRevoke: (client: string) => Promise<MutationOutcome>;
  onCopied: (msg: string) => void;
}) {
  const [editingAlias, setEditingAlias] = useState(false);
  const [aliasDraft, setAliasDraft] = useState(client.alias ?? "");
  const [confirmRevoke, setConfirmRevoke] = useState(false);

  return (
    <article className={`client-card ${isMostRecent ? "active-recent" : ""}`}>
      <div className="turn-head">
        <div className="meta-left">
          <span className={`badge ${client.role === "gemini" ? "badge-info" : "badge-ok"}`}>
            {client.role === "gemini" ? "Gemini" : "Dot"}
          </span>
          <strong style={{ fontSize: 14, color: "var(--text)" }}>
            {client.alias?.trim() || "未设置别名"}
          </strong>
          {isMostRecent && <span className="badge badge-ok">最近活跃</span>}
        </div>
        <div className="row-actions">
          {!editingAlias && (
            <button
              type="button"
              className="btn btn-sm"
              disabled={working}
              onClick={() => {
                setAliasDraft(client.alias ?? "");
                setEditingAlias(true);
              }}
            >
              {client.alias?.trim() ? "改别名" : "设别名"}
            </button>
          )}
          {confirmRevoke ? (
            <>
              <button
                type="button"
                className="btn btn-sm btn-danger-solid"
                disabled={working}
                onClick={async () => {
                  const outcome = await onRevoke(client.id);
                  if (outcome !== "failed") setConfirmRevoke(false);
                }}
              >
                确认撤销
              </button>
              <button type="button" className="btn btn-sm" onClick={() => setConfirmRevoke(false)}>
                取消
              </button>
            </>
          ) : (
            <button type="button" className="btn btn-sm btn-danger" disabled={working} onClick={() => setConfirmRevoke(true)}>
              撤销
            </button>
          )}
        </div>
      </div>

      {editingAlias && (
        <form
          className="inline-form"
          style={{ marginTop: 4 }}
          onSubmit={async e => {
            e.preventDefault();
            const outcome = await onSaveAlias(client.id, aliasDraft.trim());
            if (outcome !== "failed") setEditingAlias(false);
          }}
        >
          <input
            className="input"
            maxLength={60}
            placeholder="输入易记别名（留空则清除），MCP 可通过 whoami 感知"
            value={aliasDraft}
            onChange={e => setAliasDraft(e.target.value)}
            autoFocus
          />
          <button type="submit" className="btn btn-primary btn-sm" disabled={working}>
            保存
          </button>
          <button type="button" className="btn btn-sm" onClick={() => setEditingAlias(false)}>
            取消
          </button>
        </form>
      )}

      <div className="meta-left" style={{ marginTop: 4 }}>
        <CopyChip value={client.id} label={client.id} onCopied={onCopied} />
        <span className="meta-time">仓库授权：{policies.length} 个</span>
        {lastSeenMs && <span className="meta-time">· 上次请求：{formatRelative(lastSeenMs)}</span>}
      </div>
      {policies.length > 0 && (
        <div className="meta-left" style={{ marginTop: 6, flexWrap: "wrap", gap: 6 }}>
          {policies.map(p => (
            <span key={p.repo} className={`badge ${p.mode === "write" ? "badge-info" : "badge-muted"}`}>
              <span className="mono">{p.repo}</span> · {p.mode === "write" ? "读写" : "只读"}
            </span>
          ))}
        </div>
      )}
    </article>
  );
}

export function ReposView({
  state,
  working,
  pendingGithubInstallId,
  onClearPendingGithubInstall,
  pendingGithubManifest,
  onClearPendingGithubManifest,
  onCreateGitHubManifest,
  onCompleteGitHubManifest,
  onSaveManualGitHubApp,
  onDeleteGitHubApp,
  onFetchGitHubInstallations,
  onConnectGitHub,
  onDisconnectGitHub,
  onFetchGitHubRepos,
  onImportGitHubRepos,
  onCreateRepo,
  onUpdateRepo,
  onDeleteRepo,
  onSavePolicy,
  onCopied
}: {
  state: AdminState;
  working: boolean;
  pendingGithubInstallId: string | null;
  onClearPendingGithubInstall: () => void;
  pendingGithubManifest: { code: string; state: string } | null;
  onClearPendingGithubManifest: () => void;
  onCreateGitHubManifest: (name: string, org: string) => Promise<{ action_url: string; manifest: string }>;
  onCompleteGitHubManifest: (code: string, state: string) => Promise<MutationOutcome>;
  onSaveManualGitHubApp: (appId: string, privateKey: string) => Promise<MutationOutcome>;
  onDeleteGitHubApp: () => Promise<MutationOutcome>;
  onFetchGitHubInstallations: () => Promise<GitHubInstallationsPayload>;
  onConnectGitHub: (installationId: string) => Promise<MutationOutcome>;
  onDisconnectGitHub: () => Promise<MutationOutcome>;
  onFetchGitHubRepos: () => Promise<{ installation_id: string; total_count: number; repositories: GitHubRemoteRepo[] }>;
  onImportGitHubRepos: (repos: { repo: string; description?: string }[]) => Promise<MutationOutcome>;
  onCreateRepo: (repo: string, description: string) => Promise<MutationOutcome>;
  onUpdateRepo: (repo: string, description: string) => Promise<MutationOutcome>;
  onDeleteRepo: (repo: string) => Promise<MutationOutcome>;
  onSavePolicy: (client: string, repo: string, mode: "none" | PolicyMode) => Promise<MutationOutcome>;
  onCopied: (msg: string) => void;
}) {
  const [query, setQuery] = useState("");
  const [showCreate, setShowCreate] = useState(false);
  const [newRepo, setNewRepo] = useState("");
  const [newDesc, setNewDesc] = useState("");
  const [selectedRepo, setSelectedRepo] = useState<string | null>(null);
  const [descDraft, setDescDraft] = useState("");
  const [confirmDeleteRepo, setConfirmDeleteRepo] = useState<string | null>(null);
  const [showGhPanel, setShowGhPanel] = useState(false);
  const [ghLoading, setGhLoading] = useState(false);
  const [ghError, setGhError] = useState("");
  const [ghInstalls, setGhInstalls] = useState<GitHubInstallationsPayload | null>(null);
  const [manualInstId, setManualInstId] = useState("");
  const [showAppSetup, setShowAppSetup] = useState(false);
  const [manifestName, setManifestName] = useState("");
  const [manifestOrg, setManifestOrg] = useState("");
  const [manifestBusy, setManifestBusy] = useState(false);
  const [manifestError, setManifestError] = useState("");
  const [showManualApp, setShowManualApp] = useState(false);
  const [manualAppId, setManualAppId] = useState("");
  const [manualPem, setManualPem] = useState("");
  const [showGhImport, setShowGhImport] = useState(false);
  const [ghReposLoading, setGhReposLoading] = useState(false);
  const [ghReposError, setGhReposError] = useState("");
  const [ghRemoteRepos, setGhRemoteRepos] = useState<GitHubRemoteRepo[] | null>(null);
  const [ghTotalCount, setGhTotalCount] = useState(0);
  const [ghImportQuery, setGhImportQuery] = useState("");
  const [selectedImports, setSelectedImports] = useState<Record<string, boolean>>({});

  const clientById = useMemo(() => {
    const map = new Map<string, ClientRow>();
    for (const c of state.clients) map.set(c.id, c);
    return map;
  }, [state.clients]);

  const activeClients = useMemo(
    () => state.clients.filter(c => !c.revoked),
    [state.clients]
  );

  const policiesByRepo = useMemo(() => {
    const map = new Map<string, PolicyRow[]>();
    for (const p of state.policy) {
      const key = p.repo.toLowerCase();
      const list = map.get(key) ?? [];
      list.push(p);
      map.set(key, list);
    }
    return map;
  }, [state.policy]);

  const repoList = useMemo<RepoRow[]>(() => {
    const map = new Map<string, RepoRow>();
    for (const r of state.repos ?? []) {
      map.set(r.repo.toLowerCase(), { ...r, repo: r.repo.toLowerCase() });
    }
    for (const p of state.policy) {
      const key = p.repo.toLowerCase();
      if (!map.has(key)) map.set(key, { repo: key, description: null, created: 0 });
    }
    return [...map.values()].sort((a, b) => a.repo.localeCompare(b.repo));
  }, [state.repos, state.policy]);

  const filteredRepos = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return repoList;
    return repoList.filter(r => {
      if (r.repo.toLowerCase().includes(q)) return true;
      if ((r.description ?? "").toLowerCase().includes(q)) return true;
      const grants = policiesByRepo.get(r.repo) ?? [];
      return grants.some(g => {
        const c = clientById.get(g.client);
        return (
          g.client.toLowerCase().includes(q) ||
          (c?.alias ?? "").toLowerCase().includes(q)
        );
      });
    });
  }, [repoList, query, policiesByRepo, clientById]);

  const activeRepo = useMemo(
    () => filteredRepos.find(r => r.repo === selectedRepo) ?? filteredRepos[0] ?? null,
    [filteredRepos, selectedRepo]
  );

  useEffect(() => {
    setDescDraft(activeRepo?.description ?? "");
    setConfirmDeleteRepo(null);
  }, [activeRepo?.repo, activeRepo?.description]);

  const activeGrants = useMemo(
    () => (activeRepo ? policiesByRepo.get(activeRepo.repo) ?? [] : []),
    [activeRepo, policiesByRepo]
  );

  const sortedActiveClients = useMemo(
    () =>
      [...activeClients].sort((a, b) => {
        if (a.role !== b.role) return a.role.localeCompare(b.role);
        const la = (a.alias?.trim() || a.id).toLowerCase();
        const lb = (b.alias?.trim() || b.id).toLowerCase();
        return la.localeCompare(lb);
      }),
    [activeClients]
  );

  const grantByClient = useMemo(() => {
    const map = new Map<string, PolicyMode>();
    for (const g of activeGrants) map.set(g.client, g.mode);
    return map;
  }, [activeGrants]);

  const orphanedGrants = useMemo(() => {
    const activeIds = new Set(activeClients.map(c => c.id));
    return activeGrants.filter(g => !activeIds.has(g.client));
  }, [activeGrants, activeClients]);

  const activeAgentGrantCount = useMemo(
    () => sortedActiveClients.filter(c => grantByClient.has(c.id)).length,
    [sortedActiveClients, grantByClient]
  );

  const github = state.github;
  const setupCallbackUrl = typeof window !== "undefined" ? `${window.location.origin}/admin/github/callback` : "/admin/github/callback";

  async function handleLoadInstallations() {
    setShowGhPanel(true);
    setGhLoading(true);
    setGhError("");
    try {
      const payload = await onFetchGitHubInstallations();
      setGhInstalls(payload);
    } catch (err) {
      setGhError(err instanceof Error ? err.message : "无法读取 GitHub App 安装列表。");
    } finally {
      setGhLoading(false);
    }
  }

  async function handleLoadRemoteRepos() {
    setShowGhImport(true);
    setGhReposLoading(true);
    setGhReposError("");
    try {
      const payload = await onFetchGitHubRepos();
      setGhRemoteRepos(payload.repositories);
      setGhTotalCount(payload.total_count);
      const unadded = payload.repositories.filter(r => !r.already_added);
      const nextSelected: Record<string, boolean> = {};
      if (unadded.length <= 5) {
        for (const item of unadded) nextSelected[item.repo] = true;
      }
      setGhImportQuery("");
      setSelectedImports(nextSelected);
    } catch (err) {
      setGhReposError(err instanceof Error ? err.message : "无法拉取 GitHub 仓库列表。");
    } finally {
      setGhReposLoading(false);
    }
  }

  async function handleStartManifest(e: React.FormEvent) {
    e.preventDefault();
    setManifestBusy(true);
    setManifestError("");
    try {
      const { action_url, manifest } = await onCreateGitHubManifest(manifestName.trim(), manifestOrg.trim());
      const form = document.createElement("form");
      form.method = "POST";
      form.action = action_url;
      form.style.display = "none";
      const field = document.createElement("input");
      field.type = "hidden";
      field.name = "manifest";
      field.value = manifest;
      form.appendChild(field);
      document.body.appendChild(form);
      form.submit();
    } catch (err) {
      setManifestError(err instanceof Error ? err.message : "无法发起一键创建 GitHub App。");
      setManifestBusy(false);
    }
  }

  const filteredRemoteRepos = useMemo(() => {
    const q = ghImportQuery.trim().toLowerCase();
    const list = ghRemoteRepos ?? [];
    if (!q) return list;
    return list.filter(r => r.repo.toLowerCase().includes(q) || (r.description ?? "").toLowerCase().includes(q));
  }, [ghRemoteRepos, ghImportQuery]);
  const selectableFilteredRemote = filteredRemoteRepos.filter(r => !r.already_added);
  const pendingImportList = (ghRemoteRepos ?? []).filter(r => !r.already_added && selectedImports[r.repo]);
  const importBatch = pendingImportList.slice(0, 100);
  const activeClientIds = useMemo(() => new Set(activeClients.map(c => c.id)), [activeClients]);
  const registeredRepoSet = useMemo(
    () => new Set((state.repos ?? []).map(r => r.repo.toLowerCase())),
    [state.repos]
  );
  const step1Done = Boolean(github?.app_configured);
  const step2Done = Boolean(github?.connected);
  const step3Done = useMemo(
    () =>
      state.policy.some(
        p =>
          (p.mode === "read" || p.mode === "write") &&
          registeredRepoSet.has(p.repo.toLowerCase()) &&
          activeClientIds.has(p.client)
      ),
    [state.policy, registeredRepoSet, activeClientIds]
  );
  const showOnboardingBar = !(step1Done && step2Done && step3Done);

  return (
    <div>
      <div className="panel" style={{ marginBottom: 14 }}>
        <div className="panel-head">
          <div>
            <div className="meta-left" style={{ gap: 8 }}>
              <h2 style={{ margin: 0 }}>GitHub App 连接</h2>
              {github?.connected ? (
                <span className="badge badge-ok">
                  已连接{github.account_login ? ` · ${github.account_login}` : ""}
                  {github.installation_id ? ` (#${github.installation_id})` : ""}
                </span>
              ) : github?.app_configured ? (
                <span className="badge badge-warn">未绑定安装</span>
              ) : (
                <span className="badge badge-muted">未配置 App 凭据</span>
              )}
              {github?.source && (
                <span className="badge badge-muted">
                  {github.source === "db" ? "管理台绑定" : "环境变量"}
                </span>
              )}
            </div>
            <p style={{ marginTop: 4 }}>
              {github?.app_configured
                ? `当前 App：${github.app_name ?? github.app_slug ?? (github.app_id ? `#${github.app_id}` : "已配置")}（${github.app_source === "db" ? "管理台加密托管" : "环境变量"}）；可在 GitHub 调整仓库范围后一键同步导入。`
                : "点击右侧“一键创建 GitHub App”自动完成创建与私钥加密托管，无需手动配置 Worker Secrets。"}
            </p>
          </div>
          <div className="row-actions">
            {!github?.app_configured ? (
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={working || manifestBusy}
                onClick={() => setShowAppSetup(v => !v)}
              >
                {showAppSetup ? "收起配置" : "一键创建 GitHub App"}
              </button>
            ) : (
              <>
                {!github.connected && github.install_url && (
                  <a
                    href={github.install_url}
                    target="_blank"
                    rel="noreferrer"
                    className="btn btn-sm btn-primary"
                  >
                    前往 GitHub 安装并选仓库 ↗
                  </a>
                )}
                <button
                  type="button"
                  className={`btn btn-sm ${github.connected || !github.install_url ? "btn-primary" : ""}`}
                  disabled={working || ghLoading}
                  onClick={() => void handleLoadInstallations()}
                >
                  {ghLoading ? "检测中..." : github.connected ? "切换安装 / 测试连接" : "绑定安装"}
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={working}
                  onClick={() => setShowAppSetup(v => !v)}
                >
                  {showAppSetup ? "收起 App 设置" : "App 设置"}
                </button>
              </>
            )}
            {github?.connected && (
              <button
                type="button"
                className="btn btn-sm"
                disabled={working || ghReposLoading}
                onClick={() => void handleLoadRemoteRepos()}
              >
                {ghReposLoading ? "拉取中..." : "从 GitHub 导入仓库"}
              </button>
            )}
            {github?.source === "db" && (
              <button
                type="button"
                className="btn btn-sm btn-danger"
                disabled={working}
                onClick={() => void onDisconnectGitHub()}
              >
                断开绑定
              </button>
            )}
          </div>
        </div>

        {showOnboardingBar && (
          <div
            className="meta-left"
            style={{
              marginTop: 10,
              padding: "8px 12px",
              borderRadius: 8,
              background: "rgba(255,255,255,0.03)",
              border: "1px solid var(--border)",
              gap: 12,
              flexWrap: "wrap",
              fontSize: 12
            }}
          >
            <span className={`badge ${step1Done ? "badge-ok" : "badge-info"}`}>
              {step1Done ? "✓" : "1"} 创建 GitHub App
            </span>
            <span className="meta-time">→</span>
            <span className={`badge ${step2Done ? "badge-ok" : step1Done ? "badge-info" : "badge-muted"}`}>
              {step2Done ? "✓" : "2"} 安装并选仓库
            </span>
            <span className="meta-time">→</span>
            <span className={`badge ${step3Done ? "badge-ok" : step2Done ? "badge-info" : "badge-muted"}`}>
              {step3Done ? "✓" : "3"} 导入仓库并授权 Agent
            </span>
          </div>
        )}

        {pendingGithubManifest && (
          <div className="alert alert-ok" style={{ marginTop: 10 }}>
            <span>检测到 GitHub App 创建回调，点击确认以加密保存 App ID 与私钥。</span>
            <div className="row-actions">
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={working}
                onClick={async () => {
                  const outcome = await onCompleteGitHubManifest(pendingGithubManifest.code, pendingGithubManifest.state);
                  if (outcome !== "failed") onClearPendingGithubManifest();
                }}
              >
                确认保存 App 凭据
              </button>
              <button type="button" className="btn btn-sm btn-ghost" onClick={onClearPendingGithubManifest}>
                忽略
              </button>
            </div>
          </div>
        )}

        {showAppSetup && (
          <div className="panel-body" style={{ borderTop: "1px solid var(--border)", paddingTop: 12, marginTop: 10 }}>
            {manifestError && <div className="alert alert-danger" style={{ marginBottom: 10 }}>{manifestError}</div>}
            {!github?.can_manage_app ? (
              <div className="meta-time">
                当前未配置 <code>WEBHOOK_ENCRYPTION_KEY</code>（32 字节 Base64），无法在管理台加密保存私钥；请先配置该密钥或使用 Worker Secrets。
              </div>
            ) : (
              <>
                <form className="inline-form" style={{ marginBottom: 10, flexWrap: "wrap" }} onSubmit={handleStartManifest}>
                  <input
                    className="input"
                    maxLength={34}
                    placeholder="App 名称（可选，留空自动生成）"
                    value={manifestName}
                    onChange={e => setManifestName(e.target.value)}
                  />
                  <input
                    className="input mono"
                    maxLength={39}
                    placeholder="GitHub 组织名（可选，个人账号留空）"
                    value={manifestOrg}
                    onChange={e => setManifestOrg(e.target.value)}
                  />
                  <button type="submit" className="btn btn-primary btn-sm" disabled={working || manifestBusy}>
                    {manifestBusy ? "正在跳转 GitHub..." : "前往 GitHub 一键创建 ↗"}
                  </button>
                  <button type="button" className="btn btn-sm" onClick={() => setShowManualApp(v => !v)}>
                    {showManualApp ? "收起手动填入" : "已有 App？手动填入"}
                  </button>
                  {github?.app_source === "db" && (
                    <button
                      type="button"
                      className="btn btn-sm btn-danger"
                      disabled={working}
                      onClick={async () => {
                        const outcome = await onDeleteGitHubApp();
                        if (outcome !== "failed") setShowAppSetup(false);
                      }}
                    >
                      重置管理台 App 凭据
                    </button>
                  )}
                </form>

                {showManualApp && (
                  <form
                    style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 8 }}
                    onSubmit={async e => {
                      e.preventDefault();
                      const outcome = await onSaveManualGitHubApp(manualAppId.trim(), manualPem.trim());
                      if (outcome !== "failed") {
                        setManualAppId("");
                        setManualPem("");
                        setShowManualApp(false);
                        setShowAppSetup(false);
                      }
                    }}
                  >
                    <input
                      className="input mono"
                      required
                      placeholder="GitHub App ID（纯数字）"
                      value={manualAppId}
                      onChange={e => setManualAppId(e.target.value)}
                    />
                    <textarea
                      className="input mono"
                      rows={4}
                      required
                      placeholder="粘贴 GitHub App 私钥 PEM（直接支持 PKCS#1 与 PKCS#8，服务端自动加密存储）"
                      value={manualPem}
                      onChange={e => setManualPem(e.target.value)}
                    />
                    <div className="row-actions">
                      <button type="submit" className="btn btn-primary btn-sm" disabled={working}>
                        验证并加密保存
                      </button>
                    </div>
                  </form>
                )}
              </>
            )}
          </div>
        )}

        {pendingGithubInstallId && (
          <div className="alert alert-ok" style={{ marginTop: 10 }}>
            <span>检测到 GitHub App 安装回调（Installation #{pendingGithubInstallId}），是否绑定到当前管理台？</span>
            <div className="row-actions">
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={working}
                onClick={async () => {
                  const outcome = await onConnectGitHub(pendingGithubInstallId);
                  if (outcome !== "failed") onClearPendingGithubInstall();
                }}
              >
                确认绑定
              </button>
              <button type="button" className="btn btn-sm btn-ghost" onClick={onClearPendingGithubInstall}>
                忽略
              </button>
            </div>
          </div>
        )}

        {showGhPanel && (
          <div className="panel-body" style={{ borderTop: "1px solid var(--border)", paddingTop: 12, marginTop: 10 }}>
            {ghError && <div className="alert alert-danger" style={{ marginBottom: 10 }}>{ghError}</div>}
            <div className="meta-left" style={{ marginBottom: 10, flexWrap: "wrap", gap: 8 }}>
              <span className="meta-time">GitHub App Setup URL：</span>
              <CopyChip value={setupCallbackUrl} label={setupCallbackUrl} onCopied={onCopied} />
              {ghInstalls?.app.install_url && (
                <a
                  href={ghInstalls.app.install_url}
                  target="_blank"
                  rel="noreferrer"
                  className="btn btn-sm"
                >
                  前往 GitHub 安装 / 调整仓库范围 ↗
                </a>
              )}
              <button type="button" className="btn btn-sm btn-ghost" onClick={() => setShowGhPanel(false)}>
                收起
              </button>
            </div>

            {ghInstalls && ghInstalls.installations.length > 0 ? (
              <div style={{ display: "flex", flexDirection: "column", gap: 8, marginBottom: 10 }}>
                {ghInstalls.installations.map(inst => {
                  const isCurrent = github?.installation_id === inst.id && github?.source === "db";
                  return (
                    <div key={inst.id} className="turn-head" style={{ padding: "8px 10px", border: "1px solid var(--border)", borderRadius: 8 }}>
                      <div className="meta-left" style={{ gap: 8 }}>
                        <strong>{inst.account_login ?? `Installation #${inst.id}`}</strong>
                        {inst.account_type && <span className="badge badge-muted">{inst.account_type}</span>}
                        <span className="mono meta-time">#{inst.id}</span>
                        {inst.repository_selection && <span className="meta-time">· {inst.repository_selection}</span>}
                      </div>
                      <button
                        type="button"
                        className={`btn btn-sm ${isCurrent ? "" : "btn-primary"}`}
                        disabled={working}
                        onClick={async () => {
                          const outcome = await onConnectGitHub(inst.id);
                          if (outcome !== "failed") setShowGhPanel(false);
                        }}
                      >
                        {isCurrent ? "重新验证" : "绑定此安装"}
                      </button>
                    </div>
                  );
                })}
              </div>
            ) : ghInstalls ? (
              <div className="meta-time" style={{ marginBottom: 10 }}>
                尚未检测到该 GitHub App 的安装记录，请先点击上方按钮前往 GitHub 完成安装，再点击“连接 GitHub”刷新。
              </div>
            ) : null}

            <form
              className="inline-form"
              onSubmit={async e => {
                e.preventDefault();
                const trimmed = manualInstId.trim();
                if (!/^\d+$/.test(trimmed)) return;
                const outcome = await onConnectGitHub(trimmed);
                if (outcome !== "failed") {
                  setManualInstId("");
                  setShowGhPanel(false);
                }
              }}
            >
              <input
                className="input mono"
                placeholder="或手动输入 Installation ID（纯数字）"
                value={manualInstId}
                onChange={e => setManualInstId(e.target.value)}
              />
              <button type="submit" className="btn btn-sm" disabled={working || !/^\d+$/.test(manualInstId.trim())}>
                手动绑定
              </button>
            </form>
          </div>
        )}

        {showGhImport && (
          <div className="panel-body" style={{ borderTop: "1px solid var(--border)", paddingTop: 12, marginTop: 10 }}>
            <div className="turn-head" style={{ marginBottom: 8 }}>
              <strong style={{ fontSize: 13 }}>
                GitHub 已授权仓库{ghRemoteRepos ? `（${ghRemoteRepos.length}）` : ""}
              </strong>
              <div className="row-actions">
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={working || importBatch.length === 0}
                  onClick={async () => {
                    const outcome = await onImportGitHubRepos(
                      importBatch.map(r => ({ repo: r.repo, ...(r.description ? { description: r.description } : {}) }))
                    );
                    if (outcome !== "failed") {
                      setShowGhImport(false);
                      setGhRemoteRepos(null);
                    }
                  }}
                >
                  导入选中（{importBatch.length}）
                </button>
                <button type="button" className="btn btn-sm btn-ghost" onClick={() => setShowGhImport(false)}>
                  收起
                </button>
              </div>
            </div>
            {ghReposError && <div className="alert alert-danger" style={{ marginBottom: 10 }}>{ghReposError}</div>}
            {ghRemoteRepos && ghTotalCount > ghRemoteRepos.length && (
              <div className="meta-time" style={{ marginBottom: 8 }}>
                当前仅展示第一页前 {ghRemoteRepos.length} 个仓库（GitHub 授权总数 {ghTotalCount} 个），其余仓库可通过下方“+ 创建仓库”手动添加。
              </div>
            )}
            {ghRemoteRepos && ghRemoteRepos.length === 0 && (
              <div className="meta-time">当前安装下没有可访问的仓库，请在 GitHub App 设置中勾选仓库。</div>
            )}
            {ghRemoteRepos && ghRemoteRepos.length > 0 && (
              <>
                <div className="inline-form" style={{ marginBottom: 8 }}>
                  <input
                    className="input"
                    type="search"
                    placeholder="筛选 GitHub 仓库名或描述..."
                    value={ghImportQuery}
                    onChange={e => setGhImportQuery(e.target.value)}
                  />
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={selectableFilteredRemote.length === 0}
                    onClick={() => {
                      const next = { ...selectedImports };
                      for (const item of selectableFilteredRemote) next[item.repo] = true;
                      setSelectedImports(next);
                    }}
                  >
                    全选当前 ({selectableFilteredRemote.length})
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    disabled={pendingImportList.length === 0}
                    onClick={() => setSelectedImports({})}
                  >
                    清空选择
                  </button>
                </div>
                <div style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: 240, overflowY: "auto" }}>
                {filteredRemoteRepos.map(item => (
                  <label
                    key={item.repo}
                    className="turn-head"
                    style={{ padding: "6px 10px", border: "1px solid var(--border)", borderRadius: 8, cursor: item.already_added ? "default" : "pointer", opacity: item.already_added ? 0.65 : 1 }}
                  >
                    <div className="meta-left" style={{ gap: 8 }}>
                      <input
                        type="checkbox"
                        disabled={item.already_added}
                        checked={item.already_added || Boolean(selectedImports[item.repo])}
                        onChange={e => setSelectedImports(prev => ({ ...prev, [item.repo]: e.target.checked }))}
                      />
                      <span className="mono" style={{ fontWeight: 600 }}>{item.repo}</span>
                      <span className="badge badge-muted">{item.private ? "Private" : "Public"}</span>
                      {item.description && <span className="meta-time">{item.description}</span>}
                    </div>
                    {item.already_added && <span className="badge badge-ok">已导入</span>}
                  </label>
                ))}
                {filteredRemoteRepos.length === 0 && (
                  <div className="meta-time" style={{ padding: "8px 4px" }}>没有匹配“{ghImportQuery}”的仓库。</div>
                )}
              </div>
              </>
            )}
          </div>
        )}
      </div>

      <div className="workbench">
      <aside className="thread-pane">
        <div className="pane-head">
          <div className="turn-head" style={{ marginBottom: 8 }}>
            <strong style={{ fontSize: 14 }}>GitHub 仓库（{repoList.length}）</strong>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => setShowCreate(v => !v)}
            >
              {showCreate ? "收起" : "+ 创建仓库"}
            </button>
          </div>
          <input
            className="input"
            type="search"
            placeholder="搜索仓库名、备注或 Agent 别名..."
            value={query}
            onChange={e => setQuery(e.target.value)}
          />
          {showCreate && (
            <form
              style={{ marginTop: 10, display: "flex", flexDirection: "column", gap: 8 }}
              onSubmit={async e => {
                e.preventDefault();
                const target = newRepo.trim().toLowerCase();
                if (!target) return;
                const outcome = await onCreateRepo(target, newDesc.trim());
                if (outcome !== "failed") {
                  setSelectedRepo(target);
                  setNewRepo("");
                  setNewDesc("");
                  setShowCreate(false);
                }
              }}
            >
              <input
                className="input mono"
                required
                placeholder="仓库名：owner/repo"
                value={newRepo}
                onChange={e => setNewRepo(e.target.value)}
              />
              <input
                className="input"
                maxLength={200}
                placeholder="备注说明（可选）"
                value={newDesc}
                onChange={e => setNewDesc(e.target.value)}
              />
              <button type="submit" className="btn btn-primary btn-sm" disabled={working}>
                创建并编辑
              </button>
            </form>
          )}
        </div>

        <div className="thread-list">
          {filteredRepos.length === 0 ? (
            <div className="empty">暂无仓库，点击右上角“+ 创建仓库”添加。</div>
          ) : (
            filteredRepos.map(r => {
              const grants = policiesByRepo.get(r.repo) ?? [];
              const writeCount = grants.filter(g => g.mode === "write").length;
              const isSelected = activeRepo?.repo === r.repo;
              return (
                <button
                  key={r.repo}
                  type="button"
                  className={`thread-item ${isSelected ? "selected" : ""}`}
                  onClick={() => setSelectedRepo(r.repo)}
                >
                  <div className="thread-top">
                    <span className="mono" style={{ fontWeight: 600, color: "var(--text)", fontSize: 13 }}>
                      {r.repo}
                    </span>
                    <span className={`badge ${grants.length > 0 ? "badge-ok" : "badge-muted"}`}>
                      {grants.length} 个 Agent
                    </span>
                  </div>
                  {r.description && <div className="thread-title">{r.description}</div>}
                  <div className="thread-foot">
                    <span>读写 {writeCount}</span>
                    <span>· 只读 {grants.length - writeCount}</span>
                    {r.created > 0 && <span>· {formatRelative(r.created)}</span>}
                  </div>
                </button>
              );
            })
          )}
        </div>
      </aside>

      <section className="detail-panel">
        {!activeRepo ? (
          <div className="empty">从左侧选择一个仓库进行编辑，或创建新的 GitHub 仓库。</div>
        ) : (
          <>
            <div className="detail-head">
              <div>
                <h2 className="mono">{activeRepo.repo}</h2>
                <div className="meta-left" style={{ marginTop: 6 }}>
                  <CopyChip value={activeRepo.repo} label="复制仓库名" onCopied={onCopied} />
                  <span className="badge badge-muted">已授权 {activeGrants.length} 个 Agent</span>
                  {activeRepo.created > 0 && (
                    <span className="meta-time">创建于：{formatTime(activeRepo.created)}</span>
                  )}
                </div>
              </div>
              <div className="row-actions">
                {confirmDeleteRepo === activeRepo.repo ? (
                  <>
                    <button
                      type="button"
                      className="btn btn-sm btn-danger-solid"
                      disabled={working}
                      onClick={async () => {
                        const outcome = await onDeleteRepo(activeRepo.repo);
                        if (outcome !== "failed") setConfirmDeleteRepo(null);
                      }}
                    >
                      确认删除（同时清空授权）
                    </button>
                    <button type="button" className="btn btn-sm" onClick={() => setConfirmDeleteRepo(null)}>
                      取消
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="btn btn-sm btn-danger"
                    disabled={working}
                    onClick={() => setConfirmDeleteRepo(activeRepo.repo)}
                  >
                    删除仓库
                  </button>
                )}
              </div>
            </div>

            <div className="timeline">
              <article className="turn-card">
                <div className="block-label" style={{ marginBottom: 8 }}>仓库备注</div>
                <form
                  className="inline-form"
                  onSubmit={async e => {
                    e.preventDefault();
                    await onUpdateRepo(activeRepo.repo, descDraft.trim());
                  }}
                >
                  <input
                    className="input"
                    maxLength={200}
                    placeholder="填写仓库用途说明（留空则清除）"
                    value={descDraft}
                    onChange={e => setDescDraft(e.target.value)}
                  />
                  <button type="submit" className="btn btn-sm btn-primary" disabled={working}>
                    保存备注
                  </button>
                </form>
              </article>

              <article className="turn-card">
                <div className="turn-head" style={{ marginBottom: 10 }}>
                  <div className="block-label" style={{ margin: 0 }}>
                    Agent 权限（已授权 {activeAgentGrantCount} / {sortedActiveClients.length}）
                  </div>
                  <span className="meta-time">点选立即生效</span>
                </div>

                {sortedActiveClients.length === 0 && orphanedGrants.length === 0 ? (
                  <div className="empty" style={{ padding: "18px 0 6px" }}>
                    当前没有活跃 Agent，请先在“Agent 管理”页接入 Gemini 或 Dot。
                  </div>
                ) : (
                  <div className="policy-list">
                    {sortedActiveClients.map(client => {
                      const currentMode: "none" | PolicyMode = grantByClient.get(client.id) ?? "none";
                      const isGranted = currentMode !== "none";
                      return (
                        <div
                          key={client.id}
                          className={`policy-row ${isGranted ? "is-granted" : "is-ungranted"}`}
                        >
                          <div className="meta-left">
                            <span className={`badge ${client.role === "gemini" ? "badge-info" : "badge-ok"}`}>
                              {client.role === "gemini" ? "Gemini" : "Dot"}
                            </span>
                            <strong
                              className="policy-agent-name"
                              style={{ fontSize: 13.5 }}
                            >
                              {client.alias?.trim() || shortId(client.id)}
                            </strong>
                            <CopyChip value={client.id} label={`#${shortId(client.id)}`} onCopied={onCopied} />
                          </div>
                          <div className="perm-seg" role="group" aria-label={`${client.alias?.trim() || shortId(client.id)} 权限`}>
                            {(
                              [
                                ["none", "无权限"],
                                ["read", "只读"],
                                ["write", "读写"]
                              ] as const
                            ).map(([mode, label]) => {
                              const active = currentMode === mode;
                              return (
                                <button
                                  key={mode}
                                  type="button"
                                  disabled={working}
                                  aria-pressed={active}
                                  className={active ? `active-${mode}` : ""}
                                  onClick={() => {
                                    if (!active) void onSavePolicy(client.id, activeRepo.repo, mode);
                                  }}
                                >
                                  {label}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      );
                    })}

                    {orphanedGrants.map(grant => {
                      const client = clientById.get(grant.client);
                      return (
                        <div key={grant.client} className="policy-row">
                          <div className="meta-left">
                            <span className="badge badge-muted">已撤销</span>
                            <strong style={{ color: "var(--text-muted)", fontSize: 13.5 }}>
                              {client?.alias?.trim() || shortId(grant.client)}
                            </strong>
                            <CopyChip value={grant.client} label={`#${shortId(grant.client)}`} onCopied={onCopied} />
                          </div>
                          <div className="row-actions">
                            <span className="badge badge-muted">
                              {grant.mode === "write" ? "读写" : "只读"}
                            </span>
                            <button
                              type="button"
                              className="btn btn-sm btn-danger"
                              disabled={working}
                              onClick={() => void onSavePolicy(grant.client, activeRepo.repo, "none")}
                            >
                              清理
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </article>
            </div>
          </>
        )}
      </section>
      </div>
    </div>
  );
}

function AccessView({
  state,
  working,
  onCreateGemini,
  onSaveAlias,
  onRevoke,
  onCopied
}: {
  state: AdminState;
  working: boolean;
  onCreateGemini: (redirectUri: string, alias: string) => Promise<GeminiCredentials>;
  onSaveAlias: (client: string, alias: string) => Promise<MutationOutcome>;
  onRevoke: (client: string) => Promise<MutationOutcome>;
  onCopied: (msg: string) => void;
}) {
  const [showCreate, setShowCreate] = useState(false);
  const [showDotGuide, setShowDotGuide] = useState(false);
  const [redirectUri, setRedirectUri] = useState("");
  const [newAlias, setNewAlias] = useState("");
  const [credentials, setCredentials] = useState<GeminiCredentials | null>(null);
  const [credError, setCredError] = useState("");
  const [creating, setCreating] = useState(false);
  const [showRevoked, setShowRevoked] = useState(false);

  const lastSeenByClient = useMemo(() => {
    const map = new Map<string, number>();
    for (const r of state.requests) {
      const prev = map.get(r.client) ?? 0;
      if (r.updated > prev) map.set(r.client, r.updated);
    }
    return map;
  }, [state.requests]);

  const activeClients = useMemo(() => {
    return state.clients
      .filter(c => !c.revoked)
      .sort((a, b) => (lastSeenByClient.get(b.id) ?? 0) - (lastSeenByClient.get(a.id) ?? 0));
  }, [state.clients, lastSeenByClient]);

  const policiesByClient = useMemo(() => {
    const map = new Map<string, PolicyRow[]>();
    for (const p of state.policy) {
      const list = map.get(p.client) ?? [];
      list.push(p);
      map.set(p.client, list);
    }
    return map;
  }, [state.policy]);

  const mostRecentGeminiId = useMemo(() => {
    let bestId: string | null = null;
    let bestTs = 0;
    for (const c of activeClients) {
      if (c.role !== "gemini") continue;
      const ts = lastSeenByClient.get(c.id) ?? 0;
      if (ts > bestTs) {
        bestTs = ts;
        bestId = c.id;
      }
    }
    return bestId;
  }, [activeClients, lastSeenByClient]);

  const revokedClients = useMemo(() => state.clients.filter(c => c.revoked), [state.clients]);

  async function handleCreate(e: React.FormEvent) {
    e.preventDefault();
    setCreating(true);
    setCredError("");
    try {
      const creds = await onCreateGemini(redirectUri.trim(), newAlias.trim());
      setCredentials(creds);
      setRedirectUri("");
      setNewAlias("");
    } catch (err) {
      setCredError(err instanceof Error ? err.message : "无法创建 Gemini 客户端。");
    } finally {
      setCreating(false);
    }
  }

  return (
    <div>
      <div className="panel">
        <div className="panel-head">
          <div>
            <h2>Agent 管理（{activeClients.length}）</h2>
            <p>管理已接入的 Gemini / Dot 实例并设置易记别名，MCP 可通过 <code>whoami</code> 与任务详情感知。</p>
          </div>
          <div className="row-actions">
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setShowDotGuide(v => !v)}
            >
              {showDotGuide ? "收起 Dot 接入" : "+ 接入 Dot"}
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => setShowCreate(v => !v)}
            >
              {showCreate ? "收起 Gemini 签发" : "+ 接入 Gemini"}
            </button>
          </div>
        </div>

        {showDotGuide && (
          <div className="panel-body" style={{ borderBottom: "1px solid var(--border)" }}>
            <div className="block-label" style={{ marginBottom: 6 }}>Dot 接入方式（OAuth 动态注册）</div>
            <div className="meta-left" style={{ marginBottom: 8 }}>
              <span className="meta-time">MCP 端点：</span>
              <CopyChip
                value={`${window.location.origin}/mcp`}
                label={`${window.location.origin}/mcp`}
                onCopied={onCopied}
              />
            </div>
            <p className="meta-time" style={{ margin: 0, lineHeight: 1.6 }}>
              Dot 支持 OAuth 动态客户端注册：直接在 Dot 侧配置上方 MCP 地址，会自动跳转至本网关 <code>/authorize</code> 页面并提示输入 <code>DOT_PAIR_KEY</code> 完成配对；配对后即可在下方卡片中设置别名，并在“仓库管理”页添加至指定仓库。
            </p>
          </div>
        )}

        {(showCreate || credentials) && (
          <div className="panel-body" style={{ borderBottom: "1px solid var(--border)" }}>
            <form onSubmit={e => void handleCreate(e)}>
              <div className="field">
                <label htmlFor="gemini-alias">客户端别名（可选，MCP 可感知）</label>
                <input
                  id="gemini-alias"
                  className="input"
                  maxLength={60}
                  placeholder="例如：主力 Gemini / 工作电脑 Gemini"
                  value={newAlias}
                  onChange={e => setNewAlias(e.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor="gemini-redirect">从 Gemini 自定义连接器复制的重定向 URI</label>
                <div className="input-group">
                  <input
                    id="gemini-redirect"
                    className="input mono"
                    type="url"
                    required
                    maxLength={2048}
                    autoComplete="off"
                    spellCheck={false}
                    placeholder="https://oauth-redirect.googleusercontent.com/r/..."
                    value={redirectUri}
                    onChange={e => setRedirectUri(e.target.value)}
                  />
                  <button className="btn btn-primary" disabled={creating || Boolean(credentials)}>
                    {creating ? "生成中..." : "生成凭据"}
                  </button>
                </div>
              </div>
            </form>
            {credError && (
              <div className="alert alert-danger" style={{ marginBottom: 0 }} role="alert">
                <span>{credError}</span>
              </div>
            )}
            {credentials && (
              <div className="cred-box">
                <div className="cred-warn">请立即复制到 Gemini；隐藏或离开后将无法再次查看客户端密钥。</div>
                <div className="field" style={{ marginBottom: 0 }}>
                  <label>客户端 ID</label>
                  <div className="input-group">
                    <input className="input mono" readOnly value={credentials.client_id} />
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={async () => {
                        if (await copyText(credentials.client_id)) onCopied("已复制客户端 ID");
                      }}
                    >
                      复制
                    </button>
                  </div>
                </div>
                <div className="field" style={{ marginBottom: 0 }}>
                  <label>客户端密钥</label>
                  <div className="input-group">
                    <input className="input mono" readOnly value={credentials.client_secret} />
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={async () => {
                        if (await copyText(credentials.client_secret)) onCopied("已复制客户端密钥");
                      }}
                    >
                      复制
                    </button>
                  </div>
                </div>
                <div>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => {
                      setCredentials(null);
                      setShowCreate(false);
                    }}
                  >
                    我已复制，隐藏凭据
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {activeClients.length === 0 ? (
        <div className="panel" style={{ marginTop: 12 }}>
          <div className="empty">暂无活跃的 OAuth 客户端。</div>
        </div>
      ) : (
        <div className="client-grid">
          {activeClients.map(c => (
            <ClientCard
              key={c.id}
              client={c}
              policies={policiesByClient.get(c.id) ?? []}
              lastSeenMs={lastSeenByClient.get(c.id) ?? null}
              isMostRecent={c.id === mostRecentGeminiId}
              working={working}
              onSaveAlias={onSaveAlias}
              onRevoke={onRevoke}
              onCopied={onCopied}
            />
          ))}
        </div>
      )}

      {revokedClients.length > 0 && (
        <div className="panel" style={{ marginTop: 16 }}>
          <div className="panel-head">
            <h2>已撤销客户端（{revokedClients.length}）</h2>
            <button type="button" className="btn btn-sm" onClick={() => setShowRevoked(v => !v)}>
              {showRevoked ? "隐藏" : "展开查看"}
            </button>
          </div>
          {showRevoked && (
            <div className="panel-body">
              <div className="policy-list">
                {revokedClients.map(c => (
                  <div key={c.id} className="policy-row">
                    <div className="meta-left">
                      <span className="badge badge-muted">{c.role}</span>
                      {c.alias?.trim() && <span style={{ color: "var(--muted)" }}>{c.alias.trim()}</span>}
                      <span className="mono">{c.id}</span>
                    </div>
                    <span className="badge badge-danger">已撤销</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function DiagnosticsView({
  state,
  working,
  onDownload,
  onDelete,
  onJumpThread,
  onCopied
}: {
  state: AdminState;
  working: boolean;
  onDownload: (row: ArtifactRow) => Promise<void>;
  onDelete: (id: string) => Promise<MutationOutcome>;
  onJumpThread: (requestId: string) => void;
  onCopied: (msg: string) => void;
}) {
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const counts = useMemo(() => {
    const map = { sent: 0, pending: 0, dead: 0 };
    for (const d of state.deliveries) map[d.state] = d.count;
    return map;
  }, [state.deliveries]);

  return (
    <div>
      <div className="stat-grid">
        <div className="stat-card">
          <div className="stat-label">Webhook 投递成功（sent）</div>
          <div className="stat-value">{counts.sent}</div>
        </div>
        <div className="stat-card">
          <div className="stat-label">待投递 / 重试中（pending）</div>
          <div className="stat-value" style={{ color: counts.pending > 0 ? "var(--warn)" : undefined }}>
            {counts.pending}
          </div>
        </div>
        <div className="stat-card">
          <div className="stat-label">投递死信（dead）</div>
          <div className="stat-value" style={{ color: counts.dead > 0 ? "var(--danger)" : undefined }}>
            {counts.dead}
          </div>
        </div>
      </div>

      <div className="panel">
        <div className="panel-head">
          <div>
            <h2>Dot Webhook 订阅（{state.subscriptions.length}）</h2>
            <p>过期订阅会在下次调度时自动清理。</p>
          </div>
        </div>
        {state.subscriptions.length === 0 ? (
          <div className="empty">当前没有活跃的 Dot 订阅（新请求无法自动唤醒 Dot）。</div>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>监听范围</th>
                  <th>剩余有效期</th>
                  <th>到期时间</th>
                  <th>订阅 ID</th>
                  <th>客户端</th>
                </tr>
              </thead>
              <tbody>
                {state.subscriptions.map(s => {
                  const rem = formatRemaining(s.expires);
                  const cls = rem.tone === "ok" ? "badge-ok" : rem.tone === "warn" ? "badge-warn" : "badge-muted";
                  return (
                    <tr key={s.id}>
                      <td>
                        {s.thread ? (
                          <CopyChip value={s.thread} label={`thread:${shortId(s.thread)}`} onCopied={onCopied} />
                        ) : (
                          <span className="badge badge-info">全部请求</span>
                        )}
                      </td>
                      <td>
                        <span className={`badge ${cls}`}>{rem.label}</span>
                      </td>
                      <td className="meta-time">{formatTime(s.expires)}</td>
                      <td>
                        <CopyChip value={s.id} label={shortId(s.id, 14)} onCopied={onCopied} />
                      </td>
                      <td>
                        <CopyChip value={s.owner} label={shortId(s.owner, 12)} onCopied={onCopied} />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="panel">
        <div className="panel-head">
          <div>
            <h2>私有 R2 产物库（{state.artifacts.length}）</h2>
            <p>点击关联请求可直接跳回协作工作台定位对应会话。</p>
          </div>
        </div>
        {state.artifacts.length === 0 ? (
          <div className="empty">暂无产物文件。</div>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>文件名</th>
                  <th>大小</th>
                  <th>关联请求</th>
                  <th>Commit SHA</th>
                  <th>创建时间</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {state.artifacts.map(a => (
                  <tr key={a.id}>
                    <td className="mono">{a.name}</td>
                    <td>{formatBytes(a.bytes)}</td>
                    <td>
                      <button type="button" className="link-btn" onClick={() => onJumpThread(a.request)}>
                        #{shortId(a.request)}
                      </button>
                    </td>
                    <td>
                      {a.git_sha ? <CopyChip value={a.git_sha} label={shortId(a.git_sha, 10)} onCopied={onCopied} /> : "—"}
                    </td>
                    <td className="meta-time">{formatTime(a.created)}</td>
                    <td>
                      <div className="row-actions">
                        <button type="button" className="btn btn-sm" disabled={working} onClick={() => void onDownload(a)}>
                          下载
                        </button>
                        {deletingId === a.id ? (
                          <>
                            <button
                              type="button"
                              className="btn btn-sm btn-danger-solid"
                              disabled={working}
                              onClick={async () => {
                                const outcome = await onDelete(a.id);
                                if (outcome !== "failed") setDeletingId(null);
                              }}
                            >
                              确认删除
                            </button>
                            <button type="button" className="btn btn-sm" onClick={() => setDeletingId(null)}>
                              取消
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            className="btn btn-sm btn-danger"
                            disabled={working}
                            onClick={() => setDeletingId(a.id)}
                          >
                            删除
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

function App() {
  const [session, setSession] = useState<SessionSnapshot>(initialSessionSnapshot);
  const { booting, state, working, error, lastUpdated, stale } = session;
  const [key, setKey] = useState("");
  const [view, setView] = useState<ViewId>("workbench");
  const [selectedThread, setSelectedThread] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [pendingGithubInstallId, setPendingGithubInstallId] = useState<string | null>(null);
  const [pendingGithubManifest, setPendingGithubManifest] = useState<{ code: string; state: string } | null>(null);

  const flashNotice = useCallback((msg: string) => setNotice(msg), []);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(""), 2600);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const controllerRef = useRef<ReturnType<typeof createAdminSessionController> | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = createAdminSessionController({
      onChange: (next) => setSession(next),
      onNotice: (msg) => setNotice(msg),
      onClearInput: () => setKey("")
    });
  }

  const load = useCallback((silent = false) => controllerRef.current!.load(silent), []);
  const login = useCallback(() => controllerRef.current!.login(key), [key]);
  const logout = useCallback(() => controllerRef.current!.logout(), []);
  const mutate = useCallback(
    (path: string, data?: object, method?: string, okMsg?: string) =>
      controllerRef.current!.mutate(path, data, method, okMsg),
    []
  );

  useEffect(() => controllerRef.current!.boot(), []);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const instId = params.get("github_installation_id");
    const manCode = params.get("github_manifest_code");
    const manState = params.get("github_manifest_state");
    let handled = false;
    if (instId && /^\d{1,20}$/.test(instId)) {
      setPendingGithubInstallId(instId);
      setView("repos");
      handled = true;
    }
    if (manCode && manState && /^[A-Za-z0-9_-]{8,128}$/.test(manCode) && /^[0-9a-f]{32}$/.test(manState)) {
      setPendingGithubManifest({ code: manCode, state: manState });
      setView("repos");
      handled = true;
    }
    if (handled) window.history.replaceState(null, "", window.location.pathname);
  }, []);

  const hasState = Boolean(state);
  const workingRef = useRef(working);
  workingRef.current = working;

  useEffect(() => {
    if (!autoRefresh || !hasState) return;
    const timer = window.setInterval(() => {
      if (!document.hidden && !workingRef.current) void load(true);
    }, 10_000);
    const onVisible = () => {
      if (!document.hidden && !workingRef.current) void load(true);
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [autoRefresh, hasState, load]);

  const reportsByReq = useMemo(() => {
    const map = new Map<string, ReportRow[]>();
    for (const rep of state?.reports ?? []) {
      const list = map.get(rep.request) ?? [];
      list.push(rep);
      map.set(rep.request, list);
    }
    return map;
  }, [state?.reports]);

  const artifactsByReq = useMemo(() => {
    const map = new Map<string, ArtifactRow[]>();
    for (const a of state?.artifacts ?? []) {
      const list = map.get(a.request) ?? [];
      list.push(a);
      map.set(a.request, list);
    }
    return map;
  }, [state?.artifacts]);

  const threads = useMemo<ThreadGroup[]>(() => {
    if (!state) return [];
    const grouped = new Map<string, AdminState["requests"]>();
    for (const r of state.requests) {
      const list = grouped.get(r.thread) ?? [];
      list.push(r);
      grouped.set(r.thread, list);
    }
    const result: ThreadGroup[] = [];
    for (const [thread, items] of grouped) {
      items.sort((a, b) => a.created - b.created);
      const latest = items[items.length - 1];
      const first = items[0];
      const updatedAt = Math.max(...items.map(i => i.updated || i.created));
      const artifactCount = items.reduce((sum, i) => sum + (artifactsByReq.get(i.id)?.length ?? 0), 0);
      const explicitTitle = [...items].reverse().find(i => i.title?.trim())?.title?.trim();
      result.push({
        thread,
        title: explicitTitle || firstLine(first.body),
        items,
        latest,
        first,
        artifactCount,
        hasActive: items.some(i => i.status === "queued" || i.status === "running"),
        hasFailed: items.some(i => i.status === "failed" || i.status === "timed_out"),
        updatedAt
      });
    }
    return result.sort((a, b) => b.updatedAt - a.updatedAt);
  }, [state, artifactsByReq]);

  const clientById = useMemo(() => {
    const map = new Map<string, ClientRow>();
    for (const c of state?.clients ?? []) map.set(c.id, c);
    return map;
  }, [state?.clients]);

  if (booting) {
    return (
      <div className="unlock-wrap">
        <div className="unlock-card" style={{ textAlign: "center" }}>
          <div className="brand-mark">
            <span className="brand-dot" />
            <span>{appName}</span>
          </div>
          <p style={{ marginTop: 14, marginBottom: 0 }}>正在检查登录状态...</p>
        </div>
      </div>
    );
  }

  if (!state) {
    return (
      <UnlockView
        keyValue={key}
        setKeyValue={setKey}
        working={working}
        error={error}
        onUnlock={() => void login()}
      />
    );
  }

  const activeClients = state.clients.filter(c => !c.revoked);
  const geminiActive = activeClients.filter(c => c.role === "gemini").length;
  const activeReqs =
    state.active_requests?.total ??
    state.requests.filter(r => r.status === "queued" || r.status === "running").length;
  const deadDeliveries = state.deliveries.find(d => d.state === "dead")?.count ?? 0;
  const activeSubs = state.subscriptions.filter(s => s.expires > Date.now());
  const nextSub = activeSubs[0];

  async function handleCreateGemini(redirectUri: string, alias: string): Promise<GeminiCredentials> {
    const creds = await controllerRef.current!.runSessionAction(async ({ request, isCurrent, updateState, notify }) => {
      const response = await request("gemini-client", { redirect_uri: redirectUri, ...(alias ? { alias } : {}) });
      const parsed = (await response.json()) as GeminiCredentials;
      if (!isCurrent()) return undefined;
      updateState(curr =>
        curr
          ? {
              ...curr,
              clients: [
                ...curr.clients.filter(c => c.id !== parsed.client_id),
                { id: parsed.client_id, role: "gemini", alias: parsed.alias ?? (alias || null), revoked: 0 }
              ]
            }
          : curr
      );
      notify("已生成 Gemini OAuth 客户端");
      return parsed;
    });
    if (!creds) throw new Error("登录状态已失效，请重新输入管理员密钥。");
    return creds;
  }

  async function handleCreateGitHubManifest(name: string, org: string): Promise<{ action_url: string; manifest: string }> {
    const payload = await controllerRef.current!.runSessionAction(async ({ request }) => {
      const response = await request("github/manifest", { ...(name ? { name } : {}), ...(org ? { org } : {}) });
      return (await response.json()) as { action_url: string; manifest: string };
    });
    if (!payload) throw new Error("登录状态已失效，请重新输入管理员密钥。");
    return payload;
  }

  async function handleFetchGitHubInstallations(): Promise<GitHubInstallationsPayload> {
    const payload = await controllerRef.current!.runSessionAction(async ({ request }) => {
      const response = await request("github/installations");
      return (await response.json()) as GitHubInstallationsPayload;
    });
    if (!payload) throw new Error("登录状态已失效，请重新输入管理员密钥。");
    return payload;
  }

  async function handleFetchGitHubRepos(): Promise<{
    installation_id: string;
    total_count: number;
    repositories: GitHubRemoteRepo[];
  }> {
    const payload = await controllerRef.current!.runSessionAction(async ({ request }) => {
      const response = await request("github/repos");
      return (await response.json()) as {
        installation_id: string;
        total_count: number;
        repositories: GitHubRemoteRepo[];
      };
    });
    if (!payload) throw new Error("登录状态已失效，请重新输入管理员密钥。");
    return payload;
  }

  async function handleDownload(row: ArtifactRow) {
    await controllerRef.current!.runSessionAction(async ({ request, isCurrent }) => {
      const response = await request("artifact/" + row.id);
      if (!response.blob) throw new Error("当前环境不支持文件下载。");
      const blob = await response.blob();
      if (!isCurrent()) return;
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = row.name;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    }, true);
  }

  return (
    <>
      <header className="topbar">
        <div className="topbar-inner">
          <div className="topbar-left">
            <div className="brand-mark">
              <span className="brand-dot" />
              <span>{appName}</span>
            </div>
            <div className="link-strip" aria-label="链路健康状态">
              <button type="button" className="link-node" onClick={() => setView("access")}>
                <span className={`status-dot ${geminiActive > 0 ? "dot-ok" : "dot-muted"}`} />
                Gemini {geminiActive}
              </button>
              <span className="link-sep">⇄</span>
              <button type="button" className="link-node" onClick={() => setView("workbench")}>
                <span className={`status-dot ${deadDeliveries > 0 ? "dot-danger" : activeReqs > 0 ? "dot-info" : "dot-ok"}`} />
                {deadDeliveries > 0 ? `死信 ${deadDeliveries}` : activeReqs > 0 ? `进行中 ${activeReqs}` : "队列空闲"}
              </button>
              <span className="link-sep">⇄</span>
              <button type="button" className="link-node" onClick={() => setView("diagnostics")}>
                <span className={`status-dot ${nextSub ? "dot-ok" : "dot-warn"}`} />
                {nextSub ? `Dot 已订阅 (${formatRemaining(nextSub.expires).label})` : "Dot 未订阅"}
              </button>
            </div>
          </div>

          <div className="topbar-actions">
            <label className="toggle-chip">
              <input type="checkbox" checked={autoRefresh} onChange={e => setAutoRefresh(e.target.checked)} />
              10s 自动刷新
            </label>
            <button type="button" className="btn btn-sm" disabled={working} onClick={() => void load(false)}>
              {working ? "刷新中..." : "刷新"}
            </button>
            <button type="button" className="btn btn-sm" disabled={working} onClick={() => void logout()}>
              退出登录
            </button>
          </div>
        </div>
      </header>

      <main className="shell">
        {error && (
          <div className="alert alert-danger" role="alert">
            <span>{error}</span>
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => controllerRef.current!.clearError()}>
              关闭
            </button>
          </div>
        )}
        {notice && (
          <div className="alert alert-ok" role="status">
            <span>{notice}</span>
          </div>
        )}

        <div className="nav-row">
          <nav className="tabs" aria-label="主视图导航">
            {(
              [
                ["workbench", "协作工作台", threads.length],
                [
                  "repos",
                  "仓库管理",
                  new Set([
                    ...(state.repos ?? []).map(r => r.repo.toLowerCase()),
                    ...state.policy.map(p => p.repo.toLowerCase())
                  ]).size
                ],
                ["access", "Agent 管理", activeClients.length],
                ["diagnostics", "产物与事件", state.artifacts.length]
              ] as const
            ).map(([id, label, count]) => (
              <button
                key={id}
                type="button"
                className={`tab-btn ${view === id ? "active" : ""}`}
                onClick={() => setView(id)}
              >
                <span>{label}</span>
                <span className="tab-count">{count}</span>
              </button>
            ))}
          </nav>
          <div className="meta-left">
            {stale && <span className="badge badge-warn">数据可能已过期</span>}
            {lastUpdated && <span className="meta-time">同步于 {formatTime(lastUpdated)}</span>}
          </div>
        </div>

        {view === "workbench" && (
          <WorkbenchView
            threads={threads}
            clientById={clientById}
            reportsByReq={reportsByReq}
            artifactsByReq={artifactsByReq}
            selectedThread={selectedThread}
            setSelectedThread={setSelectedThread}
            working={working}
            onFail={(id, reason) => mutate(`request/${id}/fail`, { reason }, "POST", "已将请求标记为失败")}
            onWake={id => mutate(`request/${id}/wake`, undefined, "POST", "已请求重新唤醒 Dot")}
            onDownloadArtifact={handleDownload}
            onDeleteArtifact={id => mutate(`artifact/${id}`, undefined, "DELETE", "已永久删除产物")}
            onCopied={flashNotice}
          />
        )}

        {view === "repos" && (
          <ReposView
            state={state}
            working={working}
            pendingGithubInstallId={pendingGithubInstallId}
            onClearPendingGithubInstall={() => setPendingGithubInstallId(null)}
            pendingGithubManifest={pendingGithubManifest}
            onClearPendingGithubManifest={() => setPendingGithubManifest(null)}
            onCreateGitHubManifest={handleCreateGitHubManifest}
            onCompleteGitHubManifest={(code, stateStr) =>
              mutate("github/manifest/complete", { code, state: stateStr }, "POST", "已保存 GitHub App 加密凭据，请继续安装授权仓库")
            }
            onSaveManualGitHubApp={(appId, privateKey) =>
              mutate("github/app", { app_id: appId, private_key: privateKey }, "POST", "已验证并加密保存 GitHub App 凭据")
            }
            onDeleteGitHubApp={() =>
              mutate("github/app/delete", {}, "POST", "已重置管理台 GitHub App 凭据")
            }
            onFetchGitHubInstallations={handleFetchGitHubInstallations}
            onConnectGitHub={installationId =>
              mutate("github/connect", { installation_id: installationId }, "POST", "已连接 GitHub App 安装")
            }
            onDisconnectGitHub={() =>
              mutate("github/disconnect", {}, "POST", "已断开管理台 GitHub 绑定")
            }
            onFetchGitHubRepos={handleFetchGitHubRepos}
            onImportGitHubRepos={repos =>
              mutate("github/import-repos", { repos }, "POST", `已导入 ${repos.length} 个 GitHub 仓库`)
            }
            onCreateRepo={(repo, description) =>
              mutate("repos", { repo, ...(description ? { description } : {}) }, "POST", "已创建仓库")
            }
            onUpdateRepo={(repo, description) =>
              mutate("repos/update", { repo, description }, "POST", "已保存仓库备注")
            }
            onDeleteRepo={repo =>
              mutate("repos/delete", { repo }, "POST", "已删除仓库并清空关联授权")
            }
            onSavePolicy={(client, repo, mode) =>
              mutate("policy", { client, repo, mode }, "POST", mode === "none" ? "已移除 Agent 授权" : "已更新 Agent 权限")
            }
            onCopied={flashNotice}
          />
        )}

        {view === "access" && (
          <AccessView
            state={state}
            working={working}
            onCreateGemini={handleCreateGemini}
            onSaveAlias={(client, alias) =>
              mutate("client/alias", { client, alias }, "POST", alias ? "已保存客户端别名" : "已清除客户端别名")
            }
            onRevoke={client => mutate("revoke", { client }, "POST", "已撤销客户端及相关授权")}
            onCopied={flashNotice}
          />
        )}

        {view === "diagnostics" && (
          <DiagnosticsView
            state={state}
            working={working}
            onDownload={handleDownload}
            onDelete={id => mutate(`artifact/${id}`, undefined, "DELETE", "已永久删除产物")}
            onJumpThread={requestId => {
              const found = state.requests.find(r => r.id === requestId);
              if (found) setSelectedThread(found.thread);
              setView("workbench");
            }}
            onCopied={flashNotice}
          />
        )}
      </main>
    </>
  );
}

const rootEl = typeof document !== "undefined" ? document.getElementById("root") : null;
if (rootEl) createRoot(rootEl).render(<App />);
