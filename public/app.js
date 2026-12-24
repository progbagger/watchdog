import { mentionAt } from "./skill-mentions.js";
import { createProfileEditor } from "./profile-editor.js";
import { createAgentLimits } from "./agent-limits.js";

const $ = id => document.getElementById(id);
const newDialog = $("new-dialog");
const newForm = $("new-form");
const fields = newForm.elements;
const prompt = fields.prompt;
const suggestions = $("skill-suggestions");
const actionDialog = $("action-dialog");
const actionForm = $("action-form");
const questionForm = $("question-form");
const answering = new Set();
const profileEditor = createProfileEditor($("profiles"), request, node);
const agentLimits = createAgentLimits({ sidebar: $("agent-limits"), task: $("new-agent-limits") }, request, node);
const state = {
  tasks: null, settings: null, connected: false,
  detail: null, older: [], olderBefore: null, detailRequest: 0, boardRequest: 0,
  catalog: null, catalogRequest: 0, draftId: null,
};
const statuses = {
  idle: ["—", "gray"], running: ["Выполняется", "blue"], succeeded: ["Завершён", "green"],
  waiting: ["Лимит", "amber"], failed: ["Ошибка", "red"], interrupted: ["Прерван", "gray"],
};
const eventLabels = {
  prompt: "Промпт", reply: "Ответ агента", tool: "Действие агента", stage: "Стадия",
  question: "Вопрос агента",
  retry: "Повтор на стороне агента", succeeded: "Завершение", waiting: "Лимит",
  failed: "Ошибка", interrupted: "Прервано",
};
const dateFormat = new Intl.DateTimeFormat("ru", { dateStyle: "short", timeStyle: "short" });
let refreshTimer;
let toastTimer;
let installPrompt;
let pendingAction;
let actionBusy = false;
let createBusy = false;
let settingsRequest = 0;
let skillMenu;
let dismissedMention;

function node(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function icon(name) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("class", "icon");
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS(ns, "use");
  use.setAttribute("href", `#i-${name}`);
  svg.append(use);
  return svg;
}

function badge(label, tone) {
  const result = node("span", `badge ${tone}`);
  if (label !== "—") result.append(node("span", "dot"));
  result.append(label);
  return result;
}

function link(id, label, className) {
  const result = node("a", className, label);
  result.href = `#task=${id}`;
  return result;
}

function time(value) {
  const result = node("time", "time", dateFormat.format(new Date(value)));
  result.dateTime = value;
  return result;
}

function showError(element, error) {
  element.textContent = error?.message ?? "";
  element.hidden = !error;
}

async function request(path, data) {
  const options = data === undefined ? {} : {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data),
  };
  let response;
  try {
    response = await fetch(`/api/${path}`, options);
  } catch {
    throw new Error("Нет связи с локальным сервером.");
  }
  const result = await response.json();
  if (!response.ok) throw new Error(result.error);
  return result;
}

function readOptions(select, options, fallback) {
  const current = select.value;
  select.replaceChildren(...options.map(option => new Option(option.label, option.id)));
  if (options.some(option => option.id === current)) select.value = current;
  else if (fallback !== undefined) select.value = fallback;
}

function showProfileOptions({ profiles, defaultProfileId }, selected = defaultProfileId) {
  const defaultGroup = node("optgroup");
  defaultGroup.label = "По умолчанию";
  const userGroup = node("optgroup");
  userGroup.label = "Пользовательские";
  for (const profile of profiles) {
    const group = profile.id === defaultProfileId ? defaultGroup : userGroup;
    group.append(new Option(profile.label, profile.id));
  }
  const groups = selected === "" ? [new Option("Выберите профиль", "")] : [];
  groups.push(defaultGroup);
  if (userGroup.children.length) groups.push(userGroup);
  fields.profileId.replaceChildren(...groups);
  fields.profileId.value = selected;
}

function toast(message, taskLink) {
  const box = $("toast");
  box.replaceChildren(message);
  if (taskLink) box.append(link(taskLink.id, taskLink.title));
  box.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { box.hidden = true; }, 7000);
}

