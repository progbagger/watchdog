import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { outcome, interrupted } from "../src/adapters/shared.js";
import { loadConfig } from "../src/config.js";
import { Store } from "../src/store.js";
import { Tasks } from "../src/tasks.js";
import { mentionAt, mentionedHandles, withHandles } from "../public/skill-mentions.js";

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "watchdog-test-"));
  const file = join(directory, "tasks.sqlite");
  const config = await loadConfig(fileURLToPath(new URL("../config/default.json", import.meta.url)));
  config.workspaces.local.directory = directory;
  config.profiles.custom = {
    label: "Проверка черновика",
    initial: "draft",
    onSuccess: "review",
    notifications: { waiting: "Достигнут лимит модели" },
    stages: {
      draft: { label: "Черновик", tone: "blue", actions: [] },
      review: {
        label: "Проверка", tone: "violet", notify: "Черновик готов к проверке",
        actions: [
          { id: "fix", label: "Исправить", type: "prompt", prompt: "Уточни черновик: {input}", input: "Что уточнить?" },
          { id: "accept", label: "Принять", type: "move", to: "accepted", confirm: "Принять черновик?" },
        ],
      },
      accepted: {
        label: "Принято", tone: "green", terminal: true,
        actions: [{ id: "reopen", label: "Вернуть", type: "move", to: "draft" }],
      },
    },
  };
  const calls = [];
  const catalog = {
    models: [{ id: "test-model", label: "Test", efforts: ["high"] }],
    skills: [{ id: "review", label: "Review" }],
  };
  const adapter = {
    async catalog() { return catalog; },
    async run({ task, attempt, signal, session, log, rename, ask, settleQuestion }) {
      const { promise, resolve } = Promise.withResolvers();
      calls.push({ task, attempt, resolve, rename, ask, settleQuestion });
      if (!task.sessionId) session("test-session");
      log("reply", "Worker response");
      signal.addEventListener("abort", () => resolve(interrupted), { once: true });
      return promise;
    },
  };
  let store = new Store(file);
  t.after(async () => {
    store.db.close();
    await rm(directory, { recursive: true, force: true });
  });
  const published = [];
  const adapters = { test: adapter };
  const publish = (id, notification) => published.push({ id, notification });
  return {
    calls, published,
    get store() { return store; },
    tasks: new Tasks(store, config, adapters, publish),
    restart() {
      store.db.close();
      store = new Store(file);
      const tasks = new Tasks(store, config, adapters, publish);
      tasks.recover();
      return tasks;
    },
    submission: {
      id: randomUUID(), agent: "test", workspaceId: "local", profileId: "custom",
      title: "Test task", prompt: "Write a summary.", model: "test-model", effort: "high", skills: ["review"],
    },
  };
}

test("the default profile waits for native answers and completes each turn in the same session", async t => {
  const { tasks, calls, store, submission } = await fixture(t);
  const task = await tasks.create({ ...submission, profileId: undefined });
  assert.equal(task.profileId, "default");
  assert.equal(task.stage, "work");
  const fields = [{
    key: "choice", title: "Test", question: "Which option?",
    options: [{ value: "A", label: "A" }],
  }];
  const sent = Promise.withResolvers();
  const replies = [];
  assert.equal(calls[0].ask("first", fields, answers => {
    replies.push(answers);
    return sent.promise;
  }), true);
  assert.equal(calls[0].ask("second", fields, () => {}), true);
  assert.equal(tasks.get(task.id).stage, "question");
  assert.equal(tasks.get(task.id).runStatus, "running");
  const pending = tasks.view(tasks.get(task.id));
  assert.equal(pending.notification.notification, "Агент ждёт ответа");
  assert.deepEqual(pending.question.fields, fields);
  const questionId = pending.question.id;
  await assert.rejects(tasks.answer(task.id, { questionId, answers: { choice: ["Invalid"] } }), { status: 400 });
  const answer = tasks.answer(task.id, { questionId, answers: { choice: ["A"] } });
  await assert.rejects(tasks.answer(task.id, { questionId, answers: { choice: ["A"] } }), { status: 409 });
  assert.deepEqual(replies, [{ choice: ["A"] }]);
  sent.resolve();
  await answer;
  assert.equal(tasks.get(task.id).stage, "question");
  calls[0].settleQuestion("second");
  assert.equal(tasks.get(task.id).stage, "work");
  assert.equal(tasks.view(tasks.get(task.id)).question, null);
  assert.equal(calls.length, 1);
  calls[0].resolve({ status: "succeeded", message: "Done." });
  await tasks.active.get(task.id).done;

  const done = tasks.view(tasks.get(task.id));
  assert.equal(done.stage, "done");
  assert.equal(done.closed, false);
  assert.equal(store.events(task.id).items.filter(item => item.kind === "question").length, 2);
  await tasks.action(task.id, "continue", { revision: done.revision, input: "One more turn." });
  assert.equal(tasks.get(task.id).stage, "work");
  assert.equal(calls[1].task.sessionId, "test-session");
  assert.equal(calls[1].attempt.prompt, "One more turn.");
  calls[1].resolve({ status: "succeeded", message: "Done." });
  await tasks.active.get(task.id).done;
  assert.equal(tasks.get(task.id).stage, "done");
});

