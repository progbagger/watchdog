import { createHash, randomUUID } from "node:crypto";
import { open, rename, stat, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { defaultProfileId, HttpError, readConfigSource, validateConfig, validateProfiles, withDefaultProfile } from "./config.js";

function revision(source) {
  return createHash("sha256").update(JSON.stringify([source.target, source.defaults, source.text])).digest("hex");
}

function parse(text, label) {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new HttpError(422, `${label}: ${error.message}`);
  }
}

function check(validate, document) {
  try {
    validate(document);
  } catch (error) {
    throw new HttpError(422, error.message);
  }
}

function view(source, profiles) {
  return {
    file: source.file,
    defaults: source.defaults,
    defaultProfileId,
    revision: revision(source),
    text: `${JSON.stringify(profiles, null, 2)}\n`,
  };
}

const conflict = () => new HttpError(409, "Файл конфигурации изменился. Загрузите текущую версию перед сохранением.");

export class ProfileEditor {
  writes = Promise.resolve();

  constructor(path, config) {
    this.path = path;
    this.config = config;
  }

  async read() {
    const source = await readConfigSource(this.path);
    const config = parse(source.text, source.file);
    if (!config || typeof config !== "object" || Array.isArray(config)) {
      throw new HttpError(422, `${source.file}: ожидается объект конфигурации.`);
    }
    return view(source, await withDefaultProfile(config.profiles));
  }

  validate(text) {
    if (typeof text !== "string") throw new HttpError(400, "Передайте JSON профилей как текст.");
    const profiles = parse(text, "Ошибка JSON");
    check(validateProfiles, profiles);
    return profiles;
  }

  save(text, expectedRevision) {
    if (typeof expectedRevision !== "string") throw new HttpError(400, "Откройте редактор профилей перед сохранением.");
    const profiles = this.validate(text);
    const saved = this.writes.then(() => this.write(profiles, expectedRevision));
    this.writes = saved.catch(() => {});
    return saved;
  }

  async write(profiles, expectedRevision) {
    const source = await readConfigSource(this.path);
    if (revision(source) !== expectedRevision) throw conflict();
    const config = { ...parse(source.text, source.file), profiles: await withDefaultProfile(profiles) };
    check(validateConfig, config);
    const text = `${JSON.stringify(config, null, 2)}\n`;
    const temp = join(dirname(source.target), `.watchdog-${randomUUID()}.tmp`);
    let tempCreated = false;
    try {
      const mode = source.defaults ? 0o600 : (await stat(source.target)).mode & 0o777;
      const file = await open(temp, "wx", 0o600);
      tempCreated = true;
      try {
        await file.writeFile(text, "utf8");
        await file.chmod(mode);
        await file.sync();
      } finally {
        await file.close();
      }
      if (revision(await readConfigSource(this.path)) !== expectedRevision) throw conflict();
      await rename(temp, source.target);
      tempCreated = false;
    } catch (error) {
      if (["EACCES", "EPERM", "EROFS", "ENOSPC"].includes(error.code)) {
        throw new HttpError(500, `Не удалось записать ${source.file} (${error.code}).`);
      }
      throw error;
    } finally {
      if (tempCreated) {
        await unlink(temp).catch(error => {
          if (error.code !== "ENOENT") console.error(`Не удалось удалить временный файл ${temp}:`, error);
        });
      }
    }
    this.config.profiles = config.profiles;
    return view({ ...source, text, defaults: false }, config.profiles);
  }
}
