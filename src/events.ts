import {z} from "zod";
import {automaticWakeIntervals, automaticWakeLimit, b64, enc, equal, type Env, type Principal, Problem, now, stmt, unb64} from "./model";

const name = "request.ready";
export const manualWakeCooldownSeconds = 5;
const finalClaimWindow = 30_000;
const deliveryTables = ["deliveries","wake_deliveries"] as const;
type DeliveryTable = typeof deliveryTables[number];
const queuedRequest = "r.status='queued' AND r.ready IS NOT NULL";
export const eligibleSubscription = `s.expires>?1 AND (s.thread='' OR s.thread=r.thread)
  AND NOT EXISTS(SELECT 1 FROM revoked WHERE client=s.owner OR client=r.client)`;
const matchesGeneration = (table:DeliveryTable) => table==="deliveries"?"r.wake_generation=0":"r.wake_generation>0";
// Keep queued requests on the outer side so SQLite probes only their current delivery rows.
const currentDeliveryFrom = (table:DeliveryTable) => `FROM requests r
  CROSS JOIN ${table} d INDEXED BY ${table}_request_generation
  ON d.request=r.id AND d.generation=r.wake_generation`;
const deliveryForGeneration = (query:(table:DeliveryTable)=>string) => `CASE WHEN r.wake_generation=0
  THEN (${query("deliveries")}) ELSE (${query("wake_deliveries")}) END`;
export const currentDeliveryState = deliveryForGeneration(table=>`SELECT d.state FROM ${table} d
  WHERE d.subscription=s.id AND d.request=r.id AND d.generation=r.wake_generation`);
const wakeDeadline = `COALESCE(r.wake_sent_at,r.wake_at,r.ready) + CASE r.automatic_wakes
  ${automaticWakeIntervals.map((delay,index)=>`WHEN ${index} THEN ${delay}`).join(" ")}
  ELSE ${finalClaimWindow} END`;
const awaitingClaim = `${queuedRequest}
  AND (r.wake_sent_at IS NOT NULL OR NOT EXISTS(
    SELECT 1 FROM subscriptions s WHERE ${eligibleSubscription} AND COALESCE(${currentDeliveryState},'pending')='pending'
  ))`;
const retryDeadline = deliveryForGeneration(table=>`SELECT MIN(MIN(d.next,s.expires))
  FROM ${table} d INDEXED BY ${table}_request_generation JOIN subscriptions s ON s.id=d.subscription
  WHERE d.request=r.id AND d.generation=r.wake_generation AND d.state='pending' AND ${eligibleSubscription}`);
export const wakeAlarmQuery = `SELECT MIN(deadline) AS deadline FROM (
  SELECT MIN(${wakeDeadline}) AS deadline FROM requests r WHERE ${awaitingClaim}
  UNION ALL
  SELECT MIN(${retryDeadline}) FROM requests r WHERE ${queuedRequest}
  UNION ALL
  SELECT ?1 WHERE EXISTS(
    SELECT 1 FROM requests r JOIN subscriptions s ON ${eligibleSubscription}
    WHERE ${queuedRequest} AND (${currentDeliveryState}) IS NULL
  )
)`;
const dueDeliveriesQuery = deliveryTables.map(table=>`SELECT d.subscription,d.request,d.generation,d.attempts,s.url,s.secret,r.thread,r.kind,
    d.next,r.ready,COALESCE(r.wake_at,r.ready) AS occurred_at
  ${currentDeliveryFrom(table)} JOIN subscriptions s ON s.id=d.subscription
  WHERE ${queuedRequest} AND ${matchesGeneration(table)} AND (?2 IS NULL OR r.id=?2)
  AND d.state='pending' AND d.next<=?1 AND d.attempts<6 AND ${eligibleSubscription}`)
  .join(" UNION ALL ")+" ORDER BY next,ready,subscription,request LIMIT 8";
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

export async function wakeRequest(env:Env,id:string) {
  const t=now();
  const scheduled=await stmt(env,`UPDATE requests AS r SET wake_generation=wake_generation+1,wake_at=?1,wake_sent_at=NULL,
    manual_wake_at=?1,
    automatic_wakes=CASE WHEN timed_out_at IS NOT NULL THEN 0 ELSE automatic_wakes END,
    status='queued',result=NULL,timed_out_at=NULL,updated=?1
    WHERE r.id=?2 AND (r.status='queued' OR (r.status='failed' AND r.timed_out_at IS NOT NULL))
    AND r.ready IS NOT NULL AND (r.manual_wake_at IS NULL OR r.manual_wake_at<=?3)
    AND EXISTS(SELECT 1 FROM subscriptions s WHERE ${eligibleSubscription}) RETURNING id`,t,id,t-manualWakeCooldownSeconds*1000).first();
  if(scheduled) return "scheduled";
  const current=await stmt(env,`SELECT r.status,r.ready,r.timed_out_at,
    EXISTS(SELECT 1 FROM subscriptions s WHERE ${eligibleSubscription}) AS available
    FROM requests r WHERE r.id=?2`,t,id).first<{status:string;ready:number|null;timed_out_at:number|null;available:number}>();
  if(!current) return "missing";
  if((current.status!=="queued" && !(current.status==="failed"&&current.timed_out_at!==null))||current.ready===null) return "inactive";
  if(!current.available) return "unavailable";
  return "cooldown";
}

