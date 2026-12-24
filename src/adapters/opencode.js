import { execFile, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { interrupted, outcome } from "./shared.js";
import { openCodeLimitAccounts } from "./codex-limits.js";

const executable = process.env.WATCHDOG_OPENCODE || "opencode";

function api(directory, method, path, body) {
  const args = ["api", method, path];
  if (body !== undefined) args.push("--data", JSON.stringify(body));
  return new Promise((resolve, reject) => {
    execFile(executable, args, { cwd: directory, timeout: 20_000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(stderr.trim().slice(-2000) || `OpenCode: ${method} ${path} (${error.code ?? error.signal}).`));
        return;
      }
      try {
        resolve(stdout.trim() ? JSON.parse(stdout) : undefined);
      } catch {
        reject(new Error(`OpenCode вернул некорректный JSON: ${method} ${path}.`));
      }
    });
  });
}

function observe(directory, sessionId, log, rename, ask, settleQuestion) {
  const location = new URLSearchParams({ "location[directory]": directory });
  const formEndpoint = `/api/session/${encodeURIComponent(sessionId)}/form`;
  const child = spawn(executable, ["api", "get", `/api/event?${location}`], {
    cwd: directory, stdio: ["ignore", "pipe", "pipe"],
  });
  let attached = false;
  let synced;
  let finish;
  let fail;
  let diagnostics = "";
  const ready = new Promise((resolve, reject) => {
    synced = resolve;
    fail = reject;
  });
  let rejectResult;
  const result = new Promise((resolve, reject) => {
    finish = resolve;
    rejectResult = reject;
  });
  result.catch(() => {});
  const error = cause => {
    fail(cause);
    rejectResult(cause);
  };
  const timer = setTimeout(() => error(new Error("OpenCode не открыл журнал сессии.")), 20_000);
  child.on("error", error);
  child.on("close", code => error(new Error(diagnostics.trim() || `Журнал OpenCode закрылся (код ${code}).`)));
  child.stderr.setEncoding("utf8").on("data", chunk => { diagnostics = (diagnostics + chunk).slice(-2000); });
  createInterface({ input: child.stdout }).on("line", line => {
    if (!line.startsWith("data: ")) return;
    let event;
    try {
      event = JSON.parse(line.slice(6));
    } catch {
      return;
    }
    if (!attached) {
      if (event.type === "server.connected") {
        clearTimeout(timer);
        attached = true;
        synced();
      }
      return;
    }
    const data = event.data;
    if (event.type === "form.created") {
      const { form } = data;
      if (form.sessionID !== sessionId || form.metadata?.kind !== "question") return;
      const fields = form.fields.map(field => ({
        key: field.key, title: field.title, question: field.description || field.title,
        options: field.options ?? [], multiple: field.type === "multiselect", custom: field.custom,
      }));
      ask(form.id, fields, answers => api(directory, "post", `${formEndpoint}/${encodeURIComponent(form.id)}/reply`, {
        answer: Object.fromEntries(fields.map(field => [
          field.key, field.multiple ? answers[field.key] : answers[field.key][0],
        ])),
      }));
      return;
    }
    if (data?.sessionID !== sessionId) return;
    switch (event.type) {
      case "form.replied":
      case "form.cancelled": settleQuestion(data.id); break;
      case "session.renamed": rename(data.title); break;
      case "session.text.ended": log("reply", data.text); break;
      case "session.tool.input.started": log("tool", data.name); break;
      case "session.tool.failed": log("tool", data.error.message); break;
      case "session.retry.scheduled": log("retry", data.error.message); break;
      case "session.execution.succeeded": finish({ status: "succeeded", message: "Агент завершил запуск." }); break;
      case "session.execution.failed": finish(outcome(data.error)); break;
      case "session.execution.interrupted": finish(interrupted); break;
    }
  });
  return {
    ready, result, fail: rejectResult,
    close() {
      clearTimeout(timer);
      child.kill();
    },
  };
}

export const opencode = {
  label: "OpenCode",
  async codexLimitAccounts() {
    try {
      const { data } = await api(undefined, "get", "/api/credential");
      return await openCodeLimitAccounts(data);
    } catch {
      const { data } = await api(undefined, "get", "/api/integration/openai");
      return data.connections.filter(connection => connection.method === "oauth").map(({ id, label }) => ({
        id: `opencode:${id}`, label, windows: [], reason: "OpenCode не предоставил данные для чтения лимитов.",
      }));
    }
  },
  async catalog(directory) {
    const location = new URLSearchParams({ "location[directory]": directory });
    const [models, skills] = await Promise.all([
      api(directory, "get", `/api/model?${location}`),
      api(directory, "get", `/api/skill?${location}`),
    ]);
    return {
      models: models.data.filter(model => model.enabled).map(model => ({
        id: `${model.providerID}/${model.id}`,
        label: model.name,
        efforts: model.variants.map(variant => variant.id),
      })),
      skills: skills.data.map(skill => ({
        id: skill.id, mention: skill.id, label: skill.name, description: skill.description, source: skill.path,
      })),
    };
  },
  async run({ task, attempt, signal, session, log, rename = () => {}, ask = () => false, settleQuestion = () => {} }) {
    const { directory } = task;
    if (signal.aborted) return interrupted;
    const sessionId = task.sessionId || `ses_${task.id.replaceAll("-", "")}`;
    if (task.sessionId) {
      const { data } = await api(directory, "get", "/api/session/active");
      if (Object.hasOwn(data, sessionId)) {
        throw new Error("Сессия ещё выполняется в OpenCode. Остановите её там или дождитесь завершения.");
      }
    } else {
      const separator = task.model.indexOf("/");
      const model = { providerID: task.model.slice(0, separator), id: task.model.slice(separator + 1) };
      if (task.effort) model.variant = task.effort;
      const { data } = await api(directory, "post", "/api/session", {
        id: sessionId, title: task.autoTitle ? undefined : task.title, location: { directory }, model,
      });
      session(data.id);
    }
    if (signal.aborted) return interrupted;

    const endpoint = `/api/session/${encodeURIComponent(sessionId)}`;
    let renamed = false;
    const stream = observe(directory, sessionId, log, name => {
      renamed = true;
      rename(name);
    }, ask, settleQuestion);
    let stop;
    try {
      await stream.ready;
      if (signal.aborted) return interrupted;
      await api(directory, "post", `${endpoint}/prompt`, {
        id: `msg_${attempt.id.replaceAll("-", "")}`,
        text: attempt.prompt, delivery: "queue",
        skills: attempt.skills.map(skill => ({ id: skill.id })),
      });
      stop = () => {
        api(directory, "post", `${endpoint}/interrupt`).catch(stream.fail);
      };
      signal.addEventListener("abort", stop, { once: true });
      if (signal.aborted) stop();
      const result = await stream.result;
      if (task.autoTitle && !renamed && !signal.aborted) {
        const info = await api(directory, "get", endpoint).catch(() => null);
        if (!renamed) rename(info?.data?.title);
      }
      return result;
    } finally {
      if (stop) signal.removeEventListener("abort", stop);
      stream.close();
    }
  },
};
