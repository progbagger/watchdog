import { createServer } from "node:http";
import { readFile as readFileAsync } from "node:fs/promises";
import { resolve } from "node:path";
import { adapters } from "./adapters/index.js";
import { createLimitsReader } from "./agent-limits.js";
import { HttpError, loadConfig } from "./config.js";
import { ProfileEditor } from "./profile-editor.js";
import { Store } from "./store.js";
import { Tasks } from "./tasks.js";

const port = Number(process.env.WATCHDOG_PORT ?? 4317);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Некорректный WATCHDOG_PORT.");

const host = `127.0.0.1:${port}`;
const hosts = new Set([host, `localhost:${port}`]);
const assets = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
  ["/agent-limits.js", ["agent-limits.js", "text/javascript; charset=utf-8"]],
  ["/profile-editor.js", ["profile-editor.js", "text/javascript; charset=utf-8"]],
  ["/profile-flow.js", ["profile-flow.js", "text/javascript; charset=utf-8"]],
  ["/profile-visual.js", ["profile-visual.js", "text/javascript; charset=utf-8"]],
  ["/skill-mentions.js", ["skill-mentions.js", "text/javascript; charset=utf-8"]],
  ["/app.css", ["app.css", "text/css; charset=utf-8"]],
  ["/sw.js", ["sw.js", "text/javascript; charset=utf-8"]],
  ["/manifest.webmanifest", ["manifest.webmanifest", "application/manifest+json"]],
  ["/icon.svg", ["icon.svg", "image/svg+xml"]],
  ["/icon-192.png", ["icon-192.png", "image/png"]],
  ["/icon-512.png", ["icon-512.png", "image/png"]],
]);
const config = await loadConfig();
const readLimits = createLimitsReader([{
  id: "codex", label: adapters.codex.label,
  readers: {
    codex: () => adapters.codex.limitAccounts(),
    opencode: () => adapters.opencode.codexLimitAccounts(),
  },
}]);
const profiles = new ProfileEditor(process.env.WATCHDOG_CONFIG, config);
const store = new Store(resolve(process.env.WATCHDOG_DB || ".watchdog/tasks.sqlite"));
const listeners = new Set();
const tasks = new Tasks(store, config, adapters, (id, notification) => {
  broadcast(`event: update\ndata: ${JSON.stringify({ id, notification })}\n\n`);
});
tasks.recover();

function broadcast(frame) {
  for (const listener of listeners) {
    if (!listener.write(frame)) listener.end();
  }
}

function json(response, status, value) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(value));
}

async function body(request, maxBytes = 128 * 1024) {
  if (request.headers["content-type"]?.split(";")[0].trim() !== "application/json") {
    throw new HttpError(415, "Ожидается application/json.");
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > maxBytes) {
      request.resume();
      throw new HttpError(413, "Слишком большой запрос.");
    }
    chunks.push(chunk);
  }
  try {
    const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (data && typeof data === "object" && !Array.isArray(data)) return data;
  } catch {
    // Send the same response for invalid JSON and unexpected types.
  }
  throw new HttpError(400, "Некорректное тело запроса.");
}

