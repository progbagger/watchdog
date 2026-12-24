import { canEditVisually } from "./profile-flow.js";
import { createProfileVisual } from "./profile-visual.js";

const blankProfile = {
  label: "Новый профиль",
  initial: "work",
  stages: { work: { label: "В работе", tone: "blue", actions: [] } },
};

const format = value => `${JSON.stringify(value, null, 2)}\n`;
const profileLabel = (id, profile) => typeof profile?.label === "string" && profile.label.trim() ? profile.label : id;

// Tokenize drafts too: a missing closing quote shouldn't hide the rest of the text.
const jsonToken = /(?<key>"(?:[^"\\\r\n]|\\[^\r\n])*"(?=\s*:))|(?<string>"(?:[^"\\\r\n]|\\[^\r\n])*"?)|(?<number>-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)|(?<literal>\b(?:true|false|null)\b)|(?<punctuation>[{}\[\]:,])/g;

function renderHighlight(output, text) {
  const fragment = document.createDocumentFragment();
  let end = 0;
  for (const match of text.matchAll(jsonToken)) {
    if (match.index > end) fragment.append(text.slice(end, match.index));
    const span = document.createElement("span");
    const type = Object.keys(match.groups).find(key => match.groups[key] !== undefined);
    span.className = `json-${type}`;
    span.textContent = match[0];
    fragment.append(span);
    end = match.index + match[0].length;
  }
  if (end < text.length) fragment.append(text.slice(end));
  output.replaceChildren(fragment);
}

export function createProfileEditor(section, request, node) {
  const form = section.querySelector("form");
  const editor = form.elements.profile;
  const highlight = section.querySelector("#profiles-highlight");
  const idField = form.elements.profileId;
  const title = section.querySelector("#selected-profile-title");
  const graphPanel = section.querySelector("#profile-graph-panel");
  const jsonPanel = section.querySelector("#profile-json-panel");
  const jsonError = section.querySelector("#profile-json-error");
  const tabs = [section.querySelector("#profile-graph-tab"), section.querySelector("#profile-json-tab")];
  const overview = section.querySelector("#profiles-overview");
  const defaultCards = section.querySelector("#default-profile-cards");
  const cards = section.querySelector("#profiles-cards");
  const defaultHint = section.querySelector("#default-profile-hint");
  const empty = section.querySelector("#profiles-empty");
  const add = section.querySelector("#profile-add");
  const back = section.querySelector("#profile-back");
  const remove = section.querySelector("#profile-delete");
  const reload = section.querySelector("#profiles-reload");
  const validate = section.querySelector("#profiles-validate");
  const save = section.querySelector("#profiles-save");
  const file = section.querySelector("#profiles-file");
  const status = section.querySelector("#profiles-status");
  let loaded;
  let selected;
  let online = false;
  let busy = false;
  let mode = "graph";
  const isDefault = () => Boolean(selected && selected.id === loaded?.defaultProfileId);
  const dirty = () => selected && (editor.value !== selected.text || idField.value !== (selected.id ?? ""));
  const visual = createProfileVisual(graphPanel, node, profile => {
    editor.value = format(profile);
    title.textContent = profileLabel(selected.id, profile);
    draftChanged();
  });

  function controls() {
    form.hidden = back.hidden = !selected;
    overview.hidden = add.hidden = Boolean(selected);
    editor.readOnly = !selected || busy;
    idField.readOnly = editor.readOnly || isDefault();
    defaultHint.hidden = !isDefault();
    graphPanel.inert = busy;
    for (const tab of tabs) tab.disabled = busy;
    back.disabled = busy;
    add.disabled = !online || !loaded || busy;
    overview.inert = busy;
    reload.disabled = !online || busy;
    validate.disabled = !online || !selected || busy;
    save.disabled = validate.disabled || !dirty();
    remove.hidden = !selected || selected.id === null || isDefault();
    remove.disabled = remove.hidden || !online || busy;
  }

  function report(message = "", tone = "") {
    status.textContent = message;
    status.dataset.tone = tone;
  }

  function syncScroll() {
    highlight.style.transform = `translate(${-editor.scrollLeft}px, ${-editor.scrollTop}px)`;
  }

  function highlightEditor() {
    renderHighlight(highlight, editor.value);
    syncScroll();
  }

  function showMode(profile, reset = false) {
    jsonError.hidden = true;
    graphPanel.hidden = mode !== "graph";
    jsonPanel.hidden = mode !== "json";
    for (const [index, tab] of tabs.entries()) {
      const active = index === (mode === "graph" ? 0 : 1);
      tab.setAttribute("aria-selected", String(active));
      tab.tabIndex = active ? 0 : -1;
    }
    if (mode === "graph") {
      title.textContent = profileLabel(selected.id, profile);
      visual.load(profile, reset);
    } else {
      highlightEditor();
    }
  }

  function parseDraft() {
    try {
      return JSON.parse(editor.value);
    } catch (error) {
      throw new Error(`Ошибка JSON: ${error.message}`);
    }
  }

  function draftChanged() {
    report(dirty() ? "Есть несохранённые правки." : "");
    controls();
  }

  function switchMode(next, tab) {
    if (next === mode || !selected || busy) return;
    let profile;
    if (next === "graph") {
      try {
        profile = parseDraft();
        if (!canEditVisually(profile)) {
          throw new Error("Для графа нужен объект stages со стадиями и массивом actions в каждой стадии.");
        }
      } catch (error) {
        jsonError.textContent = error.message;
        jsonError.hidden = false;
        tabs[1].focus();
        return;
      }
    }
    mode = next;
    showMode(profile);
    draftChanged();
    tab.focus();
  }

  function show(id, focus = false) {
    if (id === undefined) {
      selected = null;
    } else {
      const profile = id === null ? blankProfile : loaded.profiles[id];
      const reset = focus || !selected;
      if (reset) mode = "graph";
      if (!canEditVisually(profile)) mode = "json";
      selected = { id, text: format(profile) };
      title.textContent = profileLabel(id, profile);
      idField.value = id ?? "";
      editor.value = selected.text;
      editor.setSelectionRange(0, 0);
      editor.scrollTop = 0;
      editor.scrollLeft = 0;
      showMode(structuredClone(profile), reset);
    }
    controls();
    if (focus) (id === null ? idField : title).focus();
  }

  function replace(next, id = selected?.id) {
    const data = JSON.parse(next.text);
    const profiles = data && typeof data === "object" && !Array.isArray(data) ? data : {};
    loaded = { profiles, revision: next.revision, defaultProfileId: next.defaultProfileId };
    file.textContent = next.defaults ? `Файл при сохранении: ${next.file}` : next.file;
    file.hidden = false;
    const builtIn = [];
    const user = [];
    for (const [key, profile] of Object.entries(profiles)) {
      const card = node("button", "profile-card");
      card.type = "button";
      card.dataset.profileId = key;
      const info = node("span");
      info.append(node("strong", null, profileLabel(key, profile)), node("code", null, key));
      const arrow = node("span", "profile-card-arrow", "›");
      arrow.setAttribute("aria-hidden", "true");
      card.append(info, arrow);
      card.addEventListener("click", () => { report(); show(key, true); });
      const item = node("li");
      item.append(card);
      (key === loaded.defaultProfileId ? builtIn : user).push(item);
    }
    defaultCards.replaceChildren(...builtIn);
    cards.replaceChildren(...user);
    empty.hidden = user.length > 0;
    const exists = id == null || Object.hasOwn(profiles, id);
    show(exists ? id : undefined);
    if (!exists) report("Этого профиля больше нет в файле конфигурации.");
  }

  function draft() {
    const id = isDefault() ? selected.id : idField.value.trim();
    if (!/^[a-z][a-z0-9-]*$/.test(id)) {
      throw new Error("ID должен начинаться с латинской строчной буквы и содержать только строчные буквы, цифры и дефисы.");
    }
    if (id !== selected.id && Object.hasOwn(loaded.profiles, id)) {
      throw new Error(`Профиль с ID «${id}» уже существует.`);
    }
    const profile = parseDraft();
    const entries = Object.entries(loaded.profiles).map(pair => pair[0] === selected.id ? [id, profile] : pair);
    if (selected.id === null) entries.push([id, profile]);
    return { id, text: JSON.stringify(Object.fromEntries(entries)), revision: loaded.revision };
  }

  async function perform(message, operation) {
    if (!online || busy) return;
    busy = true;
    if (message) report(message);
    controls();
    try {
      await operation();
    } catch (error) {
      report(error.message, "error");
    } finally {
      busy = false;
      controls();
    }
  }

  function load(explicit = true) {
    return perform(explicit ? "Загружаем профили…" : "", async () => {
      const next = await request("profiles");
      if (!explicit && next.revision === loaded?.revision) return;
      report();
      replace(next);
    });
  }

  function refresh() {
    if (!section.hidden && !dirty()) load(!loaded);
  }

  function backToList() {
    if (!selected || busy) return;
    if (dirty() && !window.confirm("Вернуться к профилям и отбросить несохранённые правки?")) return;
    const id = selected.id;
    show(undefined);
    report();
    const card = Array.from(overview.querySelectorAll(".profile-card")).find(item => item.dataset.profileId === id);
    (card ?? add).focus();
    refresh();
  }

  back.addEventListener("click", backToList);
  add.addEventListener("click", () => { report(); show(null, true); });
  reload.addEventListener("click", () => {
    if (!dirty() || window.confirm("Загрузить файл с диска и отбросить несохранённые правки?")) load();
  });
  for (const [index, tab] of tabs.entries()) {
    tab.addEventListener("click", () => switchMode(index === 0 ? "graph" : "json", tab));
    tab.addEventListener("keydown", event => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      const next = event.key === "Home" ? 0 : event.key === "End" ? 1 : 1 - index;
      switchMode(next === 0 ? "graph" : "json", tabs[next]);
    });
  }
  editor.addEventListener("input", () => {
    jsonError.hidden = true;
    highlightEditor();
    draftChanged();
  });
  editor.addEventListener("scroll", syncScroll, { passive: true });
  idField.addEventListener("input", draftChanged);
  validate.addEventListener("click", () => {
    perform("Проверяем профиль…", async () => {
      await request("profiles/validate", { text: draft().text });
      report(dirty() ? "Проверка пройдена. Правки ещё не сохранены." : "Проверка пройдена.", "success");
    });
  });
  form.addEventListener("submit", event => {
    event.preventDefault();
    if (!dirty()) return;
    perform("Сохраняем профили…", async () => {
      const { id, text, revision } = draft();
      replace(await request("profiles", { text, revision }), id);
      report("Профиль сохранён и доступен новым задачам.", "success");
    });
  });
  remove.addEventListener("click", () => {
    if (!selected || selected.id === null || isDefault()) return;
    if (!window.confirm(`Удалить профиль «${title.textContent}» из конфигурации?`)) return;
    perform("Удаляем профиль…", async () => {
      const profiles = { ...loaded.profiles };
      delete profiles[selected.id];
      const next = await request("profiles", { text: JSON.stringify(profiles), revision: loaded.revision });
      show(undefined);
      replace(next);
      report("Профиль удалён.", "success");
    });
  });
  window.addEventListener("beforeunload", event => {
    if (!dirty()) return;
    event.preventDefault();
    event.returnValue = "";
  });

  controls();
  return {
    refresh,
    backToList,
    setOnline(value) {
      online = value;
      controls();
      if (online) refresh();
    },
  };
}
