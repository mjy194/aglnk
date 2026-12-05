import React,{useState,useEffect} from "react";
import {flushSync} from "react-dom";
import {createRoot} from "react-dom/client";
import {appName} from "../src/model";
import "./style.css";

type Row=Record<string,string|number|null>;
type State=Record<"clients"|"policy"|"requests"|"subscriptions"|"artifacts"|"deliveries",Row[]>;
type GeminiClient={client_id:string;client_secret:string};

function GeminiOAuth({createClient}:{createClient:(redirectUri:string)=>Promise<GeminiClient>}){
  const [credentials,setCredentials]=useState<GeminiClient>();
  const [working,setWorking]=useState(false),[error,setError]=useState("");

  async function create(redirectUri:string){
    setWorking(true);setError("");
    try{setCredentials(await createClient(redirectUri));}
    catch(error){setError(error instanceof Error?error.message:"无法创建 Gemini 客户端。");}
    finally{setWorking(false);}
  }

  return <section><h2>Gemini OAuth 客户端</h2>
    <form onSubmit={event=>{
      event.preventDefault();
      const uri=new FormData(event.currentTarget).get("redirect_uri");
      if(typeof uri==="string") void create(uri);
    }}>
      <label className="oauth-redirect">从 Gemini 复制的重定向 URI
        <input name="redirect_uri" type="url" required maxLength={2048} autoComplete="off" spellCheck={false}/>
      </label>
      <button disabled={working||!!credentials}>生成客户端凭据</button>
    </form>
    {error&&<p role="alert">{error}</p>}
    {credentials&&<div className="oauth-credentials">
      <small>请现在复制到 Gemini。离开页面后，客户端密钥无法再次查看。</small>
      <label>客户端 ID<input value={credentials.client_id} readOnly autoComplete="off" spellCheck={false}/></label>
      <label>客户端密钥<input value={credentials.client_secret} readOnly autoComplete="off" spellCheck={false}/></label>
      <div><button type="button" onClick={()=>setCredentials(undefined)}>隐藏凭据</button></div>
    </div>}
  </section>;
}

function App(){
  const [key,setKey]=useState(""),[state,setState]=useState<State>(),[error,setError]=useState("");
  const [working,setWorking]=useState(false);
  async function api(path:string,data?:object,method?:string){
    const response=await fetch("/admin/api/"+path,{method:method??(data?"POST":"GET"),cache:"no-store",
      headers:{Authorization:"Bearer "+key,...(data?{"Content-Type":"application/json"}:{})},body:data?JSON.stringify(data):undefined});
    if(!response.ok) throw new Error(await response.text());
    return response;
  }
  async function action(fn:()=>Promise<void>){
    setWorking(true);setError("");
    try{await fn();}catch(e){setError(String(e));}finally{setWorking(false);}
  }
  const load=async()=>{setState(await(await api("state")).json());};
  const mutate=(path:string,data?:object,method?:string)=>void action(async()=>{await api(path,data,method);await load();});
  async function createGeminiClient(redirectUri:string){
    const response=await api("gemini-client",{redirect_uri:redirectUri});
    const credentials:GeminiClient=await response.json();
    setState(current=>current&&{
      ...current,
      clients:[...current.clients.filter(client=>client.id!==credentials.client_id),{id:credentials.client_id,role:"gemini",revoked:0}]
    });
    return credentials;
  }
  async function download(row:Row){
    const response=await api("artifact/"+row.id);
    const url=URL.createObjectURL(await response.blob());
    const link=document.createElement("a");link.href=url;link.download=String(row.name);link.click();
    setTimeout(()=>URL.revokeObjectURL(url),1000);
  }
  useEffect(()=>{const reset=()=>flushSync(()=>{setKey("");setState(undefined);});window.addEventListener("pagehide",reset);return ()=>window.removeEventListener("pagehide",reset);},[]);
  return <main><header><small>AGENT LINK</small><h1>{appName}</h1><p>管理授权、任务与产物。对话仍在 Gemini 或 ChatGPT 里进行。</p></header>
    <form onSubmit={e=>{e.preventDefault();void action(load);}}><label>管理员密钥<input autoComplete="off" required type="password" value={key} onChange={e=>{setKey(e.target.value);setState(undefined);}}/></label>
      <button disabled={working}>{state?"刷新":"打开管理台"}</button>{state&&<button type="button" onClick={()=>{setKey("");setState(undefined);}}>锁定</button>}</form>
    {error&&<p role="alert">{error}</p>}
    {state&&<>
      <GeminiOAuth createClient={createGeminiClient}/>
      <section><h2>任务与讨论</h2>
        {state.requests.length===0&&<p>暂无请求。</p>}
        {state.requests.map(r=><article key={r.id}><small>{r.kind} · {r.status} · {r.id}</small><p>{r.body}</p>{r.result&&<p>{r.result}</p>}</article>)}</section>
      <section><h2>客户端与仓库授权</h2>
        {state.clients.map(r=><article key={r.id}><small>{r.role} · {r.revoked?"已撤销":"活跃"}</small><p className="id">{r.id}</p>
          {!r.revoked&&<button disabled={working} onClick={()=>{if(confirm("撤销该客户端、订阅和仓库授权？"))mutate("revoke",{client:r.id});}}>撤销</button>}</article>)}
        <form onSubmit={e=>{e.preventDefault();mutate("policy",Object.fromEntries(new FormData(e.currentTarget)));}}>
          <label>Gemini 客户端<select name="client" required>{state.clients.filter(r=>r.role==="gemini"&&!r.revoked).map(r=><option key={r.id}>{r.id}</option>)}</select></label>
          <label>仓库<input name="repo" placeholder="owner/repo" required/></label><label>权限<select name="mode"><option value="none">无</option><option value="read">只读</option><option value="write">读写</option></select></label>
          <button disabled={working}>保存授权</button></form>
        {state.policy.map(r=><p key={r.client+":"+r.repo}>{r.repo}：{r.mode} <small>{r.client}</small></p>)}</section>
      <section><h2>产物</h2>{state.artifacts.map(r=><article key={r.id}><p>{r.name} · {r.bytes} B {r.git_sha&&<small>{r.git_sha}</small>}</p>
        <div className="buttons"><button disabled={working} onClick={()=>void action(()=>download(r))}>下载</button>
        <button disabled={working} onClick={()=>{if(confirm("永久删除这个产物？"))mutate("artifact/"+r.id,undefined,"DELETE");}}>删除</button></div></article>)}</section>
      <section><h2>事件订阅</h2><p>{state.deliveries.map(r=>r.state+": "+r.count).join(" / ")||"尚无投递"}</p>
       {state.subscriptions.map(r=><article key={r.id}><p>{r.thread||"全部请求"} · {new Date(Number(r.expires)).toLocaleString()}</p><small>{r.id}</small></article>)}</section>
    </>}
  </main>;
}
createRoot(document.getElementById("root")!).render(<App/>);
