import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadConfig } from "../src/config.js";
import { ProfileEditor } from "../src/profile-editor.js";
import { profileGraph, renameStage } from "../public/profile-flow.js";

const sample = new URL("../config/default.json", import.meta.url);

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "watchdog-profiles-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "config.json");
  const original = JSON.parse(await readFile(sample, "utf8"));
  original.workspaces.local.directory = "../project";
  original.profiles.custom = {
    label: "Пользовательский профиль",
    initial: "draft",
    stages: { draft: { label: "Черновик", tone: "blue", actions: [] } },
  };
  await writeFile(path, JSON.stringify(original));
  const config = await loadConfig(path);
  return { directory, path, config, editor: new ProfileEditor(path, config), original };
}

test("the default profile graph follows renamed stages for questions and later turns", async t => {
  const { editor, original } = await fixture(t);
  const profile = original.profiles.default;
  renameStage(profile, "work", "running");
  renameStage(profile, "question", "answer");
  editor.validate(JSON.stringify(original.profiles));
  assert.deepEqual(profileGraph(profile).order, ["running", "answer", "done"]);
  const edges = profileGraph(profile).edges.map(({ from, to }) => `${from}:${to}`);
  assert.ok(edges.includes("running:answer"));
  assert.ok(edges.includes("answer:running"));
  assert.ok(edges.includes("done:running"));
});

test("validation and rejected saves leave both the file and current profiles intact", async t => {
  const { config, editor, path } = await fixture(t);
  const original = await readFile(path, "utf8");
  const snapshot = await editor.read();
  const drafts = JSON.parse(snapshot.text);
  drafts.custom.stages.draft.actions.push({ id: "move", label: "Перейти", type: "move", to: "missing" });
  for (const [draft, error] of [
    ["{", /Ошибка JSON/],
    ["{}", /профиль по умолчанию нельзя удалить/],
    [JSON.stringify(drafts), /profiles\.custom\.stages\.draft\.actions\[0\]\.to/],
  ]) {
    assert.throws(() => editor.validate(draft), { status: 422, message: error });
    await assert.rejects(async () => editor.save(draft, snapshot.revision), { status: 422, message: error });
  }
  editor.validate(snapshot.text);
  assert.equal(await readFile(path, "utf8"), original);
  assert.deepEqual(config.profiles.custom.stages.draft.actions, []);
});

test("legacy configs get a protected default, and the last custom profile can be deleted", async t => {
  const { path, original } = await fixture(t);
  const legacyText = JSON.stringify({ ...original, profiles: { custom: original.profiles.custom } });
  await writeFile(path, legacyText);
  const config = await loadConfig(path);
  const editor = new ProfileEditor(path, config);
  const snapshot = await editor.read();
  const profiles = JSON.parse(snapshot.text);
  assert.equal(snapshot.defaultProfileId, "default");
  assert.deepEqual(profiles, original.profiles);
  assert.deepEqual(Object.keys(config.profiles), ["default", "custom"]);

  await assert.rejects(async () => editor.save(JSON.stringify({ custom: profiles.custom }), snapshot.revision), {
    status: 422, message: /профиль по умолчанию нельзя удалить или переименовать/,
  });
  assert.equal(await readFile(path, "utf8"), legacyText);

  profiles.default.label = "Свободный процесс";
  const saved = await editor.save(JSON.stringify({ default: profiles.default }), snapshot.revision);
  assert.deepEqual(JSON.parse(saved.text), { default: profiles.default });
  assert.deepEqual(config.profiles, { default: profiles.default });
  assert.deepEqual((await loadConfig(path)).profiles, { default: profiles.default });
});

test("saving replaces the profiles while preserving other file settings and the previous profile object", async t => {
  const { directory, config, original, path } = await fixture(t);
  const link = join(directory, "linked.json");
  await symlink(path, link);
  const editor = new ProfileEditor(link, config);
  const before = config.profiles.custom;
  const snapshot = await editor.read();
  const draft = JSON.parse(snapshot.text);
  draft.custom.label = "Командный процесс";
  const saved = await editor.save(JSON.stringify(draft), snapshot.revision);
  assert.notEqual(saved.revision, snapshot.revision);
  assert.deepEqual(await editor.read(), saved);
  const disk = JSON.parse(await readFile(path, "utf8"));
  assert.equal(disk.profiles.custom.label, "Командный процесс");
  assert.equal(config.profiles.custom.label, disk.profiles.custom.label);
  assert.equal(before.label, original.profiles.custom.label);
  assert.deepEqual(disk.workspaces, original.workspaces);
  assert.deepEqual((await readdir(directory)).sort(), ["config.json", "linked.json"]);
});

test("stale versions cannot overwrite saves from another tab or changes on disk", async t => {
  const { path, editor, original } = await fixture(t);
  const snapshot = await editor.read();
  const first = { ...original.profiles, custom: { ...original.profiles.custom, label: "Первая версия" } };
  const second = { ...original.profiles, custom: { ...original.profiles.custom, label: "Вторая версия" } };
  const results = await Promise.allSettled([
    editor.save(JSON.stringify(first), snapshot.revision),
    editor.save(JSON.stringify(second), snapshot.revision),
  ]);
  assert.equal(results[0].status, "fulfilled");
  assert.equal(results[1].reason.status, 409);

  const external = { ...original, workspaces: { local: { label: "Другой проект", directory: "." } }, profiles: first };
  await writeFile(path, JSON.stringify(external));
  await assert.rejects(editor.save(JSON.stringify(second), results[0].value.revision), { status: 409 });
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), external);
});
