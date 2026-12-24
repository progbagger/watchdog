import { randomUUID } from "node:crypto";
import { defaultProfileId, HttpError, workspaceDirectory } from "./config.js";
import { outcome } from "./adapters/shared.js";
import { mentionedHandles, withHandles } from "../public/skill-mentions.js";

export const taskIdPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const retryable = new Set(["waiting", "failed", "interrupted"]);

function text(value, label, max) {
  if (typeof value !== "string" || !value.trim() || Buffer.byteLength(value) > max) {
    throw new HttpError(400, `${label}: заполните поле (до ${max} байт).`);
  }
  return value.trim();
}

function choose(object, id, label) {
  if (typeof id !== "string" || !Object.hasOwn(object, id)) throw new HttpError(400, `Неизвестный ${label}.`);
  return object[id];
}

function isTerminal(task) {
  return task.profile.stages[task.stage].terminal ?? (task.profileId === "cian" && task.stage === "done");
}

function isClosed(task) {
  return task.manuallyClosed === true || isTerminal(task);
}

function promptTitle(prompt) {
  const line = Array.from(prompt.split(/\r?\n/, 1)[0].trim());
  return line.length > 80 ? `${line.slice(0, 79).join("").trimEnd()}…` : line.join("");
}

export class Tasks {
  active = new Map();
  catalogs = new Map();
  closing = false;

  constructor(store, config, adapters, publish) {
    this.store = store;
    this.config = config;
    this.adapters = adapters;
    this.publish = publish;
  }

  get(id) {
    const task = this.store.get(id);
    if (!task) throw new HttpError(404, "Задача не найдена.");
    return task;
  }

  settings() {
    const named = object => Object.entries(object).map(([id, value]) => ({ id, label: value.label }));
    return {
      adapters: named(this.adapters), workspaces: named(this.config.workspaces), profiles: named(this.config.profiles),
      defaultProfileId,
    };
  }

  view(task) {
    const { profile, attempt, notificationFloor, autoTitle, ...summary } = task;
    const { label, tone, actions } = profile.stages[task.stage];
    const closed = isClosed(task);
    const pending = task.runStatus === "running" && this.active.get(task.id)?.questions.values().next().value;
    const question = pending ? { id: pending.id, fields: pending.fields } : null;
    const notification = closed ? null : this.store.latestNotification(task.id);
    const availableActions = summary.manuallyClosed || task.runStatus === "running" ? [] : actions;
    return {
      ...summary, closed, stageLabel: label, tone, profileLabel: profile.label,
      question,
      notification: notification?.id > (notificationFloor ?? 0) ? notification : null,
      agentLabel: this.adapters[task.agent]?.label ?? task.agent,
      retryable: !closed && retryable.has(task.runStatus) && Boolean(attempt),
      stopping: this.active.get(task.id)?.controller.signal.aborted ?? false,
      actions: availableActions.filter(action => !closed || action.type === "move")
        .map(({ prompt, ...action }) => action),
    };
  }

  async catalog(agent, workspaceId, { refresh = false } = {}) {
    const adapter = choose(this.adapters, agent, "агент");
    const workspace = choose(this.config.workspaces, workspaceId, "проект");
    const directory = await workspaceDirectory(workspace.directory);
    const key = `${agent}:${directory}`;
    const cached = this.catalogs.get(key);
    if (!refresh && cached?.expires > Date.now()) return cached.promise;
    const promise = adapter.catalog(directory).then(result => ({
      ...result, skills: withHandles(result.skills), directory,
    })).catch(error => {
      if (this.catalogs.get(key)?.promise === promise) this.catalogs.delete(key);
      throw new HttpError(502, `${adapter.label}: ${error.message}`);
    });
    this.catalogs.set(key, { promise, expires: Date.now() + 60_000 });
    return promise;
  }

