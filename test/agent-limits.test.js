import assert from "node:assert/strict";
import { test } from "node:test";
import { limitTone, taskLimitGroups, timeUntilReset } from "../public/agent-limits.js";
import { codexLimitWindows, nativeLimitAccounts, openCodeLimitAccounts } from "../src/adapters/codex-limits.js";
import { createLimitsReader } from "../src/agent-limits.js";

test("Codex windows show remaining usage from the account bucket", () => {
  const windows = codexLimitWindows({
    rateLimits: { primary: { usedPercent: 100 } },
    rateLimitsByLimitId: {
      codex: {
        primary: { usedPercent: 80, windowDurationMins: 300, resetsAt: 1_798_126_372 },
        secondary: { usedPercent: 20, windowDurationMins: 10_080, resetsAt: 1_798_444_559 },
      },
    },
  });
  assert.deepEqual(windows.map(({ minutes, remaining }) => [minutes, remaining]), [[300, 20], [10_080, 80]]);
  assert.deepEqual(windows.map(({ resetsAt }) => resetsAt), [1_798_126_372, 1_798_444_559]);
  assert.equal(codexLimitWindows({ rateLimits: { primary: { usedPercent: 110 } } })[0].remaining, 0);
  assert.equal(codexLimitWindows({ rateLimits: { primary: { usedPercent: 5, resetsAt: 0 } } })[0].resetsAt, null);
  assert.deepEqual(codexLimitWindows({ rateLimits: { primary: null, secondary: null } }), []);
});

test("the five-hour window sets the card color regardless of the weekly limit", () => {
  for (const [remaining, tone] of [[100, "green"], [20, "green"], [19, "yellow"], [10, "yellow"], [9, "red"], [1, "red"], [0, "gray"]]) {
    assert.equal(limitTone([{ minutes: 10_080, remaining: 0 }, { minutes: 300, remaining }]), tone);
  }
  assert.equal(limitTone([{ minutes: 10_080, remaining: 80 }]), "gray");
  assert.equal(limitTone([]), "gray");
});

test("the reset countdown adds hours after 60 minutes and days after 24 hours", () => {
  const now = 1_798_126_372_000;
  assert.equal(timeUntilReset(now + 59 * 60_000, now), "Через 59 мин");
  assert.equal(timeUntilReset(now + 60 * 60_000, now), "Через 1 ч 0 мин");
  assert.equal(timeUntilReset(now + (23 * 60 + 59) * 60_000, now), "Через 23 ч 59 мин");
  assert.equal(timeUntilReset(now + 24 * 60 * 60_000, now), "Через 1 д 0 ч 0 мин");
  assert.equal(timeUntilReset(now + (92 * 60 + 30) * 60_000, now), "Через 3 д 20 ч 30 мин");
  assert.equal(timeUntilReset(now + 59_999, now), "Меньше минуты");
  assert.equal(timeUntilReset(now - 1, now), "Ожидаем обновления");
});

test("limit reads share pending work and preserve the accounts from successful sources", async () => {
  let calls = 0;
  const pending = Promise.withResolvers();
  const limited = { id: "opencode:two", label: "Second", windows: [] };
  const readLimits = createLimitsReader([{
    id: "codex", label: "Codex", readers: {
      codex: () => { calls += 1; return pending.promise; },
      opencode: () => [limited],
    },
  }]);
  const first = readLimits();
  const second = readLimits();
  pending.reject(new Error("Service unavailable"));
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.agents[0].accounts.length, 1);
  assert.equal(a.agents[0].accounts[0].id, limited.id);
  assert.equal(a, b);
  assert.equal(await readLimits(), a);
  assert.equal(calls, 1);
});

