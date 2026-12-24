export function limitTone(windows) {
  const remaining = windows.find(window => window.minutes === 5 * 60)?.remaining;
  if (remaining === undefined || remaining === 0) return "gray";
  if (remaining < 10) return "red";
  if (remaining < 20) return "yellow";
  return "green";
}

function windowLabel({ minutes, label }) {
  if (!Number.isSafeInteger(minutes) || minutes <= 0) return label;
  if (minutes % 1440 === 0) return `${minutes / 1440}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}

export function timeUntilReset(resetTimeMs, now = Date.now()) {
  const remaining = resetTimeMs - now;
  if (remaining <= 0) return "Ожидаем обновления";
  if (remaining < 60_000) return "Меньше минуты";
  const totalMinutes = Math.floor(remaining / 60_000);
  const totalHours = Math.floor(totalMinutes / 60);
  const days = Math.floor(totalHours / 24);
  const parts = [`${totalMinutes % 60} мин`];
  if (totalHours) parts.unshift(`${totalHours % 24} ч`);
  if (days) parts.unshift(`${days} д`);
  return `Через ${parts.join(" ")}`;
}

export function taskLimitGroups(agents, adapterId, model) {
  if (adapterId !== "codex" && adapterId !== "opencode") return [];
  if (adapterId === "opencode" && model && !model.startsWith("openai/")) return [];
  const codex = agents.find(agent => agent.id === "codex");
  if (!codex) return [];
  return [{ ...codex, accounts: codex.accounts?.filter(account => account.adapterIds?.includes(adapterId)) ?? [] }];
}

export function createAgentLimits({ sidebar, task }, request, node) {
  const resetTime = new Intl.DateTimeFormat("ru-RU", { dateStyle: "medium", timeStyle: "short" });
  let agents = [{ id: "codex", label: "Codex", accounts: [] }];
  let online = false;
  let pending = false;
  let taskAdapter;
  let taskModel;

  function resetTooltip(account, id) {
    const tooltip = node("span", "limit-reset");
    tooltip.id = id;
    tooltip.setAttribute("role", "tooltip");
    if (!account.windows.length) {
      tooltip.textContent = account.reason || "Время обновления лимитов неизвестно.";
      return tooltip;
    }
    tooltip.append(node("strong", null, "Обновление лимитов"));
    for (const window of account.windows) {
      const row = node("span", "limit-reset-row");
      row.append(node("span", null, windowLabel(window)));
      const detail = node("span", "limit-reset-detail");
      const date = new Date((window.resetsAt ?? NaN) * 1000);
      if (Number.isNaN(date.getTime())) {
        detail.textContent = "Время неизвестно";
      } else {
        const countdown = node("strong", "limit-countdown", timeUntilReset(date.getTime()));
        countdown.dataset.resetTimeMs = date.getTime();
        const time = node("time", null, resetTime.format(date));
        time.dateTime = date.toISOString();
        detail.append(countdown, time);
      }
      row.append(detail);
      tooltip.append(row);
    }
    return tooltip;
  }

  function updateCountdowns(scope) {
    const now = Date.now();
    for (const countdown of scope.querySelectorAll(".limit-countdown")) {
      const remaining = timeUntilReset(Number(countdown.dataset.resetTimeMs), now);
      if (countdown.textContent !== remaining) countdown.textContent = remaining;
    }
  }

  function renderCards(container, groups, showAccount = false) {
    const focusedAccount = container.contains(document.activeElement) ? document.activeElement.dataset.account : undefined;
    let nextFocus;
    container.hidden = !groups.length;
    container.replaceChildren(...groups.flatMap(agent => {
      const accounts = agent.accounts?.length ? agent.accounts : [{ windows: agent.windows ?? [] }];
      return accounts.map((account, index) => {
        const card = node("li", "agent-limit");
        card.dataset.agent = agent.id;
        card.dataset.account = `${agent.id}:${account.id ?? index}`;
        card.dataset.tone = limitTone(account.windows);
        card.tabIndex = 0;
        if (card.dataset.account === focusedAccount) nextFocus = card;
        const title = account.label && (showAccount || accounts.length > 1) ? `${agent.label} (${account.label})` : agent.label;
        card.append(node("strong", "limit-account", title));
        const summary = node("span", "limit-summary");
        if (!account.windows.length) summary.append(node("span", "limit-window", "unknown"));
        for (const window of account.windows) {
          const entry = node("span", "limit-window", `${windowLabel(window)} `);
          entry.append(node("strong", null, `${window.remaining}%`));
          summary.append(entry);
        }
        const tooltip = resetTooltip(account, `${container.id}-${agent.id}-${index}-reset`);
        card.setAttribute("aria-describedby", tooltip.id);
        card.append(summary, tooltip);
        card.addEventListener("pointerenter", () => updateCountdowns(card));
        card.addEventListener("focus", () => updateCountdowns(card));
        const resetTooltipDismissal = () => { delete card.dataset.dismissed; };
        card.addEventListener("pointerleave", resetTooltipDismissal);
        card.addEventListener("blur", resetTooltipDismissal);
        return card;
      });
    }));
    nextFocus?.focus({ preventScroll: true });
  }

  function renderTask() {
    renderCards(task, taskLimitGroups(agents, taskAdapter, taskModel), true);
  }

  function render() {
    renderCards(sidebar, agents);
    renderTask();
  }

  function unknown() {
    agents = agents.map(agent => ({
      ...agent, windows: [],
      accounts: agent.accounts?.map(account => ({ ...account, windows: [], reason: undefined })),
    }));
    render();
  }

  async function refresh() {
    if (!online || document.hidden || pending) return;
    pending = true;
    try {
      const result = await request("limits");
      if (online) {
        agents = result.agents;
        render();
      }
    } catch {
      unknown();
    } finally {
      pending = false;
    }
  }

  document.addEventListener("keydown", event => {
    if (event.key !== "Escape") return;
    const visibleCards = ".agent-limit:not([data-dismissed]):is(:hover, :focus-visible)";
    for (const card of sidebar.querySelectorAll(visibleCards)) card.dataset.dismissed = "";
    for (const card of task.querySelectorAll(visibleCards)) {
      card.dataset.dismissed = "";
      event.preventDefault();
    }
  });
  render();
  setInterval(() => {
    if (document.hidden) return;
    updateCountdowns(sidebar);
    if (!task.hidden) updateCountdowns(task);
  }, 10_000);
  setInterval(refresh, 60_000);
  return {
    refresh,
    setTaskSelection(adapterId, model) {
      if (adapterId === taskAdapter && model === taskModel) return;
      taskAdapter = adapterId;
      taskModel = model;
      renderTask();
    },
    setOnline(value) {
      online = value;
      if (online) refresh();
      else unknown();
    },
  };
}