  persist(task, event) {
    if (isClosed(task) && event) {
      task.notificationFloor = this.store.latestNotification(task.id)?.id ?? 0;
      event = { ...event, notification: null };
    }
    const recorded = this.store.save(task, event);
    this.publish(task.id, recorded?.notification ? { ...recorded, title: task.title } : null);
  }

  update(task, event) {
    task.updated = new Date().toISOString();
    task.revision += 1;
    this.persist(task, event);
  }

  ensureAvailable(directory) {
    if (this.closing) throw new HttpError(503, "Watchdog останавливается.");
    for (const run of this.active.values()) {
      if (run.directory === directory) throw new HttpError(409, "В этой рабочей папке уже запущена задача.");
    }
  }

  async create(body) {
    const { id, agent, workspaceId, profileId = defaultProfileId, model } = body;
    if (typeof id !== "string" || !taskIdPattern.test(id)) throw new HttpError(400, "Некорректный ID задачи.");
    const existing = this.store.get(id);
    if (existing) return existing;
    const title = body.title == null || (typeof body.title === "string" && !body.title.trim())
      ? "" : text(body.title, "Название", 240);
    const prompt = text(body.prompt, "Промпт", 24_000);
    const profile = choose(this.config.profiles, profileId, "профиль");
    const { directory, models, skills: availableSkills } = await this.catalog(agent, workspaceId);
    const duplicate = this.store.get(id);
    if (duplicate) return duplicate;
    this.ensureAvailable(directory);

    const selectedModel = models.find(option => option.id === model);
    const effort = body.effort ?? "";
    if (!selectedModel || (effort !== "" && !selectedModel.efforts.includes(effort))) {
      throw new HttpError(400, "Модель или effort недоступны для выбранного агента.");
    }
    const legacySkills = body.skills ?? [];
    if (!Array.isArray(legacySkills) || new Set(legacySkills).size !== legacySkills.length) {
      throw new HttpError(400, "Выберите до 12 разных скиллов.");
    }
    const handles = new Set(mentionedHandles(prompt));
    const skillIds = new Set([...legacySkills, ...availableSkills.filter(skill => handles.has(skill.handle)).map(skill => skill.id)]);
    if (skillIds.size > 12) throw new HttpError(400, "Выберите до 12 разных скиллов.");
    const skills = Array.from(skillIds, id => {
      const match = availableSkills.find(skill => skill.id === id);
      if (!match) throw new HttpError(400, "Один из скиллов больше недоступен.");
      return { id: match.id, label: match.label };
    });
    const task = {
      id, title: title || promptTitle(prompt), autoTitle: !title, agent, model, effort, directory, workspaceId,
      workspaceLabel: this.config.workspaces[workspaceId].label,
      profileId, profile, stage: profile.initial, runStatus: "idle",
      sessionId: null, attempt: null, revision: 0, created: new Date().toISOString(),
    };
    return this.start(task, { prompt, skills, to: profile.onSuccess, label: "Запуск задачи" });
  }

