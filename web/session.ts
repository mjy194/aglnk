import type { AdminState } from "./types";

export interface SessionSnapshot {
  booting: boolean;
  state: AdminState | null;
  working: boolean;
  error: string;
  lastUpdated: number | null;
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
  lastUpdated: null
};

export function createAdminSessionController(options: SessionControllerOptions) {
  const fetchFn: FetchLike =
    options.fetchFn ?? ((input, init) => globalThis.fetch(input, init));
  const nowFn = options.now ?? (() => Date.now());

  let snapshot: SessionSnapshot = { ...initialSessionSnapshot };
  let gen = 0;
  let pollAbort: AbortController | null = null;

  const patch = (partial: Partial<SessionSnapshot>) => {
    snapshot = { ...snapshot, ...partial };
    options.onChange(snapshot);
  };

  const expireSession = (expectedGen: number, message: string) => {
    if (expectedGen !== gen) return;
    gen += 1;
    pollAbort?.abort();
    pollAbort = null;
    patch({
      booting: false,
      state: null,
      working: false,
      error: message,
      lastUpdated: null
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

  const load = async (silent = false) => {
    const myGen = gen;
    pollAbort?.abort();
    const controller = new AbortController();
    pollAbort = controller;
    if (!silent) patch({ working: true, error: "" });
    try {
      const res = await api("state", myGen, undefined, "GET", controller.signal);
      const next = (await res.json()) as AdminState;
      if (myGen !== gen || controller.signal.aborted) return;
      patch({ state: next, lastUpdated: nowFn() });
    } catch (err) {
      if (err instanceof SessionExpiredError || controller.signal.aborted || myGen !== gen) return;
      patch({ error: err instanceof Error ? err.message : String(err) });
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
      patch({ state: next, lastUpdated: nowFn(), booting: false });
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
      options.onClearInput?.();
      options.onNotice?.("");
      patch({ state: null, working: false, error: "", lastUpdated: null, booting: false });
    } catch (err) {
      if (myGen !== gen) return;
      patch({
        error: err instanceof Error ? err.message : "退出登录失败，请检查网络后重试。",
        working: false
      });
    }
  };

  const mutate = async (path: string, data?: object, method?: string, okMsg?: string) => {
    const myGen = gen;
    patch({ working: true, error: "" });
    try {
      await api(path, myGen, data, method);
      if (myGen !== gen) return;
      await load(true);
      if (myGen === gen && okMsg) options.onNotice?.(okMsg);
    } catch (err) {
      if (err instanceof SessionExpiredError || myGen !== gen) return;
      patch({ error: err instanceof Error ? err.message : String(err) });
    } finally {
      if (myGen === gen) patch({ working: false });
    }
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
            patch({ state: next, lastUpdated: nowFn() });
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
          if (isCurrent()) patch({ state: updater(snapshot.state) });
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