test("an interrupted turn clears pending questions without completing the task", async t => {
  const { tasks, calls, submission } = await fixture(t);
  const task = await tasks.create({ ...submission, profileId: "default" });
  calls[0].ask("question", [{ key: "reply", question: "What's next?", options: [], custom: true }], () => {});
  const questionId = tasks.view(tasks.get(task.id)).question.id;
  const finished = tasks.active.get(task.id).done;
  await tasks.action(task.id, "stop", { revision: tasks.get(task.id).revision });
  await finished;
  const stopped = tasks.view(tasks.get(task.id));
  assert.equal(stopped.runStatus, "interrupted");
  assert.equal(stopped.stage, "work");
  assert.equal(stopped.question, null);
  assert.equal(stopped.retryable, true);
  await assert.rejects(tasks.answer(task.id, { questionId, answers: { reply: ["Later."] } }), { status: 409 });
});

test("retry preserves the session and selected skills, and actions follow the saved profile", async t => {
  const { tasks, store, calls, published, submission } = await fixture(t);
  const [first, duplicate] = await Promise.all([tasks.create(submission), tasks.create(submission)]);
  assert.equal(first.id, duplicate.id);
  assert.equal(calls.length, 1);
  assert.equal(tasks.get(first.id).sessionId, "test-session");
  await assert.rejects(tasks.create({ ...submission, id: randomUUID() }), { status: 409 });

  calls[0].resolve(outcome({ status: 429, message: "Too many requests" }));
  await tasks.active.get(first.id).done;
  const waiting = tasks.get(first.id);
  assert.equal(waiting.runStatus, "waiting");
  assert.equal(waiting.stage, "draft");
  assert.equal(tasks.view(waiting).notification.notification, "Достигнут лимит модели");
  await assert.rejects(tasks.action(first.id, "retry", { revision: waiting.revision }), { status: 400 });
  await tasks.action(first.id, "retry", { revision: waiting.revision, confirmed: true });
  assert.equal(calls[1].task.sessionId, "test-session");
  assert.deepEqual(calls[1].attempt.skills, [{ id: "review", label: "Review" }]);
  assert.notEqual(calls[0].attempt.id, calls[1].attempt.id);
  calls[1].resolve({ status: "succeeded", message: "Done." });
  await tasks.active.get(first.id).done;
  const review = tasks.get(first.id);
  assert.equal(review.stage, "review");

  await tasks.action(first.id, "fix", { revision: review.revision, input: "Keep $& verbatim." });
  assert.match(calls[2].attempt.prompt, /Keep \$& verbatim\./);
  assert.equal(tasks.get(first.id).stage, "review");
  await assert.rejects(tasks.action(first.id, "accept", { revision: review.revision }), { status: 409 });
  const finished = tasks.active.get(first.id).done;
  await tasks.action(first.id, "stop", { revision: tasks.get(first.id).revision });
  await finished;
  const stopped = tasks.get(first.id);
  assert.equal(stopped.runStatus, "interrupted");

  await assert.rejects(tasks.action(first.id, "accept", { revision: stopped.revision }), { status: 400 });
  const accepted = await tasks.action(first.id, "accept", { revision: stopped.revision, confirmed: true });
  assert.equal(accepted.stage, "accepted");
  assert.equal(store.events(first.id).items.filter(event => event.kind === "prompt").length, 3);
  assert.ok(published.some(event => event.notification?.notification === "Черновик готов к проверке"));
});