function unread(task) {
  const seen = Number(localStorage.getItem(`watchdog.task.read.${task.id}`) ??
    localStorage.getItem("watchdog.notifications.read"));
  return task.notification?.id > seen;
}

function acknowledge(task) {
  if (!document.hidden && unread(task)) {
    localStorage.setItem(`watchdog.task.read.${task.id}`, String(task.notification.id));
  }
}

function renderBoard() {
  $("new-task").disabled = !state.settings || !state.connected;
  $("empty-new").disabled = $("new-task").disabled;
  if (!state.tasks) return;
  const all = state.tasks;
  $("active-count").textContent = all.filter(task => task.runStatus === "running" && !task.question).length;
  $("attention-count").textContent = all.filter(task => task.question || task.retryable || unread(task)).length;
  $("task-count").textContent = all.length;
  const stages = new Map(all.map(task => [`${task.profileId}:${task.stage}`, task.stageLabel]));
  readOptions($("stage-filter"), [
    { id: "", label: "Все стадии" },
    ...Array.from(stages, ([id, label]) => ({ id, label })),
  ]);
  const term = $("search").value.trim().toLocaleLowerCase("ru");
  const filter = $("stage-filter").value;
  const matching = all.filter(task =>
    (!filter || filter === `${task.profileId}:${task.stage}`) &&
    `${task.title} ${task.agentLabel} ${task.model} ${task.workspaceLabel} ${task.profileLabel}`.toLocaleLowerCase("ru").includes(term),
  );
  $("table-wrap").hidden = !matching.length;
  $("empty").hidden = Boolean(matching.length);
  $("empty-title").textContent = all.length ? "Задачи не найдены" : "Пока нет задач";
  $("empty-text").textContent = all.length
    ? "Измените поисковый запрос или сбросьте фильтр."
    : "Создайте задачу, чтобы запустить Codex или OpenCode.";
  $("empty-new").hidden = Boolean(all.length);
  const rows = matching.map(task => {
    const row = node("tr");
    const title = node("td");
    const name = node("div", "task-name");
    name.append(link(task.id, task.title, "task-link"));
    if (unread(task)) {
      const mark = link(task.id, undefined, "unread");
      mark.title = task.notification.notification;
      mark.setAttribute("aria-label", `Новое уведомление: ${task.notification.notification}`);
      mark.append(icon("bell"));
      name.append(mark);
    }
    title.append(name, node("span", "secondary-line", `${task.workspaceLabel} · ${task.profileLabel}`));
    const agent = node("td", null, task.agentLabel);
    agent.append(node("span", "secondary-line", task.model));
    const stage = node("td");
    stage.append(stageBadge(task));
    const run = node("td");
    run.append(runBadge(task));
    const updated = node("td");
    updated.append(time(task.updated));
    const last = node("td");
    const arrow = link(task.id, undefined, "arrow-link");
    arrow.setAttribute("aria-label", `Открыть задачу: ${task.title}`);
    arrow.append(icon("arrow"));
    last.append(arrow);
    row.append(title, agent, stage, run, updated, last);
    return row;
  });
  $("tasks").replaceChildren(...rows);
}

