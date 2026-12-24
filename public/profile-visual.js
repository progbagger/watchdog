import { profileGraph, profileTones, nextId, renameStage } from "./profile-flow.js";

const outcomes = {
  succeeded: "Запуск завершён", waiting: "Достигнут лимит",
  failed: "Ошибка запуска", interrupted: "Запуск прерван",
};
const cardWidth = 212;
const cardHeight = 72;
const rowHeight = 112;
const top = 14;
const svgNS = "http://www.w3.org/2000/svg";

const text = value => typeof value === "string" ? value : "";
const stageLabel = (id, stage) => text(stage.label) || id;

function svg(tag, attributes = {}) {
  const element = document.createElementNS(svgNS, tag);
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  return element;
}

function routeLines(order, edges) {
  const rows = new Map(order.map((id, row) => [id, row]));
  const lanes = { left: [], right: [] };
  const exits = new Map();
  const entrances = new Map();
  const routes = edges.map(edge => {
    const from = rows.get(edge.from);
    const to = rows.get(edge.to);
    if (to === from + 1) return { ...edge, from, to };
    const side = to > from ? "left" : "right";
    const start = Math.min(from, to);
    const end = Math.max(from, to);
    const list = lanes[side];
    let lane = list.findIndex(intervals => intervals.every(([a, b]) => end < a || start > b));
    if (lane < 0) {
      lane = list.length;
      list.push([]);
    }
    list[lane].push([start, end]);
    const route = { ...edge, from, to, side, lane };
    addPort(exits, `${side}:${from}`, route);
    addPort(entrances, `${side}:${to}`, route);
    return route;
  });
  distributePorts(exits, "exit", 53, -1, 16);
  distributePorts(entrances, "entrance", 24, 1, 24);
  const margin = side => Math.max(50, 24 + lanes[side].length * 14);
  return { routes, left: margin("left"), right: margin("right") };
}

function addPort(groups, key, route) {
  if (!groups.has(key)) groups.set(key, []);
  groups.get(key).push(route);
}

function distributePorts(groups, endpoint, center, leftDirection, span) {
  for (const group of groups.values()) {
    group.sort((a, b) => a.lane - b.lane);
    const step = Math.min(9, span / Math.max(1, group.length - 1));
    for (const [index, route] of group.entries()) {
      const direction = route.side === "left" ? leftDirection : -leftDirection;
      route[endpoint] = center + direction * step * (index - (group.length - 1) / 2);
    }
  }
}

function pathFor(edge, left) {
  const start = top + edge.from * rowHeight;
  const end = top + edge.to * rowHeight;
  const offset = { initial: -24, move: -8, prompt: 8, question: 24 }[edge.kind];
  if (!edge.side) {
    const x = left + cardWidth / 2 + offset;
    return `M ${x} ${start + cardHeight} V ${end - 3}`;
  }
  const x = edge.side === "left" ? left : left + cardWidth;
  const sign = edge.side === "left" ? -1 : 1;
  const lane = x + sign * (22 + edge.lane * 14);
  return `M ${x} ${start + edge.exit} H ${lane} V ${end + edge.entrance} H ${x + sign * 3}`;
}

