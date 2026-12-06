import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ReposView } from "../web/main";
import type { AdminState } from "../web/types";

const noopOutcome = async () => "synced" as const;
const baseProps: Omit<React.ComponentProps<typeof ReposView>, "state"> = {
  working: false,
  pendingGithubInstallId: null,
  onClearPendingGithubInstall: () => {},
  pendingGithubManifest: null,
  onClearPendingGithubManifest: () => {},
  onCreateGitHubManifest: async () => ({ action_url: "https://github.com/settings/apps/new", manifest: "{}" }),
  onCompleteGitHubManifest: noopOutcome,
  onSaveManualGitHubApp: noopOutcome,
  onDeleteGitHubApp: noopOutcome,
  onFetchGitHubInstallations: async () => ({
    app: { slug: "aglnk-dev", name: "Aglnk Dev", html_url: null, install_url: null },
    installations: []
  }),
  onConnectGitHub: noopOutcome,
  onDisconnectGitHub: noopOutcome,
  onFetchGitHubRepos: async () => ({ installation_id: "7", total_count: 0, repositories: [] }),
  onImportGitHubRepos: noopOutcome,
  onCreateRepo: noopOutcome,
  onUpdateRepo: noopOutcome,
  onDeleteRepo: noopOutcome,
  onSavePolicy: noopOutcome,
  onCopied: () => {}
};

function makeState(overrides: Partial<AdminState>): AdminState {
  return {
    clients: [
      { id: "c-gemini", role: "gemini", alias: "Gemini 主力", revoked: 0 },
      { id: "c-revoked", role: "dot", alias: "旧 Dot", revoked: 1 }
    ],
    repos: [{ repo: "mjy194/aglnk", description: "Gateway", created: 1 }],
    policy: [],
    requests: [],
    reports: [],
    subscriptions: [],
    artifacts: [],
    deliveries: [],
    github: {
      app_configured: true,
      app_source: "db",
      app_id: "2",
      app_slug: "aglnk-dev",
      app_name: "Aglnk Dev",
      install_url: "https://github.com/apps/aglnk-dev/installations/new",
      connected: true,
      source: "db",
      installation_id: "7",
      account_login: "mjy194",
      account_type: "User",
      html_url: null,
      updated: 1
    },
    ...overrides
  };
}

describe("ReposView onboarding and agent permissions", () => {
  it("keeps onboarding visible when a repo exists but has no active-agent policy", () => {
    const html = renderToStaticMarkup(<ReposView {...baseProps} state={makeState({ policy: [] })} />);
    expect(html).toContain("导入仓库并授权 Agent");
    expect(html).toContain("3 导入仓库并授权 Agent");
    expect(html).toContain("无权限");
    expect(html).toContain('aria-pressed="true"');
  });

  it("keeps onboarding visible when policy only targets a revoked agent or unregistered repo, and excludes orphaned grants from active count", () => {
    const htmlRevoked = renderToStaticMarkup(
      <ReposView
        {...baseProps}
        state={makeState({
          clients: [{ id: "c-revoked", role: "dot", alias: "旧 Dot", revoked: 1 }],
          policy: [{ client: "c-revoked", repo: "mjy194/aglnk", mode: "read" }]
        })}
      />
    );
    expect(htmlRevoked).toContain("导入仓库并授权 Agent");
    expect(htmlRevoked).toContain("已授权 0 / 0");
    expect(htmlRevoked).toContain("清理");

    const htmlUnregistered = renderToStaticMarkup(
      <ReposView
        {...baseProps}
        state={makeState({ policy: [{ client: "c-gemini", repo: "mjy194/other", mode: "read" }] })}
      />
    );
    expect(htmlUnregistered).toContain("导入仓库并授权 Agent");
  });

  it("hides onboarding once a registered repo has an active-agent policy and highlights the active mode", () => {
    const html = renderToStaticMarkup(
      <ReposView
        {...baseProps}
        state={makeState({ policy: [{ client: "c-gemini", repo: "mjy194/aglnk", mode: "write" }] })}
      />
    );
    expect(html).not.toContain("导入仓库并授权 Agent");
    expect(html).toContain("已授权 1 / 1");
    expect(html).toContain("active-write");
  });
});