test("inline skill mentions resolve by catalog and an omitted title follows the native session", async t => {
  const { tasks, calls, submission } = await fixture(t);
  const task = await tasks.create({
    ...submission, title: undefined, skills: undefined,
    prompt: "Write a summary with @Review.\nIgnore mail@example.com and @unknown.",
  });
  assert.equal(task.title, "Write a summary with @Review.");
  assert.deepEqual(calls[0].attempt.skills, [{ id: "review", label: "Review" }]);
  calls[0].rename("Native session title");
  calls[0].resolve({ status: "succeeded", message: "Done." });
  await tasks.active.get(task.id).done;
  assert.equal(tasks.get(task.id).title, "Native session title");

  const named = await tasks.create({ ...submission, id: randomUUID() });
  calls[1].rename("Native session title");
  calls[1].resolve({ status: "succeeded", message: "Done." });
  await tasks.active.get(named.id).done;
  assert.equal(tasks.get(named.id).title, submission.title);
});

test("only active tasks offer notifications, with earlier events kept in the journal", async t => {
  const { tasks, store, calls, submission, published } = await fixture(t);
  const task = await tasks.create(submission);
  calls[0].resolve({ status: "succeeded", message: "Done." });
  await tasks.active.get(task.id).done;
  const review = tasks.get(task.id);
  assert.equal(tasks.view(review).notification.notification, "Черновик готов к проверке");
  const closed = tasks.lifecycle(task.id, { operation: "close", revision: review.revision, confirmed: true });
  assert.equal(tasks.view(closed).closed, true);
  assert.equal(tasks.view(closed).notification, null);
  await assert.rejects(tasks.action(task.id, "fix", { input: "Fix it.", revision: closed.revision }), { status: 409 });
  const reopened = tasks.lifecycle(task.id, { operation: "reopen", revision: closed.revision });
  assert.equal(tasks.view(reopened).notification, null);
  assert.equal(reopened.stage, "review");
  assert.equal(store.events(task.id).items.some(item => item.notification === "Черновик готов к проверке"), true);

  reopened.profile.stages.accepted.notify = "Задача завершена";
  store.save(reopened);
  const done = await tasks.action(task.id, "accept", { revision: reopened.revision, confirmed: true });
  assert.equal(tasks.view(done).closed, true);
  assert.equal(tasks.view(done).notification, null);
  assert.equal(published.some(event => event.notification?.notification === "Задача завершена"), false);
  assert.equal(tasks.view(await tasks.action(task.id, "reopen", { revision: done.revision })).closed, false);
});

test("autocomplete replaces the whole mention at the caret and avoids email addresses", () => {
  assert.deepEqual(mentionAt("Use @review today", 8), { start: 4, end: 11, query: "rev" });
  assert.equal(mentionAt("user@example", 12), null);
  assert.deepEqual(mentionedHandles("Use (@Review), @team:fix and me@review"), ["review", "team:fix"]);
  const skills = withHandles([{ label: "Review" }, { label: "Review" }, { label: "Fix it", mention: "team:fix" }]);
  assert.deepEqual(skills.map(skill => skill.handle), ["review", "review-2", "team:fix"]);
});

test("recovery records an interrupted run once without rerunning the prompt", async t => {
  const fixtureState = await fixture(t);
  const task = await fixtureState.tasks.create(fixtureState.submission);
  const restarted = fixtureState.restart();
  restarted.recover();
  assert.equal(restarted.get(task.id).runStatus, "interrupted");
  assert.equal(restarted.get(task.id).sessionId, "test-session");
  assert.equal(fixtureState.calls.length, 1);
  const { items } = fixtureState.store.events(task.id);
  assert.equal(items.filter(event => event.kind === "interrupted").length, 1);
});
