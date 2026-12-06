import type { AdminState } from "./types";

export type MutationOutcome = "synced" | "saved_stale" | "failed";

export interface SessionSnapshot {
  booting: boolean;
  state: AdminState | null;
  working: boolean;
  error: string;
  lastUpdated: number | null;
  stale: boolean;
}

export interface FetchResponseLike {
  readonly ok: boolean;
  readonly status: number;
  json(): Promise<unknown>;
  text(): Promise<string>;
  blob?(): Promise<Blob>;
}

export type FetchLike = (
  input: string,
  init?: {
    method?: string;
    credentials?: "same-origin";
    cache?: "no-store";
    signal?: AbortSignal;
    headers?: Record<string, string>;
    body?: string;
  }
) => Promise<FetchResponseLike>;

export interface SessionControllerOptions {
  fetchFn?: FetchLike;
  onChange: (snapshot: SessionSnapshot) => void;
  onNotice?: (msg: string) => void;
  onClearInput?: () => void;
  now?: () => number;
}

class SessionExpiredError extends Error {
  constructor() {
    super("登录状态已失效，请重新输入管理员密钥。");
  }
}

export const initialSessionSnapshot: SessionSnapshot = {
  booting: true,
  state: null,
  working: false,
  error: "",
  lastUpdated: null,
  stale: false
};