async function route(request, response) {
  const requestHost = request.headers.host;
  if (!hosts.has(requestHost)) throw new HttpError(403, "Watchdog принимает только локальные запросы.");
  const origin = `http://${requestHost}`;
  const { pathname, searchParams } = new URL(request.url, origin);
  const { method } = request;
  if (pathname.startsWith("/api/")) {
    const site = request.headers["sec-fetch-site"];
    if ((site && !["same-origin", "none"].includes(site)) ||
      (request.headers.origin && request.headers.origin !== origin)) {
      throw new HttpError(403, "Запрос с другого сайта отклонён.");
    }
    if (method === "GET" && pathname === "/api/settings") return json(response, 200, tasks.settings());
    if (method === "GET" && pathname === "/api/limits") return json(response, 200, await readLimits());
    if (method === "GET" && pathname === "/api/profiles") return json(response, 200, await profiles.read());
    if (method === "POST" && pathname === "/api/profiles/validate") {
      profiles.validate((await body(request, 1024 * 1024)).text);
      return json(response, 200, { valid: true });
    }
    if (method === "POST" && pathname === "/api/profiles") {
      const draft = await body(request, 1024 * 1024);
      const saved = await profiles.save(draft.text, draft.revision);
      broadcast("event: profiles\ndata: {}\n\n");
      return json(response, 200, saved);
    }
    if (method === "GET" && pathname === "/api/catalog") {
      const { directory, ...catalog } = await tasks.catalog(searchParams.get("agent"), searchParams.get("workspace"), {
        refresh: searchParams.get("refresh") === "1",
      });
      return json(response, 200, catalog);
    }
    if (method === "GET" && pathname === "/api/tasks") {
      return json(response, 200, { tasks: store.list().map(task => tasks.view(task)) });
    }
    if (method === "POST" && pathname === "/api/tasks") {
      return json(response, 201, tasks.view(await tasks.create(await body(request))));
    }
    if (method === "GET" && pathname === "/api/events") {
      if (tasks.closing) throw new HttpError(503, "Watchdog останавливается.");
      response.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
      response.write("retry: 2000\nevent: ready\ndata: {}\n\n");
      listeners.add(response);
      response.on("close", () => listeners.delete(response));
      return;
    }
    const detail = pathname.match(/^\/api\/tasks\/([0-9a-f-]{36})$/);
    if (method === "GET" && detail) {
      const task = tasks.view(tasks.get(detail[1]));
      const before = searchParams.has("before") ? Number(searchParams.get("before")) : undefined;
      if (before !== undefined && (!Number.isSafeInteger(before) || before < 1)) {
        throw new HttpError(400, "Некорректный указатель журнала.");
      }
      return json(response, 200, { task, ...store.events(task.id, before) });
    }
    const action = pathname.match(/^\/api\/tasks\/([0-9a-f-]{36})\/actions\/([a-z0-9-]+)$/);
    if (method === "POST" && action) {
      return json(response, 200, tasks.view(await tasks.action(action[1], action[2], await body(request))));
    }
    const question = pathname.match(/^\/api\/tasks\/([0-9a-f-]{36})\/question\/reply$/);
    if (method === "POST" && question) {
      return json(response, 200, tasks.view(await tasks.answer(question[1], await body(request))));
    }
    const lifecycle = pathname.match(/^\/api\/tasks\/([0-9a-f-]{36})\/lifecycle$/);
    if (method === "POST" && lifecycle) {
      return json(response, 200, tasks.view(tasks.lifecycle(lifecycle[1], await body(request))));
    }
  }
  const asset = assets.get(pathname);
  if (method === "GET" && asset) {
    const [name, type] = asset;
    const bytes = await readFileAsync(new URL(`../public/${name}`, import.meta.url));
    response.writeHead(200, { "Content-Type": type, "Content-Length": bytes.length });
    return response.end(bytes);
  }
  throw new HttpError(404, "Страница не найдена.");
}

const server = createServer((request, response) => {
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("Content-Security-Policy", [
    "default-src 'self'", "frame-ancestors 'none'", "object-src 'none'", "base-uri 'none'", "form-action 'self'",
  ].join("; "));
  route(request, response).catch(error => {
    if (response.headersSent) return response.end();
    if (error instanceof HttpError) return json(response, error.status, { error: error.message });
    console.error(error);
    return json(response, 500, { error: "Внутренняя ошибка Watchdog." });
  });
});
server.listen(port, "127.0.0.1", () => console.log(`Watchdog: http://${host}`));
const heartbeat = setInterval(() => broadcast(": heartbeat\n\n"), 15_000);
heartbeat.unref();

async function shutdown() {
  if (tasks.closing) return;
  const timeout = setTimeout(() => {
    console.error("Watchdog: не все агенты подтвердили остановку.");
    process.exit(1);
  }, 30_000);
  timeout.unref();
  const stopped = tasks.shutdown();
  for (const listener of listeners) listener.end();
  clearInterval(heartbeat);
  await Promise.all([stopped, new Promise(done => server.close(done))]);
  store.db.close();
  clearTimeout(timeout);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
