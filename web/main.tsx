import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createAdminSessionController, initialSessionSnapshot, type SessionSnapshot } from "./session";
import { createRoot } from "react-dom/client";
import { appName } from "../src/model";
import {
  type AdminState,
  type ArtifactRow,
  type ClientRow,
  type GeminiCredentials,
  type PolicyMode,
  type PolicyRow,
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

type ViewId = "workbench" | "access" | "diagnostics";

const STATUS_META: Record<RequestStatus, { label: string; cls: string; pulse?: boolean }> = {
  queued: { label: "排队中", cls: "badge-warn", pulse: true },
  running: { label: "执行中", cls: "badge-info", pulse: true },
  done: { label: "已完成", cls: "badge-ok" },
  failed: { label: "已失败", cls: "badge-danger" },
  review: { label: "待审核", cls: "badge-muted" },
  rejected: { label: "已拒绝", cls: "badge-muted" }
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

function WorkbenchView({
  threads,
  clientById,
  reportsByReq,
  artifactsByReq,
  selectedThread,
  setSelectedThread,
  working,
  onFail,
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
  onFail: (id: string, reason: string) => Promise<void>;
  onDownloadArtifact: (row: ArtifactRow) => Promise<void>;
  onDeleteArtifact: (id: string) => Promise<void>;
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
                ["all", "全部会话"],
                ["active", "进行中"],
                ["failed", "含失败"]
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
              {activeGroup.items.map((r, idx) => {
                const meta = STATUS_META[r.status] ?? { label: r.status, cls: "badge-muted" };
                const isActive = r.status === "queued" || r.status === "running";
                const reports = reportsByReq.get(r.id) ?? [];
                const arts = artifactsByReq.get(r.id) ?? [];
                const isLongBody = r.body.length > 260;
                const isLongRes = (r.result?.length ?? 0) > 260;
                const bodyOpen = Boolean(expanded[`b:${r.id}`]);
                const resOpen = Boolean(expanded[`r:${r.id}`]);

                return (
                  <article key={r.id} className="turn-card">
                    <div className="turn-head">
                      <div className="meta-left">
                        <span className="badge badge-muted">第 {idx + 1} 轮</span>
                        <span className={`badge ${meta.cls}`}>
                          {meta.pulse && <span className="pulse-dot" />}
                          {meta.label}
                        </span>
                        <span className="badge badge-muted">{r.kind === "task" ? "任务" : "讨论"}</span>
                        {r.title?.trim() && r.title.trim() !== activeGroup.title && <span className="badge badge-muted">{r.title.trim()}</span>}
                        <CopyChip value={r.id} label={`#${shortId(r.id)}`} onCopied={onCopied} />
                        <span className="meta-time">{formatTime(r.created)}</span>
                      </div>
                      <div className="row-actions">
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
                          className={`text-block result-block ${r.status === "failed" ? "failed" : ""} ${
                            isLongRes && !resOpen ? "clamped" : ""
                          }`}
                        >
                          {r.result}
                        </div>
                      </div>
                    )}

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
                                        await onDeleteArtifact(a.id);
                                        setDeletingArtId(null);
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
                              await onFail(r.id, failReason.trim() || "管理员标记失败");
                              setFailingId(null);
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

function clientDisplayLabel(c: ClientRow): string {
  const roleLabel = c.role === "gemini" ? "Gemini" : "Dot";
  const alias = c.alias?.trim();
  return alias ? `${alias}（${roleLabel} · ${shortId(c.id)}）` : `${roleLabel} · ${shortId(c.id)}`;
}

function ClientCard({
  client,
  policyCount,
  lastSeenMs,
  isMostRecent,
  working,
  onSaveAlias,
  onRevoke,
  onCopied
}: {
  client: ClientRow;
  policyCount: number;
  lastSeenMs: number | null;
  isMostRecent: boolean;
  working: boolean;
  onSaveAlias: (client: string, alias: string) => Promise<void>;
  onRevoke: (client: string) => Promise<void>;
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
                  await onRevoke(client.id);
                  setConfirmRevoke(false);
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
            await onSaveAlias(client.id, aliasDraft.trim());
            setEditingAlias(false);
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
        <span className="meta-time">仓库授权：{policyCount} 个</span>
        {lastSeenMs && <span className="meta-time">· 上次请求：{formatRelative(lastSeenMs)}</span>}
      </div>
    </article>
  );
}

function AccessView({
  state,
  working,
  onCreateGemini,
  onSaveAlias,
  onSavePolicy,
  onRevoke,
  onCopied
}: {
  state: AdminState;
  working: boolean;
  onCreateGemini: (redirectUri: string, alias: string) => Promise<GeminiCredentials>;
  onSaveAlias: (client: string, alias: string) => Promise<void>;
  onSavePolicy: (client: string, repo: string, mode: "none" | PolicyMode) => Promise<void>;
  onRevoke: (client: string) => Promise<void>;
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

  const [policyClient, setPolicyClient] = useState("");
  const [policyRepo, setPolicyRepo] = useState("");
  const [policyMode, setPolicyMode] = useState<PolicyMode>("read");

  const lastSeenByClient = useMemo(() => {
    const map = new Map<string, number>();
    for (const r of state.requests) {
      const prev = map.get(r.client) ?? 0;
      if (r.updated > prev) map.set(r.client, r.updated);
    }
    return map;
  }, [state.requests]);

  const clientById = useMemo(() => {
    const map = new Map<string, ClientRow>();
    for (const c of state.clients) map.set(c.id, c);
    return map;
  }, [state.clients]);

  const activeClients = useMemo(() => {
    return state.clients
      .filter(c => !c.revoked)
      .sort((a, b) => (lastSeenByClient.get(b.id) ?? 0) - (lastSeenByClient.get(a.id) ?? 0));
  }, [state.clients, lastSeenByClient]);

  const effectivePolicyClient = useMemo(() => {
    if (policyClient && activeClients.some(c => c.id === policyClient)) return policyClient;
    return activeClients[0]?.id ?? "";
  }, [policyClient, activeClients]);

  const policyCountByClient = useMemo(() => {
    const map = new Map<string, number>();
    for (const p of state.policy) map.set(p.client, (map.get(p.client) ?? 0) + 1);
    return map;
  }, [state.policy]);

  const policiesByRepo = useMemo(() => {
    const map = new Map<string, PolicyRow[]>();
    for (const p of state.policy) {
      const list = map.get(p.repo) ?? [];
      list.push(p);
      map.set(p.repo, list);
    }
    return [...map.entries()].sort(([a], [b]) => a.localeCompare(b));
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
      {/* 1. Centralized GitHub Repository Permissions */}
      <div className="panel">
        <div className="panel-head">
          <div>
            <h2>GitHub 仓库权限（{state.policy.length}）</h2>
            <p>按仓库集中管理所有接入客户端（Gemini / Dot）的只读与读写授权，未列出的仓库默认拒绝访问。</p>
          </div>
        </div>
        <div className="panel-body">
          {activeClients.length === 0 ? (
            <div className="meta-time">请先在下方接入至少一个活跃客户端，再授予仓库权限。</div>
          ) : (
            <form
              className="inline-form"
              onSubmit={async e => {
                e.preventDefault();
                if (!effectivePolicyClient || !policyRepo.trim()) return;
                await onSavePolicy(effectivePolicyClient, policyRepo.trim(), policyMode);
                setPolicyRepo("");
              }}
            >
              <select
                className="select"
                style={{ minWidth: 210 }}
                value={effectivePolicyClient}
                onChange={e => setPolicyClient(e.target.value)}
              >
                {activeClients.map(c => (
                  <option key={c.id} value={c.id}>
                    {clientDisplayLabel(c)}
                  </option>
                ))}
              </select>
              <input
                className="input mono"
                required
                placeholder="输入仓库：owner/repo"
                value={policyRepo}
                onChange={e => setPolicyRepo(e.target.value)}
              />
              <select className="select" value={policyMode} onChange={e => setPolicyMode(e.target.value as PolicyMode)}>
                <option value="read">只读</option>
                <option value="write">读写</option>
              </select>
              <button className="btn btn-primary btn-sm" disabled={working}>
                授予权限
              </button>
            </form>
          )}

          {policiesByRepo.length === 0 ? (
            <div className="empty" style={{ padding: "20px 0 8px" }}>
              当前尚未授予任何 GitHub 仓库权限。
            </div>
          ) : (
            <div className="policy-list" style={{ marginTop: 14, gap: 12 }}>
              {policiesByRepo.map(([repo, rows]) => (
                <div
                  key={repo}
                  style={{
                    border: "1px solid var(--border)",
                    borderRadius: 10,
                    padding: "12px 14px",
                    background: "rgba(15, 23, 42, 0.35)"
                  }}
                >
                  <div className="meta-left" style={{ marginBottom: 10 }}>
                    <strong className="mono" style={{ fontSize: 13.5, color: "var(--text)" }}>
                      {repo}
                    </strong>
                    <span className="badge badge-muted">{rows.length} 个客户端</span>
                  </div>
                  <div className="policy-list">
                    {rows.map(row => {
                      const client = clientById.get(row.client);
                      return (
                        <div key={`${row.repo}:${row.client}`} className="policy-row">
                          <div className="meta-left">
                            {client && (
                              <span className={`badge ${client.role === "gemini" ? "badge-info" : "badge-ok"}`}>
                                {client.role === "gemini" ? "Gemini" : "Dot"}
                              </span>
                            )}
                            <span style={{ color: "var(--text)", fontWeight: 500 }}>
                              {client?.alias?.trim() || shortId(row.client)}
                            </span>
                            <span className="mono meta-time">#{shortId(row.client)}</span>
                            <span className={`badge ${row.mode === "write" ? "badge-warn" : "badge-ok"}`}>
                              {row.mode === "write" ? "读写" : "只读"}
                            </span>
                          </div>
                          <div className="row-actions">
                            <button
                              type="button"
                              className="btn btn-sm"
                              disabled={working}
                              onClick={() => void onSavePolicy(row.client, row.repo, row.mode === "write" ? "read" : "write")}
                            >
                              改{row.mode === "write" ? "只读" : "读写"}
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm btn-danger"
                              disabled={working}
                              onClick={() => void onSavePolicy(row.client, row.repo, "none")}
                            >
                              移除
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* 2. Connected Clients & Alias Management */}
      <div className="panel" style={{ marginTop: 16 }}>
        <div className="panel-head">
          <div>
            <h2>已接入客户端（{activeClients.length}）</h2>
            <p>支持为任意客户端设置易记别名，MCP 侧可通过 <code>whoami</code> 与任务详情感知别名，便于多实例区分。</p>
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
              Dot 支持 OAuth 动态客户端注册：直接在 Dot 侧配置上方 MCP 地址，会自动跳转至本网关 <code>/authorize</code> 页面并提示输入 <code>DOT_PAIR_KEY</code> 完成配对；配对后即可在下方卡片中设置别名，并在上方统一管理 GitHub 仓库权限。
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
              policyCount={policyCountByClient.get(c.id) ?? 0}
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
  onDelete: (id: string) => Promise<void>;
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
                                await onDelete(a.id);
                                setDeletingId(null);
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
  const { booting, state, working, error, lastUpdated } = session;
  const [key, setKey] = useState("");
  const [view, setView] = useState<ViewId>("workbench");
  const [selectedThread, setSelectedThread] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [autoRefresh, setAutoRefresh] = useState(true);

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
    if (!autoRefresh || !state) return;
    const timer = window.setInterval(() => {
      void load(true);
    }, 10_000);
    return () => window.clearInterval(timer);
  }, [autoRefresh, state, load]);

  const reportsByReq = useMemo(() => {
    const map = new Map<string, ReportRow[]>();
    for (const rep of state?.reports ?? []) {
      const list = map.get(rep.request) ?? [];
      list.push(rep);
      map.set(rep.request, list);
    }
    for (const list of map.values()) list.sort((a, b) => a.created - b.created);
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
        hasFailed: items.some(i => i.status === "failed"),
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
  const activeReqs = state.requests.filter(r => r.status === "queued" || r.status === "running").length;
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
                ["access", "连接与权限", activeClients.length],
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
          {lastUpdated && <span className="meta-time">同步于 {formatTime(lastUpdated)}</span>}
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
            onDownloadArtifact={handleDownload}
            onDeleteArtifact={id => mutate(`artifact/${id}`, undefined, "DELETE", "已永久删除产物")}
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
            onSavePolicy={(client, repo, mode) =>
              mutate("policy", { client, repo, mode }, "POST", mode === "none" ? "已移除仓库授权" : "已保存仓库授权")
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

createRoot(document.getElementById("root")!).render(<App />);