  async action(id, key, body) {
    const before = this.get(id);
    if (before.manuallyClosed) throw new HttpError(409, "Сначала откройте задачу снова.");
    // Re-check the revision after filesystem I/O before mutating anything.
    if (key !== "stop" && (key === "retry" ||
      before.profile.stages[before.stage].actions.some(action => action.id === key && action.type === "prompt"))) {
      if (await workspaceDirectory(before.directory) !== before.directory) {
        throw new HttpError(409, "Путь к рабочей папке изменился.");
      }
    }
    const task = this.get(id);
    if (task.revision !== body.revision) throw new HttpError(409, "Задача изменилась. Обновите действие.");
    if (key === "stop") {
      const run = this.active.get(id);
      if (!run || run.controller.signal.aborted) throw new HttpError(409, "Активного запуска нет.");
      run.controller.abort();
      this.update(task, { kind: "stage", text: "Запрошена остановка агента." });
      return task;
    }
    if (this.closing) throw new HttpError(503, "Watchdog останавливается.");
    if (task.runStatus === "running") throw new HttpError(409, "Дождитесь завершения текущего запуска.");
    if (task.manuallyClosed) throw new HttpError(409, "Сначала откройте задачу снова.");
    if (key === "retry") {
      if (isClosed(task) || !retryable.has(task.runStatus) || !task.attempt) {
        throw new HttpError(409, "Этот запуск нельзя повторить.");
      }
      if (body.confirmed !== true) throw new HttpError(400, "Подтвердите повтор запуска.");
      this.ensureAvailable(task.directory);
      return this.start(task, { ...task.attempt, label: `Повтор: ${task.attempt.label.replace(/^Повтор: /, "")}` });
    }
    const action = task.profile.stages[task.stage].actions.find(option => option.id === key);
    if (!action) throw new HttpError(409, "Действие недоступно на этой стадии.");
    if (action.confirm && body.confirmed !== true) throw new HttpError(400, "Подтвердите действие.");
    if (action.type === "move") {
      if (isTerminal(task)) task.notificationFloor = this.store.latestNotification(id)?.id ?? 0;
      task.stage = action.to;
      task.attempt = null;
      task.runStatus = "idle";
      const stage = task.profile.stages[task.stage];
      this.update(task, { kind: "stage", text: `${action.label} → ${stage.label}`, notification: stage.notify });
      return task;
    }
    if (isTerminal(task)) throw new HttpError(409, "Сначала верните задачу на активную стадию.");
    this.ensureAvailable(task.directory);
    const input = action.input ? text(body.input, action.input, 20_000) : "";
    const prompt = text(action.prompt.replaceAll("{input}", () => input), "Промпт", 24_000);
    return this.start(task, { prompt, skills: [], to: action.to, label: action.label });
  }

  lifecycle(id, body) {
    if (this.closing) throw new HttpError(503, "Watchdog останавливается.");
    const task = this.get(id);
    if (task.revision !== body.revision) throw new HttpError(409, "Задача изменилась. Обновите действие.");
    if (task.runStatus === "running") throw new HttpError(409, "Дождитесь завершения текущего запуска.");
    if (body.operation === "close" && !isClosed(task) && body.confirmed === true) {
      task.manuallyClosed = true;
      this.update(task, { kind: "stage", text: "Задача закрыта вручную." });
    } else if (body.operation === "reopen" && task.manuallyClosed) {
      task.manuallyClosed = false;
      this.update(task, { kind: "stage", text: "Задача снова открыта." });
    } else {
      throw new HttpError(409, "Действие недоступно для этой задачи.");
    }
    return task;
  }

  start(task, attempt) {
    if (!Object.hasOwn(this.adapters, task.agent)) throw new HttpError(409, "Адаптер агента недоступен.");
    task.stage = task.profile.onStart ?? task.stage;
    task.attempt = { ...attempt, id: randomUUID(), activeStage: task.stage };
    task.runStatus = "running";
    const skillNames = attempt.skills.map(skill => skill.label);
    this.update(task, { kind: "prompt", text: [
      attempt.label, skillNames.length ? `Скиллы: ${skillNames.join(", ")}` : "", attempt.prompt,
    ].filter(Boolean).join("\n\n") });
    const run = { directory: task.directory, controller: new AbortController(), questions: new Map() };
    this.active.set(task.id, run);
    run.done = this.execute(task, run).catch(error => {
      console.error(`Ошибка сохранения задачи ${task.id}:`, error);
    }).finally(() => this.active.delete(task.id));
    return task;
  }

  ask(id, run, key, fields, reply) {
    const task = this.get(id);
    const stage = task.profile.onQuestion;
    if (!stage || this.active.get(id) !== run || run.controller.signal.aborted ||
      task.runStatus !== "running" || !fields.length) return false;
    if (run.questions.has(key)) return true;
    run.questions.set(key, { id: randomUUID(), fields, reply });
    task.stage = stage;
    this.update(task, {
      kind: "question", text: fields.map(field => field.question).join("\n\n"),
      notification: task.profile.stages[stage].notify,
    });
    return true;
  }

