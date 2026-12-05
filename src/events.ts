import {z} from "zod";
import {b64, enc, equal, type Env, type Principal, Problem, now, stmt, unb64} from "./model";

const name = "request.ready";
const invocation = z.object({
  name:z.literal(name),
  arguments:z.object({thread:z.string().uuid().optional()}).strict().default({}),
  delivery:z.object({mode:z.literal("webhook"),url:z.url().max(1000),secret:z.string().max(100).optional()}),
  ttlMs:z.number().int().positive().nullable().optional(),
  cursor:z.null().optional()
});

export function callbackURL(env:Env,value:string) {
  const u = new URL(value);
  const prefix = env.CALLBACK_PATH_PREFIX;
  // Only a provider origin pinned by the operator, never client-provided arbitrary origins.
  if (!env.CALLBACK_HOST || !/^[a-z][a-z0-9.-]*\.[a-z]{2,}$/.test(env.CALLBACK_HOST) ||
      !prefix?.startsWith("/") || prefix === "/" || !prefix.endsWith("/") ||
      u.protocol !== "https:" || u.hostname !== env.CALLBACK_HOST || u.port || u.username || u.password ||
      u.hash || !u.pathname.startsWith(prefix) || /%[2-5][efc]/i.test(u.pathname)) {
    throw new Problem(-32015,"Callback outside configured provider endpoint","destination_not_allowed");
  }
  return u.href;
}
function secretBytes(value:string) {
  if (!/^whsec_[A-Za-z0-9+/]+={0,2}$/.test(value)) throw new Problem(-32602,"Invalid signing secret");
  let decoded;
  try {decoded=unb64(value.slice(6));} catch {throw new Problem(-32602,"Invalid signing secret");}
  if (decoded.length < 24 || decoded.length > 64) throw new Problem(-32602,"Invalid signing secret");
  return decoded;
}
async function encryption(env:Env) {
  const bytes = unb64(env.WEBHOOK_ENCRYPTION_KEY ?? "");
  if (bytes.length !== 32) throw new Problem(-32015,"Webhook encryption is not configured","not_configured");
  return crypto.subtle.importKey("raw",bytes,"AES-GCM",false,["encrypt","decrypt"]);
}
async function seal(env:Env,id:string,value:string) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({name:"AES-GCM",iv,additionalData:enc.encode(id)},await encryption(env),enc.encode(value));
  return b64(iv)+"."+b64(new Uint8Array(ciphertext));
}
async function unseal(env:Env,id:string,value:string) {
  const [iv,data] = value.split(".");
  return new TextDecoder().decode(await crypto.subtle.decrypt({name:"AES-GCM",iv:unb64(iv),additionalData:enc.encode(id)},await encryption(env),unb64(data)));
}
export async function signed(id:string,secret:string,eventId:string,payload:object) {
  const timestamp = String(Math.floor(now()/1000)), body = JSON.stringify(payload);
  const key = await crypto.subtle.importKey("raw",secretBytes(secret),{name:"HMAC",hash:"SHA-256"},false,["sign"]);
  const mac = b64(new Uint8Array(await crypto.subtle.sign("HMAC",key,enc.encode(eventId+"."+timestamp+"."+body))));
  return {body,headers:{"Content-Type":"application/json","webhook-id":eventId,"webhook-timestamp":timestamp,
    "webhook-signature":"v1,"+mac,"X-MCP-Subscription-Id":id}};
}
async function deliver(env:Env,id:string,url:string,secret:string,eventId:string,payload:object) {
  return fetch(callbackURL(env,url),{method:"POST",redirect:"manual",signal:AbortSignal.timeout(7000),...await signed(id,secret,eventId,payload)});
}
export async function eventMethod(env:Env,p:Principal,method:string,params:unknown) {
  if (p.role !== "dot") throw new Problem(-32601,"Method not found");
  if (method === "events/list") return {events:[{name,description:"A task or discussion request is ready for Dot.",
    delivery:["webhook"],inputSchema:{type:"object",properties:{thread:{type:"string",format:"uuid"}},additionalProperties:false},
    payloadSchema:{type:"object",properties:{request_id:{type:"string"}, thread:{type:"string"}, kind:{enum:["discussion","task"]}},
    required:["request_id","thread","kind"],additionalProperties:false}}]};
  if (method !== "events/subscribe" && method !== "events/unsubscribe") throw new Problem(-32601,"Method not found");
  const parsed=invocation.safeParse(params);
  if (!parsed.success) throw new Problem(-32602,"Invalid subscription arguments");
  const a=parsed.data, url=callbackURL(env,a.delivery.url), thread=a.arguments.thread ?? "";
  const id="sub_"+b64(new Uint8Array(await crypto.subtle.digest("SHA-256",enc.encode(JSON.stringify([p.client,name,url,thread]))))).replace(/[+/=]/g,x=>x==="+"?"-":x==="/"?"_":"");
  if (method === "events/unsubscribe") {
    await stmt(env,"DELETE FROM subscriptions WHERE id=? AND owner=?",id,p.client).run();
    return {};
  }
  const secret=a.delivery.secret ?? "";
  secretBytes(secret);
  const sealed=await seal(env,id,secret);
  const challenge=crypto.randomUUID();
  try {
    const response=await deliver(env,id,url,secret,"verification_"+crypto.randomUUID(),{type:"verification",challenge});
    if (!response.ok || !await equal(String((await response.json<{challenge?:string}>()).challenge ?? ""),challenge)) throw new Error();
  } catch {
    throw new Problem(-32015,"Callback verification failed","challenge_failed");
  }
  const t=now(), expiry=t+Math.max(60_000,Math.min(a.ttlMs ?? 86_400_000,604_800_000));
  await stmt(env,`INSERT INTO subscriptions VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
    secret=excluded.secret,since=CASE WHEN subscriptions.expires>? THEN subscriptions.since ELSE excluded.since END,expires=excluded.expires`,
    id,p.client,url,sealed,thread,t,expiry,t).run();
  return {id,cursor:null,truncated:false,refreshBefore:new Date(expiry).toISOString()};
}

