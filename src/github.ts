import {z} from "zod";
import {b64, enc, unb64, now, stmt, type Env, type Principal, Problem} from "./model";

const repoSchema=z.string().regex(/^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/).max(150).refine(s=>!s.split("/").some(x=>x==="."||x===".."));
const ref=z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_./-]*$/).max(128).refine(s=>!s.includes("..")&&!s.includes("//")&&!s.endsWith("/"));
const branch=ref.refine(s=>s.startsWith("aglnk/")&&s.length>6);
const path=z.string().max(500).refine(s=>s.split("/").every(x=>!!x&&x!=="."&&x!==".."&&!/[\\\x00-\x1f]/.test(x)));
const allowedPath=(p:string)=>!/^\.github(\/|$)/i.test(p);
function hasPathConflict(paths:string[]) {
  const seen=new Set(paths);
  if(seen.size!==paths.length) return true;
  for(const p of paths) {
    for(let i=p.indexOf("/");i!==-1;i=p.indexOf("/",i+1)) if(seen.has(p.slice(0,i))) return true;
  }
  return false;
}
const sha=z.string().regex(/^[0-9a-f]{40}$/);
const title=z.string().min(1).max(200);
export const githubTools=[
  ["github_list_repos","List repositories allowed for this client.",z.object({}),false],
  ["github_list_branches","List the first 50 branches.",z.object({repo:repoSchema}),false],
  ["github_get_file","Read a small file or directory from an authorized repository.",z.object({repo:repoSchema,path:path.optional(),ref:ref.optional()}),false],
  ["github_search_code","Search within one authorized repository.",z.object({repo:repoSchema,query:z.string().regex(/^[\p{L}\p{N}_. -]+$/u).min(1).max(100)}),false],
  ["github_get_commit","Read a commit by exact SHA.",z.object({repo:repoSchema,sha}),false],
  ["github_get_diff","Compare from one exact SHA to another.",z.object({repo:repoSchema,base:sha,head:sha}),false],
  ["github_get_pr_diff","Read a pull request diff.",z.object({repo:repoSchema,number:z.number().int().positive()}),false],
  ["github_create_branch","Create an aglnk/ branch from an exact SHA.",z.object({repo:repoSchema,branch,sha}),true],
  ["github_write_file","Create or update a single file on an aglnk/ branch (supply its previous blob SHA when updating).",
    z.object({repo:repoSchema,branch,path,blob_sha:sha.optional(),message:title,text:z.string().max(40000)}),true],
  ["github_push_files","Atomically commit up to 12 small text files on an aglnk/ branch (defaults to mode 100644; pass 100755 to preserve executable scripts). Reject if the expected branch head changed.",
    z.object({repo:repoSchema,branch,expected_sha:sha,message:title,files:z.array(z.object({path,text:z.string().max(20000),mode:z.enum(["100644","100755"]).optional()})).min(1).max(12)}),true],
  ["github_create_pr","Open a pull request from an aglnk/ branch in this repository.",
    z.object({repo:repoSchema,branch,base:ref,title,body:z.string().max(5000)}),true],
  ["github_list_issues","List the first 30 open issues.",z.object({repo:repoSchema}),false],
  ["github_create_issue","Create an issue in an authorized repository.",
    z.object({repo:repoSchema,title,body:z.string().max(5000)}),true],
] as const;
export {repoSchema};
const base64url=(x:Uint8Array)=>b64(x).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,"");
const nullable=(v:unknown)=>v === undefined ? {} : v;
async function githubRequest(endpoint:string,token:string,options:RequestInit={},maxBytes=100_000) {
  const response=await fetch("https://api.github.com"+endpoint,{...options,redirect:"manual",
    headers:{"Authorization":"Bearer "+token,"User-Agent":"aglnk","Accept":"application/vnd.github+json",
      "Content-Type":"application/json","X-GitHub-Api-Version":"2022-11-28",...options.headers},signal:AbortSignal.timeout(10000)});
  if (!response.ok) {
    await response.body?.cancel();
    throw new Problem(-32020,"GitHub returned HTTP "+response.status);
  }
  const reader=response.body?.getReader(), decoder=new TextDecoder();
  let bytes=0,output="";
  try {
    while(reader) {
      const {value,done}=await reader.read();
      if(done) break;
      bytes+=value.length;
      if(bytes>maxBytes) throw new Problem(-32020,"GitHub response is too large; use a smaller file or narrower query");
      output+=decoder.decode(value,{stream:true});
    }
    output+=decoder.decode();
  } finally {await reader?.cancel().catch(()=>{});}
  return (response.headers.get("content-type")?.includes("json") ? JSON.parse(output) : output) as unknown;
}
function derLen(n:number):number[] {
  if(n<128) return [n];
  const bytes:number[]=[];
  let v=n;
  while(v>0){bytes.unshift(v&0xff);v>>=8;}
  return [0x80|bytes.length,...bytes];
}
function pkcs1ToPkcs8(pkcs1:Uint8Array):Uint8Array<ArrayBuffer> {
  const version=[0x02,0x01,0x00];
  const algId=[0x30,0x0d,0x06,0x09,0x2a,0x86,0x48,0x86,0xf7,0x0d,0x01,0x01,0x01,0x05,0x00];
  const octHeader=[0x04,...derLen(pkcs1.length)];
  const bodyLen=version.length+algId.length+octHeader.length+pkcs1.length;
  const seqHeader=[0x30,...derLen(bodyLen)];
  const out=new Uint8Array(new ArrayBuffer(seqHeader.length+bodyLen));
  let off=0;
  for(const part of [seqHeader,version,algId,octHeader,pkcs1]) {out.set(part,off);off+=part.length;}
  return out;
}
async function importRsaPrivateKey(pem:string) {
  const trimmed=pem.trim();
  const isPkcs8=trimmed.startsWith("-----BEGIN PRIVATE KEY-----");
  const isPkcs1=trimmed.startsWith("-----BEGIN RSA PRIVATE KEY-----");
  if(!isPkcs8 && !isPkcs1) throw new Problem(-32020,"GitHub App private key must be PEM (PKCS#1 or PKCS#8)");
  let raw:Uint8Array<ArrayBuffer>;
  try {raw=unb64(trimmed.replace(/-----[^-]+-----|\s/g,""));} catch {throw new Problem(-32020,"Invalid GitHub App private key");}
  const der=isPkcs1 ? pkcs1ToPkcs8(raw) : raw;
  try {
    return await crypto.subtle.importKey("pkcs8",der,{name:"RSASSA-PKCS1-v1_5",hash:"SHA-256"},false,["sign"]);
  } catch {
    throw new Problem(-32020,"Invalid GitHub App private key");
  }
}
async function signJwtWith(appId:string,pem:string) {
  const key=await importRsaPrivateKey(pem);
  const t=Math.floor(Date.now()/1000);
  const jwt=base64url(enc.encode(JSON.stringify({alg:"RS256",typ:"JWT"})))+"."+base64url(enc.encode(JSON.stringify({iat:t-60,exp:t+480,iss:appId})));
  return jwt+"."+base64url(new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5",key,enc.encode(jwt))));
}
function hasEncryptionKey(env:Env) {
  try {return Boolean(env.WEBHOOK_ENCRYPTION_KEY && unb64(env.WEBHOOK_ENCRYPTION_KEY).length===32);} catch {return false;}
}
async function appCryptoKey(env:Env) {
  if(!hasEncryptionKey(env)) throw new Problem(-32015,"WEBHOOK_ENCRYPTION_KEY 未配置（需 32 字节 Base64），无法加密保存 GitHub App 私钥。","not_configured");
  return crypto.subtle.importKey("raw",unb64(env.WEBHOOK_ENCRYPTION_KEY!),"AES-GCM",false,["encrypt","decrypt"]);
}
async function sealAppKey(env:Env,appId:string,pem:string) {
  const iv=crypto.getRandomValues(new Uint8Array(12));
  const ct=await crypto.subtle.encrypt({name:"AES-GCM",iv,additionalData:enc.encode("github-app:"+appId)},await appCryptoKey(env),enc.encode(pem));
  return b64(iv)+"."+b64(new Uint8Array(ct));
}
async function unsealAppKey(env:Env,appId:string,sealed:string) {
  const [iv,data]=sealed.split(".");
  if(!iv||!data) throw new Problem(-32020,"Stored GitHub App key is corrupted");
  try {
    const pt=await crypto.subtle.decrypt({name:"AES-GCM",iv:unb64(iv),additionalData:enc.encode("github-app:"+appId)},await appCryptoKey(env),unb64(data));
    return new TextDecoder().decode(pt);
  } catch {
    throw new Problem(-32020,"Failed to decrypt stored GitHub App private key");
  }
}
async function sha256Hex(value:string) {
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",enc.encode(value))),x=>x.toString(16).padStart(2,"0")).join("");
}
type StoredAppRow={app_id:string;app_slug:string|null;app_name:string|null;html_url:string|null;private_key_enc:string;updated:number};
async function readStoredApp(env:Env):Promise<StoredAppRow|null> {
  return await stmt(env,"SELECT app_id,app_slug,app_name,html_url,private_key_enc,updated FROM github_app WHERE id=1").first<StoredAppRow>();
}
async function resolveGitHubApp(env:Env):Promise<{appId:string;pem:string;source:"db"|"env"}|null> {
  const row=await readStoredApp(env);
  if(row) return {appId:row.app_id,pem:await unsealAppKey(env,row.app_id,row.private_key_enc),source:"db"};
  if(env.GITHUB_APP_ID && env.GITHUB_PRIVATE_KEY) return {appId:env.GITHUB_APP_ID,pem:env.GITHUB_PRIVATE_KEY,source:"env"};
  return null;
}
async function signAppJwt(env:Env) {
  const app=await resolveGitHubApp(env);
  if(!app) throw new Problem(-32020,"GitHub App not configured");
  return signJwtWith(app.appId,app.pem);
}
type StoredGitHubRow={installation_id:string;account_login:string|null;account_type:string|null;app_slug:string|null;html_url:string|null;updated:number;app_id:string|null};
async function readStoredConnection(env:Env):Promise<StoredGitHubRow|null> {
  return await stmt(env,"SELECT installation_id,account_login,account_type,app_slug,html_url,updated,app_id FROM github_connection WHERE id=1").first<StoredGitHubRow>();
}
function activeAppIdFrom(storedApp:StoredAppRow|null,env:Env):string|null {
  if(storedApp) return storedApp.app_id;
  if(env.GITHUB_APP_ID && env.GITHUB_PRIVATE_KEY) return env.GITHUB_APP_ID;
  return null;
}
function connectionMatchesApp(row:StoredGitHubRow|null,activeAppId:string|null):row is StoredGitHubRow {
  return Boolean(row && /^\d+$/.test(row.installation_id) && activeAppId && (!row.app_id || row.app_id===activeAppId));
}
async function resolveInstallationId(env:Env):Promise<{installationId:string;source:"db"|"env"}|null> {
  const [storedApp,row]=await Promise.all([readStoredApp(env),readStoredConnection(env)]);
  const activeAppId=activeAppIdFrom(storedApp,env);
  if(connectionMatchesApp(row,activeAppId)) return {installationId:row.installation_id,source:"db"};
  if(!storedApp && env.GITHUB_INSTALLATION_ID && /^\d+$/.test(env.GITHUB_INSTALLATION_ID))
    return {installationId:env.GITHUB_INSTALLATION_ID,source:"env"};
  return null;
}
export async function getGitHubStatus(env:Env) {
  const [storedApp,row]=await Promise.all([readStoredApp(env),readStoredConnection(env)]);
  const envAppConfigured=Boolean(env.GITHUB_APP_ID && env.GITHUB_PRIVATE_KEY);
  const appSource=storedApp ? ("db" as const) : envAppConfigured ? ("env" as const) : null;
  const appConfigured=appSource!==null;
  const activeAppId=activeAppIdFrom(storedApp,env);
  const validConn=connectionMatchesApp(row,activeAppId) ? row : null;
  const appSlug=storedApp?.app_slug ?? validConn?.app_slug ?? null;
  const installUrl=appSlug ? `https://github.com/apps/${encodeURIComponent(appSlug)}/installations/new` : null;
  const base={
    app_configured:appConfigured,
    app_source:appSource,
    app_id:activeAppId,
    app_name:storedApp?.app_name ?? null,
    app_slug:appSlug,
    app_html_url:storedApp?.html_url ?? null,
    install_url:installUrl,
    can_manage_app:hasEncryptionKey(env)
  };
  if(validConn) {
    return {
      ...base,
      connected:appConfigured,
      source:"db" as const,
      installation_id:validConn.installation_id,
      account_login:validConn.account_login,
      account_type:validConn.account_type,
      html_url:validConn.html_url,
      updated:validConn.updated
    };
  }
  const envId=!storedApp && env.GITHUB_INSTALLATION_ID && /^\d+$/.test(env.GITHUB_INSTALLATION_ID) ? env.GITHUB_INSTALLATION_ID : null;
  return {
    ...base,
    connected:Boolean(appConfigured && envId),
    source:envId ? ("env" as const) : null,
    installation_id:envId,
    account_login:null,
    account_type:null,
    html_url:null,
    updated:null
  };
}
export async function createGitHubManifest(env:Env,opts:{name?:string;org?:string},sessionScope:string) {
  if(!hasEncryptionKey(env)) throw new Problem(-32015,"WEBHOOK_ENCRYPTION_KEY 未配置（需 32 字节 Base64），无法加密保存 GitHub App 私钥。","not_configured");
  const state=Array.from(crypto.getRandomValues(new Uint8Array(16)),x=>x.toString(16).padStart(2,"0")).join("");
  const hash=await sha256Hex(state), t=now();
  await env.DB.batch([
    stmt(env,"INSERT OR IGNORE INTO github_settings_meta(id,version) VALUES(1,1)"),
    stmt(env,"DELETE FROM github_manifest_states WHERE expires<=?",t),
    stmt(
      env,
      `INSERT INTO github_manifest_states(hash,session_scope,status,settings_version,expires)
       SELECT ?,?,'pending',version,? FROM github_settings_meta WHERE id=1`,
      hash,sessionScope,t+600_000
    )
  ]);
  const appNameStr=(opts.name?.trim()||`Aglnk-${state.slice(0,6)}`).slice(0,34);
  const manifest={
    name:appNameStr,
    url:env.PUBLIC_ORIGIN,
    setup_url:env.PUBLIC_ORIGIN+"/admin/github/callback",
    redirect_url:env.PUBLIC_ORIGIN+"/admin/github/manifest/callback",
    public:false,
    default_permissions:{contents:"write",pull_requests:"write",issues:"write",metadata:"read"}
  };
  const org=opts.org?.trim();
  const actionUrl=org
    ? `https://github.com/organizations/${encodeURIComponent(org)}/settings/apps/new?state=${state}`
    : `https://github.com/settings/apps/new?state=${state}`;
  return {action_url:actionUrl,manifest:JSON.stringify(manifest)};
}
export async function completeGitHubManifest(env:Env,code:string,state:string,sessionScope:string) {
  if(!/^[A-Za-z0-9_-]{8,128}$/.test(code) || !/^[0-9a-f]{32}$/.test(state))
    throw new Problem(-32602,"Invalid GitHub manifest callback parameters");
  const hash=await sha256Hex(state), t=now();
  const claimed=await stmt(
    env,
    `UPDATE github_manifest_states SET status='converting'
     WHERE hash=? AND session_scope=? AND status='pending' AND expires>?
       AND settings_version=(SELECT version FROM github_settings_meta WHERE id=1)
     RETURNING settings_version`,
    hash,sessionScope,t
  ).first<{settings_version:number}>();
  if(!claimed) {
    const existing=await stmt(env,"SELECT status,session_scope,expires FROM github_manifest_states WHERE hash=?",hash)
      .first<{status:string;session_scope:string;expires:number}>();
    if(existing && existing.session_scope===sessionScope && existing.expires>t && existing.status==="converting")
      throw new Problem(-32009,"GitHub App 创建正在处理中，请稍候。","in_progress");
    throw new Problem(-32602,"GitHub App 创建会话已过期或无效，请重新发起一键创建。");
  }
  let response:Response;
  try {
    response=await fetch("https://api.github.com/app-manifests/"+encodeURIComponent(code)+"/conversions",{
      method:"POST",redirect:"manual",signal:AbortSignal.timeout(10000),
      headers:{"User-Agent":"aglnk","Accept":"application/vnd.github+json","X-GitHub-Api-Version":"2022-11-28"}
    });
  } catch {
    // Ambiguous network outcome: do not revert to pending to prevent blind retries.
    await stmt(env,"UPDATE github_manifest_states SET status='failed' WHERE hash=? AND status='converting'",hash).run().catch(()=>{});
    throw new Problem(-32020,"GitHub manifest conversion request failed; please restart setup if needed");
  }
  if(!response.ok) {
    await response.body?.cancel();
    if(response.status>=500 && response.status<=504) {
      await stmt(env,"UPDATE github_manifest_states SET status='pending' WHERE hash=? AND status='converting'",hash).run().catch(()=>{});
    } else {
      await stmt(env,"UPDATE github_manifest_states SET status='failed' WHERE hash=? AND status='converting'",hash).run().catch(()=>{});
    }
    throw new Problem(-32020,"GitHub manifest conversion returned HTTP "+response.status);
  }
  const failConverting=()=>stmt(env,"UPDATE github_manifest_states SET status='failed' WHERE hash=? AND status='converting'",hash).run().catch(()=>{});
  try {
    let data:{id?:number;slug?:string;name?:string;html_url?:string;pem?:string};
    try {
      data=await response.json() as {id?:number;slug?:string;name?:string;html_url?:string;pem?:string};
    } catch {
      throw new Problem(-32020,"GitHub manifest conversion returned invalid JSON");
    }
    if(!data || typeof data.id!=="number" || typeof data.pem!=="string" || !data.pem)
      throw new Problem(-32020,"GitHub did not return App ID and private key");
    const appId=String(data.id);
    await importRsaPrivateKey(data.pem);
    const sealed=await sealAppKey(env,appId,data.pem);
    const updated=now();
    const expectedVersion=claimed.settings_version;
    const batchRes=await env.DB.batch([
      stmt(
        env,
        `INSERT INTO github_app(id,app_id,app_slug,app_name,html_url,private_key_enc,updated)
         SELECT 1,?,?,?,?,?,?
         WHERE EXISTS(SELECT 1 FROM github_settings_meta WHERE id=1 AND version=?)
           AND EXISTS(SELECT 1 FROM github_manifest_states WHERE hash=? AND status='converting' AND settings_version=?)
         ON CONFLICT(id) DO UPDATE SET
           app_id=excluded.app_id,app_slug=excluded.app_slug,app_name=excluded.app_name,
           html_url=excluded.html_url,private_key_enc=excluded.private_key_enc,updated=excluded.updated
         RETURNING app_id`,
        appId,data.slug??null,data.name??null,data.html_url??null,sealed,updated,expectedVersion,hash,expectedVersion
      ),
      stmt(
        env,
        `DELETE FROM github_connection WHERE id=1
         AND EXISTS(SELECT 1 FROM github_settings_meta WHERE id=1 AND version=?)
         AND EXISTS(SELECT 1 FROM github_manifest_states WHERE hash=? AND status='converting' AND settings_version=?)`,
        expectedVersion,hash,expectedVersion
      ),
      stmt(
        env,
        `UPDATE github_manifest_states SET status='completed'
         WHERE hash=? AND status='converting' AND settings_version=?
           AND EXISTS(SELECT 1 FROM github_settings_meta WHERE id=1 AND version=?)
         RETURNING hash`,
        hash,expectedVersion,expectedVersion
      ),
      stmt(
        env,
        `UPDATE github_settings_meta SET version=version+1
         WHERE id=1 AND version=?
           AND EXISTS(SELECT 1 FROM github_manifest_states WHERE hash=? AND status='completed' AND settings_version=?)
         RETURNING version`,
        expectedVersion,hash,expectedVersion
      )
    ]);
    if(!batchRes[0].results.length || !batchRes[2].results.length || !batchRes[3].results.length) {
      await failConverting();
      throw new Problem(-32009,"GitHub App 创建会话已过期或设置已被更新，本次回调未写入，请重新发起。","settings_changed");
    }
    return getGitHubStatus(env);
  } catch (err) {
    await failConverting();
    if(err instanceof Problem) throw err;
    throw new Problem(-32020,"Failed to finalize GitHub App manifest");
  }
}
export async function saveManualGitHubApp(env:Env,appId:string,pem:string) {
  if(!/^\d{1,20}$/.test(appId)) throw new Problem(-32602,"Invalid GitHub App ID");
  const signed=await signJwtWith(appId,pem);
  const appInfo=await githubRequest("/app",signed) as {id?:number;slug?:string;name?:string;html_url?:string};
  if(appInfo.id && String(appInfo.id)!==appId) throw new Problem(-32020,"GitHub App ID does not match private key");
  const sealed=await sealAppKey(env,appId,pem.trim());
  const prev=await readStoredApp(env);
  const updated=now();
  const stmts=[
    stmt(env,"INSERT OR IGNORE INTO github_settings_meta(id,version) VALUES(1,1)"),
    stmt(env,"UPDATE github_settings_meta SET version=version+1 WHERE id=1"),
    stmt(env,"UPDATE github_manifest_states SET status='failed' WHERE status IN ('pending','converting')"),
    stmt(
      env,
      `INSERT INTO github_app(id,app_id,app_slug,app_name,html_url,private_key_enc,updated)
       VALUES(1,?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET
         app_id=excluded.app_id,app_slug=excluded.app_slug,app_name=excluded.app_name,
         html_url=excluded.html_url,private_key_enc=excluded.private_key_enc,updated=excluded.updated`,
      appId,appInfo.slug??null,appInfo.name??null,appInfo.html_url??null,sealed,updated
    )
  ];
  if(!prev || prev.app_id!==appId) stmts.push(stmt(env,"DELETE FROM github_connection WHERE id=1"));
  await env.DB.batch(stmts);
  return getGitHubStatus(env);
}
export async function deleteManagedGitHubApp(env:Env) {
  await env.DB.batch([
    stmt(env,"INSERT OR IGNORE INTO github_settings_meta(id,version) VALUES(1,1)"),
    stmt(env,"UPDATE github_settings_meta SET version=version+1 WHERE id=1"),
    stmt(env,"UPDATE github_manifest_states SET status='failed' WHERE status IN ('pending','converting')"),
    stmt(env,"DELETE FROM github_app WHERE id=1"),
    stmt(env,"DELETE FROM github_connection WHERE id=1")
  ]);
  return getGitHubStatus(env);
}
export async function listAppInstallations(env:Env) {
  const signed=await signAppJwt(env);
  const [appInfo,rawInstalls]=await Promise.all([
    githubRequest("/app",signed) as Promise<{slug?:string;name?:string;html_url?:string}>,
    githubRequest("/app/installations?per_page=30",signed,{},250_000) as Promise<Array<{id:number;account?:{login?:string;type?:string};html_url?:string;repository_selection?:string}>>
  ]);
  const slug=appInfo.slug??null;
  return {
    app:{
      slug,
      name:appInfo.name??null,
      html_url:appInfo.html_url??null,
      install_url:slug?`https://github.com/apps/${encodeURIComponent(slug)}/installations/new`:null
    },
    installations:(Array.isArray(rawInstalls)?rawInstalls:[]).map(inst=>({
      id:String(inst.id),
      account_login:inst.account?.login??null,
      account_type:inst.account?.type??null,
      html_url:inst.html_url??null,
      repository_selection:inst.repository_selection??null
    }))
  };
}
export async function verifyAndSaveInstallation(env:Env,installationId:string) {
  if(!/^\d+$/.test(installationId)) throw new Problem(-32602,"Invalid installation ID");
  const app=await resolveGitHubApp(env);
  if(!app) throw new Problem(-32020,"GitHub App not configured");
  const signed=await signJwtWith(app.appId,app.pem);
  const [appInfo,inst]=await Promise.all([
    githubRequest("/app",signed) as Promise<{slug?:string}>,
    githubRequest("/app/installations/"+installationId,signed) as Promise<{id:number;account?:{login?:string;type?:string};html_url?:string}>
  ]);
  if(String(inst.id)!==installationId) throw new Problem(-32020,"Installation ID mismatch");
  const updated=now();
  const guardSql=app.source==="db"
    ? "WHERE EXISTS(SELECT 1 FROM github_app WHERE id=1 AND app_id=?)"
    : "WHERE NOT EXISTS(SELECT 1 FROM github_app WHERE id=1)";
  const params:unknown[]=[
    installationId,inst.account?.login??null,inst.account?.type??null,appInfo.slug??null,inst.html_url??null,updated,app.appId,
    ...(app.source==="db"?[app.appId]:[])
  ];
  const res=await stmt(
    env,
    `INSERT INTO github_connection(id,installation_id,account_login,account_type,app_slug,html_url,updated,app_id)
     SELECT 1,?,?,?,?,?,?,? ${guardSql}
     ON CONFLICT(id) DO UPDATE SET
       installation_id=excluded.installation_id,
       account_login=excluded.account_login,
       account_type=excluded.account_type,
       app_slug=excluded.app_slug,
       html_url=excluded.html_url,
       updated=excluded.updated,
       app_id=excluded.app_id`,
    ...params
  ).run();
  if(!res.meta.changes) throw new Problem(-32009,"GitHub App 已切换，请重新绑定安装。","app_changed");
  return getGitHubStatus(env);
}
export async function disconnectGitHubInstallation(env:Env) {
  await stmt(env,"DELETE FROM github_connection WHERE id=1").run();
  return getGitHubStatus(env);
}
export async function listInstallationRepos(env:Env) {
  const resolved=await resolveInstallationId(env);
  if(!resolved) throw new Problem(-32020,"GitHub App installation not connected");
  const signed=await signAppJwt(env);
  const tokenRes=await githubRequest("/app/installations/"+resolved.installationId+"/access_tokens",signed,{
    method:"POST",body:JSON.stringify({permissions:{metadata:"read"}})
  }) as {token?:string};
  if(!tokenRes.token) throw new Problem(-32020,"GitHub did not issue an installation token");
  const data=await githubRequest("/installation/repositories?per_page=100",tokenRes.token,{},1_000_000) as {
    total_count?:number;
    repositories?:Array<{full_name?:string;private?:boolean;description?:string|null;html_url?:string;default_branch?:string}>;
  };
  const existingRows=(await stmt(env,"SELECT repo FROM repos").all<{repo:string}>()).results;
  const existingSet=new Set(existingRows.map(r=>r.repo.toLowerCase()));
  const repos=(Array.isArray(data.repositories)?data.repositories:[])
    .filter(r=>typeof r.full_name==="string" && repoSchema.safeParse(r.full_name).success)
    .map(r=>{
      const normalized=r.full_name!.toLowerCase();
      return {
        repo:normalized,
        full_name:r.full_name!,
        private:Boolean(r.private),
        description:r.description?r.description.replace(/[\r\n\x00-\x1f]+/g," ").trim().slice(0,200):null,
        html_url:r.html_url??null,
        default_branch:r.default_branch??null,
        already_added:existingSet.has(normalized)
      };
    });
  return {
    installation_id:resolved.installationId,
    total_count:typeof data.total_count==="number"?data.total_count:repos.length,
    repositories:repos
  };
}
async function token(env:Env,repo:string,write:boolean,area:"contents"|"pull_requests"|"issues",search=false) {
  const resolved=await resolveInstallationId(env);
  if(!resolved) throw new Problem(-32020,"GitHub App not configured");
  const signed=await signAppJwt(env);
  // Verify installation ownership before requesting a single-repository token.
  const app=await githubRequest("/repos/"+repo+"/installation",signed) as {id:number};
  if(String(app.id)!==resolved.installationId) throw new Problem(-32020,"Repository is not in the configured installation");
  const data=await githubRequest("/app/installations/"+resolved.installationId+"/access_tokens",signed,{
    method:"POST",body:JSON.stringify({repositories:[repo.split("/")[1]],permissions:{[area]:write?"write":"read",...(search?{contents:"read"}:{})}})
  }) as {token?:string};
  if(!data.token) throw new Problem(-32020,"GitHub did not issue an installation token");
  return data.token;
}
export async function githubCall(env:Env,p:Principal,key:string,a:Record<string,unknown>,write:boolean) {
  if(key==="github_list_repos") return (await stmt(env,"SELECT repo,mode FROM policy WHERE client=? ORDER BY repo LIMIT 100",p.client).all()).results;
  const repo=repoSchema.parse(a.repo).toLowerCase();
  const grant=await stmt(env,"SELECT mode FROM policy WHERE client=? AND repo=?",p.client,repo).first<{mode:string}>();
  if(!grant||(write&&grant.mode!=="write")) throw new Problem(-32003,"GitHub operation not authorized");
  const str=(field:string)=>String(a[field]??"");
  const repoPath="/repos/"+repo;
  const area=key.includes("_pr")?"pull_requests":key.includes("_issue")?"issues":"contents";
  const gh=await token(env,repo,write,area,key==="github_search_code");
  const get=(p:string,options?:RequestInit)=>githubRequest(repoPath+p,gh,options);
  const send=(p:string,body:unknown,method="POST")=>get(p,{method,body:JSON.stringify(body)});
  const filepath=()=>str("path").split("/").map(encodeURIComponent).join("/");
  switch(key) {
    case "github_list_branches":return get("/branches?per_page=50");
    case "github_get_file":return get("/contents/"+filepath()+(a.ref?"?ref="+encodeURIComponent(str("ref")):""));
    case "github_search_code":return githubRequest("/search/code?per_page=20&q="+encodeURIComponent(str("query")+" repo:"+repo),gh);
    case "github_get_commit":return get("/commits/"+str("sha"));
    case "github_get_diff":return get("/compare/"+str("base")+"..."+str("head"),{headers:{"Accept":"application/vnd.github.diff"}});
    case "github_get_pr_diff":return get("/pulls/"+str("number"),{headers:{"Accept":"application/vnd.github.diff"}});
    case "github_create_branch":return send("/git/refs",{ref:"refs/heads/"+str("branch"),sha:a.sha});
    case "github_write_file": {
      if(!allowedPath(str("path"))) throw new Problem(-32003,"Workflow and GitHub configuration changes are disabled");
      return send("/contents/"+filepath(),{branch:a.branch,message:a.message,sha:a.blob_sha,content:b64(enc.encode(str("text")))},"PUT");
    }
    case "github_push_files": {
      const files=a.files as {path:string;text:string;mode?:"100644"|"100755"}[];
      if(hasPathConflict(files.map(f=>f.path)) || files.some(f=>!allowedPath(f.path))
        || files.reduce((total,f)=>total+enc.encode(f.text).length,0)>64000)
        throw new Problem(-32602,"Duplicate paths, disallowed paths or batch above 64 KiB");
      const branchPath=str("branch").split("/").map(encodeURIComponent).join("/");
      const head=await get("/git/ref/heads/"+branchPath) as {object:{sha:string}};
      if(head.object.sha!==a.expected_sha) throw new Problem(-32009,"Branch head changed; fetch before retrying");
      const base=await get("/git/commits/"+str("expected_sha")) as {tree:{sha:string}};
      const tree=await send("/git/trees",{base_tree:base.tree.sha,
        tree:files.map(f=>({path:f.path,mode:f.mode??"100644",type:"blob",content:f.text}))}) as {sha:string};
      const commit=await send("/git/commits",{tree:tree.sha,parents:[head.object.sha],message:a.message}) as {sha:string};
      await send("/git/refs/heads/"+branchPath,{sha:commit.sha,force:false},"PATCH");
      return {sha:commit.sha,branch:a.branch};
    }
    case "github_create_pr":return send("/pulls",{head:a.branch,base:a.base,title:a.title,body:a.body,draft:true});
    case "github_list_issues":return get("/issues?state=open&per_page=30");
    case "github_create_issue":return send("/issues",{title:a.title,body:nullable(a.body)});
    default:throw new Problem(-32601,"Unknown GitHub tool");
  }
}