function currentTask() {
  return location.hash.match(/^#task=([a-f0-9-]{36})$/)?.[1];
}

function renderDetail() {
  if (!state.detail || state.detail.task.id !== currentTask()) return;
  const { task, items, before } = state.detail;
  acknowledge(task);
  $("detail-title").textContent = task.title;
  $("detail-project").textContent = `${task.workspaceLabel} / ${task.profileLabel}`;
  $("detail-model").textContent = [task.agentLabel, task.model, task.effort].filter(Boolean).join(" · ");
  $("detail-badges").replaceChildren(stageBadge(task), runBadge(task));
  renderQuestion(task);
  $("session").textContent = `Сессия ${task.agentLabel}: ${task.sessionId}`;
  $("session").hidden = !task.sessionId;
  const actions = task.runStatus === "running"
    ? [{ id: "stop", label: "Остановить", confirm: "Остановить текущий запуск агента?" }]
    : task.actions.slice();
  if (task.retryable) actions.unshift({
    id: "retry", label: "Повторить запуск",
    confirm: "Агент мог успеть внести изменения. Повторить последний промпт в этой задаче?",
  });
  if (task.manuallyClosed) actions.push({ lifecycle: "reopen", label: "Открыть снова" });
  else if (!task.closed && task.runStatus !== "running") actions.push({
    lifecycle: "close", label: "Закрыть задачу",
    confirm: "Закрыть задачу вручную? Её можно будет открыть снова.",
  });
  $("actions").replaceChildren(...actions.map((action, index) => {
    const style = action.id === "stop" || action.lifecycle === "close" ? "danger" : index === 0 ? "primary" : "secondary";
    const button = node("button", `button ${style}`, action.label);
    button.disabled = !state.connected || actionBusy || task.stopping;
    button.addEventListener("click", () => openAction(task, action));
    return button;
  }));
  const events = new Map([...state.older, ...items].map(item => [item.id, item]));
  $("timeline").replaceChildren(...Array.from(events.values()).sort((a, b) => a.id - b.id).map(item => {
    const row = node("li");
    row.dataset.kind = item.kind;
    const head = node("div", "timeline-head", eventLabels[item.kind] ?? item.kind);
    head.append(time(item.at));
    row.append(head, node("pre", null, item.text));
    if (item.notification) row.append(node("p", "timeline-notification", item.notification));
    return row;
  }));
  const cursor = state.older.length ? state.olderBefore : before;
  $("older").hidden = !cursor;
  $("older").disabled = !state.connected;
  $("older").dataset.before = cursor ?? "";
}

function stageBadge(task) {
  return task.manuallyClosed ? badge("Закрыта", "gray") : badge(task.stageLabel, task.tone);
}

function runBadge(task) {
  if (task.stopping) return badge("Останавливается", "amber");
  if (task.question) return badge("Ждёт ответа", "amber");
  return badge(...statuses[task.runStatus]);
}

function renderQuestion({ question, stopping }) {
  $("task-question").hidden = !question;
  const key = question?.id ?? "";
  if (key !== questionForm.dataset.questionId) {
    questionForm.dataset.questionId = key;
    showError($("question-error"));
    $("question-fields").replaceChildren(...(question?.fields ?? []).map((field, index) => {
      const box = node("fieldset", "question-field");
      box.append(node("legend", null, field.title || `Вопрос ${index + 1}`), node("p", "question-text", field.question));
      const name = `option-${index}`;
      let select;
      if (field.multiple) {
        for (const option of field.options) {
          const label = node("label", "question-option");
          const input = node("input");
          input.type = "checkbox";
          input.name = name;
          input.value = option.value;
          label.append(input, node("span", null, [option.label, option.description].filter(Boolean).join(" — ")));
          box.append(label);
        }
      } else if (field.options.length) {
        const label = node("label", null, "Вариант ответа");
        select = node("select");
        select.name = name;
        select.required = !field.custom;
        select.add(new Option("Выберите вариант", ""));
        for (const option of field.options) select.add(new Option(option.label, option.value));
        label.append(select);
        box.append(label);
      }
      if (field.custom) {
        const label = node("label", null, field.options.length ? "Свой ответ" : "Ответ");
        const input = node("input");
        input.name = `custom-${index}`;
        input.type = field.secret ? "password" : "text";
        input.autocomplete = "off";
        input.required = !field.options.length;
        if (select) {
          select.addEventListener("change", () => { input.value = ""; });
          input.addEventListener("input", () => { if (input.value) select.value = ""; });
        }
        label.append(input);
        box.append(label);
      }
      return box;
    }));
  }
  questionForm.querySelector('button[type="submit"]').disabled = !state.connected || stopping || answering.has(key);
}

async function submitAnswer(event) {
  event.preventDefault();
  const task = state.detail?.task;
  const questionId = questionForm.dataset.questionId;
  if (!task?.question || task.id !== currentTask() || task.question.id !== questionId || answering.has(questionId)) return;
  const data = new FormData(questionForm);
  const answers = Object.fromEntries(task.question.fields.map((field, index) => [
    field.key, [...data.getAll(`option-${index}`).filter(Boolean), data.get(`custom-${index}`)?.trim()].filter(Boolean),
  ]));
  answering.add(questionId);
  renderQuestion(task);
  showError($("question-error"));
  try {
    await request(`tasks/${task.id}/question/reply`, { questionId, answers });
    await refreshDetail();
  } catch (error) {
    if (questionForm.dataset.questionId === questionId) showError($("question-error"), error);
  } finally {
    answering.delete(questionId);
    const current = state.detail?.task;
    if (current?.id && current.id === currentTask()) renderQuestion(current);
  }
}

function renderDesktopNotifications() {
  const desktop = $("desktop-notifications");
  desktop.hidden = !("Notification" in window && "serviceWorker" in navigator);
  if (!desktop.hidden) desktop.setAttribute("aria-pressed", String(desktopEnabled()));
}

async function refreshBoard() {
  const seq = ++state.boardRequest;
  try {
    const data = await request("tasks");
    if (seq !== state.boardRequest) return;
    Object.assign(state, data);
    renderBoard();
    if (!currentTask()) showError($("banner"));
  } catch (error) {
    if (seq === state.boardRequest) showError($("banner"), error);
  }
}

async function refreshDetail() {
  const id = currentTask();
  if (!id) return;
  const seq = ++state.detailRequest;
  try {
    const data = await request(`tasks/${id}`);
    if (seq !== state.detailRequest || currentTask() !== id) return;
    const previous = state.detail?.items;
    if (previous?.length && data.before && data.items[0].id > previous[0].id) {
      if (state.older.length && previous.some(item => item.id === data.items[0].id)) {
        state.older.push(...previous.filter(item => item.id < data.items[0].id));
      } else {
        state.older = [];
        state.olderBefore = null;
      }
    }
    state.detail = data;
    renderDetail();
    showError($("banner"));
  } catch (error) {
    if (seq === state.detailRequest && currentTask() === id) showError($("banner"), error);
  }
}

function refresh() {
  if (refreshTimer) return;
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    refreshBoard();
    refreshDetail();
  }, 120);
}

