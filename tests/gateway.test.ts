import {afterAll,beforeAll,describe,expect,it} from "vitest";
import {Miniflare} from "miniflare";
import {createHash,createHmac,generateKeyPairSync,randomUUID} from "node:crypto";
import {readFile} from "node:fs/promises";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StreamableHTTPClientTransport} from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const origin="https://aglnk.example.test", callback="https://callback.example.test/events/agent";
const admin="admin-key-".repeat(6), dotKey="dot-key-".repeat(6), gemKey="gemini-key-".repeat(6);
const secretBytes=Buffer.alloc(32,9);
let worker:Miniflare, dot:{id:string;access_token:string}, gem:{id:string;access_token:string}, other:{id:string;access_token:string};
let webhookStatus=204;
const deliveries:{eventId:string; data:{request_id:string;thread:string;kind:string}}[]=[];
const githubCalls:string[]=[];
let sentPermission:unknown;
const nonce=()=>randomUUID();
const post=(value:unknown)=>({method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(value)});
const api=(path:string,value?:unknown,key=admin)=>worker.dispatchFetch(origin+"/admin/api/"+path,
  {...(value===undefined?{}:post(value)),headers:{Authorization:"Bearer "+key,...(value===undefined?{}:{"Content-Type":"application/json"})}});
let callId=0;
async function rpc(token:string,method:string,params?:unknown,headers?:Record<string,string>) {
  return worker.dispatchFetch(origin+"/mcp",{...post({jsonrpc:"2.0",id:++callId,method,params}),
    headers:{"Content-Type":"application/json","Accept":"application/json, text/event-stream",Authorization:"Bearer "+token,...headers}});
}
const modernRpc=(token:string,method:string,params?:unknown)=>rpc(token,method,params,{
  "MCP-Protocol-Version":"2026-07-28","Mcp-Method":method
});
async function tool(token:string,name:string,args:unknown,fail=false){
  const response=await rpc(token,"tools/call",{name,arguments:args});
  expect(response.status).toBe(200);
  const {result,error}=await response.json() as any;
  if(fail) {expect(Boolean(error||result?.isError)).toBe(true);return result?.content[0].text??error.message;}
  expect(error).toBeUndefined();
  expect(result.isError,result.content[0]?.text).not.toBe(true);
  return JSON.parse(result.content[0].text);
}
async function authorizeClient(id:string,redirect:string,role:"dot"|"gemini"){
  const verifier="abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ012345";
  const challenge=createHash("sha256").update(verifier).digest("base64url");
  const auth=new URLSearchParams({client_id:id,response_type:"code",code_challenge_method:"S256",code_challenge:challenge,redirect_uri:redirect,state:"nonce",resource:origin+"/mcp",scope:"mcp"});
  const form=await worker.dispatchFetch(origin+"/authorize?"+auth);
  expect(form.status).toBe(200);
  expect(form.headers.get("referrer-policy")).toBe("strict-origin");
  expect(form.headers.get("content-security-policy")).toBe(
    "default-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
  );
  const formHtml=await form.text();
  expect(formHtml).toContain("<title>Authorize Aglnk</title>");
  const handle=formHtml.match(/name="handle" value="([^"]+)"/)?.[1];
  expect(handle).toBeTruthy();
  const cookie=form.headers.get("set-cookie")?.split(";")[0]??"";
  const submit=(requestOrigin:string)=>worker.dispatchFetch(origin+"/authorize",{method:"POST",redirect:"manual",headers:{Origin:requestOrigin,Cookie:cookie},
    body:new URLSearchParams({handle:handle!,role,key:role==="dot"?dotKey:gemKey})});
  expect((await submit("https://wrong.example.test")).status).toBe(403);
  expect((await submit("null")).status).toBe(403);
  const consent=await submit(origin);
  return {consent,verifier};
}
async function authorizationCallback(consent:{status:number;headers:Pick<Headers,"get">;text():Promise<string>}){
  expect(consent.status).toBe(200);
  expect(consent.headers.get("referrer-policy")).toBe("no-referrer");
  expect(consent.headers.get("cache-control")).toBe("no-store");
  const page=await consent.text();
  const link=page.match(/href="([^"]+)" rel="noreferrer"/)?.[1];
  expect(link).toBeTruthy();
  expect(page).toContain(`http-equiv="refresh" content="0;url=${link}"`);
  return new URL(link!.replaceAll("&amp;","&"));
}
async function connect(role:"dot"|"gemini"){
  const redirect="https://client.example.test/return";
  const registration=await worker.dispatchFetch(origin+"/register",post({client_name:role,redirect_uris:[redirect],
    grant_types:["authorization_code","refresh_token"],response_types:["code"],token_endpoint_auth_method:"none"}));
  expect(registration.status,await registration.clone().text()).toBe(201);
  const {client_id:id}=await registration.json() as {client_id:string};
  const {consent,verifier}=await authorizeClient(id,redirect,role);
  const code=(await authorizationCallback(consent)).searchParams.get("code")!;
  const response=await worker.dispatchFetch(origin+"/token",{method:"POST",body:new URLSearchParams({grant_type:"authorization_code",
    code,client_id:id,redirect_uri:redirect,code_verifier:verifier,resource:origin+"/mcp"})});
  expect(response.status,await response.clone().text()).toBe(200);
  const payload=await response.json() as {access_token:string};
  return {id,...payload};
}
const subscribe=(thread?:string,url=callback)=>rpc(dot.access_token,"events/subscribe",{
  name:"request.ready",arguments:thread?{thread}:{},delivery:{mode:"webhook",url,secret:"whsec_"+secretBytes.toString("base64")}
});
const ask=(kind="discussion",extra:Record<string,unknown>={})=>tool(gem.access_token,"ask_dot",{kind,message:"Elate design feedback",request_key:nonce(),wait_seconds:0,...extra});
const db=()=>worker.getD1Database("DB");
async function drain() {
  // Production retries use the same scheduled handler; expose it only in the local emulator.
  return worker.dispatchFetch(origin+"/cdn-cgi/handler/scheduled?cron=*+*+*+*+*");
}
beforeAll(async()=>{
  const {privateKey}=generateKeyPairSync("rsa",{modulusLength:2048});
  worker=new Miniflare({unsafeTriggerHandlers:true,workers:[{name:"aglnk",modules:true,scriptPath:".deploy/index.js",compatibilityDate:"2025-09-15",compatibilityFlags:["nodejs_compat", "global_fetch_strictly_public"],
    d1Databases:["DB"],kvNamespaces:["OAUTH_KV"],r2Buckets:["ARTIFACTS"],
    serviceBindings:{ASSETS:async () => new Response("admin assets")},
    bindings:{PUBLIC_ORIGIN:origin,ADMIN_KEY:admin,DOT_PAIR_KEY:dotKey,GEMINI_PAIR_KEY:gemKey,CALLBACK_HOST:"callback.example.test",
      CALLBACK_PATH_PREFIX:"/events/",WEBHOOK_ENCRYPTION_KEY:Buffer.alloc(32,7).toString("base64"),GITHUB_APP_ID:"2",GITHUB_INSTALLATION_ID:"7",
      GITHUB_PRIVATE_KEY:privateKey.export({format:"pem",type:"pkcs8"}).toString()},
    outboundService:async (req: globalThis.Request)=>{
      const url=new URL(req.url);
      if(url.host==="api.github.com"){
        githubCalls.push(req.method+" "+url.pathname);
        if(url.pathname.endsWith("/installation"))return Response.json({id:7});
        if(url.pathname.endsWith("/access_tokens")){sentPermission=await req.json();return Response.json({token:"test-token"});}
        return Response.json({mock:true});
      }
      if(url.href!==callback) return new Response(null,{status:404});
      const body=await req.text(), id=req.headers.get("webhook-id"), t=req.headers.get("webhook-timestamp");
      const expected=createHmac("sha256",secretBytes).update(id+"."+t+"."+body).digest("base64");
      if(req.headers.get("webhook-signature")!=="v1,"+expected || !req.headers.get("X-MCP-Subscription-Id"))
        return new Response(null,{status:401});
      const event=JSON.parse(body);
      if(event.type==="verification") return Response.json({challenge:event.challenge});
      if(event.eventId!==id) return new Response(null,{status:400});
      deliveries.push(event);
      return new Response(null,{status:webhookStatus});
    }
  }]});
  const sql=await readFile("migrations/0001.sql","utf8");
  const database=await db();
  await database.batch(sql.split(";").map(s=>s.trim()).filter(Boolean).map(s=>database.prepare(s)));
  dot=await connect("dot"); gem=await connect("gemini"); other=await connect("gemini");
},30000);
afterAll(async()=>{await worker?.dispose();});

