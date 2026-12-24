import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { interrupted, outcome } from "./shared.js";
import { nativeLimitAccounts } from "./codex-limits.js";

const executable = process.env.WATCHDOG_CODEX || "codex";

function connect(cwd, capabilities) {
  const child = spawn(executable, ["app-server", "--listen", "stdio://"], { cwd, windowsHide: true });
  const pending = new Map();
  let nextId = 0;
  let closed;
  let diagnostics = "";
  let failStream;
  const ended = new Promise((_, reject) => { failStream = reject; });
  ended.catch(() => {});
  const client = {
    ended,
    notify: () => {},
    handleRequest: () => false,
    request(method, params) {
      if (closed) return Promise.reject(closed);
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`Codex не ответил: ${method}.`));
        }, 20_000);
        pending.set(id, { resolve, reject, timer });
        child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
      });
    },
    close() {
      child.stdin.end();
      child.kill();
    },
  };
  const fail = error => {
    if (closed) return;
    closed = error;
    failStream(error);
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(error);
    }
    pending.clear();
  };
  child.stderr.setEncoding("utf8").on("data", chunk => { diagnostics = (diagnostics + chunk).slice(-2000); });
  child.on("error", fail);
  child.stdin.on("error", fail);
  child.on("close", code => fail(new Error(diagnostics.trim() || `Codex завершился (код ${code}).`)));
  createInterface({ input: child.stdout }).on("line", line => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message.method && message.id !== undefined) {
      const respond = result => new Promise((resolve, reject) => {
        child.stdin.write(`${JSON.stringify({ id: message.id, result })}\n`, error => error ? reject(error) : resolve());
      });
      try {
        if (client.handleRequest(message, respond)) return;
        // Only questions are handled in Watchdog; approval policy remains unchanged.
        child.stdin.write(`${JSON.stringify({ id: message.id, error: {
          code: -32601, message: "This interactive request is unavailable in Watchdog.",
        } })}\n`);
      } catch (error) {
        fail(error);
      }
    } else if (message.method) {
      client.notify(message);
    } else {
      const request = pending.get(message.id);
      if (!request) return;
      pending.delete(message.id);
      clearTimeout(request.timer);
      if (message.error) request.reject(new Error(message.error.message, { cause: message.error }));
      else request.resolve(message.result);
    }
  });
  return client.request("initialize", { clientInfo: { name: "watchdog", version: "0.1.0" }, capabilities }).then(() => {
    child.stdin.write('{"method":"initialized"}\n');
    return client;
  }, error => {
    client.close();
    throw error;
  });
}