function route() {
  const id = currentTask();
  const profilesOpen = location.hash === "#profiles";
  $("board").hidden = Boolean(id) || profilesOpen;
  $("detail").hidden = !id;
  $("profiles").hidden = !profilesOpen;
  $("nav-tasks").setAttribute("aria-current", profilesOpen ? "false" : "page");
  $("nav-profiles").setAttribute("aria-current", profilesOpen ? "page" : "false");
  if (id && state.detail?.task.id !== id) {
    state.detail = null;
    state.older = [];
    state.olderBefore = null;
    $("detail-title").textContent = "Загружаем задачу…";
    for (const key of ["detail-project", "detail-model", "detail-badges", "actions", "timeline"]) $(key).replaceChildren();
    $("session").hidden = true;
    renderQuestion({});
    $("older").hidden = true;
  }
  showError($("banner"));
  renderDesktopNotifications();
  if (profilesOpen) {
    profileEditor.refresh();
    return;
  }
  if (!id) renderBoard();
  refresh();
}

function efforts() {
  const model = state.catalog?.models.find(option => option.id === fields.model.value);
  readOptions(fields.effort, [
    { id: "", label: "По умолчанию" }, ...((model?.efforts ?? []).map(id => ({ id, label: id }))),
  ]);
  fields.effort.disabled = !model?.efforts.length;
  if (newDialog.open) agentLimits.setTaskSelection(fields.agent.value, fields.model.value);
}

function hideSkills() {
  skillMenu = null;
  suggestions.hidden = true;
  $("skill-status").hidden = true;
  prompt.removeAttribute("aria-activedescendant");
}

function selectSkill(index, scroll = false) {
  skillMenu.index = index;
  const options = suggestions.querySelectorAll("button");
  for (const [position, option] of options.entries()) option.setAttribute("aria-selected", String(position === index));
  prompt.setAttribute("aria-activedescendant", options[index].id);
  if (scroll) options[index].scrollIntoView({ block: "nearest" });
}