  settleQuestion(id, run, key) {
    if (this.active.get(id) !== run || !run.questions.delete(key)) return;
    const task = this.get(id);
    if (task.runStatus !== "running") return;
    if (!run.questions.size) task.stage = task.attempt.activeStage;
    this.update(task, { kind: "stage", text: "Запрос ответа закрыт." });
  }

  async answer(id, { questionId, answers }) {
    const task = this.get(id);
    const run = this.active.get(id);
    const entry = run && [...run.questions].find(([, question]) => question.id === questionId);
    if (this.closing || task.runStatus !== "running" || !entry || run.controller.signal.aborted) {
      throw new HttpError(409, "Агент уже не ждёт ответа на этот вопрос.");
    }
    const [key, question] = entry;
    if (question.replying) throw new HttpError(409, "Ответ уже отправляется.");
    const validated = Object.fromEntries(question.fields.map(field => {
      const values = answers && Object.hasOwn(answers, field.key) ? answers[field.key] : undefined;
      if (!Array.isArray(values) || !values.length || values.length > (field.multiple ? field.options.length + 1 : 1)) {
        throw new HttpError(400, "Ответьте на каждый вопрос агента.");
      }
      const selections = values.map(value => {
        const option = field.options.find(item => item.value === value);
        if (option) return option.value;
        if (!field.custom) throw new HttpError(400, "Выберите предложенный вариант ответа.");
        return text(value, "Ответ", 20_000);
      });
      return [field.key, selections];
    }));
    question.replying = true;
    try {
      await question.reply(validated);
    } catch {
      if (run.questions.has(key)) throw new HttpError(502, "Не удалось отправить ответ агенту. Попробуйте ещё раз.");
    } finally {
      question.replying = false;
    }
    this.settleQuestion(id, run, key);
    return this.get(id);
  }

  async execute(task, run) {
    let result;
    try {
      result = await this.adapters[task.agent].run({
        task, attempt: task.attempt, signal: run.controller.signal,
        ask: (key, fields, reply) => this.ask(task.id, run, key, fields, reply),
        settleQuestion: key => this.settleQuestion(task.id, run, key),
        session: sessionId => {
          const current = this.get(task.id);
          current.sessionId = sessionId;
          this.persist(current);
        },
        rename: name => {
          if (!task.autoTitle || typeof name !== "string" || !name.trim()) return;
          const current = this.get(task.id);
          const title = Array.from(name.trim().replace(/\s+/g, " ")).slice(0, 160).join("");
          if (current.title === title) return;
          current.title = title;
          this.persist(current);
        },
        log: (kind, message) => {
          if (!message) return;
          this.store.record(task.id, { kind, text: message });
          this.publish(task.id, null);
        },
      });
    } catch (error) {
      result = outcome(error);
    }
    this.finish(this.get(task.id), result);
  }

  finish(task, { status, message }) {
    task.runStatus = status;
    if (task.stage === task.profile.onQuestion && task.attempt?.activeStage) task.stage = task.attempt.activeStage;
    let notification = task.profile.notifications?.[status];
    const target = status === "succeeded" && task.attempt?.to;
    if (target && target !== task.stage) {
      task.stage = target;
      const stage = task.profile.stages[target];
      message += ` Стадия: ${stage.label}.`;
      notification = stage.notify ?? notification;
    }
    this.update(task, { kind: status, text: message, notification });
  }

  recover() {
    for (const task of this.store.list()) {
      if (task.runStatus === "running") {
        this.finish(task, {
          status: "interrupted",
          message: "Watchdog перезапустился во время работы. Проверьте сессию агента перед повтором.",
        });
      }
    }
  }

  async shutdown() {
    this.closing = true;
    for (const run of this.active.values()) run.controller.abort();
    await Promise.all([...this.active.values()].map(run => run.done));
  }
}
