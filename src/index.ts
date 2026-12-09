import {OAuthProvider, getOAuthApi, type OAuthProviderOptions} from "@cloudflare/workers-oauth-provider";
import {Hono} from "hono";
import {z} from "zod";
import {appName,type Env,type Principal,Problem,b64,enc,equal,now,stmt,revoked} from "./model";
import {mcp,bounded} from "./mcp";
import {currentDeliveryState,eligibleSubscription,manualWakeCooldownSeconds,wakeRequest} from "./events";
import {flushAndSchedule} from "./wake-scheduler";
import {transfer} from "./artifacts";
import {completeGitHubManifest,createGitHubManifest,deleteManagedGitHubApp,disconnectGitHubInstallation,getGitHubStatus,listAppInstallations,listInstallationRepos,repoSchema,saveManualGitHubApp,verifyAndSaveInstallation} from "./github";

const app=new Hono<{Bindings:Env;Variables:{adminScope:string}}>();
export {WakeScheduler} from "./wake-scheduler";
const html=(s:unknown)=>String(s).replace(/[&<>"']/g,x=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[x]!));
const privateHeaders={"Cache-Control":"no-store","Referrer-Policy":"no-referrer","X-Content-Type-Options":"nosniff","X-Frame-Options":"DENY"};
const originMatches=(req:Request)=>req.headers.get("Origin")===new URL(req.url).origin;
function strong(s:string|undefined):s is string {return Boolean(s&&s.length>=32);}
app.on(["GET","PUT"],"/transfer/:secret",c=>transfer(c.env,c.req.raw,c.req.param("secret")));
app.get("/health",c=>c.json({ok:true}));
app.get("/authorize",async c=>{
  const api=getOAuthApi(oauthOptions(c.env),c.env);
  try {
    const request=await api.parseAuthRequest(c.req.raw);
    if(request.responseType!=="code" || request.codeChallengeMethod!=="S256") return c.text("OAuth code + PKCE S256 required",400);
    const target=await api.describeConsent(request);
    if(new URL(request.redirectUri).protocol!=="https:" && !/^http:\/\/(localhost|127\.0\.0\.1)([:/])/.test(request.redirectUri))
      return c.text("HTTPS OAuth redirect required",400);
    const tx=await api.beginConsent(request);
    for(const [k,v] of Object.entries({
      ...privateHeaders,
      // A native form POST needs its same-origin Origin header for the consent check.
      "Referrer-Policy":"strict-origin",
      "Content-Security-Policy":"default-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
      "Content-Type":"text/html; charset=utf-8"
    })) tx.headers.set(k,v);
    return new Response(`<!doctype html><meta charset=utf-8><title>Authorize ${appName}</title><main>
      <h1>Authorize ${appName}</h1><p>OAuth client: <strong>${html(target.clientName ?? request.clientId)}</strong></p>
      <p>Redirect: <code>${html(request.redirectUri)}</code></p><p>Client ID: <code>${html(request.clientId)}</code></p>
      <p>Only continue if you just started this connection. Use the separate pairing key for that role.</p>
      <form method="post" action="/authorize">
      <input type="hidden" name="handle" value="${html(tx.handle)}">
      <label>Role <select name="role"><option value="gemini">Gemini</option><option value="dot">Dot</option></select></label>
      <label>Pairing key <input required type=password name=key maxlength=256></label>
      <button type=submit>Authorize</button></form></main>`,{headers:tx.headers});
  } catch {return c.text("Invalid OAuth request",400,privateHeaders);}
});
app.post("/authorize",async c=>{
  if(!originMatches(c.req.raw)) return c.text("Origin mismatch",403,privateHeaders);
  try {
    const body=new URLSearchParams(await bounded(c.req.raw,8192));
    const role=body.get("role"), key=body.get("key");
    if(role!=="dot"&&role!=="gemini") return c.text("Invalid role",400);
    const secret=role==="gemini"?c.env.GEMINI_PAIR_KEY:role==="dot"?c.env.DOT_PAIR_KEY:undefined;
    if(!strong(secret)||!key||key.length>256||!await equal(key,secret)||
        secret===c.env.ADMIN_KEY || c.env.DOT_PAIR_KEY===c.env.GEMINI_PAIR_KEY)
      return c.text("Invalid pairing key",403,privateHeaders);
    const api=getOAuthApi(oauthOptions(c.env),c.env);
    const consent=await api.approveConsent(c.req.raw,body.get("handle")??"");
    const client=consent.request.clientId;
    if(await revoked(c.env,client)) return c.text("OAuth client revoked",403,privateHeaders);
    const existing=await stmt(c.env,"SELECT role FROM clients WHERE id=?",client).first<{role:string}>();
    if(existing&&existing.role!==role) return c.text("Client role is already bound",409,privateHeaders);
    await stmt(c.env,"INSERT OR IGNORE INTO clients(id,role) VALUES(?,?)",client,role).run();
    if((await stmt(c.env,"SELECT role FROM clients WHERE id=?",client).first<{role:string}>())?.role!==role)
      return c.text("Client role is already bound",409,privateHeaders);
    const {redirectTo}=await api.completeAuthorization({request:consent.request,userId:"owner",metadata:{role},props:{role,client} satisfies Partial<Principal>,scope:consent.request.scope});
    for(const [k,v] of Object.entries({
      ...privateHeaders,
      "Content-Security-Policy":"default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      "Content-Type":"text/html; charset=utf-8"
    })) consent.headers.set(k,v);
    const target=html(redirectTo);
    // Start a new GET navigation so the form policy does not follow the client's redirect chain.
    return new Response(`<!doctype html><meta charset="utf-8"><title>Authorization approved · ${appName}</title>
      <meta http-equiv="refresh" content="0;url=${target}">
      <main><p>Authorization approved. <a href="${target}" rel="noreferrer">Continue to the connected app</a>.</p></main>`,
      {headers:consent.headers});
  } catch {return c.text("Invalid or expired consent",400,privateHeaders);}
});

const adminCookieName="aglnk_admin", adminSessionTTL=30*86400, adminMaxLifetime=90*86400, adminSlidingWindow=86400;
type AdminSessionRow={key_hash:string;exp:number;abs_exp:number;revoked:number|null};
const sha256Url=async(s:string)=>b64(new Uint8Array(await crypto.subtle.digest("SHA-256",enc.encode(s)))).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,"");
function adminCookieHeader(req:Request,value:string,maxAge:number) {
  const secure=new URL(req.url).protocol==="https:"?"; Secure":"";
  return `${adminCookieName}=${value}; Path=/admin/api; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure}`;
}
function readAdminToken(req:Request):string|null {
  const header=req.headers.get("Cookie");
  if(!header) return null;
  const part=header.split(";").map(s=>s.trim()).find(s=>s.startsWith(adminCookieName+"="));
  if(!part) return null;
  const token=part.slice(adminCookieName.length+1);
  return /^[0-9a-f]{64}$/.test(token)?token:null;
}
async function createAdminSession(env:Env,req:Request,adminKey:string) {
  const token=Array.from(crypto.getRandomValues(new Uint8Array(32)),x=>x.toString(16).padStart(2,"0")).join("");
  const t=Math.floor(now()/1000);
  const hash=await sha256Url(token);
  const keyHash=await sha256Url("aglnk-admin-key:"+adminKey);
  await env.DB.batch([
    stmt(env,"DELETE FROM admin_sessions WHERE exp<=? OR abs_exp<=? OR (revoked IS NOT NULL AND revoked<=?)",t,t,t-3600),
    stmt(env,"INSERT INTO admin_sessions(hash,key_hash,exp,abs_exp,revoked) VALUES(?,?,?,?,NULL)",hash,keyHash,t+adminSessionTTL,t+adminMaxLifetime)
  ]);
  return adminCookieHeader(req,token,adminSessionTTL);
}
async function revokeAdminToken(env:Env,token:string) {
  const hash=await sha256Url(token);
  await stmt(env,"UPDATE admin_sessions SET revoked=? WHERE hash=? AND revoked IS NULL",Math.floor(now()/1000),hash).run();
}
async function verifyAdminSession(env:Env,req:Request,adminKey:string):Promise<{hash:string;token:string;exp:number;absExp:number}|null> {
  const token=readAdminToken(req);
  if(!token) return null;
  const hash=await sha256Url(token);
  const row=await stmt(env,"SELECT key_hash,exp,abs_exp,revoked FROM admin_sessions WHERE hash=?",hash).first<AdminSessionRow>();
  if(!row) return null;
  const t=Math.floor(now()/1000);
  if(row.revoked!==null||row.exp<=t||row.abs_exp<=t) return null;
  if(!await equal(row.key_hash,await sha256Url("aglnk-admin-key:"+adminKey))) {
    await stmt(env,"UPDATE admin_sessions SET revoked=? WHERE hash=? AND revoked IS NULL",t,hash).run();
    return null;
  }
  return {hash,token,exp:row.exp,absExp:row.abs_exp};
}
app.post("/admin/api/login",async c=>{
  if(!originMatches(c.req.raw)) return c.text("Origin mismatch",403,privateHeaders);
  const parsed=z.object({key:z.string().min(1).max(300)}).strict().safeParse(await input(c.req.raw));
  if(!parsed.success||!strong(c.env.ADMIN_KEY)||!await equal(parsed.data.key,c.env.ADMIN_KEY))
    return c.text("Unauthorized",401,privateHeaders);
  const oldToken=readAdminToken(c.req.raw);
  if(oldToken) await revokeAdminToken(c.env,oldToken);
  return c.json({ok:true},200,{...privateHeaders,"Set-Cookie":await createAdminSession(c.env,c.req.raw,c.env.ADMIN_KEY)});
});
app.post("/admin/api/logout",async c=>{
  if(!originMatches(c.req.raw)) return c.text("Origin mismatch",403,privateHeaders);
  const token=readAdminToken(c.req.raw);
  if(token) await revokeAdminToken(c.env,token);
  return c.json({ok:true},200,{...privateHeaders,"Set-Cookie":adminCookieHeader(c.req.raw,"",0)});
});
app.use("/admin/api/*",async(c,next)=>{
  if(c.req.path==="/admin/api/login"||c.req.path==="/admin/api/logout") {await next();return;}
  const reqOrigin=c.req.header("Origin");
  if(reqOrigin!==undefined && reqOrigin!==new URL(c.req.url).origin)
    return c.text("Origin mismatch",403,privateHeaders);
  if(!strong(c.env.ADMIN_KEY)) return c.text("Unauthorized",401,privateHeaders);
  const auth=c.req.header("Authorization")??"";
  const bearerOk=auth.length<=300 && await equal(auth,"Bearer "+c.env.ADMIN_KEY);
  if(bearerOk) {
    c.set("adminScope","bearer");
  } else {
    const session=await verifyAdminSession(c.env,c.req.raw,c.env.ADMIN_KEY);
    if(!session) return c.text("Unauthorized",401,privateHeaders);
    c.set("adminScope","session:"+session.hash);
    if(c.req.method!=="GET" && c.req.method!=="HEAD" && !originMatches(c.req.raw))
      return c.text("Origin mismatch",403,privateHeaders);
    const t=Math.floor(now()/1000);
    if((c.req.method==="GET"||c.req.method==="HEAD") && session.exp-t<adminSessionTTL-adminSlidingWindow) {
      const nextExp=Math.min(session.absExp,t+adminSessionTTL);
      if(nextExp>session.exp) {
        const renewed=await stmt(c.env,
          "UPDATE admin_sessions SET exp=? WHERE hash=? AND revoked IS NULL AND exp=? AND exp>? AND abs_exp>? RETURNING exp",
          nextExp,session.hash,session.exp,t,t).first<{exp:number}>();
        if(renewed) {
          c.header("Set-Cookie",adminCookieHeader(c.req.raw,session.token,Math.max(0,renewed.exp-t)));
        } else {
          const current=await stmt(c.env,"SELECT revoked FROM admin_sessions WHERE hash=?",session.hash).first<{revoked:number|null}>();
          if(!current||current.revoked!==null) return c.text("Unauthorized",401,privateHeaders);
        }
      }
    }
  }
  c.header("Cache-Control","no-store");
  c.header("X-Content-Type-Options","nosniff");
  await next();
});
const uuid=z.string().uuid();
app.get("/admin/api/state",async c=>{
  const rows=await c.env.DB.batch([
    c.env.DB.prepare("SELECT id,role,alias,EXISTS(SELECT 1 FROM revoked WHERE client=id) revoked FROM clients"),
    c.env.DB.prepare("SELECT repo,description,created FROM repos ORDER BY repo ASC"),
    c.env.DB.prepare("SELECT * FROM policy"),
    stmt(c.env,`SELECT r.id,r.client,r.thread,r.parent,r.kind,r.title,
      CASE WHEN r.status='failed' AND r.timed_out_at IS NOT NULL THEN 'timed_out' ELSE r.status END AS status,
      r.created,r.updated,r.body,r.result,r.automatic_wakes,
      CASE WHEN r.status='queued' OR (r.status='failed' AND r.timed_out_at IS NOT NULL)
        THEN EXISTS(SELECT 1 FROM subscriptions s WHERE ${eligibleSubscription}) END AS wake_available,
      CASE WHEN r.status='queued' AND r.wake_sent_at IS NOT NULL THEN 'sent'
      WHEN r.status='queued' THEN COALESCE((
        SELECT COALESCE(${currentDeliveryState},'pending') AS delivery_state FROM subscriptions s
        WHERE ${eligibleSubscription}
        ORDER BY CASE delivery_state WHEN 'sent' THEN 0 WHEN 'dead' THEN 2 ELSE 1 END LIMIT 1
      ),'unavailable') END AS delivery_state
      FROM requests r ORDER BY r.created DESC,r.id DESC LIMIT 50`,now()),
    c.env.DB.prepare("SELECT id,request,report_key,body,created FROM reports WHERE request IN (SELECT id FROM requests ORDER BY created DESC, id DESC LIMIT 50) ORDER BY created DESC, rowid DESC LIMIT 200"),
    c.env.DB.prepare("SELECT id,owner,thread,expires FROM subscriptions ORDER BY expires DESC LIMIT 50"),
    c.env.DB.prepare("SELECT * FROM artifacts ORDER BY created DESC LIMIT 50"),
    c.env.DB.prepare(`SELECT d.state,COUNT(*) count FROM request_deliveries d JOIN requests r ON r.id=d.request
      WHERE d.generation=r.wake_generation AND (d.state!='pending' OR r.status='queued') GROUP BY d.state`),
    c.env.DB.prepare("SELECT status,COUNT(*) count FROM requests WHERE status IN ('queued','running') GROUP BY status")
  ]);
  const [clients,repos,policy,requests,reports,subscriptions,artifacts,deliveries,activeRows]=rows.map(r=>r.results);
  const activeCounts=activeRows as {status:string;count:number}[];
  const queuedCount=activeCounts.find(r=>r.status==="queued")?.count ?? 0;
  const runningCount=activeCounts.find(r=>r.status==="running")?.count ?? 0;
  const active_requests={queued:queuedCount,running:runningCount,total:queuedCount+runningCount};
  const github=await getGitHubStatus(c.env);
  return c.json({clients,repos,policy,requests,reports,subscriptions,artifacts,deliveries,active_requests,github});
});
async function input(req:Request) {try{return JSON.parse(await bounded(req,8192));}catch{return null;}}
const geminiRedirect=z.string().trim().max(2048).refine(uri=>{
  if(!URL.canParse(uri)) return false;
  const url=new URL(uri);
  return url.origin==="https://oauth-redirect.googleusercontent.com" && !url.username && !url.password &&
    /^\/[ar]\/[^/]+$/.test(url.pathname) && !uri.includes("#");
});
const clientAliasSchema=z.string().trim().max(60).refine(s=>s.length===0||/^[^\r\n\x00-\x1f]+$/.test(s));
app.post("/admin/api/gemini-client",async c=>{
  if(!originMatches(c.req.raw)) return c.text("请求来源与管理台地址不匹配。",403,privateHeaders);
  const parsed=z.object({redirect_uri:geminiRedirect,alias:clientAliasSchema.optional()}).strict().safeParse(await input(c.req.raw));
  if(!parsed.success) {
    const aliasBad=parsed.error.issues.some(i=>i.path[0]==="alias");
    return c.text(aliasBad?"别名格式无效（需单行且不超过 60 字）。":"请填写从 Gemini 复制的完整重定向 URI。",400,privateHeaders);
  }

  const alias=parsed.data.alias||null;
  const oauth=getOAuthApi(oauthOptions(c.env),c.env);
  // The provider's default confidential client accepts both Basic and POST authentication.
  const {clientId,clientSecret}=await oauth.createClient({clientName:alias??"Gemini",redirectUris:[parsed.data.redirect_uri]});
  try {
    if(!clientSecret) throw new Error("Missing OAuth client secret");
    await stmt(c.env,"INSERT INTO clients(id,role,alias) VALUES(?,?,?)",clientId,"gemini",alias).run();
  } catch (error) {
    await oauth.deleteClient(clientId).catch(()=>{});
    throw error;
  }
  return c.json({client_id:clientId,client_secret:clientSecret,alias},201,privateHeaders);
});
app.post("/admin/api/client/alias",async c=>{
  const parsed=z.object({client:z.string().min(1).max(500),alias:clientAliasSchema}).strict().safeParse(await input(c.req.raw));
  if(!parsed.success) return c.text("别名格式无效（需单行且不超过 60 字）。",400,privateHeaders);
  const alias=parsed.data.alias||null;
  const updated=await stmt(c.env,"UPDATE clients SET alias=? WHERE id=? RETURNING id",alias,parsed.data.client).first();
  if(!updated) return c.text("Client not found",404,privateHeaders);
  return c.json({ok:true,alias},200,privateHeaders);
});
const repoDescSchema=z.string().trim().max(200).refine(s=>s.length===0||/^[^\r\n\x00-\x1f]+$/.test(s));
app.post("/admin/api/repos",async c=>{
  const parsed=z.object({repo:repoSchema,description:repoDescSchema.optional()}).strict().safeParse(await input(c.req.raw));
  if(!parsed.success) return c.text("仓库格式无效（需 owner/repo，备注单行且不超过 200 字）。",400,privateHeaders);
  const repo=parsed.data.repo.toLowerCase(), description=parsed.data.description||null, created=now();
  const res=await stmt(c.env,"INSERT OR IGNORE INTO repos(repo,description,created) VALUES(?,?,?)",repo,description,created).run();
  if(!res.meta.changes) return c.text("仓库已存在。",409,privateHeaders);
  return c.json({ok:true,repo,description,created},201,privateHeaders);
});
app.post("/admin/api/repos/update",async c=>{
  const parsed=z.object({repo:repoSchema,description:repoDescSchema}).strict().safeParse(await input(c.req.raw));
  if(!parsed.success) return c.text("仓库备注格式无效（需单行且不超过 200 字）。",400,privateHeaders);
  const repo=parsed.data.repo.toLowerCase(), description=parsed.data.description||null;
  const updated=await stmt(c.env,"UPDATE repos SET description=? WHERE repo=? RETURNING repo",description,repo).first();
  if(!updated) return c.text("Repository not found",404,privateHeaders);
  return c.json({ok:true,repo,description},200,privateHeaders);
});
app.post("/admin/api/github/manifest",async c=>{
  const parsed=z.object({
    name:z.string().trim().max(34).refine(s=>s.length===0||/^[A-Za-z0-9 _-]+$/.test(s)).optional(),
    org:z.string().trim().max(39).refine(s=>s.length===0||/^[A-Za-z0-9-]+$/.test(s)).optional()
  }).strict().safeParse(await input(c.req.raw) ?? {});
  if(!parsed.success) return c.text("App 名称或组织名格式无效。",400,privateHeaders);
  try {
    return c.json(await createGitHubManifest(c.env,parsed.data,c.get("adminScope")),200,privateHeaders);
  } catch (err) {
    if(err instanceof Problem) return c.text(err.message,err.code===-32015?503:502,privateHeaders);
    throw err;
  }
});
app.post("/admin/api/github/manifest/complete",async c=>{
  const parsed=z.object({
    code:z.string().regex(/^[A-Za-z0-9_-]{8,128}$/),
    state:z.string().regex(/^[0-9a-f]{32}$/)
  }).strict().safeParse(await input(c.req.raw));
  if(!parsed.success) return c.text("GitHub App 创建回调参数无效。",400,privateHeaders);
  try {
    const github=await completeGitHubManifest(c.env,parsed.data.code,parsed.data.state,c.get("adminScope"));
    return c.json({ok:true,github},200,privateHeaders);
  } catch (err) {
    if(err instanceof Problem) return c.text(err.message,err.code===-32602?400:err.code===-32009?409:502,privateHeaders);
    throw err;
  }
});
app.post("/admin/api/github/app",async c=>{
  let raw:string;
  try {raw=await bounded(c.req.raw,16384);} catch {return c.text("Body too large",413,privateHeaders);}
  let body:unknown=null;
  try {body=JSON.parse(raw);} catch {return c.text("Invalid JSON",400,privateHeaders);}
  const parsed=z.object({
    app_id:z.string().trim().regex(/^\d{1,20}$/),
    private_key:z.string().trim().min(64).max(12000)
  }).strict().safeParse(body);
  if(!parsed.success) return c.text("App ID 或私钥格式无效。",400,privateHeaders);
  try {
    const github=await saveManualGitHubApp(c.env,parsed.data.app_id,parsed.data.private_key);
    return c.json({ok:true,github},200,privateHeaders);
  } catch (err) {
    if(err instanceof Problem) return c.text(err.message,err.code===-32602?400:err.code===-32015?503:502,privateHeaders);
    throw err;
  }
});
app.post("/admin/api/github/app/delete",async c=>{
  const github=await deleteManagedGitHubApp(c.env);
  return c.json({ok:true,github},200,privateHeaders);
});
app.get("/admin/api/github/installations",async c=>{
  try {
    return c.json(await listAppInstallations(c.env),200,privateHeaders);
  } catch (err) {
    if(err instanceof Problem) return c.text(err.message,502,privateHeaders);
    throw err;
  }
});
app.post("/admin/api/github/connect",async c=>{
  const parsed=z.object({installation_id:z.string().regex(/^\d{1,20}$/)}).strict().safeParse(await input(c.req.raw));
  if(!parsed.success) return c.text("无效的 GitHub Installation ID。",400,privateHeaders);
  try {
    const github=await verifyAndSaveInstallation(c.env,parsed.data.installation_id);
    return c.json({ok:true,github},200,privateHeaders);
  } catch (err) {
    if(err instanceof Problem) return c.text(err.message,err.code===-32009?409:502,privateHeaders);
    throw err;
  }
});
app.post("/admin/api/github/disconnect",async c=>{
  const github=await disconnectGitHubInstallation(c.env);
  return c.json({ok:true,github},200,privateHeaders);
});
app.get("/admin/api/github/repos",async c=>{
  try {
    return c.json(await listInstallationRepos(c.env),200,privateHeaders);
  } catch (err) {
    if(err instanceof Problem) return c.text(err.message,502,privateHeaders);
    throw err;
  }
});
app.post("/admin/api/github/import-repos",async c=>{
  let raw:string;
  try {raw=await bounded(c.req.raw,131072);} catch {return c.text("Body too large",413,privateHeaders);}
  let body:unknown=null;
  try {body=JSON.parse(raw);} catch {return c.text("Invalid JSON",400,privateHeaders);}
  const parsed=z.object({
    repos:z.array(z.object({repo:repoSchema,description:repoDescSchema.optional()}).strict()).min(1).max(100)
  }).strict().safeParse(body);
  if(!parsed.success) return c.text("导入仓库列表格式无效。",400,privateHeaders);
  const created=now();
  const seen=new Set<string>();
  const stmts=[];
  for(const item of parsed.data.repos) {
    const repo=item.repo.toLowerCase();
    if(seen.has(repo)) continue;
    seen.add(repo);
    stmts.push(stmt(c.env,"INSERT OR IGNORE INTO repos(repo,description,created) VALUES(?,?,?)",repo,item.description||null,created));
  }
  const results=await c.env.DB.batch(stmts);
  const imported=results.reduce((n,r)=>n+(r.meta.changes?1:0),0);
  return c.json({ok:true,imported,total:seen.size},200,privateHeaders);
});
app.post("/admin/api/repos/delete",async c=>{
  const parsed=z.object({repo:repoSchema}).strict().safeParse(await input(c.req.raw));
  if(!parsed.success) return c.text("Invalid repository",400,privateHeaders);
  const repo=parsed.data.repo.toLowerCase();
  const [delRepo]=await c.env.DB.batch([
    stmt(c.env,"DELETE FROM repos WHERE repo=? RETURNING repo",repo),
    stmt(c.env,"DELETE FROM policy WHERE repo=?",repo)
  ]);
  if(!delRepo.results.length) return c.text("Repository not found",404,privateHeaders);
  return c.json({ok:true,repo},200,privateHeaders);
});
app.post("/admin/api/policy",async c=>{
  const a=z.object({client:z.string().min(1).max(500),repo:repoSchema,mode:z.enum(["none","read","write"])}).strict().safeParse(await input(c.req.raw));
  if(!a.success) return c.text("Invalid access rule",400,privateHeaders);
  const {client,repo,mode}=a.data;
  const normalizedRepo=repo.toLowerCase();
  if(mode==="none") {
    await stmt(c.env,"DELETE FROM policy WHERE client=? AND repo=?",client,normalizedRepo).run();
    return c.json({ok:true},200,privateHeaders);
  }
  const r=await stmt(c.env,"SELECT role FROM clients WHERE id=?",client).first<{role:string}>();
  if(!r || await revoked(c.env,client)) return c.text("Active client required",400,privateHeaders);
  const res=await stmt(
    c.env,
    "INSERT INTO policy(client,repo,mode) SELECT ?,?,? WHERE EXISTS(SELECT 1 FROM repos WHERE repo=?) ON CONFLICT(client,repo) DO UPDATE SET mode=excluded.mode",
    client,normalizedRepo,mode,normalizedRepo
  ).run();
  if(!res.meta.changes) return c.text("Repository not found",404,privateHeaders);
  return c.json({ok:true},200,privateHeaders);
});
app.post("/admin/api/revoke",async c=>{
  const a=z.object({client:z.string().min(1).max(500)}).strict().safeParse(await input(c.req.raw));
  if(!a.success || !await stmt(c.env,"SELECT 1 FROM clients WHERE id=?",a.data.client).first()) return c.text("Unknown client",400,privateHeaders);
  await c.env.DB.batch([stmt(c.env,"INSERT OR IGNORE INTO revoked VALUES(?)",a.data.client),
    stmt(c.env,"DELETE FROM subscriptions WHERE owner=?",a.data.client),
    stmt(c.env,"DELETE FROM policy WHERE client=?",a.data.client)]);
  return c.json({ok:true},200,privateHeaders);
});
app.get("/admin/api/artifact/:id",async c=>{
  const id=uuid.safeParse(c.req.param("id"));
  if(!id.success) return c.text("Invalid artifact",400,privateHeaders);
  const row=await stmt(c.env,"SELECT name FROM artifacts WHERE id=?",id.data).first<{name:string}>();
  const file=row&&await c.env.ARTIFACTS.get(id.data);
  if(!file||!row) return c.text("Not found",404,privateHeaders);
  return new Response(file.body,{headers:{...privateHeaders,"Content-Type":"application/octet-stream",
    "Content-Disposition":"attachment; filename*=UTF-8''"+encodeURIComponent(row.name).replace(/'/g,"%27")}});
});
app.post("/admin/api/request/:id/wake",async c=>{
  const id=uuid.safeParse(c.req.param("id"));
  if(!id.success) return c.text("请求 ID 无效。",400,privateHeaders);
  const outcome=await wakeRequest(c.env,id.data);
  switch(outcome) {
    case "missing": return c.text("请求不存在。",404,privateHeaders);
    case "inactive": return c.text("只有排队中或已超时的请求可以重新唤醒。",409,privateHeaders);
    case "unavailable": return c.text("当前没有可接收该请求的 Dot 订阅。",409,privateHeaders);
    case "cooldown": return c.text(`同一请求的两次手动唤醒需至少间隔 ${manualWakeCooldownSeconds} 秒。`,429,privateHeaders);
  }
  c.executionCtx.waitUntil(flushAndSchedule(c.env,id.data).catch(()=>{}));
  return c.json({ok:true},202,privateHeaders);
});
app.post("/admin/api/request/:id/fail",async c=>{
  const id=uuid.safeParse(c.req.param("id"));
  if(!id.success) return c.text("Invalid request",400,privateHeaders);
  let raw:string;
  try {raw=await bounded(c.req.raw,8192);} catch {return c.text("Body too large",413,privateHeaders);}
  let body:unknown={};
  if(raw.trim()) {
    try {body=JSON.parse(raw);} catch {return c.text("Invalid JSON",400,privateHeaders);}
  }
  const parsed=z.object({reason:z.string().trim().min(1).max(500).optional()}).strict().safeParse(body);
  if(!parsed.success) return c.text("Invalid reason",400,privateHeaders);
  const updated=await stmt(c.env,"UPDATE requests SET status='failed',result=?,updated=? WHERE id=? AND status IN ('queued','running') RETURNING id",
    parsed.data.reason??"Marked failed by admin",now(),id.data).first();
  if(!updated) {
    const exists=await stmt(c.env,"SELECT 1 FROM requests WHERE id=?",id.data).first();
    return c.text(exists?"Request is already closed":"Request not found",exists?409:404,privateHeaders);
  }
  return c.json({ok:true},200,privateHeaders);
});
app.delete("/admin/api/artifact/:id",async c=>{
  const id=uuid.safeParse(c.req.param("id"));
  if(!id.success) return c.text("Invalid artifact",400,privateHeaders);
  await c.env.ARTIFACTS.delete(id.data);
  await stmt(c.env,"DELETE FROM artifacts WHERE id=?",id.data).run();
  return c.json({ok:true},200,privateHeaders);
});
app.get("/",c=>c.redirect("/admin"));
app.get("/admin/github/manifest/callback",c=>{
  const code=c.req.query("code")??"", state=c.req.query("state")??"";
  if(!/^[A-Za-z0-9_-]{8,128}$/.test(code) || !/^[0-9a-f]{32}$/.test(state))
    return c.text("Invalid GitHub manifest callback",400,privateHeaders);
  const qs=new URLSearchParams({github_manifest_code:code,github_manifest_state:state}).toString();
  return new Response(null,{status:302,headers:{...privateHeaders,Location:`/admin?${qs}`}});
});
app.get("/admin/github/callback",c=>{
  const instId=c.req.query("installation_id")??"";
  if(!/^\d{1,20}$/.test(instId)) return c.text("Invalid GitHub installation_id",400,privateHeaders);
  return new Response(null,{status:302,headers:{...privateHeaders,Location:`/admin?github_installation_id=${instId}`}});
});
app.get("/admin",c=>c.env.ASSETS.fetch(new Request(new URL("/index.html",c.req.url))));
app.get("/assets/*",c=>c.env.ASSETS.fetch(c.req.raw));
app.onError((_err,c)=>c.text("Internal error",500,privateHeaders));

const oauthOptions=(env:Env):OAuthProviderOptions<Env>=>({
  resourceMetadata:{resource:env.PUBLIC_ORIGIN+"/mcp",resource_name:appName},
  apiRoute:"/mcp",
  apiHandler:{fetch:(request,env,ctx)=>mcp(request,env,ctx,ctx.props as Principal)},
  defaultHandler:{fetch:(request,env,ctx)=>app.fetch(request,env,ctx)},
  authorizeEndpoint:"/authorize",tokenEndpoint:"/token",clientRegistrationEndpoint:"/register",
  accessTokenTTL:3600,refreshTokenTTL:604800,scopesSupported:["mcp"]
});
export default {
  fetch:(request,env,ctx)=>{
    if(new URL(request.url).origin!==env.PUBLIC_ORIGIN) return new Response("Use the configured origin",{status:421});
    return new OAuthProvider(oauthOptions(env)).fetch(request,env,ctx);
  },
  scheduled:(_event,env,ctx)=>ctx.waitUntil(flushAndSchedule(env))
} satisfies ExportedHandler<Env>;