export async function flush(env:Env) {
  const t=now();
  await stmt(env,"DELETE FROM transfer_links WHERE expiry<=?",t).run();
  await stmt(env,"DELETE FROM subscriptions WHERE expires<=?",t).run();
  await stmt(env,"UPDATE deliveries SET state='dead' WHERE state='pending' AND next<=? AND attempts>=6",t).run();
  await stmt(env,`INSERT OR IGNORE INTO deliveries(subscription,request,next,state)
    SELECT s.id,r.id,?,'pending' FROM requests r JOIN subscriptions s
    ON (s.thread='' OR s.thread=r.thread) AND s.expires>?
    WHERE (r.status='queued' OR (r.status='running' AND s.since<=r.ready))
    AND NOT EXISTS(SELECT 1 FROM revoked WHERE client=s.owner OR client=r.client)
    AND NOT EXISTS(SELECT 1 FROM deliveries WHERE subscription=s.id AND request=r.id)
    ORDER BY r.ready ASC, r.id ASC, s.id ASC LIMIT 50`,t,t).run();
  const rows=await stmt(env,`SELECT d.subscription,d.request,d.attempts,s.url,s.secret,r.thread,r.kind,r.ready
    FROM deliveries d JOIN subscriptions s ON s.id=d.subscription JOIN requests r ON r.id=d.request
    WHERE d.state='pending' AND d.next<=? AND s.expires>? AND r.status IN ('queued','running')
    AND NOT EXISTS(SELECT 1 FROM revoked WHERE client=s.owner OR client=r.client)
    ORDER BY d.next ASC, r.ready ASC, d.subscription ASC, d.request ASC LIMIT 8`,t,t)
    .all<{subscription:string;request:string;attempts:number;url:string;secret:string;thread:string;kind:string;ready:number}>();
  await Promise.all(rows.results.map(async r=>{
    // Each subscribe/renew seals with a fresh 96-bit IV, so s.secret uniquely versions the subscription snapshot.
    const claimed=await stmt(env,`UPDATE deliveries SET next=?,attempts=attempts+1 WHERE subscription=? AND request=?
      AND state='pending' AND next<=? AND attempts=?
      AND EXISTS(SELECT 1 FROM subscriptions WHERE id=? AND secret=? AND expires>?)`,
      t+30000,r.subscription,r.request,t,r.attempts,r.subscription,r.secret,t).run();
    if (!claimed.meta.changes) return;
    const eventId="evt_"+r.request;
    let status=503;
    try {
      const response=await deliver(env,r.subscription,r.url,await unseal(env,r.subscription,r.secret),eventId,
        {eventId,name,timestamp:new Date(r.ready).toISOString(),data:{request_id:r.request,thread:r.thread,kind:r.kind},cursor:null});
      status=response.status;
      await response.body?.cancel();
    } catch { /* retried by scheduler */ }
    const transient=[408,425,429].includes(status)||status>=500;
    const done=status>=200&&status<300, terminal=!transient||r.attempts>=5;
    await stmt(env,`UPDATE deliveries SET state=?,next=? WHERE subscription=? AND request=? AND attempts=?
      AND EXISTS(SELECT 1 FROM subscriptions WHERE id=? AND secret=?)`,
      done?"sent":terminal?"dead":"pending",now()+Math.min(3600000,30000*2**r.attempts),r.subscription,r.request,r.attempts+1,r.subscription,r.secret).run();
  }));
}