function chooseSkill(index) {
  const { match, options } = skillMenu;
  const next = prompt.value[match.end];
  const trailing = !next || !/[\s.,!?;)\]}]/u.test(next) ? " " : "";
  prompt.setRangeText(`@${options[index].handle}${trailing}`, match.start, match.end, "end");
  dismissedMention = keyForMention(mentionAt(prompt.value, prompt.selectionEnd));
  hideSkills();
  prompt.focus();
  state.draftId = null;
}

function keyForMention(match) {
  return match && `${match.start}:${match.end}:${match.query}`;
}

function showSkills() {
  const match = document.activeElement === prompt && prompt.selectionStart === prompt.selectionEnd
    ? mentionAt(prompt.value, prompt.selectionEnd) : null;
  if (!match || keyForMention(match) === dismissedMention) return hideSkills();
  const options = (state.catalog?.skills ?? []).filter(skill =>
    skill.handle.includes(match.query) || skill.label.toLowerCase().includes(match.query),
  ).slice(0, 12);
  if (!options.length) {
    hideSkills();
    $("skill-status").textContent = state.catalog ? "Подходящих скиллов нет." : "Каталог скиллов пока недоступен.";
    $("skill-status").hidden = false;
    return;
  }
  const index = keyForMention(skillMenu?.match) === keyForMention(match) ? Math.min(skillMenu.index, options.length - 1) : 0;
  skillMenu = { match, options, index };
  suggestions.replaceChildren(...options.map((skill, position) => {
    const row = node("li");
    row.setAttribute("role", "presentation");
    const button = node("button", null, `@${skill.handle}`);
    button.id = `skill-option-${position}`;
    button.type = "button";
    button.tabIndex = -1;
    button.setAttribute("role", "option");
    button.title = [skill.description, skill.source].filter(Boolean).join("\n");
    if (skill.label !== skill.handle) button.append(node("span", "secondary-line", skill.label));
    button.addEventListener("pointerdown", event => event.preventDefault());
    button.addEventListener("click", () => chooseSkill(position));
    row.append(button);
    return row;
  }));
  $("skill-status").hidden = true;
  suggestions.hidden = false;
  selectSkill(index);
}

function skillKeys(event) {
  if (event.isComposing || (suggestions.hidden && $("skill-status").hidden)) return;
  if (event.key === "Escape") {
    event.preventDefault();
    dismissedMention = keyForMention(mentionAt(prompt.value, prompt.selectionEnd));
    hideSkills();
  } else if (skillMenu && ["ArrowUp", "ArrowDown", "Enter"].includes(event.key)) {
    event.preventDefault();
    if (event.key === "Enter") chooseSkill(skillMenu.index);
    else {
      const length = skillMenu.options.length;
      const step = event.key === "ArrowDown" ? 1 : -1;
      selectSkill((skillMenu.index + step + length) % length, true);
    }
  }
}

function enableCreate() {
  $("create-submit").disabled = createBusy || !state.connected || !state.catalog?.models.length;
}

function catalogNote(message, canReload = false) {
  const note = $("catalog-note");
  note.textContent = message;
  if (!canReload) return;
  const button = node("button", "button subtle", "Обновить каталог");
  button.type = "button";
  button.addEventListener("click", () => loadCatalog(true));
  note.append(" ", button);
}

