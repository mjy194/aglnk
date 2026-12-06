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
async function signAppJwt(env:Env) {
  if(!env.GITHUB_APP_ID || !env.GITHUB_PRIVATE_KEY)
    throw new Problem(-32020,"GitHub App not configured");
  const pem=env.GITHUB_PRIVATE_KEY.trim();
  if(!pem.startsWith("-----BEGIN PRIVATE KEY-----")) throw new Problem(-32020,"GitHub App key must be PKCS#8");
  const key=await crypto.subtle.importKey("pkcs8",unb64(pem.replace(/-----[^-]+-----|\s/g,"")),
    {name:"RSASSA-PKCS1-v1_5",hash:"SHA-256"},false,["sign"]);
  const t=Math.floor(Date.now()/1000);
  const jwt=base64url(enc.encode(JSON.stringify({alg:"RS256",typ:"JWT"})))+"."+base64url(enc.encode(JSON.stringify({iat:t-60,exp:t+480,iss:env.GITHUB_APP_ID})));
  return jwt+"."+base64url(new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5",key,enc.encode(jwt))));
}
type StoredGitHubRow={installation_id:string;account_login:string|null;account_type:string|null;app_slug:string|null;html_url:string|null;updated:number};
async function readStoredConnection(env:Env):Promise<StoredGitHubRow|null> {
  return await stmt(env,"SELECT installation_id,account_login,account_type,app_slug,html_url,updated FROM github_connection WHERE id=1").first<StoredGitHubRow>();
}
async function resolveInstallationId(env:Env):Promise<{installationId:string;source:"db"|"env"}|null> {
  const row=await readStoredConnection(env);
  if(row && /^\d+$/.test(row.installation_id)) return {installationId:row.installation_id,source:"db"};
  if(env.GITHUB_INSTALLATION_ID && /^\d+$/.test(env.GITHUB_INSTALLATION_ID)) return {installationId:env.GITHUB_INSTALLATION_ID,source:"env"};
  return null;
}
export async function getGitHubStatus(env:Env) {
  const appConfigured=Boolean(env.GITHUB_APP_ID && env.GITHUB_PRIVATE_KEY);
  const row=await readStoredConnection(env);
  if(row && /^\d+$/.test(row.installation_id)) {
    return {
      app_configured:appConfigured,
      connected:appConfigured,
      source:"db" as const,
      installation_id:row.installation_id,
      account_login:row.account_login,
      account_type:row.account_type,
      app_slug:row.app_slug,
      html_url:row.html_url,
      updated:row.updated
    };
  }
  const envId=env.GITHUB_INSTALLATION_ID && /^\d+$/.test(env.GITHUB_INSTALLATION_ID) ? env.GITHUB_INSTALLATION_ID : null;
  return {
    app_configured:appConfigured,
    connected:Boolean(appConfigured && envId),
    source:envId ? ("env" as const) : null,
    installation_id:envId,
    account_login:null,
    account_type:null,
    app_slug:null,
    html_url:null,
    updated:null
  };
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
  const signed=await signAppJwt(env);
  const [appInfo,inst]=await Promise.all([
    githubRequest("/app",signed) as Promise<{slug?:string}>,
    githubRequest("/app/installations/"+installationId,signed) as Promise<{id:number;account?:{login?:string;type?:string};html_url?:string}>
  ]);
  if(String(inst.id)!==installationId) throw new Problem(-32020,"Installation ID mismatch");
  const updated=now();
  await stmt(
    env,
    `INSERT INTO github_connection(id,installation_id,account_login,account_type,app_slug,html_url,updated)
     VALUES(1,?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET
       installation_id=excluded.installation_id,
       account_login=excluded.account_login,
       account_type=excluded.account_type,
       app_slug=excluded.app_slug,
       html_url=excluded.html_url,
       updated=excluded.updated`,
    installationId,
    inst.account?.login??null,
    inst.account?.type??null,
    appInfo.slug??null,
    inst.html_url??null,
    updated
  ).run();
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