export function createAdminSessionController(options: SessionControllerOptions) {
  const fetchFn: FetchLike =
    options.fetchFn ?? ((input, init) => globalThis.fetch(input, init));
  const nowFn = options.now ?? (() => Date.now());

  let snapshot: SessionSnapshot = { ...initialSessionSnapshot };
  let gen = 0;
  let stateSeq = 0;
  let syncedSeq = 0;
  let pollAbort: AbortController | null = null;

  const patch = (partial: Partial<SessionSnapshot>) => {
    snapshot = { ...snapshot, ...partial };
    options.onChange(snapshot);
  };

  const expireSession = (expectedGen: number, message: string) => {
    if (expectedGen !== gen) return;
    gen += 1;
    stateSeq += 1;
    pollAbort?.abort();
    pollAbort = null;
    patch({
      booting: false,
      state: null,
      working: false,
      error: message,
      lastUpdated: null,
      stale: false
    });
  };

  const api = async (
    path: string,
    callGen: number,
    data?: object,
    method?: string,
    signal?: AbortSignal
  ) => {
    const response = await fetchFn("/admin/api/" + path, {
      method: method ?? (data ? "POST" : "GET"),
      credentials: "same-origin",
      cache: "no-store",
      signal,
      headers: data ? { "Content-Type": "application/json" } : undefined,
      body: data ? JSON.stringify(data) : undefined
    });
    if (response.status === 401) {
      expireSession(callGen, "登录状态已失效，请重新输入管理员密钥。");
      throw new SessionExpiredError();
    }
    if (!response.ok) {
      throw new Error((await response.text()) || `HTTP ${response.status}`);
    }
    return response;
  };

  const load = async (silent = false): Promise<"ok" | "superseded" | "failed"> => {
    const myGen = gen;
    const reqSeq = stateSeq;
    pollAbort?.abort();
    const controller = new AbortController();
    pollAbort = controller;
    if (!silent) patch({ working: true, error: "" });
    try {
      const res = await api("state", myGen, undefined, "GET", controller.signal);
      const next = (await res.json()) as AdminState;
      if (myGen !== gen || controller.signal.aborted || reqSeq !== stateSeq) return "superseded";
      stateSeq += 1;
      syncedSeq = stateSeq;
      patch({ state: next, lastUpdated: nowFn(), stale: false, error: "" });
      return "ok";
    } catch (err) {
      if (err instanceof SessionExpiredError || controller.signal.aborted || myGen !== gen) return "superseded";
      patch({ error: err instanceof Error ? err.message : String(err), stale: true });
      return "failed";
    } finally {
      if (!silent && myGen === gen) patch({ working: false });
    }
  };

  const login = async (key: string) => {
    const myGen = ++gen;
    pollAbort?.abort();
    pollAbort = null;
    patch({ working: true, error: "" });
    try {
      const res = await fetchFn("/admin/api/login", {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key })
      });
      if (!res.ok) {
        throw new Error(
          res.status === 401 ? "管理员密钥错误。" : (await res.text()) || `HTTP ${res.status}`
        );
      }
      if (myGen !== gen) return;
      options.onClearInput?.();
      const stateRes = await api("state", myGen);
      const next = (await stateRes.json()) as AdminState;
      if (myGen !== gen) return;
      stateSeq += 1;
      syncedSeq = stateSeq;
      patch({ state: next, lastUpdated: nowFn(), booting: false, stale: false });
    } catch (err) {
      if (err instanceof SessionExpiredError || myGen !== gen) return;
      patch({ error: err instanceof Error ? err.message : String(err) });
    } finally {
      if (myGen === gen) patch({ working: false });
    }
  };

  const logout = async () => {
    const myGen = ++gen;
    pollAbort?.abort();
    pollAbort = null;
    patch({ working: true, error: "" });
    try {
      const res = await fetchFn("/admin/api/logout", {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store"
      });
      if (!res.ok && res.status !== 401) {
        throw new Error((await res.text()) || `退出登录失败（HTTP ${res.status}）`);
      }
      if (myGen !== gen) return;
      gen += 1;
      stateSeq += 1;
      options.onClearInput?.();
      options.onNotice?.("");
      patch({ state: null, working: false, error: "", lastUpdated: null, booting: false, stale: false });
    } catch (err) {
      if (myGen !== gen) return;
      patch({
        error: err instanceof Error ? err.message : "退出登录失败，请检查网络后重试。",
        working: false
      });
    }
  };

  const mutate = async (
    path: string,
    data?: object,
    method?: string,
    okMsg?: string
  ): Promise<MutationOutcome> => {
    const myGen = gen;
    patch({ working: true, error: "" });
    try {
      await api(path, myGen, data, method);
    } catch (err) {
      if (err instanceof SessionExpiredError || myGen !== gen) return "failed";
      patch({ error: err instanceof Error ? err.message : String(err) });
      if (myGen === gen) patch({ working: false });
      return "failed";
    }
    if (myGen !== gen) return "failed";
    const postWriteSeq = ++stateSeq;
    pollAbort?.abort();
    const refreshResult = await load(true);
    if (myGen !== gen) return "failed";
    if (refreshResult === "ok" || syncedSeq > postWriteSeq) {
      patch({ working: false, stale: false });
      if (okMsg) options.onNotice?.(okMsg);
      return "synced";
    }
    patch({
      working: false,
      stale: true,
      error: "更改已保存，但刷新最新状态失败，页面显示可能已过期，请点击刷新。"
    });
    return "saved_stale";
  };

  const boot = () => {
    const myGen = gen;
    const controller = new AbortController();
    pollAbort = controller;
    (async () => {
      try {
        const res = await fetchFn("/admin/api/state", {
          credentials: "same-origin",
          cache: "no-store",
          signal: controller.signal
        });
        if (myGen === gen && !controller.signal.aborted && res.ok) {
          const next = (await res.json()) as AdminState;
          if (myGen === gen && !controller.signal.aborted) {
            stateSeq += 1;
            syncedSeq = stateSeq;
            patch({ state: next, lastUpdated: nowFn(), stale: false });
          }
        }
      } catch {
        // Ignore aborted or unauthenticated boot check.
      } finally {
        if (myGen === gen && !controller.signal.aborted) {
          patch({ booting: false });
        }
      }
    })();
    return () => {
      controller.abort();
    };
  };

  const clearError = () => patch({ error: "" });

  const runSessionAction = async <T>(
    fn: (ctx: {
      request: (path: string, data?: object, method?: string) => Promise<FetchResponseLike>;
      isCurrent: () => boolean;
      updateState: (updater: (curr: AdminState | null) => AdminState | null) => void;
      notify: (msg: string) => void;
    }) => Promise<T>,
    busy = false
  ): Promise<T | undefined> => {
    const myGen = gen;
    const isCurrent = () => myGen === gen;
    if (busy) patch({ working: true, error: "" });
    try {
      return await fn({
        request: (path, data, method) => api(path, myGen, data, method),
        isCurrent,
        updateState: (updater) => {
          if (!isCurrent()) return;
          stateSeq += 1;
          pollAbort?.abort();
          patch({ state: updater(snapshot.state) });
        },
        notify: (msg) => {
          if (isCurrent()) options.onNotice?.(msg);
        }
      });
    } catch (err) {
      if (err instanceof SessionExpiredError || !isCurrent()) return undefined;
      if (busy) {
        patch({ error: err instanceof Error ? err.message : String(err) });
        return undefined;
      }
      throw err;
    } finally {
      if (busy && isCurrent()) patch({ working: false });
    }
  };

  return {
    getSnapshot: () => snapshot,
    boot,
    load,
    login,
    logout,
    mutate,
    clearError,
    runSessionAction
  };
}
