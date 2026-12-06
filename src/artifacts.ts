import {b64, enc, revoked, type Env, Problem, type Principal, now, stmt, unb64} from "./model";
import {visible} from "./bridge";
type Art={id:string;request:string;name:string;git_sha:string|null;bytes:number};
export async function putArtifact(env:Env,p:Principal,a:{request_id:string;name:string;git_sha?:string;sha256?:string;base64:string}) {
  await visible(env,p,a.request_id);
  let bytes;
  try {bytes=unb64(a.base64);} catch {throw new Problem(-32602,"Invalid base64");}
  if(bytes.length>512*1024) throw new Problem(-32602,"MCP inline artifacts are limited to 512 KiB");
  const digest=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",bytes)),x=>x.toString(16).padStart(2,"0")).join("");
  if(a.sha256 && digest!==a.sha256.toLowerCase())
    throw new Problem(-32602,`SHA-256 mismatch: expected ${a.sha256.toLowerCase()}, got ${digest}`);
  const id=crypto.randomUUID();
  await env.ARTIFACTS.put(id,bytes);
  try {
    await stmt(env,"INSERT INTO artifacts VALUES(?,?,?,?,?,?)",id,a.request_id,a.name,a.git_sha??null,bytes.length,now()).run();
  } catch (err) {await env.ARTIFACTS.delete(id);throw err;}
  return {id,bytes:bytes.length,sha256:digest};
}
export async function artifactMeta(env:Env,p:Principal,id:string) {
  const row=await stmt(env,"SELECT * FROM artifacts WHERE id=?",id).first<Art>();
  if(!row) throw new Problem(-32004,"Artifact not found");
  await visible(env,p,row.request);
  return row;
}
export async function readArtifact(env:Env,p:Principal,id:string) {
  const row=await artifactMeta(env,p,id);
  const file=await env.ARTIFACTS.get(id);
  if(!file) throw new Problem(-32004,"Artifact not found");
  if(file.size>512*1024) throw new Problem(-32602,"Use artifact_download_link for this file");
  const bytes=await file.arrayBuffer();
  return {...row,base64:b64(new Uint8Array(bytes))};
}

export const maxTransfer=8*1024*1024;
const hash=async (secret:string)=>b64(new Uint8Array(await crypto.subtle.digest("SHA-256",enc.encode(secret))));
type Ticket={client:string;request:string;artifact:string|null;filename:string|null;git_sha:string|null;size:number|null;expiry:number;mode:"put"|"get"};
const downloadHeaders=(name:string)=>({"Cache-Control":"private, no-store","Referrer-Policy":"no-referrer","X-Content-Type-Options":"nosniff","Content-Type":"application/octet-stream",
  "Content-Disposition":"attachment; filename*=UTF-8''"+encodeURIComponent(name).replace(/'/g,"%27")});
export async function transferLink(env:Env,p:Principal,a:{mode:"get";id:string}|{mode:"put";request_id:string;name:string;git_sha?:string;bytes:number}) {
  const meta=a.mode==="get"?await artifactMeta(env,p,a.id):null;
  const request=a.mode==="get"?meta!.request:a.request_id;
  if(a.mode==="put") await visible(env,p,request);
  const transfer=Array.from(crypto.getRandomValues(new Uint8Array(32)),x=>x.toString(16).padStart(2,"0")).join("");
  const expiry=now()+300_000, artifact=a.mode==="get"?a.id:crypto.randomUUID();
  await stmt(env,"INSERT INTO transfer_links VALUES(?,?,?,?,?,?,?,?,?)",await hash(transfer),p.client,request,artifact,
    a.mode==="put"?a.name:null,a.mode==="put"?a.git_sha??null:null,a.mode==="put"?a.bytes:null,expiry,a.mode).run();
  return {id:artifact,url:env.PUBLIC_ORIGIN+"/transfer/"+transfer,method:a.mode==="get"?"GET":"PUT",expires_at:new Date(expiry).toISOString()};
}
export async function transfer(env:Env,req:Request,secret:string) {
  const missing=()=>new Response("Transfer not found",{status:404,headers:{"Cache-Control":"no-store"}});
  if(!/^[0-9a-f]{64}$/.test(secret)) return missing();
  const digest=await hash(secret);
  const meta=await stmt(env,"SELECT * FROM transfer_links WHERE hash=? AND expiry>?",digest,now()).first<Ticket>();
  if(!meta||await revoked(env,meta.client)) return missing();
  if(meta.mode==="get"&&req.method==="GET") {
    const row=await stmt(env,"SELECT name FROM artifacts WHERE id=? AND request=?",meta.artifact,meta.request).first<{name:string}>();
    const object=row&&await env.ARTIFACTS.get(meta.artifact!);
    return object&&row?new Response(object.body,{headers:downloadHeaders(row.name)}):missing();
  }
  if(meta.mode!=="put"||req.method!=="PUT") return missing();
  if(req.headers.get("Content-Length")!==String(meta.size)||meta.size===null||meta.size>maxTransfer||!req.body)
    return new Response("Upload must include the exact Content-Length",{status:400,headers:{"Cache-Control":"no-store"}});
  const used=await stmt(env,"DELETE FROM transfer_links WHERE hash=? AND expiry>? RETURNING hash",digest,now()).first();
  if(!used) return missing();
  try {
    const boundedStream=new FixedLengthStream(meta.size);
    await Promise.all([req.body.pipeTo(boundedStream.writable),env.ARTIFACTS.put(meta.artifact!,boundedStream.readable)]);
    await stmt(env,"INSERT INTO artifacts VALUES(?,?,?,?,?,?)",meta.artifact,meta.request,meta.filename,meta.git_sha,meta.size,now()).run();
  } catch {
    await env.ARTIFACTS.delete(meta.artifact!);
    return new Response("Upload failed; generate a new link",{status:400,headers:{"Cache-Control":"no-store"}});
  }
  return Response.json({id:meta.artifact,bytes:meta.size},{status:201,headers:{"Cache-Control":"no-store"}});
}