async function scheduleAutomaticWakes(env:Env,t:number) {
  await stmt(env,`UPDATE requests AS r SET status='failed',timed_out_at=?1,result=?2,updated=?1
    WHERE ${awaitingClaim} AND r.automatic_wakes>=?3 AND (${wakeDeadline})<=?1`,
    t,"Dot 在三次自动唤醒后仍未领取，任务已超时。",automaticWakeLimit).run();
  await stmt(env,`UPDATE requests SET wake_generation=wake_generation+1,wake_at=?1,wake_sent_at=NULL,automatic_wakes=automatic_wakes+1
    WHERE id IN (
      SELECT r.id FROM requests r WHERE ${awaitingClaim} AND r.automatic_wakes<?2
      AND (${wakeDeadline})<=?1 ORDER BY r.ready,r.id LIMIT 50
    )`,t,automaticWakeLimit).run();
}

export async function flush(env:Env,requestId:string|null=null) {
  const t=now();
  if(requestId===null) {
    await env.DB.batch([
      stmt(env,"DELETE FROM transfer_links WHERE expiry<=?",t),
      stmt(env,"DELETE FROM subscriptions WHERE expires<=?",t),
      ...deliveryTables.map(table=>stmt(env,`UPDATE ${table} SET state='dead' WHERE rowid IN (
        SELECT d.rowid ${currentDeliveryFrom(table)} WHERE ${queuedRequest} AND ${matchesGeneration(table)}
        AND d.state='pending' AND d.next<=? AND d.attempts>=6
      )`,t))
    ]);
    await scheduleAutomaticWakes(env,t);
  }
  await env.DB.batch(deliveryTables.map(table=>stmt(env,`INSERT OR IGNORE INTO ${table}(subscription,request,next,state,generation)
    SELECT s.id,r.id,?1,'pending',r.wake_generation FROM requests r JOIN subscriptions s ON ${eligibleSubscription}
    WHERE ${queuedRequest} AND ${matchesGeneration(table)} AND (?2 IS NULL OR r.id=?2)
    AND NOT EXISTS(SELECT 1 FROM ${table} WHERE subscription=s.id AND request=r.id AND generation=r.wake_generation)
    ORDER BY r.ready,r.id,s.id LIMIT 50`,t,requestId)));
  const rows=await stmt(env,dueDeliveriesQuery,t,requestId)
    .all<{subscription:string;request:string;generation:number;attempts:number;url:string;secret:string;thread:string;kind:string;occurred_at:number}>();
  await Promise.all(rows.results.map(async r=>{
    const table=r.generation===0?"deliveries":"wake_deliveries";
    // Each subscribe/renew seals with a fresh 96-bit IV, so s.secret uniquely versions the subscription snapshot.
    const claimed=await stmt(env,`UPDATE ${table} SET next=?2,attempts=attempts+1
      WHERE subscription=?3 AND request=?4 AND generation=?5 AND state='pending' AND next<=?1 AND attempts=?6
      AND EXISTS(SELECT 1 FROM requests r JOIN subscriptions s ON s.id=?3
        WHERE r.id=?4 AND r.status='queued' AND r.wake_generation=?5 AND s.secret=?7 AND ${eligibleSubscription})`,
      t,t+30000,r.subscription,r.request,r.generation,r.attempts,r.secret).run();
    if (!claimed.meta.changes) return;
    const eventId=r.generation===0?"evt_"+r.request:`evt_${r.request}_${r.generation}`;
    let status=503;
    try {
      const response=await deliver(env,r.subscription,r.url,await unseal(env,r.subscription,r.secret),eventId,
        {eventId,name,timestamp:new Date(r.occurred_at).toISOString(),data:{request_id:r.request,thread:r.thread,kind:r.kind},cursor:null});
      status=response.status;
      await response.body?.cancel();
    } catch { /* retried by scheduler */ }
    const transient=[408,425,429].includes(status)||status>=500;
    const done=status>=200&&status<300, terminal=!transient||r.attempts>=5;
    const finished=now();
    const updateDelivery=stmt(env,`UPDATE ${table} SET state=?,next=?,sent_at=? WHERE subscription=? AND request=? AND generation=? AND attempts=?
      AND EXISTS(SELECT 1 FROM subscriptions WHERE id=? AND secret=?)`,
      done?"sent":terminal?"dead":"pending",finished+30000*2**r.attempts,done?finished:null,
      r.subscription,r.request,r.generation,r.attempts+1,r.subscription,r.secret);
    if(done) {
      // Keep the receipt when its subscription expires, and commit it with the delivery state.
      await env.DB.batch([updateDelivery,stmt(env,`UPDATE requests SET wake_sent_at=?1
        WHERE id=?2 AND wake_generation=?3 AND (wake_sent_at IS NULL OR wake_sent_at>?1)`,
        finished,r.request,r.generation)]);
    } else {
      await updateDelivery.run();
    }
  }));
  return stmt(env,wakeAlarmQuery,now()).first<number>("deadline");
}