async function loadCatalog(reload = false) {
  const seq = ++state.catalogRequest;
  state.catalog = null;
  hideSkills();
  readOptions(fields.model, [{ id: "", label: "Загружаем…" }]);
  fields.model.disabled = true;
  efforts();
  enableCreate();
  catalogNote("");
  try {
    const query = new URLSearchParams({ agent: fields.agent.value, workspace: fields.workspaceId.value });
    if (reload) query.set("refresh", "1");
    const catalog = await request(`catalog?${query}`);
    if (seq !== state.catalogRequest) return;
    state.catalog = catalog;
    readOptions(fields.model, [
      { id: "", label: "Выберите модель" },
      ...catalog.models.map(model => ({
        ...model, label: model.id.includes("/") ? `${model.label} · ${model.id.split("/")[0]}` : model.label,
      })),
    ]);
    fields.model.disabled = !catalog.models.length;
    if (!catalog.models.length) catalogNote("Агент не вернул доступных моделей.", true);
    else if (!catalog.skills.length) catalogNote("В этом проекте агент не нашёл скиллов.");
    efforts();
    showSkills();
  } catch (error) {
    if (seq !== state.catalogRequest) return;
    readOptions(fields.model, [{ id: "", label: "Каталог недоступен" }]);
    catalogNote(error.message, true);
  } finally {
    if (seq === state.catalogRequest) enableCreate();
  }
}

async function settings() {
  const seq = ++settingsRequest;
  try {
    const result = await request("settings");
    if (seq !== settingsRequest) return;
    state.settings = result;
    if (newDialog.open && !createBusy) {
      const current = fields.profileId.value;
      const removed = !result.profiles.some(profile => profile.id === current);
      showProfileOptions(result, removed ? "" : current);
      if (removed) state.draftId = null;
    }
    renderBoard();
  } catch (error) {
    if (seq === settingsRequest) showError($("banner"), error);
  }
}

function openNew() {
  if (!state.settings || !state.connected) return;
  newForm.reset();
  dismissedMention = null;
  hideSkills();
  state.draftId = null;
  readOptions(fields.agent, state.settings.adapters);
  readOptions(fields.workspaceId, state.settings.workspaces);
  showProfileOptions(state.settings);
  showError($("create-error"));
  newDialog.showModal();
  loadCatalog();
}

async function submitNew(event) {
  event.preventDefault();
  if (createBusy || !state.connected) return;
  createBusy = true;
  enableCreate();
  showError($("create-error"));
  state.draftId ??= crypto.randomUUID();
  const formFields = newForm.querySelector(".fields");
  formFields.inert = true;
  try {
    const payload = Object.fromEntries(new FormData(newForm));
    const task = await request("tasks", { ...payload, id: state.draftId });
    newDialog.close();
    location.hash = `task=${task.id}`;
    refresh();
  } catch (error) {
    showError($("create-error"), error);
  } finally {
    createBusy = false;
    formFields.inert = false;
    enableCreate();
  }
}

function openAction(task, action) {
  pendingAction = { task, action };
  if (!action.confirm && !action.input) {
    submitAction();
    return;
  }
  actionForm.reset();
  $("action-title").textContent = action.label;
  $("action-confirm").textContent = action.confirm ?? "";
  $("action-confirm").hidden = !action.confirm;
  $("action-input").querySelector("span").textContent = action.input ?? "";
  $("action-input").hidden = !action.input;
  actionForm.elements.input.required = Boolean(action.input);
  showError($("action-error"));
  actionDialog.showModal();
}

async function submitAction(event) {
  event?.preventDefault();
  if (actionBusy || !pendingAction) return;
  const { task, action } = pendingAction;
  actionBusy = true;
  actionForm.querySelector('button[type="submit"]').disabled = true;
  renderDetail();
  showError($("action-error"));
  try {
    const data = { revision: task.revision, confirmed: actionDialog.open };
    if (action.lifecycle) await request(`tasks/${task.id}/lifecycle`, { ...data, operation: action.lifecycle });
    else await request(`tasks/${task.id}/actions/${action.id}`, { ...data, input: actionForm.elements.input.value });
    if (actionDialog.open) actionDialog.close();
  } catch (error) {
    if (actionDialog.open) showError($("action-error"), error);
    else toast(error.message);
  } finally {
    actionBusy = false;
    actionForm.querySelector('button[type="submit"]').disabled = false;
    refresh();
  }
}

function desktopEnabled() {
  return Notification.permission === "granted" && localStorage.getItem("watchdog.desktop") === "on";
}

async function desktopNotifications() {
  if (desktopEnabled()) localStorage.removeItem("watchdog.desktop");
  else if (await Notification.requestPermission() === "granted") localStorage.setItem("watchdog.desktop", "on");
  else toast("Браузер не разрешил системные уведомления.");
  renderDesktopNotifications();
}

