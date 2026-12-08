import {DurableObject} from "cloudflare:workers";
import {flush} from "./events";
import type {Env} from "./model";

export class WakeScheduler extends DurableObject<Env> {
  async scheduleAt(deadline:number) {
    await this.ctx.storage.transaction(async storage=>{
      const current=await storage.getAlarm();
      const next=Math.max(deadline,Date.now()+1);
      if(current===null||next<current) await storage.setAlarm(next);
    });
  }

  async alarm() {
    const next=await flush(this.env);
    if(next!==null) await this.scheduleAt(next);
  }
}

export async function flushAndSchedule(env:Env,requestId:string|null=null) {
  const next=await flush(env,requestId);
  if(next!==null) await env.WAKE_SCHEDULER.getByName("requests").scheduleAt(next);
}
