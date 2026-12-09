import {afterAll,beforeAll,describe,expect,it} from "vitest";
import {Miniflare} from "miniflare";
import {createHash,createHmac,generateKeyPairSync,randomUUID} from "node:crypto";
import {readdir,readFile} from "node:fs/promises";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StreamableHTTPClientTransport} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {unstable_splitSqlQuery} from "wrangler";
import {wakeAlarmQuery} from "../src/events";

const origin="https://aglnk.example.test", callback="https://callback.example.test/events/agent";
const secondaryCallback="https://callback.example.test/events/secondary";
const admin="admin-key-".repeat(6), dotKey="dot-key-".repeat(6), gemKey="gemini-key-".repeat(6);
const secretBytes=Buffer.alloc(32,9);
let worker:Miniflare, dot:{id:string;access_token:string}, gem:{id:string;access_token:string}, other:{id:string;access_token:string};
let webhookStatus=204, manifestConversionStatus=200;
const deliveries:{eventId:string; data:{request_id:string;thread:string;kind:string}}[]=[];
const githubCalls:string[]=[];
let sentPermission:unknown, sentTree:unknown, onWebhook:(()=>Promise<void>)|undefined, onManifestConvert:(()=>Promise<void>)|undefined;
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
  const pkcs1Pem=privateKey.export({format:"pem",type:"pkcs1"}).toString();
  worker=new Miniflare({unsafeTriggerHandlers:true,workers:[{name:"aglnk",modules:true,scriptPath:".deploy/index.js",compatibilityDate:"2025-09-15",compatibilityFlags:["nodejs_compat", "global_fetch_strictly_public"],
    d1Databases:["DB"],kvNamespaces:["OAUTH_KV"],r2Buckets:["ARTIFACTS"],
    durableObjects:{WAKE_SCHEDULER:{className:"WakeScheduler",useSQLite:true}},
    serviceBindings:{ASSETS:async () => new Response("admin assets")},
    bindings:{PUBLIC_ORIGIN:origin,ADMIN_KEY:admin,DOT_PAIR_KEY:dotKey,GEMINI_PAIR_KEY:gemKey,CALLBACK_HOST:"callback.example.test",
      CALLBACK_PATH_PREFIX:"/events/",WEBHOOK_ENCRYPTION_KEY:Buffer.alloc(32,7).toString("base64"),GITHUB_APP_ID:"2",GITHUB_INSTALLATION_ID:"7",
      GITHUB_PRIVATE_KEY:privateKey.export({format:"pem",type:"pkcs8"}).toString()},
    outboundService:async (req: globalThis.Request)=>{
      const url=new URL(req.url);
      if(url.host==="api.github.com"){
        githubCalls.push(req.method+" "+url.pathname);
        if(url.pathname==="/app-manifests/manifest_empty_200/conversions" && req.method==="POST")
          return new Response("",{status:200,headers:{"Content-Type":"application/json"}});
        if(url.pathname==="/app-manifests/manifest_code_123/conversions" && req.method==="POST") {
          if(onManifestConvert){const hook=onManifestConvert;onManifestConvert=undefined;await hook();}
          if(manifestConversionStatus!==200) {
            const st=manifestConversionStatus;
            manifestConversionStatus=200;
            return new Response("upstream error",{status:st});
          }
          return Response.json({id:2,slug:"aglnk-dev",name:"Aglnk Dev",html_url:"https://github.com/apps/aglnk-dev",pem:pkcs1Pem});
        }
        if(url.pathname==="/app") return Response.json({id:2,slug:"aglnk-dev",name:"Aglnk Dev",html_url:"https://github.com/apps/aglnk-dev"});
        if(url.pathname==="/app/installations") return Response.json([{id:7,account:{login:"mjy194",type:"User"},html_url:"https://github.com/settings/installations/7",repository_selection:"selected"}]);
        if(url.pathname==="/app/installations/7") return Response.json({id:7,account:{login:"mjy194",type:"User"},html_url:"https://github.com/settings/installations/7",repository_selection:"selected"});
        if(url.pathname==="/app/installations/999") return new Response("Not Found",{status:404});
        if(url.pathname==="/installation/repositories") return Response.json({total_count:2,repositories:[
          {full_name:"mjy194/aglnk",private:false,description:"Agent link bridge",html_url:"https://github.com/mjy194/aglnk",default_branch:"main"},
          {full_name:"mjy194/syle",private:true,description:"Hypervisor",html_url:"https://github.com/mjy194/syle",default_branch:"main"}
        ]});
        if(url.pathname.endsWith("/installation"))return Response.json({id:7});
        if(url.pathname.endsWith("/access_tokens")){sentPermission=await req.json();return Response.json({token:"test-token"});}
        if(url.pathname.includes("/git/ref/heads/")) return Response.json({object:{sha:"a".repeat(40)}});
        if(url.pathname.includes("/git/commits")) return Response.json({tree:{sha:"b".repeat(40)},sha:"c".repeat(40)});
        if(url.pathname.endsWith("/git/trees")){sentTree=await req.json();return Response.json({sha:"d".repeat(40)});}
        return Response.json({mock:true});
      }
      if(url.href!==callback && url.href!==secondaryCallback) return new Response(null,{status:404});
      const body=await req.text(), id=req.headers.get("webhook-id"), t=req.headers.get("webhook-timestamp");
      const expected=createHmac("sha256",secretBytes).update(id+"."+t+"."+body).digest("base64");
      if(req.headers.get("webhook-signature")!=="v1,"+expected || !req.headers.get("X-MCP-Subscription-Id"))
        return new Response(null,{status:401});
      const event=JSON.parse(body);
      if(event.type==="verification") return Response.json({challenge:event.challenge});
      if(event.eventId!==id) return new Response(null,{status:400});
      if(onWebhook){const hook=onWebhook;onWebhook=undefined;await hook();}
      deliveries.push(event);
      return new Response(null,{status:url.href===secondaryCallback?503:webhookStatus});
    }
  }]});
  // The legacy queue test applies 0002 to its own fixtures.
  const files=(await readdir("migrations")).filter(name=>name.endsWith(".sql")&&!name.startsWith("0002_")).sort();
  const database=await db();
  for(const file of files) {
    const sql=await readFile("migrations/"+file,"utf8");
    await database.batch(unstable_splitSqlQuery(sql).map(statement=>database.prepare(statement)));
  }
  dot=await connect("dot"); gem=await connect("gemini"); other=await connect("gemini");
},30000);
afterAll(async()=>{await worker?.dispose();});

