import { type Env, type Principal, Problem, now, stmt } from "./model";
type Req = {id:string;client:string;request_key:string;thread:string;parent:string|null;kind:string;title:string|null;body:string;status:string;created:number;ready:number|null;updated:number;result:string|null;timed_out_at:number|null};
const requestStatus = (r:Pick<Req,"status"|"timed_out_at">) => r.status==="failed"&&r.timed_out_at!==null?"timed_out":r.status;
const get = (env:Env,id:string) => stmt(env,"SELECT * FROM requests WHERE id=?",id).first<Req>();
export async function visible(env:Env,p:Principal,id:string) {
  const r = await get(env,id);
  if (!r || (p.role === "dot" ? ["review","rejected"].includes(r.status) : r.client !== p.client))
    throw new Problem(-32004,"Request not found");
  return r;
}
export async function ask(env:Env,p:Principal,a:{request_key:string;thread?:string;parent?:string;kind:"discussion"|"task";title?:string;message:string}) {
  const parent = a.parent ? await visible(env,p,a.parent) : null;
  if (parent && a.thread && a.thread !== parent.thread) throw new Problem(-32602,"Thread does not match parent");
  const t = now(), id = crypto.randomUUID(), reqTitle = a.title ?? null;
  await stmt(env,`INSERT INTO requests (id,client,request_key,thread,parent,kind,title,body,status,created,ready,updated)
    VALUES (?,?,?,?,?,?,?,?,'queued',?,?,?) ON CONFLICT(client,request_key) DO NOTHING`,
    id,p.client,a.request_key,parent?.thread ?? a.thread ?? id,a.parent ?? null,a.kind,reqTitle,a.message,t,t,t).run();
  const r = (await stmt(env,"SELECT * FROM requests WHERE client=? AND request_key=?",p.client,a.request_key).first<Req>())!;
  if (r.kind !== a.kind || r.body !== a.message || r.parent !== (a.parent ?? null) || (a.thread && r.thread !== a.thread) || (r.title ?? null) !== reqTitle)
    throw new Problem(-32602,"Request key was already used for different input");
  return {id:r.id,thread:r.thread,title:r.title ?? null,status:requestStatus(r)};
}
export async function result(env:Env,p:Principal,id:string,full:boolean,waitSeconds=0) {
  const deadline=now()+waitSeconds*1000;
  const r = await visible(env,p,id);
  let state:Pick<Req,"status"|"result"|"timed_out_at">=r;
  while(state.status==="queued" || state.status==="running") {
    const remaining=deadline-now();
    if(remaining<=0) break;
    await new Promise<void>(resolve=>setTimeout(resolve,Math.min(1000,remaining)));
    const current=await stmt(env,`SELECT status,result,timed_out_at FROM requests WHERE id=?
      AND NOT EXISTS(SELECT 1 FROM revoked WHERE client=?)`,id,p.client).first<typeof state>();
    if(!current) throw new Problem(-32004,"Request not found");
    state=current;
  }
  const progress = (await stmt(env,"SELECT report_key,body,created FROM reports WHERE request=? ORDER BY created DESC, rowid DESC LIMIT 20",id).all()).results;
  const artifacts = (await stmt(env,"SELECT id,name,git_sha,bytes FROM artifacts WHERE request=? ORDER BY created DESC LIMIT 50",id).all()).results;
  const clientRow = await stmt(env,"SELECT alias FROM clients WHERE id=?",r.client).first<{alias:string|null}>();
  return {id:r.id,thread:r.thread,parent:r.parent,kind:r.kind,title:r.title ?? null,client_alias:clientRow?.alias ?? null,status:requestStatus(state),
    ...(full ? {message:r.body} : {}),result:state.result,progress,artifacts,
    ...(waitSeconds>0?{wait_timed_out:state.status==="queued"||state.status==="running"}:{})};
}
export async function claim(env:Env,p:Principal,id:string) {
  await visible(env,p,id);
  const r=await stmt(env,"UPDATE requests SET status='running',updated=? WHERE id=? AND status='queued' RETURNING id",now(),id).first();
  return {id,claimed:Boolean(r)};
}
export async function report(env:Env,p:Principal,a:{id:string;report_key:string;message:string}) {
  await visible(env,p,a.id);
  const t = now();
  const result = await env.DB.batch([
    stmt(env,`INSERT INTO reports(id,request,report_key,body,created) SELECT ?,id,?,?,? FROM requests
      WHERE id=? AND status IN ('queued','running') AND (SELECT COUNT(*) FROM reports WHERE request=?) < 100
      ON CONFLICT(request,report_key) DO NOTHING`,crypto.randomUUID(),a.report_key,a.message,t,a.id,a.id),
    stmt(env,`UPDATE requests SET status='running',updated=? WHERE id=? AND status='queued'
      AND EXISTS(SELECT 1 FROM reports WHERE request=? AND report_key=? AND body=?)`,t,a.id,a.id,a.report_key,a.message)
  ]);
  if (!result[0].meta.changes) {
    const prev = await stmt(env,"SELECT body FROM reports WHERE request=? AND report_key=?",a.id,a.report_key).first<{body:string}>();
    if (prev?.body !== a.message) throw new Problem(-32009,"Report key conflict, limit reached or request closed");
  }
  return {id:a.id,accepted:true};
}
export async function finish(env:Env,p:Principal,a:{id:string;status:"done"|"failed";message:string}) {
  await visible(env,p,a.id);
  const r = await stmt(env,`UPDATE requests SET status=?,result=?,updated=? WHERE id=? AND status IN ('queued','running') RETURNING status,result`,
    a.status,a.message,now(),a.id).first<Req>() ?? await get(env,a.id);
  if (r?.status !== a.status || r.result !== a.message) throw new Problem(-32009,"Request is already closed");
  return {id:a.id,status:r.status};
}
