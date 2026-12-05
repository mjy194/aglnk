import {describe,expect,it} from "vitest";
import {createAdminSessionController,type FetchLike,type FetchResponseLike,type SessionSnapshot} from "../web/session";
import type {AdminState} from "../web/types";

const sampleState:AdminState={
  clients:[],repos:[],policy:[],requests:[],reports:[],subscriptions:[],artifacts:[],deliveries:[]
};

function deferred<T>() {
  let resolve!:(value:T)=>void;
  const promise=new Promise<T>(r=>{resolve=r;});
  return {promise,resolve};
}

const jsonRes=(status:number,body:unknown):FetchResponseLike=>({
  ok:status>=200&&status<300,
  status,
  json:async()=>body,
  text:async()=>JSON.stringify(body)
});

const textRes=(status:number,body:string):FetchResponseLike=>({
  ok:status>=200&&status<300,
  status,
  json:async()=>JSON.parse(body),
  text:async()=>body
});

describe("admin session controller",()=>{
  it("resets busy state on 401 during manual refresh or mutation and allows immediate re-login",async()=>{
    let authed=true;
    const snapshots:SessionSnapshot[]=[];
    const fetchFn:FetchLike=async(input)=>{
      if(input==="/admin/api/login"){authed=true;return jsonRes(200,{ok:true});}
      if(input==="/admin/api/state") return authed?jsonRes(200,sampleState):textRes(401,"Unauthorized");
      if(input==="/admin/api/policy") return authed?jsonRes(200,{ok:true}):textRes(401,"Unauthorized");
      return textRes(404,"Not found");
    };
    const ctrl=createAdminSessionController({fetchFn,onChange:s=>snapshots.push(s)});
    await ctrl.load(false);
    expect(ctrl.getSnapshot().state).toEqual(sampleState);
    expect(ctrl.getSnapshot().working).toBe(false);

    // Expire session and trigger a mutation (which sets working=true before receiving 401).
    authed=false;
    await ctrl.mutate("policy",{client:"c1",repo:"a/b",mode:"read"});
    expect(ctrl.getSnapshot().state).toBeNull();
    expect(ctrl.getSnapshot().working).toBe(false);
    expect(ctrl.getSnapshot().error).toContain("登录状态已失效");

    // Re-login immediately must succeed without being locked by working=true.
    await ctrl.login("valid-admin-key");
    expect(ctrl.getSnapshot().state).toEqual(sampleState);
    expect(ctrl.getSnapshot().working).toBe(false);
    expect(ctrl.getSnapshot().error).toBe("");

    // Also verify 401 during manual load(false) resets working and allows re-login.
    authed=false;
    await ctrl.load(false);
    expect(ctrl.getSnapshot().state).toBeNull();
    expect(ctrl.getSnapshot().working).toBe(false);
    await ctrl.login("valid-admin-key");
    expect(ctrl.getSnapshot().state).toEqual(sampleState);
    expect(ctrl.getSnapshot().working).toBe(false);
  });

  it("ignores in-flight poll responses after logout and surfaces logout failures",async()=>{
    const pollGate=deferred<FetchResponseLike>();
    let pollStarted=false;
    let failLogout=false;
    const fetchFn:FetchLike=async(input,init)=>{
      if(input==="/admin/api/state"){
        if(init?.signal){
          pollStarted=true;
          return pollGate.promise;
        }
        return jsonRes(200,sampleState);
      }
      if(input==="/admin/api/login") return jsonRes(200,{ok:true});
      if(input==="/admin/api/logout") return failLogout?textRes(500,"Server error"):jsonRes(200,{ok:true});
      return textRes(404,"Not found");
    };
    const ctrl=createAdminSessionController({fetchFn,onChange:()=>{}});
    await ctrl.login("valid-admin-key");
    expect(ctrl.getSnapshot().state).toEqual(sampleState);

    // Failed logout keeps state and surfaces error instead of faking logout.
    failLogout=true;
    await ctrl.logout();
    expect(ctrl.getSnapshot().state).toEqual(sampleState);
    expect(ctrl.getSnapshot().working).toBe(false);
    expect(ctrl.getSnapshot().error).toContain("Server error");

    // Start an in-flight silent poll, assert it started, then succeed logout before poll resolves.
    failLogout=false;
    const pollPromise=ctrl.load(true);
    expect(pollStarted).toBe(true);
    await ctrl.logout();
    expect(ctrl.getSnapshot().state).toBeNull();
    expect(ctrl.getSnapshot().working).toBe(false);

    // Resolve stale poll after logout; state must remain logged out.
    pollGate.resolve(jsonRes(200,sampleState));
    await pollPromise;
    expect(ctrl.getSnapshot().state).toBeNull();
    expect(ctrl.getSnapshot().working).toBe(false);
  });

  it("discards stale action side effects when logout occurs while awaiting response body",async()=>{
    const bodyGate=deferred<{client_id:string;client_secret:string}>();
    let requestStarted=false;
    let sideEffectRan=false;
    const notices:string[]=[];
    const fetchFn:FetchLike=async(input)=>{
      if(input==="/admin/api/login") return jsonRes(200,{ok:true});
      if(input==="/admin/api/state") return jsonRes(200,sampleState);
      if(input==="/admin/api/logout") return jsonRes(200,{ok:true});
      if(input==="/admin/api/gemini-client"){
        requestStarted=true;
        return {
          ok:true,
          status:201,
          json:()=>bodyGate.promise,
          text:async()=>""
        };
      }
      return textRes(404,"Not found");
    };
    const ctrl=createAdminSessionController({fetchFn,onChange:()=>{},onNotice:m=>notices.push(m)});
    await ctrl.login("valid-admin-key");

    const actionPromise=ctrl.runSessionAction(async({request,isCurrent,updateState,notify})=>{
      const res=await request("gemini-client",{redirect_uri:"https://oauth-redirect.googleusercontent.com/r/x"});
      const creds=(await res.json()) as {client_id:string;client_secret:string};
      if(!isCurrent()) return undefined;
      sideEffectRan=true;
      updateState(curr=>curr?{...curr,clients:[{id:creds.client_id,role:"gemini",revoked:0}]}:curr);
      notify("created");
      return creds;
    },true);

    expect(requestStarted).toBe(true);
    await ctrl.logout();
    expect(ctrl.getSnapshot().state).toBeNull();

    bodyGate.resolve({client_id:"cli_stale",client_secret:"sec_stale"});
    const result=await actionPromise;
    expect(result).toBeUndefined();
    expect(sideEffectRan).toBe(false);
    expect(ctrl.getSnapshot().state).toBeNull();
    expect(notices.filter(Boolean)).toEqual([]);
  });
});