describe("aglnk worker",()=>{
  it("plans alarms from queued requests and only retries the current generation",async()=>{
    const thread=nonce(), id=nonce(), completed=nonce();
    const {result:{id:subscription}}=await (await subscribe(thread)).json() as {result:{id:string}};
    const database=await db(), t=Date.now(), retryAt=t+120_000;
    const insert=database.prepare(`INSERT INTO requests(id,client,request_key,thread,kind,body,status,created,ready,updated,
      wake_generation,wake_at,automatic_wakes) VALUES(?,?,?,?,'task','fixture',?,?,?,?,3,?,3)`);
    await database.batch([
      insert.bind(id,gem.id,id,thread,"queued",t-120_000,t-120_000,t-120_000,t-120_000),
      insert.bind(completed,gem.id,completed,thread,"done",t-120_000,t-120_000,t-120_000,t-120_000),
      database.prepare("INSERT INTO deliveries(subscription,request,next,state) VALUES(?,?,0,'pending')").bind(subscription,id),
      database.prepare(`INSERT INTO wake_deliveries(subscription,request,next,state,generation) VALUES
        (?, ?, 0, 'pending', 1), (?, ?, 0, 'pending', 2), (?, ?, ?, 'pending', 3), (?, ?, 0, 'pending', 3)`)
        .bind(subscription,id,subscription,id,subscription,id,retryAt,subscription,completed)
    ]);
    const plan=await database.prepare("EXPLAIN QUERY PLAN "+wakeAlarmQuery).bind(t).all<{detail:string}>();
    const details=plan.results.map(row=>row.detail).join("\n");
    expect(details).not.toMatch(/MATERIALIZE request_deliveries|SCAN (?:d|deliveries|wake_deliveries)\b|\b(?:deliveries|wake_deliveries)_ready\b/);
    for(const index of ["deliveries_request_generation","wake_deliveries_request_generation"]) {
      expect(details).toContain(`${index} (request=? AND generation=?)`);
    }
    expect(await database.prepare(wakeAlarmQuery).bind(t).first("deadline")).toBe(retryAt);
    await drain();
    const observed=()=>deliveries.filter(d=>d.data.thread===thread).map(d=>d.eventId);
    expect(observed()).toHaveLength(0);
    await database.prepare("UPDATE wake_deliveries SET next=? WHERE request=? AND generation=3").bind(Date.now()+1000,id).run();
    await drain();
    await expect.poll(observed,{timeout:4000}).toEqual([`evt_${id}_3`]);
    await tool(dot.access_token,"report_result",{id,status:"done",message:"handled"});
    await database.prepare("DELETE FROM subscriptions WHERE id=?").bind(subscription).run();
    // Other tests assert exact counts on the webhook fixture.
    deliveries.splice(deliveries.findIndex(d=>d.data.thread===thread),1);
  });
  it("issues a private Gemini OAuth client from the admin console and binds it to Gemini",async()=>{
    const redirect="https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-fixture";
    const create=(uri=redirect,key=admin,requestOrigin=origin,alias?:string)=>worker.dispatchFetch(origin+"/admin/api/gemini-client",{
      ...post({redirect_uri:uri,alias}),headers:{"Content-Type":"application/json",Authorization:"Bearer "+key,Origin:requestOrigin}
    });
    expect((await create(redirect,"wrong")).status).toBe(401);
    expect((await create(redirect,admin,"https://wrong.example.test")).status).toBe(403);
    expect((await create("https://oauth-redirect.googleusercontent.com.evil.test/r/test")).status).toBe(400);

    const invalidAlias=await create(redirect,admin,origin,"bad\nalias");
    expect(invalidAlias.status).toBe(400);
    expect(await invalidAlias.text()).toContain("别名格式无效");
    const created=await create();
    expect(created.status).toBe(201);
    expect(created.headers.get("Cache-Control")).toBe("no-store");
    const {client_id:id,client_secret:secret,alias}=await created.json() as {client_id:string;client_secret:string;alias:string|null};
    expect(alias).toBeNull();
    expect(typeof secret==="string"&&secret.length>=32).toBe(true);
    const state=await (await api("state")).text();
    expect(JSON.parse(state).clients).toContainEqual({id,role:"gemini",alias:null,revoked:0});
    expect(state.includes(secret)).toBe(false);
    const named=await create(redirect,admin,origin,"  Named Gemini  ");
    expect(named.status).toBe(201);
    const namedClient=await named.json() as {client_id:string;alias:string};
    expect(namedClient.alias).toBe("Named Gemini");
    expect((await (await api("state")).json() as {clients:unknown[]}).clients)
      .toContainEqual({id:namedClient.client_id,role:"gemini",alias:"Named Gemini",revoked:0});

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
  it("rejects emergency wakes without an eligible subscription or the proper admin origin",async()=>{
    const thread=nonce();
    const r=await ask("task",{thread});
    const path=`request/${r.id}/wake`;
    expect((await api(path,{},dot.access_token)).status).toBe(401);
    expect((await worker.dispatchFetch(origin+"/admin/api/"+path,{method:"POST",
      headers:{Authorization:"Bearer "+admin,Origin:"https://wrong.example.test"}})).status).toBe(403);
    expect((await api(path,{})).status).toBe(409);
    const state=await (await api("state")).json() as {requests:unknown[]};
    expect(state.requests).toContainEqual(expect.objectContaining({id:r.id,status:"queued",delivery_state:"unavailable",wake_available:0}));
    const database=await db();
    await database.prepare("UPDATE requests SET ready=0 WHERE id=?").bind(r.id).run();
    await drain();
    for(const expected of [2,3]) {
      await database.prepare("UPDATE requests SET wake_at=0 WHERE id=?").bind(r.id).run();
      await drain();
      expect(await database.prepare("SELECT automatic_wakes FROM requests WHERE id=?").bind(r.id).first("automatic_wakes")).toBe(expected);
    }
    await database.prepare("UPDATE requests SET wake_at=0 WHERE id=?").bind(r.id).run();
    await drain();
    expect(await tool(gem.access_token,"get_result",{id:r.id})).toMatchObject({status:"timed_out",result:expect.stringContaining("仍未领取")});
    expect(deliveries.filter(d=>d.data.request_id===r.id)).toHaveLength(0);
  });
  it("keeps the first receipt and its full claim window when the subscription expires",async()=>{
    const thread=nonce();
    const subscription=await (await subscribe(thread)).json() as {result:{id:string}};
    const r=await ask("task",{thread});
    const database=await db();
    const request=()=>database.prepare("SELECT status,wake_generation,wake_sent_at FROM requests WHERE id=?").bind(r.id).first();
    await expect.poll(request).toMatchObject({status:"queued",wake_generation:0,wake_sent_at:expect.any(Number)});
    const sent=await request();
    await database.batch([
      database.prepare("UPDATE requests SET ready=0 WHERE id=?").bind(r.id),
      database.prepare("UPDATE subscriptions SET expires=0 WHERE id=?").bind(subscription.result.id)
    ]);
    await drain();
    expect(await database.prepare("SELECT 1 FROM deliveries WHERE request=?").bind(r.id).first()).toBeNull();
    expect(await request()).toEqual(sent);
    const state=await (await api("state")).json() as {requests:unknown[]};
    expect(state.requests).toContainEqual(expect.objectContaining({id:r.id,status:"queued",delivery_state:"sent",wake_available:0}));
    expect((await api(`request/${r.id}/wake`,{})).status).toBe(409);
    await database.prepare("UPDATE requests SET wake_sent_at=0 WHERE id=?").bind(r.id).run();
    await drain();
    expect(await request()).toMatchObject({status:"queued",wake_generation:1,wake_sent_at:null});
    await tool(dot.access_token,"report_result",{id:r.id,status:"done",message:"handled"});
  });
  it("records success written by both older Worker delivery formats before subscription cleanup",async()=>{
    const thread=nonce();
    const subscription=await (await subscribe(thread)).json() as {result:{id:string}};
    const database=await db(), receivedAt=Date.now(), ready=receivedAt-120_000;
    const ids=[nonce(),nonce()];
    for (const [generation,id] of ids.entries()) {
      await database.batch([
        database.prepare(`INSERT INTO requests(id,client,request_key,thread,kind,body,status,created,ready,updated,wake_generation)
          VALUES(?,?,?,?,'task','fixture','queued',?,?,?,?)`).bind(id,gem.id,id,thread,ready,ready,ready,generation),
        database.prepare("INSERT INTO deliveries(subscription,request,next,state,generation,attempts) VALUES(?,?,?,'pending',?,2)")
          .bind(subscription.result.id,id,receivedAt,generation)
      ]);
    }
    await database.batch([
      // The release before wake tracking only changed state and next.
      database.prepare("UPDATE deliveries SET state='sent',next=? WHERE request=?").bind(receivedAt+60_000,ids[0]),
      // The first wake scheduler wrote a receipt on the delivery only.
      database.prepare("UPDATE deliveries SET state='sent',next=?,sent_at=? WHERE request=? AND generation=1")
        .bind(receivedAt+60_000,receivedAt,ids[1]),
      database.prepare("UPDATE subscriptions SET expires=0 WHERE id=?").bind(subscription.result.id)
    ]);
    await drain();
    const state=await (await api("state")).json() as {requests:unknown[]};
    for (const [generation,id] of ids.entries()) {
      expect(await database.prepare("SELECT wake_generation,wake_sent_at FROM requests WHERE id=?").bind(id).first())
        .toEqual({wake_generation:generation,wake_sent_at:receivedAt});
      expect(await database.prepare("SELECT 1 FROM deliveries WHERE request=?").bind(id).first()).toBeNull();
      expect(state.requests).toContainEqual(expect.objectContaining({id,status:"queued",delivery_state:"sent",wake_available:0}));
      await tool(dot.access_token,"report_result",{id,status:"done",message:"handled"});
    }
  });
  it("honors each claim deadline once one subscription accepts, even if another keeps retrying",async()=>{
    const thread=nonce();
    const primary=await (await subscribe(thread)).json() as {result:{id:string}};
    const secondary=await (await subscribe(thread,secondaryCallback)).json() as {result:{id:string}};
    const r=await ask("task",{thread});
    const database=await db();
    const delivery=(sub:string)=>database.prepare(`SELECT generation,state FROM request_deliveries
      WHERE subscription=? AND request=? ORDER BY generation DESC LIMIT 1`)
      .bind(sub,r.id).first();
    for(const generation of [0,1,2,3]) {
      await expect.poll(()=>delivery(primary.result.id)).toEqual({generation,state:"sent"});
      expect(await delivery(secondary.result.id)).toEqual({generation,state:"pending"});
      await database.prepare("UPDATE requests SET wake_sent_at=0 WHERE id=?").bind(r.id).run();
      await drain();
    }
    expect(await tool(gem.access_token,"get_result",{id:r.id})).toMatchObject({status:"timed_out"});
    await database.prepare("DELETE FROM subscriptions WHERE thread=?").bind(thread).run();
  });
  it("isolates new wake deliveries from matching late callbacks by the original Worker",async()=>{
    const thread=nonce();
    const {result:{id:subscription}}=await (await subscribe(thread)).json() as {result:{id:string}};
    const database=await db();
    const secret=await database.prepare("SELECT secret FROM subscriptions WHERE id=?").bind(subscription).first<string>("secret");
    // The original Worker matches the attempt number, subscription and secret, without a generation.
    const legacyUpdate=database.prepare(`UPDATE deliveries SET state=?,next=? WHERE subscription=? AND request=? AND attempts=?
      AND EXISTS(SELECT 1 FROM subscriptions WHERE id=? AND secret=?)`);
    for(const legacyState of ["sent","dead","pending"]) {
      const id=nonce(), queuedAt=Date.now();
      const legacyNext=queuedAt+75_000;
      await database.batch([
        database.prepare(`INSERT INTO requests(id,client,request_key,thread,kind,body,status,created,ready,updated)
          VALUES(?,?,?,?,'task','fixture','queued',?,?,?)`).bind(id,gem.id,id,thread,queuedAt,queuedAt,queuedAt),
        database.prepare("INSERT INTO deliveries(subscription,request,next,state,attempts) VALUES(?,?,?,'pending',1)")
          .bind(subscription,id,queuedAt+30_000)
      ]);
      const current=()=>database.prepare("SELECT generation,state,attempts,next,sent_at FROM wake_deliveries WHERE subscription=? AND request=?")
        .bind(subscription,id).first();
      const writeLegacy=()=>legacyUpdate.bind(legacyState,legacyNext,subscription,id,1,subscription,secret).run();
      let sawInFlight=false;
      onWebhook=async()=>{
        const inFlight=await current();
        expect(inFlight).toMatchObject({generation:1,state:"pending",attempts:1,sent_at:null});
        expect((await writeLegacy()).meta.changes).toBe(1);
        expect(await current()).toEqual(inFlight);
        sawInFlight=true;
      };
      expect((await api(`request/${id}/wake`,{})).status).toBe(202);
      await expect.poll(current).toMatchObject({generation:1,state:"sent",attempts:1,sent_at:expect.any(Number)});
      expect(sawInFlight).toBe(true);
      const delivered=await current();
      const receipt=()=>database.prepare("SELECT wake_sent_at FROM requests WHERE id=?").bind(id).first("wake_sent_at");
      expect(await receipt()).toBe(delivered?.sent_at);
      expect((await writeLegacy()).meta.changes).toBe(1);
      expect(await current()).toEqual(delivered);
      expect(await receipt()).toBe(delivered?.sent_at);
      expect(deliveries.filter(d=>d.data.request_id===id).map(d=>d.eventId)).toEqual([`evt_${id}_1`]);
      await tool(dot.access_token,"report_result",{id,status:"done",message:"handled"});
    }
    await database.prepare("DELETE FROM subscriptions WHERE thread=?").bind(thread).run();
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
    const okSha=createHash("sha256").update("ok").digest("hex");
    expect(await tool(dot.access_token,"artifact_put",{request_id:r.id,name:"bad.txt",sha256:"0".repeat(64),base64:"b2s="},true)).toContain("SHA-256 mismatch");
    const file=await tool(dot.access_token,"artifact_put",{request_id:r.id,name:"review.txt",git_sha:"a".repeat(40),sha256:okSha,base64:"b2s="});
    expect(file.sha256).toBe(okSha);
    expect((await tool(gem.access_token,"artifact_read",{id:file.id})).base64).toBe("b2s=");
    expect(await tool(other.access_token,"artifact_read",{id:file.id},true)).toBe("Request not found");
    await tool(dot.access_token,"report_result",{id:r.id,status:"done",message:"approved"});
    expect(await tool(gem.access_token,"get_result",{id:r.id})).toMatchObject({status:"done",result:"approved",progress:[{body:"looks good"}],artifacts:[{id:file.id}]});
    expect((await (await api("artifact/"+file.id)).text()).trim()).toBe("ok");
    const badArtGet=await api("artifact/not-a-uuid");
    expect(badArtGet.status).toBe(400);
    expect(badArtGet.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(badArtGet.headers.get("X-Frame-Options")).toBe("DENY");
    const badArtDel=await worker.dispatchFetch(origin+"/admin/api/artifact/not-a-uuid",{method:"DELETE",headers:{Authorization:"Bearer "+admin}});
    expect(badArtDel.status).toBe(400);
    expect(badArtDel.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(badArtDel.headers.get("X-Frame-Options")).toBe("DENY");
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
    const database=await db();
    await database.prepare("UPDATE requests SET ready=0 WHERE id=?").bind(r.id).run();
    await drain();
    expect(await database.prepare("SELECT wake_generation FROM requests WHERE id=?").bind(r.id).first("wake_generation")).toBe(0);
    webhookStatus=204;
    await database.prepare("UPDATE deliveries SET next=0 WHERE request=?").bind(r.id).run();
    await drain();
    await expect.poll(()=>deliveries.filter(d=>d.data.request_id===r.id).length).toBe(2);
    expect(new Set(deliveries.filter(d=>d.data.request_id===r.id).map(d=>d.eventId)).size).toBe(1);
    expect(deliveries.find(d=>d.data.request_id===r.id)?.data).toEqual({request_id:r.id,thread:r.thread,kind:"task"});
  });
  it("retries the final wake on its own alarm before it can time out",async()=>{
    const id=nonce(), database=await db(), queuedAt=Date.now()-120_000;
    await database.prepare(`INSERT INTO requests(id,client,request_key,thread,kind,body,status,created,ready,updated,
      wake_generation,wake_at,automatic_wakes) VALUES(?,?,?,?,'task','fixture','queued',?,?,?,3,?,3)`)
      .bind(id,gem.id,id,id,queuedAt,queuedAt,queuedAt,queuedAt).run();
    const observed=()=>deliveries.filter(d=>d.data.request_id===id);
    webhookStatus=503;
    try {
      await drain();
      expect(observed().map(event=>event.eventId)).toEqual([`evt_${id}_3`]);
      expect(await tool(gem.access_token,"get_result",{id})).toMatchObject({status:"queued"});
    } finally {
      webhookStatus=204;
    }
    await database.prepare("UPDATE wake_deliveries SET next=? WHERE request=?").bind(Date.now()+1000,id).run();
    await drain();
    expect(observed()).toHaveLength(1);
    await expect.poll(()=>observed().map(event=>event.eventId),{timeout:4000}).toEqual([`evt_${id}_3`,`evt_${id}_3`]);
    await expect.poll(()=>database.prepare("SELECT wake_sent_at FROM requests WHERE id=?").bind(id).first("wake_sent_at"))
      .toEqual(expect.any(Number));
    expect(await tool(gem.access_token,"get_result",{id})).toMatchObject({status:"queued"});
    await database.prepare("UPDATE requests SET wake_sent_at=0 WHERE id=?").bind(id).run();
    await drain();
    expect(await tool(gem.access_token,"get_result",{id})).toMatchObject({status:"timed_out"});
  });
  it("drains batches of unsent final wakes before any claim window can expire",async()=>{
    const database=await db(), thread=nonce(), queuedAt=Date.now()-120_000;
    const ids=Array.from({length:55},()=>nonce());
    const insert=database.prepare(`INSERT INTO requests(id,client,request_key,thread,kind,body,status,created,ready,updated,
      wake_generation,wake_at,automatic_wakes) VALUES(?,?,?,?,'task','fixture','queued',?,?,?,3,?,3)`);
    await database.batch(ids.map(id=>insert.bind(id,gem.id,id,thread,queuedAt,queuedAt,queuedAt,queuedAt)));
    await drain();
    await expect.poll(async()=>await database.prepare(`SELECT COUNT(*) AS count FROM requests
      WHERE thread=? AND status='queued' AND wake_generation=3 AND wake_sent_at IS NOT NULL`).bind(thread).first("count"),
      {timeout:8000}).toBe(ids.length);
    const observed=deliveries.filter(d=>d.data.thread===thread);
    expect(observed.map(d=>d.eventId).sort()).toEqual(ids.map(id=>`evt_${id}_3`).sort());
    await database.prepare("UPDATE requests SET status='done' WHERE thread=?").bind(thread).run();
  },10000);
  it("wakes at 30 seconds, one minute and five minutes, then times out if unclaimed",async()=>{
    expect((await (await subscribe()).json() as any).result.id).toMatch(/^sub_/);
    const r=await ask("task");
    const database=await db();
    const observed=()=>deliveries.filter(d=>d.data.request_id===r.id);
    const delivery=()=>database.prepare("SELECT generation,state FROM request_deliveries WHERE request=? ORDER BY generation DESC LIMIT 1").bind(r.id).first();
    const ageDelivery=(seconds:number)=>database.prepare("UPDATE requests SET wake_sent_at=? WHERE id=?")
      .bind(Date.now()-seconds*1000,r.id).run();
    await expect.poll(delivery).toEqual({generation:0,state:"sent"});
    const delays=[30,60,300];
    for(const [generation,delay] of delays.entries()) {
      await ageDelivery(delay-5);
      await drain();
      expect(await delivery()).toEqual({generation,state:"sent"});
      await ageDelivery(delay+5);
      await Promise.all([drain(),drain()]);
      await expect.poll(delivery).toEqual({generation:generation+1,state:"sent"});
      expect(observed()).toHaveLength(generation+2);
    }
    await ageDelivery(25);
    await drain();
    const state=await (await api("state")).json() as {requests:unknown[]};
    expect(state.requests).toContainEqual(expect.objectContaining({id:r.id,status:"queued",delivery_state:"sent",automatic_wakes:3}));
    await ageDelivery(35);
    await drain();
    expect(await tool(gem.access_token,"get_result",{id:r.id})).toMatchObject({status:"timed_out",result:expect.stringContaining("仍未领取")});
    expect(await tool(dot.access_token,"claim_request",{id:r.id})).toMatchObject({claimed:false});
    expect(new Set(observed().map(event=>event.eventId)).size).toBe(4);
    expect(observed().map(event=>event.data)).toEqual(Array(4).fill({request_id:r.id,thread:r.thread,kind:"task"}));
  });
  it("runs the next wake alarm without waiting for a cron tick",async()=>{
    const request_key=nonce();
    const r=await ask("task",{request_key});
    const database=await db();
    const delivery=()=>database.prepare("SELECT generation,state FROM request_deliveries WHERE request=? ORDER BY generation DESC LIMIT 1").bind(r.id).first();
    await expect.poll(delivery).toEqual({generation:0,state:"sent"});
    await database.prepare("UPDATE requests SET wake_sent_at=? WHERE id=?").bind(Date.now()-28_000,r.id).run();
    expect((await ask("task",{request_key})).id).toBe(r.id);
    expect(await delivery()).toEqual({generation:0,state:"sent"});
    await expect.poll(delivery,{timeout:4500}).toEqual({generation:1,state:"sent"});
    await tool(dot.access_token,"report_result",{id:r.id,status:"done",message:"handled"});
  });
  it("allows a manual wake after an automatic wake and limits manual repeats for five seconds",async()=>{
    expect(await (await subscribe()).json()).toMatchObject({result:{id:expect.stringMatching(/^sub_/)}});
    const r=await ask("task");
    const database=await db();
    const delivery=()=>database.prepare("SELECT generation,state FROM request_deliveries WHERE request=? ORDER BY generation DESC LIMIT 1").bind(r.id).first();
    await expect.poll(delivery).toEqual({generation:0,state:"sent"});
    await database.prepare("UPDATE requests SET wake_sent_at=? WHERE id=?").bind(Date.now()-35_000,r.id).run();
    await drain();
    await expect.poll(delivery).toEqual({generation:1,state:"sent"});

    const path=`request/${r.id}/wake`;
    const outcomes=await Promise.all([api(path,{}),api(path,{})]);
    expect(outcomes.map(response=>response.status).sort()).toEqual([202,429]);
    await expect.poll(delivery).toEqual({generation:2,state:"sent"});
    await database.prepare("UPDATE requests SET manual_wake_at=? WHERE id=?").bind(Date.now()-5_000,r.id).run();
    expect((await api(path,{})).status).toBe(202);
    await expect.poll(delivery).toEqual({generation:3,state:"sent"});
    expect(await database.prepare("SELECT automatic_wakes FROM requests WHERE id=?").bind(r.id).first()).toEqual({automatic_wakes:1});
    expect(await tool(dot.access_token,"claim_request",{id:r.id})).toMatchObject({claimed:true});
    expect(await tool(dot.access_token,"claim_request",{id:r.id})).toMatchObject({claimed:false});
    expect((await api(path,{})).status).toBe(409);
    await drain();
    expect(deliveries.filter(d=>d.data.request_id===r.id)).toHaveLength(4);
    await tool(dot.access_token,"report_result",{id:r.id,status:"done",message:"handled"});
  });
  it("reopens a pickup timeout on the original request with a new wake budget",async()=>{
    expect(await (await subscribe()).json()).toMatchObject({result:{id:expect.stringMatching(/^sub_/)}});
    const request_key=nonce(), r=await ask("task",{request_key});
    const database=await db();
    await expect.poll(()=>database.prepare("SELECT wake_sent_at FROM requests WHERE id=?").bind(r.id).first("wake_sent_at"))
      .toEqual(expect.any(Number));
    const finalWakeAt=Date.now()-35_000;
    await database.prepare(`UPDATE requests SET automatic_wakes=3,wake_sent_at=?,wake_at=? WHERE id=?`)
      .bind(finalWakeAt,finalWakeAt,r.id).run();
    await drain();
    expect(await tool(gem.access_token,"get_result",{id:r.id,wait_seconds:1}))
      .toMatchObject({status:"timed_out",wait_timed_out:false});
    expect(await tool(dot.access_token,"get_request",{id:r.id})).toMatchObject({status:"timed_out"});
    expect(await ask("task",{request_key})).toMatchObject({id:r.id,status:"timed_out"});
    expect(await tool(dot.access_token,"claim_request",{id:r.id})).toMatchObject({claimed:false});
    expect(await tool(dot.access_token,"report_result",{id:r.id,status:"failed",message:"late"},true)).toContain("already closed");
    const state=await (await api("state")).json() as {requests:unknown[]};
    expect(state.requests).toContainEqual(expect.objectContaining({id:r.id,status:"timed_out",wake_available:1}));

    const path=`request/${r.id}/wake`;
    const responses=await Promise.all([api(path,{}),api(path,{})]);
    expect(responses.map(res=>res.status).sort()).toEqual([202,429]);
    await expect.poll(()=>database.prepare("SELECT state FROM wake_deliveries WHERE request=? AND generation=1")
      .bind(r.id).first("state")).toBe("sent");
    expect(await database.prepare("SELECT status,result,timed_out_at,automatic_wakes,wake_generation FROM requests WHERE id=?")
      .bind(r.id).first()).toEqual({status:"queued",result:null,timed_out_at:null,automatic_wakes:0,wake_generation:1});
    expect(await ask("task",{request_key})).toMatchObject({id:r.id,status:"queued"});
    expect(deliveries.filter(d=>d.data.request_id===r.id).map(d=>d.eventId)).toEqual([`evt_${r.id}`,`evt_${r.id}_1`]);
    expect(await tool(dot.access_token,"claim_request",{id:r.id})).toMatchObject({claimed:true});
    await tool(dot.access_token,"report_result",{id:r.id,status:"failed",message:"Execution failed"});
    expect(await tool(gem.access_token,"get_result",{id:r.id})).toMatchObject({status:"failed",result:"Execution failed"});
    expect((await api(path,{})).status).toBe(409);
  });
  it("skips due automatic wakes and pending transport retries after Dot claims the request",async()=>{
    expect((await (await subscribe()).json() as any).result.id).toMatch(/^sub_/);
    const sent=await ask("task");
    const database=await db();
    const deliveryState=(request:string)=>database.prepare("SELECT state FROM deliveries WHERE request=?").bind(request).first("state");
    await expect.poll(()=>deliveryState(sent.id)).toBe("sent");
    let pending:{id:string};
    webhookStatus=503;
    try {
      pending=await ask("task");
      const next=()=>database.prepare("SELECT next FROM deliveries WHERE request=? AND state='pending'").bind(pending.id).first("next");
      await expect.poll(async()=>Number(await next())-Date.now()).toBeGreaterThan(20_000);
    } finally {
      webhookStatus=204;
    }
    await database.batch([
      database.prepare("UPDATE requests SET wake_sent_at=0 WHERE id=?").bind(sent.id),
      database.prepare("UPDATE deliveries SET next=0 WHERE request=?").bind(pending.id)
    ]);
    for (const {id} of [sent,pending]) {
      expect(await tool(dot.access_token,"claim_request",{id})).toMatchObject({claimed:true});
    }
    await drain();
    for (const {id} of [sent,pending]) {
      expect(deliveries.filter(d=>d.data.request_id===id)).toHaveLength(1);
      expect(await database.prepare("SELECT wake_generation FROM requests WHERE id=?").bind(id).first("wake_generation")).toBe(0);
      await tool(dot.access_token,"report_result",{id,status:"done",message:"handled"});
    }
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
    expect((await api("policy",{client:gem.id,repo:"test/app",mode:"read"})).status).toBe(404);
    expect((await api("repos",{repo:"test/app"})).status).toBe(201);
    expect((await api("policy",{client:gem.id,repo:"test/app",mode:"read"})).status).toBe(200);
    expect(await tool(gem.access_token,"github_get_file",{repo:"test/app",path:"src/index.ts"})).toEqual({mock:true});
    expect(await tool(dot.access_token,"github_get_file",{repo:"test/app",path:"src/index.ts"},true)).toBe("GitHub operation not authorized");
    expect((await api("policy",{client:dot.id,repo:"test/app",mode:"read"})).status).toBe(200);
    expect(await tool(dot.access_token,"github_get_file",{repo:"test/app",path:"src/index.ts"})).toEqual({mock:true});
    const dotReadCalls=githubCalls.length;
    expect(await tool(dot.access_token,"github_create_branch",{repo:"test/app",branch:"aglnk/test",sha:"a".repeat(40)},true)).toBe("GitHub operation not authorized");
    expect((await api("policy",{client:dot.id,repo:"test/app",mode:"none"})).status).toBe(200);
    expect(await tool(dot.access_token,"github_get_file",{repo:"test/app",path:"src/index.ts"},true)).toBe("GitHub operation not authorized");
    expect(githubCalls).toHaveLength(dotReadCalls);
    expect(sentPermission).toEqual({repositories:["app"],permissions:{contents:"read"}});
    expect(await tool(gem.access_token,"github_create_branch",{repo:"test/app",branch:"aglnk/test",sha:"a".repeat(40)},true)).toBe("GitHub operation not authorized");
    expect((await api("policy",{client:gem.id,repo:"test/app",mode:"write"})).status).toBe(200);
    expect(await tool(gem.access_token,"github_create_branch",{repo:"test/app",branch:"aglnk/test",sha:"a".repeat(40)})).toEqual({mock:true});
    expect(sentPermission).toEqual({repositories:["app"],permissions:{contents:"write"}});
    expect(await tool(gem.access_token,"github_write_file",{repo:"test/app",branch:"aglnk/test",path:".github",message:"blocked",text:"x"},true)).toContain("disabled");
    expect(await tool(gem.access_token,"github_write_file",{repo:"test/app",branch:"aglnk/test",path:".github/workflows/ci.yml",message:"blocked",text:"x"},true)).toContain("disabled");
    expect(await tool(gem.access_token,"github_write_file",{repo:"test/app",branch:"aglnk/test",path:".githubish",message:"allowed",text:"x"})).toEqual({mock:true});
    expect(await tool(gem.access_token,"github_push_files",{repo:"test/app",branch:"aglnk/test",expected_sha:"a".repeat(40),message:"conflict",files:[{path:"a",text:"1"},{path:"a-b",text:"2"},{path:"a/c",text:"3"}]},true)).toContain("Duplicate");
    expect(await tool(gem.access_token,"github_push_files",{repo:"test/app",branch:"aglnk/test",expected_sha:"a".repeat(40),message:"modes",files:[{path:"bin/run.sh",text:"#!/bin/sh",mode:"100755"},{path:"README.txt",text:"hi"}]})).toEqual({sha:"c".repeat(40),branch:"aglnk/test"});
    expect(sentTree).toEqual({base_tree:"b".repeat(40),tree:[{path:"bin/run.sh",mode:"100755",type:"blob",content:"#!/bin/sh"},{path:"README.txt",mode:"100644",type:"blob",content:"hi"}]});
    for(const badOrigin of ["https://wrong.example.test","null"]) {
      const res=await worker.dispatchFetch(origin+"/admin/api/policy",{...post({client:gem.id,repo:"test/app",mode:"read"}),
        headers:{"Content-Type":"application/json",Authorization:"Bearer "+admin,Origin:badOrigin}});
      expect(res.status).toBe(403);
    }
    expect((await api("request/"+nonce()+"/fail",{reason:"missing"})).status).toBe(404);
    const badJson=await worker.dispatchFetch(origin+"/admin/api/request/"+nonce()+"/fail",{method:"POST",
      headers:{"Content-Type":"application/json",Authorization:"Bearer "+admin},body:"{bad"});
    expect(badJson.status).toBe(400);
    const stuck=await ask("task");
    expect(await tool(dot.access_token,"claim_request",{id:stuck.id})).toMatchObject({claimed:true});
    expect((await api("request/"+stuck.id+"/fail",{reason:"marked failed by admin"})).status).toBe(200);
    expect(await tool(dot.access_token,"report_result",{id:stuck.id,status:"done",message:"late"},true)).toContain("already closed");
    expect(await tool(gem.access_token,"get_result",{id:stuck.id})).toMatchObject({status:"failed",result:"marked failed by admin"});
    expect((await api("request/"+stuck.id+"/fail",{reason:"again"})).status).toBe(409);
    const completed=await ask("task");
    expect(await tool(dot.access_token,"claim_request",{id:completed.id})).toMatchObject({claimed:true});
    await tool(dot.access_token,"report_result",{id:completed.id,status:"done",message:"finished"});
    expect((await api("request/"+completed.id+"/fail",{reason:"too late"})).status).toBe(409);
    const database=await db();
    await database.batch([
      database.prepare("INSERT INTO subscriptions VALUES('sub_expired','dot','https://callback.example.test/events/agent','enc','',0,1)"),
      database.prepare("INSERT INTO deliveries(subscription,request,attempts,next,state) VALUES('sub_expired',?,0,0,'pending')").bind(completed.id)
    ]);
    await drain();
    expect(await database.prepare("SELECT 1 FROM subscriptions WHERE id='sub_expired'").first()).toBeNull();
    expect(await database.prepare("SELECT 1 FROM deliveries WHERE subscription='sub_expired'").first()).toBeNull();
    const rotThread=nonce();
    const subRes=await (await subscribe(rotThread)).json() as {result:{id:string}};
    onWebhook=async()=>{await database.prepare("UPDATE subscriptions SET secret='rotated' WHERE id=?").bind(subRes.result.id).run();};
    const rotReq=await ask("discussion",{thread:rotThread});
    await expect.poll(()=>deliveries.some(d=>d.data.request_id===rotReq.id)).toBe(true);
    await drain();
    expect(await database.prepare("SELECT state FROM deliveries WHERE subscription=? AND request=?").bind(subRes.result.id,rotReq.id).first("state")).toBe("pending");
    const titleKey=nonce();
    const titled=await tool(gem.access_token,"ask_dot",{kind:"discussion",title:"  Fix admin console  ",message:"Need title support",request_key:titleKey,wait_seconds:0});
    expect(titled.title).toBe("Fix admin console");
    expect((await tool(gem.access_token,"get_result",{id:titled.id})).title).toBe("Fix admin console");
    expect((await tool(dot.access_token,"get_request",{id:titled.id})).title).toBe("Fix admin console");
    expect((await api("client/alias",{client:gem.id,alias:"  Main Gemini  "})).status).toBe(200);
    expect((await api("client/alias",{client:dot.id,alias:"Build Dot"})).status).toBe(200);
    expect((await api("client/alias",{client:"missing-client",alias:"Nope"})).status).toBe(404);
    expect((await api("repos",{repo:"Owner/Demo",description:"  Main repo  "})).status).toBe(201);
    expect((await api("repos",{repo:"owner/demo"})).status).toBe(409);
    expect((await api("repos/update",{repo:"owner/demo",description:"Updated desc"})).status).toBe(200);
    expect((await api("repos/update",{repo:"owner/missing",description:"x"})).status).toBe(404);
    expect((await api("policy",{client:dot.id,repo:"owner/demo",mode:"write"})).status).toBe(200);
    const repoState=await (await api("state")).json() as {repos:{repo:string;description:string|null}[];policy:{client:string;repo:string;mode:string}[]};
    expect(repoState.repos).toEqual(expect.arrayContaining([expect.objectContaining({repo:"owner/demo",description:"Updated desc"})]));
    expect((await api("repos/delete",{repo:"owner/demo"})).status).toBe(200);
    expect((await api("repos/delete",{repo:"owner/demo"})).status).toBe(404);
    expect((await api("policy",{client:dot.id,repo:"owner/demo",mode:"write"})).status).toBe(404);
    const afterDel=await (await api("state")).json() as {repos:{repo:string}[];policy:{repo:string}[]};
    expect(afterDel.repos.some(r=>r.repo==="owner/demo")).toBe(false);
    expect(afterDel.policy.some(p=>p.repo==="owner/demo")).toBe(false);
    expect(await tool(gem.access_token,"whoami",{})).toEqual({client:gem.id,role:"gemini",alias:"Main Gemini"});
    expect(await tool(dot.access_token,"whoami",{})).toEqual({client:dot.id,role:"dot",alias:"Build Dot"});
    expect((await tool(dot.access_token,"get_request",{id:titled.id})).client_alias).toBe("Main Gemini");
    expect((await tool(gem.access_token,"get_result",{id:titled.id})).client_alias).toBe("Main Gemini");
    expect(await tool(gem.access_token,"ask_dot",{kind:"discussion",title:"Other title",message:"Need title support",request_key:titleKey,wait_seconds:0},true)).toContain("different input");
    const badLogin=await worker.dispatchFetch(origin+"/admin/api/login",{...post({key:"wrong"}),headers:{"Content-Type":"application/json",Origin:origin}});
    expect(badLogin.status).toBe(401);
    const loginRes=await worker.dispatchFetch(origin+"/admin/api/login",{...post({key:admin}),headers:{"Content-Type":"application/json",Origin:origin}});
    expect(loginRes.status).toBe(200);
    const setCookie=loginRes.headers.get("Set-Cookie")??"";
    expect(setCookie).toContain("aglnk_admin=");expect(setCookie).toContain("HttpOnly");expect(setCookie).toContain("SameSite=Strict");expect(setCookie).toContain("Max-Age=2592000");expect(setCookie).toContain("Secure");
    const adminCookie=setCookie.split(";")[0];
    const adminToken=adminCookie.slice("aglnk_admin=".length);
    const sessionHash=createHash("sha256").update(adminToken).digest("base64url");
    const stateRes=await worker.dispatchFetch(origin+"/admin/api/state",{headers:{Cookie:adminCookie}});
    expect(stateRes.status).toBe(200);
    expect(stateRes.headers.get("Set-Cookie")).toBeNull();
    expect(await stateRes.json()).toMatchObject({reports:expect.any(Array),requests:expect.arrayContaining([expect.objectContaining({id:titled.id,client:gem.id,title:"Fix admin console",updated:expect.any(Number)})])});
    expect((await worker.dispatchFetch(origin+"/admin/api/state",{headers:{Cookie:adminCookie+"x"}})).status).toBe(401);
    expect((await worker.dispatchFetch(origin+"/admin/api/policy",{...post({client:gem.id,repo:"test/app",mode:"read"}),headers:{"Content-Type":"application/json",Cookie:adminCookie}})).status).toBe(403);
    expect((await worker.dispatchFetch(origin+"/admin/api/policy",{...post({client:gem.id,repo:"test/app",mode:"read"}),headers:{"Content-Type":"application/json",Cookie:adminCookie,Origin:"https://wrong.example.test"}})).status).toBe(403);
    expect((await worker.dispatchFetch(origin+"/admin/api/policy",{...post({client:gem.id,repo:"test/app",mode:"read"}),headers:{"Content-Type":"application/json",Cookie:adminCookie,Origin:origin}})).status).toBe(200);
    const nowSec=Math.floor(Date.now()/1000);
    await database.prepare("UPDATE admin_sessions SET exp=?,abs_exp=? WHERE hash=?").bind(nowSec+28*86400,nowSec+60*86400,sessionHash).run();
    const renewed=await worker.dispatchFetch(origin+"/admin/api/state",{headers:{Cookie:adminCookie}});
    expect(renewed.status).toBe(200);
    expect(renewed.headers.get("Set-Cookie")).toContain("aglnk_admin="+adminToken);
    const afterRenew=await database.prepare("SELECT exp,revoked FROM admin_sessions WHERE hash=?").bind(sessionHash).first<{exp:number;revoked:number|null}>();
    expect(afterRenew).not.toBeNull();
    expect(afterRenew!.exp).toBeGreaterThan(nowSec+29*86400);
    await database.prepare("UPDATE admin_sessions SET exp=?,abs_exp=? WHERE hash=?").bind(nowSec+20,nowSec+35,sessionHash).run();
    const nearAbs=await worker.dispatchFetch(origin+"/admin/api/state",{headers:{Cookie:adminCookie}});
    expect(nearAbs.status).toBe(200);
    const nearCookie=nearAbs.headers.get("Set-Cookie")??"";
    const nearAge=Number(nearCookie.match(/Max-Age=(\d+)/)?.[1]??-1);
    expect(nearAge).toBeGreaterThanOrEqual(1);
    expect(nearAge).toBeLessThanOrEqual(35);
    await database.prepare("UPDATE admin_sessions SET exp=?,abs_exp=? WHERE hash=?").bind(nowSec+1000,nowSec-10,sessionHash).run();
    expect((await worker.dispatchFetch(origin+"/admin/api/state",{headers:{Cookie:adminCookie}})).status).toBe(401);
    const login2=await worker.dispatchFetch(origin+"/admin/api/login",{...post({key:admin}),headers:{"Content-Type":"application/json",Origin:origin}});
    const cookie2=(login2.headers.get("Set-Cookie")??"").split(";")[0];
    const token2=cookie2.slice("aglnk_admin=".length);
    const hash2=createHash("sha256").update(token2).digest("base64url");
    await database.prepare("UPDATE admin_sessions SET exp=? WHERE hash=?").bind(nowSec+28*86400,hash2).run();
    const logoutRes=await worker.dispatchFetch(origin+"/admin/api/logout",{method:"POST",headers:{Origin:origin,Cookie:cookie2}});
    expect(logoutRes.status).toBe(200);expect(logoutRes.headers.get("Set-Cookie")).toContain("Max-Age=0");
    const replayAfterLogout=await worker.dispatchFetch(origin+"/admin/api/state",{headers:{Cookie:cookie2}});
    expect(replayAfterLogout.status).toBe(401);
    expect(replayAfterLogout.headers.get("Set-Cookie")).toBeNull();
    const revokedRow=await database.prepare("SELECT exp,revoked FROM admin_sessions WHERE hash=?").bind(hash2).first<{exp:number;revoked:number|null}>();
    expect(revokedRow).not.toBeNull();
    expect(revokedRow!.revoked).not.toBeNull();
    expect(revokedRow!.exp).toBe(nowSec+28*86400);
    expect((await api("revoke",{client:gem.id})).status).toBe(200);
    expect((await rpc(gem.access_token,"tools/list")).status).toBe(403);
  });

  it("connects a GitHub App installation and imports repositories from the admin API",async()=>{
    const badCb=await worker.dispatchFetch(origin+"/admin/github/callback?installation_id=abc",{redirect:"manual"});
    expect(badCb.status).toBe(400);
    const okCb=await worker.dispatchFetch(origin+"/admin/github/callback?installation_id=7",{redirect:"manual"});
    expect(okCb.status).toBe(302);
    expect(okCb.headers.get("Location")).toBe("/admin?github_installation_id=7");

    const initState=await (await api("state")).json() as {
      active_requests:{queued:number;running:number;total:number};
      github:{app_configured:boolean;connected:boolean;source:string|null;installation_id:string|null};
    };
    expect(initState.active_requests).toMatchObject({queued:expect.any(Number),running:expect.any(Number),total:expect.any(Number)});
    expect(initState.active_requests.total).toBe(initState.active_requests.queued+initState.active_requests.running);
    expect(initState.github).toMatchObject({app_configured:true,connected:true,source:"env",installation_id:"7"});

    const installsRes=await api("github/installations");
    expect(installsRes.status).toBe(200);
    expect(await installsRes.json()).toMatchObject({
      app:{slug:"aglnk-dev",install_url:"https://github.com/apps/aglnk-dev/installations/new"},
      installations:[{id:"7",account_login:"mjy194",account_type:"User"}]
    });

    expect((await api("github/connect",{installation_id:"not-a-number"})).status).toBe(400);
    expect((await api("github/connect",{installation_id:"999"})).status).toBe(502);
    const connRes=await api("github/connect",{installation_id:"7"});
    expect(connRes.status).toBe(200);
    expect(await connRes.json()).toMatchObject({
      ok:true,
      github:{app_configured:true,connected:true,source:"db",installation_id:"7",account_login:"mjy194",app_slug:"aglnk-dev"}
    });

    const reposRes=await api("github/repos");
    expect(reposRes.status).toBe(200);
    expect(await reposRes.json()).toMatchObject({
      installation_id:"7",
      total_count:2,
      repositories:[
        expect.objectContaining({repo:"mjy194/aglnk",already_added:false}),
        expect.objectContaining({repo:"mjy194/syle",already_added:false})
      ]
    });

    const importRes=await api("github/import-repos",{repos:[{repo:"mjy194/aglnk",description:"Agent link bridge"},{repo:"mjy194/syle"}]});
    expect(importRes.status).toBe(200);
    expect(await importRes.json()).toMatchObject({ok:true,imported:2,total:2});

    const batch100=Array.from({length:100},(_,i)=>({repo:`mjy194/batch-${i+1}`,description:"测".repeat(200)}));
    const import100=await api("github/import-repos",{repos:batch100});
    expect(import100.status).toBe(200);
    expect(await import100.json()).toMatchObject({ok:true,imported:100,total:100});
    const batch101=Array.from({length:101},(_,i)=>({repo:`mjy194/over-${i+1}`}));
    expect((await api("github/import-repos",{repos:batch101})).status).toBe(400);

    const reposAfter=await (await api("github/repos")).json() as {repositories:{repo:string;already_added:boolean}[]};
    expect(reposAfter.repositories.every(r=>r.already_added)).toBe(true);

    const discRes=await api("github/disconnect",{});
    expect(discRes.status).toBe(200);
    expect(await discRes.json()).toMatchObject({ok:true,github:{source:"env",installation_id:"7"}});

    // GitHub App Manifest one-click creation + PKCS#1 auto-conversion + encrypted D1 storage
    expect((await worker.dispatchFetch(origin+"/admin/github/manifest/callback?code=bad&state=bad",{redirect:"manual"})).status).toBe(400);
    const manInit=await api("github/manifest",{name:"Aglnk Test"});
    expect(manInit.status).toBe(200);
    const {action_url,manifest}=await manInit.json() as {action_url:string;manifest:string};
    const manState=new URL(action_url).searchParams.get("state")!;
    expect(manState).toMatch(/^[0-9a-f]{32}$/);
    expect(JSON.parse(manifest)).toMatchObject({name:"Aglnk Test",setup_url:origin+"/admin/github/callback",redirect_url:origin+"/admin/github/manifest/callback"});

    const manCb=await worker.dispatchFetch(`${origin}/admin/github/manifest/callback?code=manifest_code_123&state=${manState}`,{redirect:"manual"});
    expect(manCb.status).toBe(302);
    expect(manCb.headers.get("Location")).toBe(`/admin?github_manifest_code=manifest_code_123&github_manifest_state=${manState}`);

    expect((await api("github/manifest/complete",{code:"manifest_code_123",state:"0".repeat(32)})).status).toBe(400);
    // Transient 503 must return 502 and revert D1 state to pending so retry succeeds
    manifestConversionStatus=503;
    expect((await api("github/manifest/complete",{code:"manifest_code_123",state:manState})).status).toBe(502);
    // Different session scope cannot hijack another session's manifest state
    const otherLogin=await worker.dispatchFetch(origin+"/admin/api/login",{...post({key:admin}),headers:{"Content-Type":"application/json",Origin:origin}});
    const otherCookie=(otherLogin.headers.get("Set-Cookie")??"").split(";")[0];
    expect((await worker.dispatchFetch(origin+"/admin/api/github/manifest/complete",{
      ...post({code:"manifest_code_123",state:manState}),headers:{"Content-Type":"application/json",Origin:origin,Cookie:otherCookie}
    })).status).toBe(400);
    const manDone=await api("github/manifest/complete",{code:"manifest_code_123",state:manState});
    expect(manDone.status).toBe(200);
    const manDoneJson=await manDone.json() as {ok:boolean;github:{app_configured:boolean;app_source:string;app_id:string;app_slug:string;install_url:string;connected:boolean}};
    expect(manDoneJson).toMatchObject({
      ok:true,
      github:{app_configured:true,app_source:"db",app_id:"2",app_slug:"aglnk-dev",install_url:"https://github.com/apps/aglnk-dev/installations/new",connected:false}
    });
    // Replay of one-time state must be rejected
    expect((await api("github/manifest/complete",{code:"manifest_code_123",state:manState})).status).toBe(400);
    // State endpoint must never leak private key material
    const stateText=await (await api("state")).text();
    expect(stateText.includes("PRIVATE KEY")).toBe(false);
    // Signing JWT using the decrypted PKCS#1 key stored in D1 must succeed
    expect((await api("github/installations")).status).toBe(200);
    // Empty 200 JSON response must fail cleanly (502) and finalize state to failed (retry returns 400, not stuck 409)
    const emptyInit=await (await api("github/manifest",{name:"Empty Test"})).json() as {action_url:string};
    const emptyState=new URL(emptyInit.action_url).searchParams.get("state")!;
    expect((await api("github/manifest/complete",{code:"manifest_empty_200",state:emptyState})).status).toBe(502);
    expect((await api("github/manifest/complete",{code:"manifest_empty_200",state:emptyState})).status).toBe(400);

    // Resetting managed app invalidates any in-flight/pending manifest so late completion cannot overwrite
    const staleInit=await (await api("github/manifest",{name:"Stale Test"})).json() as {action_url:string};
    const staleState=new URL(staleInit.action_url).searchParams.get("state")!;
    const delApp=await api("github/app/delete",{});
    expect(delApp.status).toBe(200);
    expect(await delApp.json()).toMatchObject({ok:true,github:{app_source:"env",source:"env",installation_id:"7"}});
    expect((await api("github/manifest/complete",{code:"manifest_code_123",state:staleState})).status).toBe(400);
    const afterStale=await (await api("state")).json() as {github:{app_source:string}};
    expect(afterStale.github.app_source).toBe("env");

    // Converting manifest expires and is pruned by a newer manifest creation: old completion must return 409 without bumping version, and newer manifest must still succeed
    const raceInitA=await (await api("github/manifest",{name:"Race A"})).json() as {action_url:string};
    const raceStateA=new URL(raceInitA.action_url).searchParams.get("state")!;
    let raceStateB="";
    const database=await db();
    onManifestConvert=async()=>{
      await database.prepare("UPDATE github_manifest_states SET expires=0 WHERE status='converting'").run();
      const raceInitB=await (await api("github/manifest",{name:"Race B"})).json() as {action_url:string};
      raceStateB=new URL(raceInitB.action_url).searchParams.get("state")!;
    };
    expect((await api("github/manifest/complete",{code:"manifest_code_123",state:raceStateA})).status).toBe(409);
    expect(((await (await api("state")).json()) as {github:{app_source:string}}).github.app_source).toBe("env");
    expect(raceStateB).toMatch(/^[0-9a-f]{32}$/);
    const raceDoneB=await api("github/manifest/complete",{code:"manifest_code_123",state:raceStateB});
    expect(raceDoneB.status).toBe(200);
    expect(await raceDoneB.json()).toMatchObject({ok:true,github:{app_source:"db",app_id:"2"}});
    expect((await api("github/app/delete",{})).status).toBe(200);

    // Global active_requests must reflect exact queued/running counts even when active rows fall outside the 50-row recent requests page
    const beforeQueueState=await (await api("state")).json() as {active_requests:{queued:number;running:number;total:number}};
    const maxCreatedRow=await database.prepare("SELECT COALESCE(MAX(created),0) AS m FROM requests").first<{m:number}>();
    const baseTs=Math.max(Date.now(),Number(maxCreatedRow?.m??0))+10_000;
    const insertReq=database.prepare(
      "INSERT INTO requests (id,client,request_key,thread,parent,kind,body,status,created,ready,updated,result) VALUES (?,?,?,?,NULL,'task','fixture',?,?,?,?,NULL)"
    );
    await insertReq.bind("q-old-1","fixture-client","rk-q-1","th-q-1","queued",baseTs,baseTs,baseTs).run();
    await insertReq.bind("q-old-2","fixture-client","rk-q-2","th-q-2","queued",baseTs+1,baseTs+1,baseTs+1).run();
    await insertReq.bind("r-old-1","fixture-client","rk-r-1","th-r-1","running",baseTs+2,baseTs+2,baseTs+2).run();
    for(let i=0;i<52;i++){
      const ts=baseTs+10+i;
      await insertReq.bind(`d-new-${i}`,"fixture-client",`rk-d-${i}`,`th-d-${i}`,"done",ts,ts,ts).run();
    }
    const afterQueueState=await (await api("state")).json() as {
      requests:{id:string;status:string}[];
      active_requests:{queued:number;running:number;total:number};
    };
    expect(afterQueueState.requests).toHaveLength(50);
    expect(afterQueueState.requests.every(r=>r.status==="done")).toBe(true);
    expect(afterQueueState.active_requests).toEqual({
      queued:beforeQueueState.active_requests.queued+2,
      running:beforeQueueState.active_requests.running+1,
      total:beforeQueueState.active_requests.total+3
    });

    // Orphaned/revoked client policy cleanup via mode="none" must succeed while read/write still requires an active client
    await database.prepare("INSERT OR IGNORE INTO repos(repo,description,created) VALUES('org/orphan-cleanup',NULL,?)").bind(Date.now()).run();
    await database.prepare("INSERT OR REPLACE INTO policy(client,repo,mode) VALUES('ghost-revoked-client','org/orphan-cleanup','read')").run();
    expect((await api("policy",{client:"ghost-revoked-client",repo:"org/orphan-cleanup",mode:"read"})).status).toBe(400);
    expect((await api("policy",{client:"ghost-revoked-client",repo:"org/orphan-cleanup",mode:"none"})).status).toBe(200);
    const orphanAfter=await database.prepare("SELECT 1 FROM policy WHERE client='ghost-revoked-client' AND repo='org/orphan-cleanup'").first();
    expect(orphanAfter).toBeNull();
  });
});
