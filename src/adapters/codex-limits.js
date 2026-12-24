function windows(primary, secondary) {
  return [
    { label: "Основной", window: primary },
    { label: "Дополнительный", window: secondary },
  ].flatMap(({ label, window }) => {
    if (!Number.isInteger(window?.usedPercent)) return [];
    return [{
      label,
      minutes: window.windowDurationMins ?? null,
      remaining: Math.max(0, Math.min(100, 100 - window.usedPercent)),
      resetsAt: Number.isSafeInteger(window.resetsAt) && window.resetsAt > 0 ? window.resetsAt : null,
    }];
  });
}

export function codexLimitWindows(result) {
  const limits = result?.rateLimitsByLimitId?.codex ?? result?.rateLimits;
  return windows(limits?.primary, limits?.secondary);
}

export function nativeLimitAccounts(identity, saved, usage) {
  const sessions = saved?.sessions ?? [];
  const active = sessions.find(session => session.sessionId === saved.activeSessionId || session.isActive);
  const accounts = sessions.filter(session => session !== active).map(session => ({
    id: `native:${session.sessionId}`,
    email: session.email,
    userId: session.userId,
    accountId: session.selectedWorkspaceAccountId,
    label: session.email || session.displayName,
    windows: [],
    reason: "Codex CLI отдаёт лимиты только активного аккаунта.",
  }));
  const limits = codexLimitWindows(usage);
  if (active || identity?.account || limits.length) {
    const email = identity?.account?.email ?? active?.email;
    accounts.unshift({
      id: active ? `native:${active.sessionId}` : "native",
      email,
      userId: identity?.userId ?? active?.userId,
      accountId: usage?.accountId ?? active?.selectedWorkspaceAccountId,
      label: email || active?.displayName || "Codex CLI",
      windows: limits,
    });
  }
  return accounts;
}

function tokenClaims(access) {
  try {
    return JSON.parse(Buffer.from(access.split(".")[1], "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

function usageWindow(window) {
  return {
    usedPercent: window?.used_percent,
    windowDurationMins: Number.isSafeInteger(window?.limit_window_seconds) && window.limit_window_seconds > 0
      ? Math.ceil(window.limit_window_seconds / 60) : null,
    resetsAt: window?.reset_at,
  };
}

const usageMethods = new Set(["chatgpt-browser", "chatgpt-headless"]);

export async function openCodeLimitAccounts(credentials, fetchUsage = fetch) {
  return Promise.all(credentials
    .filter(entry => entry.integrationID === "openai" && entry.value?.type === "oauth")
    .map(async ({ id, label, value }) => {
      const claims = tokenClaims(value.access);
      const auth = claims?.["https://api.openai.com/auth"];
      const account = {
        id: `opencode:${id}`, label, windows: [],
        email: value.metadata?.email ?? claims?.["https://api.openai.com/profile"]?.email,
        userId: auth?.chatgpt_user_id,
        accountId: value.metadata?.accountID ?? auth?.chatgpt_account_id,
      };
      if (!usageMethods.has(value.methodID)) {
        return { ...account, reason: "Этот способ входа в OpenCode не предоставляет лимиты Codex." };
      }
      if (typeof value.access !== "string" || !value.access ||
        !Number.isSafeInteger(value.expires) || value.expires <= Date.now()) {
        return { ...account, reason: "OpenCode не предоставил действующий токен для чтения лимитов." };
      }
      try {
        const headers = { Authorization: `Bearer ${value.access}`, Accept: "application/json" };
        if (account.accountId) headers["ChatGPT-Account-Id"] = account.accountId;
        // Use Codex's first-party usage endpoint. Never forward a token to a redirect.
        const response = await fetchUsage("https://chatgpt.com/backend-api/wham/usage", {
          headers, redirect: "error", signal: AbortSignal.timeout(10_000),
        });
        if (!response.ok) {
          await response.body?.cancel();
          return { ...account, reason: "ChatGPT не предоставил лимиты для этого аккаунта." };
        }
        const data = await response.json();
        if (account.accountId && data.account_id && account.accountId !== data.account_id) {
          return { ...account, reason: "ChatGPT вернул лимиты другого рабочего пространства." };
        }
        return {
          ...account,
          email: data.email ?? account.email,
          userId: data.user_id ?? account.userId,
          accountId: data.account_id ?? account.accountId,
          windows: windows(usageWindow(data.rate_limit?.primary_window), usageWindow(data.rate_limit?.secondary_window)),
        };
      } catch {
        return account;
      }
    }));
}
