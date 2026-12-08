export type Role = "gemini" | "dot";
export type RequestKind = "discussion" | "task";
export type RequestStatus = "review" | "queued" | "running" | "done" | "failed" | "timed_out" | "rejected";
export type PolicyMode = "read" | "write";
export type DeliveryState = "pending" | "sent" | "dead";

export interface ClientRow {
  id: string;
  role: Role;
  alias?: string | null;
  revoked: number;
}

export interface RepoRow {
  repo: string;
  description?: string | null;
  created: number;
}

export interface PolicyRow {
  client: string;
  repo: string;
  mode: PolicyMode;
}

export interface RequestRow {
  id: string;
  client: string;
  thread: string;
  parent: string | null;
  kind: RequestKind;
  title?: string | null;
  status: RequestStatus;
  created: number;
  updated: number;
  body: string;
  result: string | null;
  delivery_state?: DeliveryState | "unavailable" | null;
  wake_available?: 0 | 1 | null;
  automatic_wakes?: number;
}

export interface ReportRow {
  id: string;
  request: string;
  report_key: string;
  body: string;
  created: number;
}

export interface SubscriptionRow {
  id: string;
  owner: string;
  thread: string;
  expires: number;
}

export interface ArtifactRow {
  id: string;
  request: string;
  name: string;
  git_sha: string | null;
  bytes: number;
  created: number;
}

export interface DeliveryRow {
  state: DeliveryState;
  count: number;
}

export interface GitHubConnectionStatus {
  app_configured: boolean;
  app_source?: "db" | "env" | null;
  app_id?: string | null;
  app_name?: string | null;
  app_slug: string | null;
  app_html_url?: string | null;
  install_url?: string | null;
  can_manage_app?: boolean;
  connected: boolean;
  source: "db" | "env" | null;
  installation_id: string | null;
  account_login: string | null;
  account_type: string | null;
  html_url: string | null;
  updated: number | null;
}

export interface GitHubInstallationOption {
  id: string;
  account_login: string | null;
  account_type: string | null;
  html_url: string | null;
  repository_selection: string | null;
}

export interface GitHubInstallationsPayload {
  app: {
    slug: string | null;
    name: string | null;
    html_url: string | null;
    install_url: string | null;
  };
  installations: GitHubInstallationOption[];
}

export interface GitHubRemoteRepo {
  repo: string;
  full_name: string;
  private: boolean;
  description: string | null;
  html_url: string | null;
  default_branch: string | null;
  already_added: boolean;
}

export interface AdminState {
  clients: ClientRow[];
  repos?: RepoRow[];
  policy: PolicyRow[];
  requests: RequestRow[];
  reports: ReportRow[];
  subscriptions: SubscriptionRow[];
  artifacts: ArtifactRow[];
  deliveries: DeliveryRow[];
  active_requests?: { queued: number; running: number; total: number };
  github?: GitHubConnectionStatus;
}

export interface GeminiCredentials {
  client_id: string;
  client_secret: string;
  alias?: string | null;
}

export interface ThreadGroup {
  thread: string;
  title: string;
  items: RequestRow[];
  latest: RequestRow;
  first: RequestRow;
  artifactCount: number;
  hasActive: boolean;
  hasFailed: boolean;
  updatedAt: number;
}

export function shortId(id: string, len = 8): string {
  return id.length > len ? id.slice(0, len) : id;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

export function formatTime(ms: number): string {
  if (!Number.isFinite(ms)) return "—";
  return new Date(ms).toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false
  });
}

export function formatRelative(ms: number): string {
  const diff = Date.now() - ms;
  if (diff < 60_000) return "刚刚";
  const mins = Math.floor(diff / 60_000);
  if (mins < 60) return `${mins} 分钟前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  return `${days} 天前`;
}

export function formatRemaining(expiresMs: number): { label: string; tone: "ok" | "warn" | "muted" } {
  const diff = expiresMs - Date.now();
  if (diff <= 0) return { label: "已过期", tone: "muted" };
  const mins = Math.floor(diff / 60_000);
  if (mins < 60) return { label: `剩 ${Math.max(1, mins)}m`, tone: "warn" };
  const hours = Math.floor(mins / 60);
  if (hours < 24) return { label: `剩 ${hours}h`, tone: hours < 3 ? "warn" : "ok" };
  const days = Math.floor(hours / 24);
  return { label: `剩 ${days}d ${hours % 24}h`, tone: "ok" };
}

export function firstLine(text: string, maxLen = 72): string {
  const line = text.trim().split(/\r?\n/)[0] ?? "";
  return line.length > maxLen ? line.slice(0, maxLen) + "…" : line;
}

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