describe("aglnk worker",()=>{
  it("issues a private Gemini OAuth client from the admin console and binds it to Gemini",async()=>{
    const redirect="https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-fixture";
    const create=(uri=redirect,key=admin,requestOrigin=origin)=>worker.dispatchFetch(origin+"/admin/api/gemini-client",{
      ...post({redirect_uri:uri}),headers:{"Content-Type":"application/json",Authorization:"Bearer "+key,Origin:requestOrigin}
    });
    expect((await create(redirect,"wrong")).status).toBe(401);
    expect((await create(redirect,admin,"https://wrong.example.test")).status).toBe(403);
    expect((await create("https://oauth-redirect.googleusercontent.com.evil.test/r/test")).status).toBe(400);

    const created=await create();
    expect(created.status).toBe(201);
    expect(created.headers.get("Cache-Control")).toBe("no-store");
    const {client_id:id,client_secret:secret}=await created.json() as {client_id:string;client_secret:string};
    expect(typeof secret==="string"&&secret.length>=32).toBe(true);
    const state=await (await api("state")).text();
    expect(JSON.parse(state).clients).toContainEqual({id,role:"gemini",revoked:0});
    expect(state.includes(secret)).toBe(false);

    expect((await authorizeClient(id,redirect,"dot")).consent.status).toBe(409);
    const {consent,verifier}=await authorizeClient(id,redirect,"gemini");
    const callback=await authorizationCallback(consent);
    expect(callback.origin+callback.pathname).toBe(redirect);
    const base={grant_type:"authorization_code",code:callback.searchParams.get("code")!,client_id:id,
      redirect_uri:redirect,code_verifier:verifier,resource:origin+"/mcp"};
    const token=(values:Record<string,string>)=>worker.dispatchFetch(origin+"/token",{method:"POST",body:new URLSearchParams(values)});
    expect(await (await token(base)).json()).toMatchObject({error:"invalid_client"});
    const grant=await token({...base,client_secret:secret});
    expect(grant.status).toBe(200);
    const {access_token}=await grant.json() as {access_token:string};
    const tools=await (await rpc(access_token,"tools/list")).json() as {result:{tools:{name:string}[]}};
    expect(tools.result.tools.map(tool=>tool.name)).toContain("ask_dot");
  });
  it("serves OAuth discovery and enforces authenticated role capabilities",async()=>{
    const unauthorized=await worker.dispatchFetch(origin+"/mcp",post({jsonrpc:"2.0",id:1,method:"tools/list"}));
    expect(unauthorized.status).toBe(401);
    const metadata=await worker.dispatchFetch(origin+"/.well-known/oauth-protected-resource/mcp");
    expect(metadata.status).toBe(200);
    expect(await metadata.json()).toMatchObject({resource:origin+"/mcp",resource_name:"Aglnk"});
    const init=await rpc(dot.access_token,"initialize",{protocolVersion:"2025-03-26",capabilities:{},clientInfo:{name:"test",version:"1"}});
    expect(await init.json()).toMatchObject({result:{serverInfo:{name:"Aglnk",title:"Aglnk"},capabilities:{events:{}}}});
    const client=new Client({name:"test",version:"1"});
    const transport=new StreamableHTTPClientTransport(new URL(origin+"/mcp"),{
      fetch:async (input,options)=>worker.dispatchFetch(String(input),options as never) as unknown as Response,
      requestInit:{headers:{Authorization:"Bearer "+gem.access_token}}
    });
    await client.connect(transport);
    const names=(await client.listTools()).tools.map(t=>t.name);
    expect(names).toContain("ask_dot");
    expect(names).not.toContain("report_result");
    await client.close();
    expect((await (await rpc(gem.access_token,"events/list")).json() as any).error.code).toBe(-32601);
  });
  it("discovers Dot events and existing tools over MCP 2.0",async()=>{
    expect((await modernRpc("invalid-token","server/discover")).status).toBe(401);
    const discover=await modernRpc(dot.access_token,"server/discover");
    expect(discover.status).toBe(200);
    expect(await discover.json()).toMatchObject({result:{resultType:"complete",supportedVersions:["2026-07-28"],
      capabilities:{tools:{},events:{}},cacheScope:"private"}});
    expect(await (await modernRpc(dot.access_token,"events/list")).json()).toMatchObject({result:{resultType:"complete",
      events:[{name:"request.ready",delivery:["webhook"]}]}});
    expect(await (await modernRpc(dot.access_token,"tools/list")).json()).toMatchObject({result:{resultType:"complete",
      tools:expect.arrayContaining([expect.objectContaining({name:"get_request"})])}});
    const geminiDiscovery=await (await modernRpc(gem.access_token,"server/discover")).json() as {result:{capabilities:object}};
    expect(geminiDiscovery.result.capabilities).toEqual({tools:{}});
    expect(await (await modernRpc(gem.access_token,"events/list")).json()).toMatchObject({error:{code:-32601}});
  });
  it("delivers queued discussions and migrated tasks when the first subscription is created",async()=>{
    const thread=nonce();
    const queued=await ask("discussion",{thread});
    const legacyTask=await ask("task",{thread});
    const rejectedTask=await ask("task",{thread});
    const outsideThread=await ask();
    expect(queued.status).toBe("queued");
    const database=await db();
    await database.batch([
      database.prepare("UPDATE requests SET status='review', ready=NULL WHERE id=?").bind(legacyTask.id),
      database.prepare("UPDATE requests SET status='rejected', ready=NULL WHERE id=?").bind(rejectedTask.id)
    ]);
    expect(await tool(dot.access_token,"get_request",{id:legacyTask.id},true)).toBe("Request not found");
    const migration=await readFile("migrations/0002_queue_pending_tasks.sql","utf8");
    await database.prepare(migration.trim().replace(/;$/," ")).run();
    expect(await tool(dot.access_token,"get_request",{id:legacyTask.id})).toMatchObject({kind:"task",status:"queued"});
    expect(await tool(dot.access_token,"get_request",{id:rejectedTask.id},true)).toBe("Request not found");
    await drain();
    expect(deliveries).toHaveLength(0);

    expect(await (await modernRpc(dot.access_token,"events/subscribe",{
      name:"request.ready",arguments:{thread},delivery:{mode:"webhook",url:callback,secret:"whsec_"+secretBytes.toString("base64")}
    })).json()).toMatchObject({result:{resultType:"complete",id:expect.stringMatching(/^sub_/)}});
    await drain();
    await expect.poll(()=>deliveries).toHaveLength(2);
    expect(deliveries.map(delivery=>delivery.data)).toEqual(expect.arrayContaining([
      {request_id:queued.id,thread,kind:"discussion"},{request_id:legacyTask.id,thread,kind:"task"}
    ]));
    await drain();
    expect(deliveries).toHaveLength(2);
    expect(await (await modernRpc(dot.access_token,"tools/call",{
      name:"get_request",arguments:{id:queued.id}
    })).json()).toMatchObject({result:{resultType:"complete",content:[{text:expect.stringContaining(queued.id)}]}});

    expect(await (await rpc(dot.access_token,"events/unsubscribe",{
      name:"request.ready",arguments:{thread},delivery:{mode:"webhook",url:callback}
    })).json()).toMatchObject({result:{}});
    for (const {id} of [queued,legacyTask,outsideThread]) {
      await tool(dot.access_token,"claim_request",{id});
      await tool(dot.access_token,"report_result",{id,status:"done",message:"handled"});
    }
  });
  it("delivers signed discussions and handles progress, result, follow-up and isolated artifacts",async()=>{
    expect((await (await subscribe(undefined,"https://callback.example.test.evil.test/events/agent")).json() as any).error.code).toBe(-32015);
    expect((await (await subscribe()).json() as any).result.id).toMatch(/^sub_/);
    const key=nonce(), r=await ask("discussion",{request_key:key});
    expect((await ask("discussion",{request_key:key})).id).toBe(r.id);
    await expect.poll(()=>deliveries.some(d=>d.data.request_id===r.id)).toBe(true);
    expect(deliveries.find(d=>d.data.request_id===r.id)?.data).toEqual({request_id:r.id,thread:r.thread,kind:"discussion"});
    expect((await tool(dot.access_token,"get_request",{id:r.id})).message).toBe("Elate design feedback");
    expect((await tool(dot.access_token,"claim_request",{id:r.id})).claimed).toBe(true);
    expect((await tool(dot.access_token,"claim_request",{id:r.id})).claimed).toBe(false);
    const progress={id:r.id,report_key:nonce(),message:"looks good"};
    await tool(dot.access_token,"report_progress",progress);
    await tool(dot.access_token,"report_progress",progress);
    const file=await tool(dot.access_token,"artifact_put",{request_id:r.id,name:"review.txt",git_sha:"a".repeat(40),base64:"b2s="});
    expect((await tool(gem.access_token,"artifact_read",{id:file.id})).base64).toBe("b2s=");
    expect(await tool(other.access_token,"artifact_read",{id:file.id},true)).toBe("Request not found");
    await tool(dot.access_token,"report_result",{id:r.id,status:"done",message:"approved"});
    expect(await tool(gem.access_token,"get_result",{id:r.id})).toMatchObject({status:"done",result:"approved",progress:[{body:"looks good"}],artifacts:[{id:file.id}]});
    expect((await (await api("artifact/"+file.id)).text()).trim()).toBe("ok");
    expect((await ask("discussion",{parent:r.id})).thread).toBe(r.thread);
    const upload=await tool(dot.access_token,"artifact_upload_link",{request_id:r.id,name:"log.bin",bytes:3});
    const postFile=()=>worker.dispatchFetch(upload.url,{method:"PUT",headers:{"Content-Length":"3"},body:"abc"});
    const uploaded=await postFile();
    expect(uploaded.status,await uploaded.clone().text()).toBe(201);
    expect((await postFile()).status).toBe(404);
    const download=await tool(gem.access_token,"artifact_download_link",{id:upload.id});
    expect(await (await worker.dispatchFetch(download.url)).text()).toBe("abc");

  });
  it("queues a task immediately and retries delivery with a stable event ID",async()=>{
    webhookStatus=503;
    const request_key=nonce(), r=await ask("task",{request_key});
    expect(r.status).toBe("queued");
    expect((await ask("task",{request_key})).id).toBe(r.id);
    expect(await tool(dot.access_token,"get_request",{id:r.id})).toMatchObject({kind:"task",status:"queued"});
    await expect.poll(()=>deliveries.filter(d=>d.data.request_id===r.id).length).toBe(1);
    await expect.poll(async()=>Number((await (await db()).prepare("SELECT next FROM deliveries WHERE request=?").bind(r.id).first("next"))) - Date.now()).toBeGreaterThan(20000);
    webhookStatus=204;
    await (await db()).prepare("UPDATE deliveries SET next=0 WHERE request=?").bind(r.id).run();
    await drain();
    await expect.poll(()=>deliveries.filter(d=>d.data.request_id===r.id).length).toBe(2);
    expect(new Set(deliveries.filter(d=>d.data.request_id===r.id).map(d=>d.eventId)).size).toBe(1);
    expect(deliveries.find(d=>d.data.request_id===r.id)?.data).toEqual({request_id:r.id,thread:r.thread,kind:"task"});
  });
  it("returns Dot's reply in the original ask_dot call by default",async()=>{
    const thread=nonce();
    const waiting=tool(gem.access_token,"ask_dot",{kind:"discussion",thread,message:"Wait for this reply",request_key:nonce()});
    await expect.poll(()=>deliveries.some(d=>d.data.thread===thread)).toBe(true);
    const id=deliveries.find(d=>d.data.thread===thread)!.data.request_id;
    expect(await tool(dot.access_token,"claim_request",{id})).toMatchObject({claimed:true});
    await tool(dot.access_token,"report_result",{id,status:"done",message:"Reply in the same call"});
    expect(await waiting).toMatchObject({id,status:"done",result:"Reply in the same call",wait_timed_out:false});
  });
  it("returns a bounded wait timeout and reads a late result by the same ID",async()=>{
    const start=performance.now();
    const queued=await ask("task",{wait_seconds:1});
    expect(performance.now()-start).toBeGreaterThanOrEqual(900);
    expect(queued).toMatchObject({status:"queued",result:null,wait_timed_out:true,
      next_check:{id:queued.id,wait_seconds:1}});
    expect(await tool(other.access_token,"get_result",{id:queued.id,wait_seconds:1},true)).toBe("Request not found");
    expect(await tool(dot.access_token,"claim_request",{id:queued.id})).toMatchObject({claimed:true});
    const timedOut=await tool(gem.access_token,"get_result",queued.next_check);
    expect(timedOut).toMatchObject({status:"running",wait_timed_out:true});
    expect(timedOut).not.toHaveProperty("next_check");
    await tool(dot.access_token,"report_result",{id:queued.id,status:"done",message:"Finished after the timeout"});
    expect(await tool(gem.access_token,"get_result",{id:queued.id})).toMatchObject({status:"done",result:"Finished after the timeout"});
  });
  it("filters by thread and stops delivery after unsubscribe",async()=>{
    const eventParams=(thread?:string)=>({name:"request.ready",arguments:thread?{thread}:{},delivery:{mode:"webhook",url:callback}});
    const unsubscribe=async (thread?:string)=>expect(await (await rpc(dot.access_token,"events/unsubscribe",eventParams(thread))).json()).toMatchObject({result:{}});
    await unsubscribe();
    const thread=nonce();
    const first=await (await subscribe(thread)).json() as {result:{id:string}};
    const second=await (await subscribe(thread)).json() as {result:{id:string}};
    expect(first.result.id).toBe(second.result.id);
    const match=await ask("discussion",{thread}), other=await ask();
    await expect.poll(()=>deliveries.some(d=>d.data.request_id===match.id)).toBe(true);
    await drain();
    expect(deliveries.some(d=>d.data.request_id===other.id)).toBe(false);
    await unsubscribe(thread);
    const after=await ask("discussion",{thread});
    await drain();
    expect(deliveries.some(d=>d.data.request_id===after.id)).toBe(false);
  });
  it("enforces repository entitlements before calling GitHub and scopes installation tokens",async()=>{
    expect(await tool(gem.access_token,"github_get_file",{repo:"test/app",path:"src/index.ts"},true)).toBe("GitHub operation not authorized");
    expect(githubCalls).toHaveLength(0);
    expect((await api("policy",{client:gem.id,repo:"test/app",mode:"read"})).status).toBe(200);
    expect(await tool(gem.access_token,"github_get_file",{repo:"test/app",path:"src/index.ts"})).toEqual({mock:true});
    expect(sentPermission).toEqual({repositories:["app"],permissions:{contents:"read"}});
    expect(await tool(gem.access_token,"github_create_branch",{repo:"test/app",branch:"aglnk/test",sha:"a".repeat(40)},true)).toBe("GitHub operation not authorized");
    expect((await api("policy",{client:gem.id,repo:"test/app",mode:"write"})).status).toBe(200);
    expect(await tool(gem.access_token,"github_create_branch",{repo:"test/app",branch:"aglnk/test",sha:"a".repeat(40)})).toEqual({mock:true});
    expect(sentPermission).toEqual({repositories:["app"],permissions:{contents:"write"}});
    expect((await api("revoke",{client:gem.id})).status).toBe(200);
    expect((await rpc(gem.access_token,"tools/list")).status).toBe(403);
  });
});
