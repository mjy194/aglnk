import type {WakeScheduler} from "./wake-scheduler";

export const appName = "Aglnk";
export const automaticWakeIntervals = [30_000,60_000,300_000] as const;
export const automaticWakeLimit = automaticWakeIntervals.length;
export type Role = "gemini" | "dot";
export interface Principal {role: Role; client: string}
export interface Env {
  DB: D1Database; OAUTH_KV: KVNamespace; ARTIFACTS: R2Bucket; ASSETS: Fetcher;
  WAKE_SCHEDULER: DurableObjectNamespace<WakeScheduler>;
  PUBLIC_ORIGIN:string; ADMIN_KEY?: string; GEMINI_PAIR_KEY?: string; DOT_PAIR_KEY?: string;
  CALLBACK_HOST?: string; CALLBACK_PATH_PREFIX?: string;
  WEBHOOK_ENCRYPTION_KEY?: string;
  GITHUB_APP_ID?: string; GITHUB_INSTALLATION_ID?: string; GITHUB_PRIVATE_KEY?: string;
}
export const now = () => Date.now();
export const enc = new TextEncoder();
export function b64(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 8192) out += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(out);
}
export function unb64(s: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(s), x => x.charCodeAt(0));
}
export async function equal(a: string, b: string) {
  const [x, y] = await Promise.all([a, b].map(s => crypto.subtle.digest("SHA-256", enc.encode(s))));
  const l = new Uint8Array(x), r = new Uint8Array(y);
  let n = 0;
  for (let i = 0; i < l.length; ++i) n |= l[i] ^ r[i];
  return n === 0;
}
export const stmt = (env: Env, sql: string, ...args: unknown[]) => env.DB.prepare(sql).bind(...args);
export async function revoked(env: Env, client: string) {
  return Boolean(await stmt(env,"SELECT 1 FROM revoked WHERE client=?",client).first());
}
export class Problem extends Error {
  constructor(public code: number, message: string, public reason?: string) {super(message);}
}