async function systemNotification(notification) {
  if (!document.hidden || !("Notification" in window) || !desktopEnabled()) return;
  const registration = await navigator.serviceWorker?.getRegistration();
  if (registration) await registration.showNotification(notification.notification, {
    body: notification.title, tag: `watchdog-${notification.id}`, icon: "/icon-192.png",
    data: { id: notification.taskId },
  });
}

function connection(online) {
  state.connected = online;
  profileEditor.setOnline(online);
  agentLimits.setOnline(online);
  $("connection").textContent = online ? "Сервер подключён" : "Нет соединения";
  $("connection-dot").classList.toggle("online", online);
  renderBoard();
  renderDetail();
  enableCreate();
}

const stream = new EventSource("/api/events");
stream.addEventListener("ready", () => { connection(true); settings(); refresh(); });
stream.addEventListener("profiles", () => { settings(); profileEditor.refresh(); });
stream.onerror = () => connection(false);
stream.addEventListener("update", event => {
  const { notification } = JSON.parse(event.data);
  if (notification && (currentTask() !== notification.taskId || document.hidden)) {
    toast(notification.notification, { id: notification.taskId, title: notification.title });
    systemNotification(notification).catch(() => {});
  }
  refresh();
});

for (const [dialog, busy] of [[newDialog, () => createBusy], [actionDialog, () => actionBusy]]) {
  dialog.addEventListener("cancel", event => { if (busy()) event.preventDefault(); });
  for (const button of dialog.querySelectorAll("[data-close]")) {
    button.addEventListener("click", () => { if (!busy()) dialog.close(); });
  }
}
window.addEventListener("hashchange", route);
$("nav-profiles").addEventListener("click", event => {
  if (location.hash === "#profiles") {
    event.preventDefault();
    profileEditor.backToList();
  }
});
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) {
    renderDetail();
    agentLimits.refresh();
  }
});
window.addEventListener("storage", event => {
  if (event.key?.startsWith("watchdog.task.read.")) renderBoard();
});
window.addEventListener("beforeinstallprompt", event => {
  event.preventDefault();
  installPrompt = event;
  $("install").hidden = false;
});
window.addEventListener("appinstalled", () => { $("install").hidden = true; });
$("install").addEventListener("click", async () => {
  if (!installPrompt) return;
  await installPrompt.prompt();
  installPrompt = null;
  $("install").hidden = true;
});
$("search").addEventListener("input", renderBoard);
$("stage-filter").addEventListener("change", renderBoard);
$("new-task").addEventListener("click", openNew);
$("empty-new").addEventListener("click", openNew);
$("desktop-notifications").addEventListener("click", desktopNotifications);
$("older").addEventListener("click", async () => {
  const id = currentTask();
  const before = $("older").dataset.before;
  if (!id || !before) return;
  $("older").disabled = true;
  try {
    const page = await request(`tasks/${id}?before=${before}`);
    if (currentTask() !== id) return;
    state.older.unshift(...page.items);
    state.olderBefore = page.before;
    renderDetail();
  } catch (error) {
    toast(error.message);
    $("older").disabled = false;
  }
});
newForm.addEventListener("submit", submitNew);
newDialog.addEventListener("close", () => { if (!newDialog.open) agentLimits.setTaskSelection(); });
newForm.addEventListener("input", () => { if (!createBusy) state.draftId = null; });
fields.agent.addEventListener("change", () => loadCatalog());
fields.workspaceId.addEventListener("change", () => loadCatalog());
fields.model.addEventListener("change", efforts);
prompt.addEventListener("input", () => { dismissedMention = null; showSkills(); });
prompt.addEventListener("click", () => { dismissedMention = null; showSkills(); });
prompt.addEventListener("keyup", event => {
  if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) showSkills();
});
prompt.addEventListener("blur", hideSkills);
prompt.addEventListener("keydown", skillKeys);
actionForm.addEventListener("submit", submitAction);
questionForm.addEventListener("submit", submitAnswer);
if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});
route();
