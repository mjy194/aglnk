import {z} from "zod";
import {b64, enc, unb64, stmt, type Env, type Principal, Problem} from "./model";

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
async function githubRequest(endpoint:string,token:string,options:RequestInit={}) {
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
      if(bytes>100_000) throw new Problem(-32020,"GitHub response is too large; use a smaller file or narrower query");
      output+=decoder.decode(value,{stream:true});
    }
    output+=decoder.decode();
  } finally {await reader?.cancel().catch(()=>{});}
  return (response.headers.get("content-type")?.includes("json") ? JSON.parse(output) : output) as unknown;
}
async function token(env:Env,repo:string,write:boolean,area:"contents"|"pull_requests"|"issues",search=false) {
  if(!env.GITHUB_APP_ID || !env.GITHUB_INSTALLATION_ID || !/^\d+$/.test(env.GITHUB_INSTALLATION_ID) || !env.GITHUB_PRIVATE_KEY)
    throw new Problem(-32020,"GitHub App not configured");
  const pem=env.GITHUB_PRIVATE_KEY.trim();
  if(!pem.startsWith("-----BEGIN PRIVATE KEY-----")) throw new Problem(-32020,"GitHub App key must be PKCS#8");
  const key=await crypto.subtle.importKey("pkcs8",unb64(pem.replace(/-----[^-]+-----|\s/g,"")),
    {name:"RSASSA-PKCS1-v1_5",hash:"SHA-256"},false,["sign"]);
  const t=Math.floor(Date.now()/1000);
  const jwt=base64url(enc.encode(JSON.stringify({alg:"RS256",typ:"JWT"})))+"."+base64url(enc.encode(JSON.stringify({iat:t-60,exp:t+480,iss:env.GITHUB_APP_ID})));
  const signed=jwt+"."+base64url(new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5",key,enc.encode(jwt))));
  // Verify installation ownership before requesting a single-repository token.
  const app=await githubRequest("/repos/"+repo+"/installation",signed) as {id:number};
  if(String(app.id)!==env.GITHUB_INSTALLATION_ID) throw new Problem(-32020,"Repository is not in the configured installation");
  const data=await githubRequest("/app/installations/"+env.GITHUB_INSTALLATION_ID+"/access_tokens",signed,{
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