export const codex = {
  label: "Codex",
  async limitAccounts() {
    const client = await connect(undefined, { experimentalApi: true });
    try {
      const [identity, saved, usage] = await Promise.all([
        client.request("account/read", { refreshToken: false }).catch(() => null),
        client.request("accountSession/list", { refreshWorkspaceMetadata: false }).catch(() => null),
        client.request("account/rateLimits/read", { excludeResetCreditDetails: true }).catch(() => null),
      ]);
      return nativeLimitAccounts(identity, saved, usage);
    } finally {
      client.close();
    }
  },
  async catalog(directory) {
    const client = await connect(directory);
    try {
      const skillsRequest = client.request("skills/list", { cwds: [directory] });
      skillsRequest.catch(() => {});
      const models = [];
      let cursor;
      do {
        const page = await client.request("model/list", { limit: 100, cursor });
        for (const model of page.data) {
          if (!model.hidden) models.push({
            id: model.model, label: model.displayName,
            efforts: model.supportedReasoningEfforts.map(option => option.reasoningEffort),
          });
        }
        cursor = page.nextCursor;
      } while (cursor);
      const skills = (await skillsRequest).data.flatMap(entry => entry.skills).filter(skill => skill.enabled);
      return { models, skills: skills.map(skill => ({
        id: skill.path, label: skill.name, description: skill.description, source: skill.scope,
      })) };
    } finally {
      client.close();
    }
  },
  async run({ task, attempt, signal, session, log, rename = () => {}, ask = () => false, settleQuestion = () => {} }) {
    if (signal.aborted) return interrupted;
    const questions = Boolean(task.profile?.onQuestion);
    const client = await connect(task.directory, questions ? { experimentalApi: true } : undefined);
    let stop;
    try {
      if (signal.aborted) return interrupted;
      const setup = { cwd: task.directory, approvalPolicy: "never", sandbox: "workspace-write" };
      if (questions) setup.config = { "features.default_mode_request_user_input": true };
      const { thread } = task.sessionId
        ? await client.request("thread/resume", { ...setup, threadId: task.sessionId })
        : await client.request("thread/start", { ...setup, model: task.model, ephemeral: false });
      session(thread.id);
      rename(thread.name);
      if (signal.aborted) return interrupted;

      const input = [{ type: "text", text: attempt.prompt, text_elements: [] }];
      for (const skill of attempt.skills) input.push({ type: "skill", name: skill.label, path: skill.id });
      let finish;
      let fail;
      let turnId;
      let completedTurn;
      const completed = new Promise((resolve, reject) => { finish = resolve; fail = reject; });
      completed.catch(() => {});
      stop = () => {
        if (turnId && !completedTurn) {
          client.request("turn/interrupt", { threadId: thread.id, turnId }).catch(fail);
        }
      };
      if (questions) client.handleRequest = ({ method, id, params }, respond) => {
        if (method !== "item/tool/requestUserInput" || params.threadId !== thread.id ||
          (turnId && params.turnId !== turnId)) return false;
        const fields = params.questions.map(question => ({
          key: question.id, title: question.header, question: question.question, secret: question.isSecret,
          options: (question.options ?? []).map(option => ({ ...option, value: option.label })),
          custom: true,
        }));
        return ask(id, fields, answers => respond({
          answers: Object.fromEntries(Object.entries(answers).map(([key, values]) => [key, { answers: values }])),
        }));
      };
      client.notify = ({ method, params }) => {
        if (params.threadId !== thread.id || (turnId && params.turnId && params.turnId !== turnId)) return;
        if (method === "thread/name/updated") {
          rename(params.threadName);
        } else if (method === "serverRequest/resolved") {
          settleQuestion(params.requestId);
        } else if (method === "turn/completed") {
          completedTurn = params.turn;
          if (turnId === completedTurn.id) finish(completedTurn);
        } else if (method === "item/started" && params.item.type === "commandExecution") {
          log("tool", params.item.command);
        } else if (method === "item/completed" && params.item.type === "agentMessage") {
          const item = params.item;
          if (questions && item.questions?.length) {
            const fields = item.questions.map(({ title, options }, index) => ({
              key: JSON.stringify(["request_user_input_async", item.id, index]), question: title, custom: true,
              options: (options ?? []).map(label => ({ label, value: label })),
            }));
            const shown = ask(`async:${item.id}`, fields, answers => {
              const replies = fields.map(field => ({
                questionItemId: field.key,
                question: field.question.slice(0, 512).replace(/[\r\n]/g, " "),
                answer: answers[field.key][0],
              }));
              const text = `<send_user_message_question_reply>\n${JSON.stringify(replies)}\n</send_user_message_question_reply>`;
              return client.request("turn/steer", {
                threadId: thread.id, expectedTurnId: params.turnId, input: [{ type: "text", text, text_elements: [] }],
              });
            });
            if (shown) return;
          }
          log("reply", item.text);
        } else if (method === "item/completed" && params.item.type === "fileChange") {
          log("tool", params.item.changes.map(change => change.path).join("\n"));
        } else if (method === "item/started" && params.item.type === "mcpToolCall") {
          log("tool", `${params.item.server}: ${params.item.tool}`);
        } else if (method === "error" && params.willRetry) {
          log("retry", params.error.message);
        }
      };
      signal.addEventListener("abort", stop, { once: true });
      const response = await client.request("turn/start", {
        threadId: thread.id, input, model: task.model, effort: task.effort || null,
      });
      turnId = response.turn.id;
      if (completedTurn?.id === turnId) finish(completedTurn);
      if (signal.aborted) stop();
      const turn = await Promise.race([completed, client.ended]);
      if (turn.status === "completed") return { status: "succeeded", message: "Агент завершил запуск." };
      if (turn.status === "interrupted") return interrupted;
      return outcome(turn.error);
    } finally {
      if (stop) signal.removeEventListener("abort", stop);
      client.close();
    }
  },
};