export function createProfileVisual(panel, node, change) {
  const settings = panel.querySelector(".profile-settings");
  const graph = panel.querySelector(".profile-graph");
  const scroll = panel.querySelector(".profile-graph-scroll");
  const questionLegend = panel.querySelector(".profile-graph-legend .question").parentElement;
  const inspector = panel.querySelector(".profile-stage-editor");
  const addStage = panel.querySelector("#stage-add");
  let profile;
  let selectedId;

  function button(label, handler, style = "secondary") {
    const control = node("button", `button ${style}`, label);
    control.type = "button";
    control.addEventListener("click", handler);
    return control;
  }

  function field(label, value, update, { options, multiline = false, changeOnly = false, stageTarget } = {}) {
    const wrapper = node("label", "profile-visual-field");
    const input = node(options ? "select" : multiline ? "textarea" : "input");
    if (stageTarget) input.dataset.stageTarget = stageTarget;
    if (options) fillOptions(input, options, value);
    if (multiline) input.rows = 3;
    if (!options) input.value = text(value);
    input.addEventListener(options || changeOnly ? "change" : "input", () => update(input.value, input));
    if (changeOnly) input.addEventListener("keydown", event => {
      if (event.key !== "Enter" || event.isComposing) return;
      event.preventDefault();
      input.blur();
      input.focus();
    });
    wrapper.append(node("span", null, label), input);
    return wrapper;
  }

  function fillOptions(select, options, value) {
    const current = text(value);
    select.replaceChildren(...options.map(([id, name]) => new Option(name, id)));
    if (current && !options.some(([id]) => id === current)) select.add(new Option(`Недоступно: ${current}`, current));
    select.value = current;
  }

  function update(object, key, value, optional = false) {
    if (optional && !value.trim()) delete object[key];
    else object[key] = value;
    change(profile);
  }

  function stageOptions(placeholder) {
    return [["", placeholder], ...Object.entries(profile.stages).map(([id, stage]) => [id, `${stageLabel(id, stage)} · ${id}`])];
  }

  function stageField(label, value, update, placeholder) {
    return field(label, value, update, { options: stageOptions(placeholder), stageTarget: placeholder });
  }

  function refreshStageSelects(previous, id) {
    for (const select of panel.querySelectorAll("select[data-stage-target]")) {
      const selected = select.value === previous ? id : select.value;
      fillOptions(select, stageOptions(select.dataset.stageTarget), selected);
    }
  }

  function selectedCard() {
    return [...graph.querySelectorAll("button")].find(card => card.dataset.stageId === selectedId);
  }

  function revealSelectedCard() {
    const card = selectedCard();
    if (!card) return;
    const { offsetLeft: left, offsetTop: top, offsetWidth: width, offsetHeight: height } = card;
    if (left < scroll.scrollLeft || left + width > scroll.scrollLeft + scroll.clientWidth) {
      scroll.scrollLeft = left - (scroll.clientWidth - width) / 2;
    }
    if (top < scroll.scrollTop || top + height > scroll.scrollTop + scroll.clientHeight) {
      scroll.scrollTop = top - (scroll.clientHeight - height) / 2;
    }
  }

  function renderGraph() {
    const { order, edges } = profileGraph(profile);
    questionLegend.hidden = !edges.some(edge => edge.kind === "question");
    const { routes, left, right } = routeLines(order, edges);
    const width = left + right + cardWidth;
    const height = top * 2 + Math.max(0, order.length - 1) * rowHeight + cardHeight;
    graph.style.width = `${width}px`;
    graph.style.height = `${height}px`;
    const lines = svg("svg", { width, height, "aria-hidden": "true", class: "profile-graph-lines" });
    const definitions = svg("defs");
    for (const kind of ["move", "prompt", "initial", "question"]) {
      const marker = svg("marker", {
        id: `profile-arrow-${kind}`, viewBox: "0 0 8 8", refX: 7, refY: 4,
        markerWidth: 8, markerHeight: 8, markerUnits: "userSpaceOnUse", orient: "auto",
      });
      marker.append(svg("path", { d: "M 0 0 L 8 4 L 0 8 Z", class: `profile-edge-arrow ${kind}` }));
      definitions.append(marker);
    }
    lines.append(definitions);
    for (const route of routes) {
      const path = svg("path", {
        d: pathFor(route, left), class: `profile-edge ${route.kind}`,
        "marker-end": `url(#profile-arrow-${route.kind})`,
        "data-related": [order[route.from], order[route.to]].includes(selectedId),
      });
      const title = svg("title");
      title.textContent = route.labels.join(" · ");
      path.append(title);
      lines.append(path);
    }
    const cards = order.map((id, index) => {
      const stage = profile.stages[id];
      const card = node("button", "stage-node");
      card.type = "button";
      card.addEventListener("click", () => {
        if (selectedId !== id) {
          selectedId = id;
          renderGraph();
          renderStage();
        }
        const heading = inspector.querySelector("h3");
        heading.focus({ preventScroll: true });
        heading.scrollIntoView({ block: "nearest" });
      });
      card.dataset.stageId = id;
      if (Object.hasOwn(profileTones, text(stage.tone))) card.dataset.tone = stage.tone;
      card.setAttribute("aria-pressed", String(id === selectedId));
      card.style.left = `${left}px`;
      card.style.top = `${top + index * rowHeight}px`;
      card.append(node("strong", null, stageLabel(id, stage)), node("code", null, id));
      const badges = [
        id === profile.initial ? "Начальная" : "",
        stage.terminal === true ? "Финальная" : "",
      ].filter(Boolean);
      if (badges.length) card.append(node("span", "stage-node-badges", badges.join(" · ")));
      return card;
    });
    graph.replaceChildren(lines, ...cards);
    if (!cards.length) graph.append(node("p", "profile-graph-empty hint", "Добавьте первую стадию."));
  }

  function renderSettings() {
    const general = node("div", "profile-visual-grid");
    general.append(
      field("Название профиля", profile.label, value => update(profile, "label", value)),
      stageField("Начальная стадия", profile.initial, value => {
        update(profile, "initial", value);
        renderGraph();
      }, "Выберите стадию"),
      stageField("При каждом запуске", profile.onStart, value => {
        update(profile, "onStart", value, true);
        renderGraph();
      }, "Остаться на текущей стадии"),
      stageField("Когда агент ждёт ответа", profile.onQuestion, value => {
        update(profile, "onQuestion", value, true);
        renderGraph();
      }, "Не отслеживать вопросы"),
      stageField("После первого успешного запуска", profile.onSuccess, value => {
        update(profile, "onSuccess", value, true);
        renderGraph();
      }, "Остаться на текущей стадии"),
    );
    const notifications = node("details", "profile-notifications");
    notifications.open = settings.querySelector("details")?.open ?? false;
    const fields = node("div", "profile-visual-grid");
    for (const [key, label] of Object.entries(outcomes)) {
      fields.append(field(label, profile.notifications?.[key], value => {
        if (value.trim()) (profile.notifications ??= {})[key] = value;
        else if (profile.notifications) {
          delete profile.notifications[key];
          if (!Object.keys(profile.notifications).length) delete profile.notifications;
        }
        change(profile);
      }));
    }
    notifications.append(node("summary", null, "Уведомления профиля"), fields);
    settings.replaceChildren(general, notifications);
  }

  function renderAction(action, index, actions, open) {
    const item = node("details", "profile-stage-action");
    item.open = open;
    const fallback = () => text(action.id) || `Действие ${index + 1}`;
    const name = node("summary", null, text(action.label) || fallback());
    const fields = node("div", "profile-action-fields");
    const grid = node("div", "profile-visual-grid");
    grid.append(
      field("ID действия", action.id, value => {
        update(action, "id", value);
        if (!text(action.label)) name.textContent = fallback();
      }),
      field("Подпись кнопки", action.label, value => {
        update(action, "label", value);
        name.textContent = value || fallback();
        if (action.to) renderGraph();
      }),
      field("Тип", action.type, value => {
        if (value === "prompt" && action.to === "") delete action.to;
        update(action, "type", value);
        renderGraph();
        const replacement = renderAction(action, index, actions, true);
        item.replaceWith(replacement);
        replacement.querySelector("select").focus();
      }, { options: [["move", "Перейти на стадию"], ["prompt", "Отправить промпт"]] }),
      stageField("Целевая стадия", action.to, value => {
        update(action, "to", value, action.type === "prompt");
        renderGraph();
      }, action.type === "prompt" ? "Остаться на текущей стадии" : "Выберите стадию"),
    );
    fields.append(grid, field("Текст подтверждения", action.confirm, value => update(action, "confirm", value, true)));
    if (action.type === "prompt") {
      fields.append(
        field("Промпт", action.prompt, value => update(action, "prompt", value), { multiline: true }),
        field("Подпись поля для {input}", action.input, value => update(action, "input", value, true)),
      );
    }
    fields.append(button("Удалить действие", () => {
      actions.splice(index, 1);
      change(profile);
      renderGraph();
      renderStage();
      inspector.querySelector("#stage-action-add")?.focus();
    }, "danger"));
    item.append(name, fields);
    return item;
  }

  function renderStage({ added, focusId = false } = {}) {
    const stage = Object.hasOwn(profile.stages, selectedId) ? profile.stages[selectedId] : null;
    if (!stage) {
      inspector.replaceChildren(node("p", "hint", "Выберите стадию."));
      return;
    }
    const basics = node("div", "profile-visual-grid");
    const title = node("h3", null, stageLabel(selectedId, stage));
    title.tabIndex = -1;
    const idError = node("span", "profile-field-error");
    idError.id = "stage-id-error";
    idError.setAttribute("role", "status");
    idError.hidden = true;
    const idField = field("ID стадии", selectedId, (value, input) => {
      const id = value.trim();
      const previous = selectedId;
      input.value = id;
      if (id === selectedId) return;
      try {
        renameStage(profile, selectedId, id);
      } catch (error) {
        input.value = selectedId;
        idError.textContent = error.message;
        idError.hidden = false;
        return;
      }
      selectedId = id;
      title.textContent = stageLabel(id, stage);
      change(profile);
      renderGraph();
      refreshStageSelects(previous, id);
    }, { changeOnly: true });
    const idInput = idField.querySelector("input");
    idInput.setAttribute("aria-describedby", idError.id);
    idInput.autocapitalize = "off";
    idInput.spellcheck = false;
    idInput.addEventListener("input", () => { idError.hidden = true; });
    idField.append(idError);
    basics.append(
      idField,
      field("Название стадии", stage.label, value => {
        update(stage, "label", value);
        title.textContent = value || selectedId;
        refreshStageSelects();
        renderGraph();
      }),
      field("Цвет", stage.tone, value => {
        update(stage, "tone", value);
        renderGraph();
      }, { options: Object.entries(profileTones) }),
      field("Финальная стадия", typeof stage.terminal === "boolean" ? String(stage.terminal) : "", value => {
        if (value === "") delete stage.terminal;
        else stage.terminal = value === "true";
        change(profile);
        renderGraph();
      }, { options: [["", "По умолчанию"], ["true", "Да"], ["false", "Нет"]] }),
    );
    const actions = node("div", "profile-stage-actions");
    for (const [index, action] of stage.actions.entries()) {
      actions.append(renderAction(action, index, stage.actions, index === added));
    }
    const addAction = button("Добавить действие", () => {
      const id = nextId("action", stage.actions.map(action => action.id));
      stage.actions.push({ id, label: "Новое действие", type: "move", to: "" });
      change(profile);
      renderStage({ added: stage.actions.length - 1 });
    });
    addAction.id = "stage-action-add";
    const removeStage = button("Удалить стадию", () => {
      if (!window.confirm("Удалить стадию и её действия из черновика? Если на неё ссылаются другие переходы, укажите для них новые цели.")) return;
      delete profile.stages[selectedId];
      selectedId = Object.keys(profile.stages)[0];
      change(profile);
      render();
      selectedCard()?.focus();
    }, "danger");
    removeStage.disabled = Object.keys(profile.stages).length < 2;
    const actionsHeader = node("div", "profile-stage-actions-heading");
    actionsHeader.append(node("h4", null, "Действия"), addAction);
    inspector.replaceChildren(title, basics,
      field("Уведомление при входе", stage.notify, value => update(stage, "notify", value, true)),
      actionsHeader, actions, removeStage,
    );
    if (focusId) idInput.focus();
    else if (added !== undefined) actions.lastElementChild.querySelector("input").focus();
  }

  function render() {
    renderSettings();
    renderGraph();
    renderStage();
  }

  addStage.addEventListener("click", () => {
    const id = nextId("stage", Object.keys(profile.stages));
    profile.stages[id] = { label: "Новая стадия", tone: "blue", actions: [] };
    if (!profile.initial) profile.initial = id;
    selectedId = id;
    change(profile);
    renderSettings();
    renderGraph();
    revealSelectedCard();
    renderStage({ focusId: true });
  });

  return {
    load(next, reset = false) {
      profile = next;
      if (reset || typeof selectedId !== "string" || !Object.hasOwn(profile.stages, selectedId)) {
        selectedId = typeof profile.initial === "string" && Object.hasOwn(profile.stages, profile.initial)
          ? profile.initial : Object.keys(profile.stages)[0];
      }
      render();
      revealSelectedCard();
    },
  };
}
