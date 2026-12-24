export const profileTones = {
  blue: "Синий", violet: "Фиолетовый", amber: "Янтарный",
  teal: "Бирюзовый", green: "Зелёный", gray: "Серый",
};

const isRecord = value => value !== null && typeof value === "object" && !Array.isArray(value);

export function canEditVisually(profile) {
  return isRecord(profile) && isRecord(profile.stages) &&
    (profile.notifications === undefined || isRecord(profile.notifications)) &&
    Object.values(profile.stages).every(stage => isRecord(stage) &&
      Array.isArray(stage.actions) && stage.actions.every(isRecord));
}

export function nextId(prefix, ids) {
  const taken = new Set(ids);
  let number = 1;
  while (taken.has(`${prefix}-${number}`)) number++;
  return `${prefix}-${number}`;
}

export function renameStage(profile, oldId, id) {
  if (!/^[a-z][a-z0-9-]*$/.test(id)) throw new Error("ID стадии должен начинаться с латинской буквы и содержать только строчные буквы, цифры и дефисы.");
  if (Object.hasOwn(profile.stages, id)) throw new Error(`Стадия «${id}» уже существует.`);
  profile.stages = Object.fromEntries(Object.entries(profile.stages).map(([key, stage]) => [key === oldId ? id : key, stage]));
  for (const field of ["initial", "onStart", "onQuestion", "onSuccess"]) {
    if (profile[field] === oldId) profile[field] = id;
  }
  for (const stage of Object.values(profile.stages)) {
    for (const action of stage.actions) {
      if (action.to === oldId) action.to = id;
    }
  }
}

function transitions(profile) {
  const bySource = new Map(Object.keys(profile.stages).map(id => [id, []]));
  const onStart = bySource.has(profile.onStart) ? profile.onStart : undefined;
  function add(from, to, kind, label) {
    if (!bySource.has(from) || !bySource.has(to)) return;
    const edges = bySource.get(from);
    const existing = edges.find(edge => edge.to === to && edge.kind === kind);
    if (existing) existing.labels.push(label);
    else edges.push({ from, to, kind, labels: [label] });
  }
  if (bySource.has(profile.onQuestion)) {
    const runningStages = onStart ? [onStart] : Object.entries(profile.stages)
      .filter(([id, stage]) => id === profile.initial || stage.actions.some(action => action.type === "prompt"))
      .map(([id]) => id);
    for (const stage of runningStages) {
      if (stage === profile.onQuestion) continue;
      add(stage, profile.onQuestion, "question", "Агент ждёт ответа");
      add(profile.onQuestion, stage, "question", "Ожидание ответа закончилось");
    }
  }
  add(onStart ?? profile.initial, profile.onSuccess, "initial", "После первого успешного запуска");
  for (const [from, stage] of Object.entries(profile.stages)) {
    for (const action of stage.actions) {
      const { to, type: kind } = action;
      if (kind !== "move" && kind !== "prompt") continue;
      const label = typeof action.label === "string" ? action.label : "";
      if (kind === "prompt" && onStart && from !== onStart) add(from, onStart, kind, label);
      add(kind === "prompt" ? onStart ?? from : from, to, kind, label);
    }
  }
  return bySource;
}

export function profileGraph(profile) {
  const bySource = transitions(profile);
  const order = new Set();
  for (const start of [profile.initial, ...bySource.keys()]) {
    if (!bySource.has(start) || order.has(start)) continue;
    const queue = new Set([start]);
    for (const id of queue) {
      order.add(id);
      for (const { to } of bySource.get(id)) {
        if (!order.has(to)) queue.add(to);
      }
    }
  }
  return { order: [...order], edges: [...bySource.values()].flat() };
}