test("accounts shared by Codex and OpenCode are merged without mixing workspaces or users", async () => {
  const native = nativeLimitAccounts({ account: { email: "one@example.test" }, userId: "user-1" }, {
    activeSessionId: "active",
    sessions: [
      { sessionId: "active", email: "one@example.test", selectedWorkspaceAccountId: "workspace-1" },
      { sessionId: "inactive", email: "two@example.test", selectedWorkspaceAccountId: "workspace-2" },
    ],
  }, null);
  const windows = [{ label: "Основной", minutes: 300, remaining: 0 }];
  const readLimits = createLimitsReader([{
    id: "codex", label: "Codex", readers: {
      codex: () => native,
      opencode: () => [
        { id: "opencode:one", email: "ONE@example.test", accountId: "workspace-1", windows },
        { id: "opencode:other-workspace", email: "one@example.test", accountId: "workspace-3", windows: [] },
        { id: "opencode:other-user", email: "three@example.test", accountId: "workspace-1", windows: [] },
      ],
    },
  }]);
  const { agents } = await readLimits();
  const [{ accounts }] = agents;
  assert.deepEqual(accounts.map(account => account.id),
    ["native:active", "native:inactive", "opencode:other-workspace", "opencode:other-user"]);
  assert.deepEqual(accounts[0].windows, windows);
  assert.equal(accounts[1].windows.length, 0);
  assert.equal(Object.hasOwn(accounts[0], "accountId"), false);
  assert.deepEqual(accounts[0].adapterIds, ["codex", "opencode"]);
  assert.deepEqual(taskLimitGroups(agents, "codex", "gpt-6")[0].accounts.map(account => account.id),
    ["native:active", "native:inactive"]);
  assert.deepEqual(taskLimitGroups(agents, "opencode", "openai/gpt-6")[0].accounts.map(account => account.id),
    ["native:active", "opencode:other-workspace", "opencode:other-user"]);
  assert.deepEqual(taskLimitGroups(agents, "opencode", "opencode/gpt-6"), []);
});

test("OpenCode independently reads supported accounts and skips API keys and token sharing", async () => {
  const entry = (id, methodID, metadata = {}) => ({
    id, label: id, integrationID: "openai",
    value: { type: "oauth", methodID, metadata, access: `fixture-${id}`, expires: Date.now() + 60_000 },
  });
  const seen = [];
  const accounts = await openCodeLimitAccounts([
    entry("first", "chatgpt-browser", { accountID: "workspace-1" }),
    entry("second", "chatgpt-headless"),
    entry("mismatch", "chatgpt-browser", { accountID: "workspace-3" }),
    entry("sharing", "chatgpt-token-sharing", { email: "sharing@example.test" }),
    { ...entry("other-provider", "chatgpt-browser"), integrationID: "other" },
    { ...entry("api-key", "key"), value: { type: "key" } },
  ], async (url, options) => {
    assert.equal(url, "https://chatgpt.com/backend-api/wham/usage");
    assert.equal(options.redirect, "error");
    seen.push(options.headers.Authorization);
    if (options.headers.Authorization === "Bearer fixture-second") return new Response(null, { status: 401 });
    if (options.headers.Authorization === "Bearer fixture-mismatch") {
      return Response.json({
        account_id: "workspace-1",
        rate_limit: { primary_window: { used_percent: 5, limit_window_seconds: 18_000 } },
      });
    }
    assert.equal(options.headers["ChatGPT-Account-Id"], "workspace-1");
    return Response.json({
      account_id: "workspace-1", user_id: "user-1",
      rate_limit: {
        primary_window: { used_percent: 100, limit_window_seconds: 18_000, reset_at: 1_798_126_372 },
        secondary_window: { used_percent: 20, limit_window_seconds: 604_800 },
      },
    });
  });
  assert.deepEqual(seen, ["Bearer fixture-first", "Bearer fixture-second", "Bearer fixture-mismatch"]);
  assert.equal(accounts.length, 4);
  assert.equal(accounts[0].windows[0].remaining, 0);
  assert.deepEqual(accounts[0].windows.map(({ resetsAt }) => resetsAt), [1_798_126_372, null]);
  assert.equal(accounts[1].windows.length, 0);
  assert.equal(accounts[2].windows.length, 0);
  assert.match(accounts[3].reason, /способ входа/);
  assert.doesNotMatch(JSON.stringify(accounts), /fixture-/);
});
