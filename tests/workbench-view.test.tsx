import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { WorkbenchView } from "../web/main";
import type { RequestRow } from "../web/types";

it.each(["queued", "timed_out"] as const)("shows latest messages and the wake action for %s requests", status => {
  const first: RequestRow = {
    id: "first", client: "gemini", thread: "thread", parent: null, kind: "task",
    status: "done", created: 1, updated: 4, body: "First request", result: "Final result"
  };
  const latest: RequestRow = {
    ...first, id: "latest", parent: first.id, status, created: 5, updated: 5,
    body: "Latest request", result: null, delivery_state: "sent", wake_available: 0, automatic_wakes: 3
  };
  const noop = async () => "synced" as const;
  const html = renderToStaticMarkup(
    <WorkbenchView
      threads={[{thread:first.thread, title:"Test thread", items:[first,latest], first, latest,
        artifactCount:0, hasActive:true, hasFailed:false, updatedAt:5}]}
      clientById={new Map()}
      reportsByReq={new Map([[first.id, [
        {id:"progress-one", request:first.id, report_key:"one", created:2, body:"First progress"},
        {id:"progress-two", request:first.id, report_key:"two", created:3, body:"Latest progress"}
      ]]])}
      artifactsByReq={new Map()}
      selectedThread={first.thread}
      setSelectedThread={() => {}}
      working={false}
      onFail={noop}
      onWake={noop}
      onDownloadArtifact={async () => {}}
      onDeleteArtifact={noop}
      onCopied={() => {}}
    />
  );
  const turns = html.split('class="turn-card"').slice(1);
  expect(turns[0]).toContain("第 2 轮");
  expect(turns[0]).toContain("Latest request");
  if(status==="queued") {
    expect(turns[0]).toContain("通知已送达，等待 Dot 领取");
    expect(turns[0]).toContain("自动补发次数已用完");
  } else {
    expect(turns[0]).toContain("已超时");
  }
  expect(turns[0]).toMatch(/<button[^>]*disabled[^>]*title="当前无可用的 Dot 订阅"[^>]*>重新唤醒<\/button>/);
  expect(turns[1]).toContain("第 1 轮");
  expect(turns[1]).not.toContain("重新唤醒");
  expect(turns[1]).toMatch(/Final result.*Latest progress.*First progress.*First request/);
});
