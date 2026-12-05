import {OAuthProvider, getOAuthApi, type OAuthProviderOptions} from "@cloudflare/workers-oauth-provider";
import {Hono} from "hono";
import {z} from "zod";
import {appName,type Env,type Principal,equal,stmt,revoked} from "./model";
import {mcp,bounded} from "./mcp";
import {flush} from "./events";
import {transfer} from "./artifacts";
import {repoSchema} from "./github";

const app=new Hono<{Bindings:Env}>();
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

app.use("/admin/api/*",async(c,next)=>{
  const key=c.req.header("Authorization")??"";
  if(!strong(c.env.ADMIN_KEY)||key.length>300||!await equal(key,"Bearer "+c.env.ADMIN_KEY))
    return c.text("Unauthorized",401,privateHeaders);
  c.header("Cache-Control","no-store");
  c.header("X-Content-Type-Options","nosniff");
  await next();
});
const uuid=z.string().uuid();
app.get("/admin/api/state",async c=>{
  const rows=await c.env.DB.batch([
    c.env.DB.prepare("SELECT id,role,EXISTS(SELECT 1 FROM revoked WHERE client=id) revoked FROM clients"),
    c.env.DB.prepare("SELECT * FROM policy"),
    c.env.DB.prepare("SELECT id,thread,kind,status,created,body,result FROM requests ORDER BY created DESC LIMIT 50"),
    c.env.DB.prepare("SELECT id,owner,thread,expires FROM subscriptions ORDER BY expires DESC LIMIT 50"),
    c.env.DB.prepare("SELECT * FROM artifacts ORDER BY created DESC LIMIT 50"),
    c.env.DB.prepare("SELECT state,COUNT(*) count FROM deliveries GROUP BY state")
  ]);
  const [clients,policy,requests,subscriptions,artifacts,deliveries]=rows.map(r=>r.results);
  return c.json({clients,policy,requests,subscriptions,artifacts,deliveries});
});
async function input(req:Request) {try{return JSON.parse(await bounded(req,8192));}catch{return null;}}
const geminiRedirect=z.string().trim().max(2048).refine(uri=>{
  if(!URL.canParse(uri)) return false;
  const url=new URL(uri);
  return url.origin==="https://oauth-redirect.googleusercontent.com" && !url.username && !url.password &&
    /^\/[ar]\/[^/]+$/.test(url.pathname) && !uri.includes("#");
});
app.post("/admin/api/gemini-client",async c=>{
  if(!originMatches(c.req.raw)) return c.text("请求来源与管理台地址不匹配。",403,privateHeaders);
  const parsed=z.object({redirect_uri:geminiRedirect}).safeParse(await input(c.req.raw));
  if(!parsed.success) return c.text("请填写从 Gemini 复制的完整重定向 URI。",400,privateHeaders);

  const oauth=getOAuthApi(oauthOptions(c.env),c.env);
  // The provider's default confidential client accepts both Basic and POST authentication.
  const {clientId,clientSecret}=await oauth.createClient({clientName:"Gemini",redirectUris:[parsed.data.redirect_uri]});
  try {
    if(!clientSecret) throw new Error("Missing OAuth client secret");
    await stmt(c.env,"INSERT INTO clients(id,role) VALUES(?,?)",clientId,"gemini").run();
  } catch (error) {
    await oauth.deleteClient(clientId).catch(()=>{});
    throw error;
  }
  return c.json({client_id:clientId,client_secret:clientSecret},201,privateHeaders);
});
app.post("/admin/api/policy",async c=>{
  const a=z.object({client:z.string().min(1).max(500),repo:repoSchema,mode:z.enum(["none","read","write"])}).safeParse(await input(c.req.raw));
  if(!a.success) return c.text("Invalid access rule",400);
  const {client,repo,mode}=a.data;
  const r=await stmt(c.env,"SELECT role FROM clients WHERE id=?",client).first<{role:string}>();
  if(r?.role!=="gemini" || await revoked(c.env,client)) return c.text("Active Gemini client required",400);
  if(mode==="none") await stmt(c.env,"DELETE FROM policy WHERE client=? AND repo=?",client,repo.toLowerCase()).run();
  else await stmt(c.env,"INSERT INTO policy VALUES(?,?,?) ON CONFLICT(client,repo) DO UPDATE SET mode=excluded.mode",client,repo.toLowerCase(),mode).run();
  return c.json({ok:true});
});
app.post("/admin/api/revoke",async c=>{
  const a=z.object({client:z.string().min(1).max(500)}).safeParse(await input(c.req.raw));
  if(!a.success || !await stmt(c.env,"SELECT 1 FROM clients WHERE id=?",a.data.client).first()) return c.text("Unknown client",400);
  await c.env.DB.batch([stmt(c.env,"INSERT OR IGNORE INTO revoked VALUES(?)",a.data.client),
    stmt(c.env,"DELETE FROM subscriptions WHERE owner=?",a.data.client),
    stmt(c.env,"DELETE FROM policy WHERE client=?",a.data.client)]);
  return c.json({ok:true});
});
app.get("/admin/api/artifact/:id",async c=>{
  const id=uuid.safeParse(c.req.param("id"));
  if(!id.success) return c.text("Invalid artifact",400);
  const row=await stmt(c.env,"SELECT name FROM artifacts WHERE id=?",id.data).first<{name:string}>();
  const file=row&&await c.env.ARTIFACTS.get(id.data);
  if(!file||!row) return c.text("Not found",404);
  return new Response(file.body,{headers:{...privateHeaders,"Content-Type":"application/octet-stream",
    "Content-Disposition":"attachment; filename*=UTF-8''"+encodeURIComponent(row.name).replace(/'/g,"%27")}});
});
app.delete("/admin/api/artifact/:id",async c=>{
  const id=uuid.safeParse(c.req.param("id"));
  if(!id.success) return c.text("Invalid artifact",400);
  await c.env.ARTIFACTS.delete(id.data);
  await stmt(c.env,"DELETE FROM artifacts WHERE id=?",id.data).run();
  return c.json({ok:true});
});
app.get("/",c=>c.redirect("/admin"));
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
  scheduled:(_event,env,ctx)=>ctx.waitUntil(flush(env))
} satisfies ExportedHandler<Env>;
