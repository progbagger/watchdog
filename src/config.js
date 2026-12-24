import { lstat, readFile as readFileAsync, realpath, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

export const defaultProfileId = "default";
const defaultConfigFile = new URL("../config/default.json", import.meta.url);

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function assertConfig(condition, key, reason) {
  if (!condition) throw new Error(`${key}: ${reason}.`);
}

const isText = value => typeof value === "string" && value.trim().length > 0;
const isRecord = value => value !== null && typeof value === "object" && !Array.isArray(value);
const isId = value => typeof value === "string" && /^[a-z][a-z0-9-]*$/.test(value);
const tones = new Set(["blue", "violet", "amber", "teal", "green", "gray"]);

function entries(value, key) {
  assertConfig(isRecord(value) && Object.keys(value).length, key, "ожидается непустой объект");
  return Object.entries(value);
}

function validateProfile(profile, key) {
  assertConfig(isRecord(profile), key, "ожидается объект");
  assertConfig(isText(profile.label), `${key}.label`, "укажите название профиля");
  const stages = entries(profile.stages, `${key}.stages`);
  const hasStage = value => isId(value) && Object.hasOwn(profile.stages, value);
  assertConfig(hasStage(profile.initial), `${key}.initial`, "укажите существующую стадию");
  for (const field of ["onStart", "onQuestion", "onSuccess"]) {
    assertConfig(profile[field] === undefined || hasStage(profile[field]), `${key}.${field}`, "стадия не найдена в stages");
  }
  if (profile.notifications !== undefined) {
    assertConfig(isRecord(profile.notifications), `${key}.notifications`, "ожидается объект");
    for (const [status, message] of Object.entries(profile.notifications)) {
      const notificationKey = `${key}.notifications.${status}`;
      assertConfig(["succeeded", "waiting", "failed", "interrupted"].includes(status),
        notificationKey, "неизвестный исход запуска");
      assertConfig(isText(message), notificationKey, "укажите текст уведомления");
    }
  }
  for (const [id, stage] of stages) {
    const stageKey = `${key}.stages.${id}`;
    assertConfig(isId(id), stageKey, "ID должен начинаться с латинской строчной буквы и содержать только строчные буквы, цифры и дефисы");
    assertConfig(isRecord(stage), stageKey, "ожидается объект");
    assertConfig(isText(stage.label), `${stageKey}.label`, "укажите название стадии");
    assertConfig(tones.has(stage.tone), `${stageKey}.tone`, `допустимые значения: ${[...tones].join(", ")}`);
    assertConfig(stage.terminal === undefined || typeof stage.terminal === "boolean",
      `${stageKey}.terminal`, "ожидается true или false");
    assertConfig(stage.notify === undefined || isText(stage.notify), `${stageKey}.notify`, "укажите текст уведомления");
    assertConfig(Array.isArray(stage.actions), `${stageKey}.actions`, "ожидается массив действий");
    const actionIds = new Set();
    for (const [index, action] of stage.actions.entries()) {
      const actionKey = `${stageKey}.actions[${index}]`;
      assertConfig(isRecord(action), actionKey, "ожидается объект");
      assertConfig(isId(action.id) && !["stop", "retry"].includes(action.id),
        `${actionKey}.id`, "некорректный или зарезервированный ID действия");
      assertConfig(!actionIds.has(action.id), `${actionKey}.id`, `действие «${action.id}» уже есть на этой стадии`);
      actionIds.add(action.id);
      assertConfig(isText(action.label), `${actionKey}.label`, "укажите подпись кнопки");
      assertConfig(action.confirm === undefined || isText(action.confirm),
        `${actionKey}.confirm`, "ожидается текст подтверждения");
      assertConfig(action.type === "move" || action.type === "prompt", `${actionKey}.type`, "ожидается move или prompt");
      if (action.type === "move") {
        assertConfig(hasStage(action.to), `${actionKey}.to`, "укажите существующую стадию");
      } else {
        assertConfig(isText(action.prompt), `${actionKey}.prompt`, "укажите текст промпта");
        assertConfig(action.to === undefined || hasStage(action.to), `${actionKey}.to`, "стадия не найдена в stages");
        const hasInput = action.prompt.includes("{input}");
        assertConfig(hasInput ? isText(action.input) : action.input === undefined, `${actionKey}.input`,
          hasInput ? "укажите подпись поля для {input}" : "в промпте нет подстановки {input}");
      }
    }
  }
}

export function validateProfiles(profiles) {
  assertConfig(isRecord(profiles), "profiles", "ожидается объект");
  assertConfig(Object.hasOwn(profiles, defaultProfileId), `profiles.${defaultProfileId}`,
    "профиль по умолчанию нельзя удалить или переименовать");
  for (const [id, profile] of Object.entries(profiles)) {
    assertConfig(isId(id), `profiles.${id}`, "некорректный ID профиля");
    validateProfile(profile, `profiles.${id}`);
  }
}

export async function withDefaultProfile(profiles = {}) {
  if (!isRecord(profiles)) return profiles;
  const profile = Object.hasOwn(profiles, defaultProfileId) ? profiles[defaultProfileId]
    : JSON.parse(await readFileAsync(defaultConfigFile, "utf8")).profiles[defaultProfileId];
  return { [defaultProfileId]: profile, ...profiles };
}

export async function readConfigSource(path = process.env.WATCHDOG_CONFIG) {
  const file = resolve(path || "watchdog.config.json");
  try {
    await lstat(file);
  } catch (error) {
    if (path || error.code !== "ENOENT") throw error;
    const text = await readFileAsync(defaultConfigFile, "utf8");
    const target = join(await realpath(dirname(file)), basename(file));
    return { file, target, text, defaults: true };
  }
  const target = await realpath(file);
  const text = await readFileAsync(target, "utf8");
  return { file, target, text, defaults: false };
}

export function validateConfig(config) {
  assertConfig(isRecord(config), "config", "ожидается объект");
  for (const [id, workspace] of entries(config.workspaces, "workspaces")) {
    assertConfig(isId(id) && isRecord(workspace) && isText(workspace.label) &&
      isText(workspace.directory), `workspaces.${id}`, "укажите корректный ID, название и рабочую папку");
  }
  validateProfiles(config.profiles);
}

export async function loadConfig(path) {
  const { text, file } = await readConfigSource(path);
  const config = JSON.parse(text);
  if (isRecord(config)) config.profiles = await withDefaultProfile(config.profiles);
  validateConfig(config);
  for (const workspace of Object.values(config.workspaces)) {
    workspace.directory = resolve(dirname(file), workspace.directory);
  }
  return config;
}

export async function workspaceDirectory(directory) {
  try {
    const path = await realpath(directory);
    if ((await stat(path)).isDirectory()) return path;
  } catch (error) {
    if (!["ENOENT", "ENOTDIR", "EACCES"].includes(error.code)) throw error;
  }
  throw new HttpError(400, `Рабочая папка недоступна: ${directory}`);
}
