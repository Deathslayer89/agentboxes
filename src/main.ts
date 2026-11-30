import { serve } from "@hono/node-server";
import Docker from "dockerode";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { SystemClock } from "./clock.js";
import { isUpgradeStart, loadConfig, pickDbPath, pidPathFor } from "./config.js";
import { RuntimeUnavailableError } from "./errors.js";
import { createApp } from "./http/app.js";
import { RandomIdGenerator } from "./id.js";
import { logFor } from "./log.js";
import { DEFAULT_TEMPLATE } from "./models/template.js";
import { SqliteStore } from "./repositories/sqliteStore.js";
import { EgressProxyManager } from "./runtime/egressProxy.js";
import { FirecrackerRuntime } from "./runtime/firecrackerRuntime.js";
import { DockerTemplateRepository } from "./repositories/templateRepository.js";
import { GvisorDockerRuntime } from "./runtime/gvisorDockerRuntime.js";
import { SandboxService } from "./services/sandboxService.js";
import { WarmPool, WarmPools } from "./services/warmPool.js";

const log = logFor("server");
const config = loadConfig();

// The pid in the file when that process is still alive, else undefined.
function livePid(file: string): number | undefined {
  let pid: number;
  try {
    pid = Number.parseInt(readFileSync(file, "utf8"), 10);
  } catch {
    return undefined;
  }
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  try {
    process.kill(pid, 0);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EPERM") return undefined;
  }
  return pid;
}

/**
 * One server per data directory: a second one would remove the first one's pool containers as
 * orphans and fill a pool of its own before finding the port taken. The pid file names the
 * running server; a file whose process is gone is stale and ignored.
 */
const pidFile = pidPathFor(config.dbPath);
const running = livePid(pidFile);
if (running !== undefined) {
  log.fatal({ pid: running, pidFile }, `an agentbox server is already running on ${config.dbPath} (pid ${running}): stop it with npm stop, or delete ${pidFile} if that pid is not agentbox`);
  process.exit(1);
}
if (config.dbPathIsLegacy) {
  const moved = pickDbPath({ ...process.env, AGENTBOX_DB: undefined }, false).path;
  log.warn(`agentbox is using the database at ${resolve(config.dbPath)}; the default is moving to ${moved}. To keep this one, set AGENTBOX_DB=${resolve(config.dbPath)}; otherwise move the file to ${moved}.`);
}
if (config.apiKeys.length > 0) {
  for (const [host, secret] of Object.entries(config.secrets)) {
    if (secret.keys === undefined) {
      log.warn(`the secret for ${host} has no "keys" list, so no API key can use it. Add the allowed key names, for example AGENTBOX_SECRETS='{"${host}":{"env":"${secret.env}","keys":["<key-name>"]}}'.`);
    }
  }
} else if (Object.keys(config.secrets).length > 0) {
  log.warn('AGENTBOX_SECRETS is set but no API key is, so secrets are off; set AGENTBOX_API_KEY and name the key in each secret\'s "keys" list to use them');
}
const docker = new Docker();
// Whether the database file was there before this process opened it, which tells an upgrade apart from a fresh install.
const dbExistedBeforeStart = existsSync(config.dbPath);
const store = new SqliteStore(config.dbPath);
// One id per data directory, so this server only ever reaps the containers and proxy it owns, even if another server shares the host.
let serverId = store.settings.get("server.id");
const freshServer = serverId === undefined;
if (serverId === undefined) {
  serverId = randomBytes(8).toString("hex");
  store.settings.set("server.id", serverId);
}
const egress = new EgressProxyManager(docker, store.settings, serverId, dirname(config.dbPath));
const runtime =
  config.runtime === "firecracker"
    ? new FirecrackerRuntime(dirname(config.dbPath), config.defaults, config.maxOutputBytes)
    : new GvisorDockerRuntime(docker, config.runtime, config.image, config.maxOutputBytes, config.maxFileBytes, config.maxArchiveBytes, egress, serverId);
const templates = new DockerTemplateRepository(docker);

// Refuse to start without gVisor instead of silently running on runc.
try {
  await runtime.init();
} catch (e) {
  if (e instanceof RuntimeUnavailableError) {
    log.fatal(e.message);
    process.exit(1);
  }
  throw e;
}

// On an in-place upgrade, remove the containers, networks and proxy a version before per-server labels left, which the label filters would never reap; a fresh install on a shared host removes nothing, whatever its AGENTBOX_DB path.
if (isUpgradeStart(freshServer, dbExistedBeforeStart)) {
  const removed = await runtime.removePreUpgradeLeftovers();
  if (removed.length > 0) log.info({ removed }, "removed leftovers from a version before per-server labels");
}

// One pool per template in POOL_SIZES. A template that is not built yet is a startup error, not a silent miss.
const pools = new WarmPools();
const known = new Map((await templates.list()).map((t) => [t.name, t.image]));
known.set(DEFAULT_TEMPLATE, config.image);
for (const [template, size] of Object.entries(config.poolSizes)) {
  const image = known.get(template);
  if (image === undefined) {
    log.fatal({ template }, `POOL_SIZES names template "${template}" but no such image exists; build it with: npm run agentbox -- template build ${template} ./Dockerfile`);
    process.exit(1);
  }
  pools.add(template, new WarmPool(runtime, config.defaults, size, image, template));
}

const service = new SandboxService(
  store.sandboxes,
  templates,
  runtime,
  config,
  new SystemClock(),
  new RandomIdGenerator("sbx_"),
  pools,
);

// Take back the sandboxes of the previous run, drop what did not survive, then fill the pool, before taking requests.
const { adopted, lost } = await service.adopt();
if (adopted.length > 0 || lost.length > 0) log.info({ adopted: adopted.length, lost: lost.length }, "sandboxes from the previous run checked");
await service.reap();
for (const [template, s] of Object.entries(pools.stats())) log.info({ template, ready: s.ready, size: s.size }, "warm pool filled");

// The service logs each expiry, orphan and dead pool container itself.
const reaper = setInterval(() => {
  service.reap().catch((err: unknown) => log.error({ err }, "reaper pass failed"));
  egress.ensureHealthy().catch((err: unknown) => log.error({ err }, "egress health check failed"));
}, config.reaperIntervalMs);

if (config.apiKeys.length === 0) {
  log.warn("no API key is set, so auth is off; set AGENTBOX_API_KEY and HOST=0.0.0.0 to serve other machines");
}
// The pid is written once the port is bound, so `npm stop` can find the server behind the npm wrapper and a server that failed to bind leaves nothing behind.
const server = serve({ fetch: createApp(service, { apiKeys: config.apiKeys, adminKeys: config.adminKeys, logger: logFor("http") }).fetch, hostname: config.host, port: config.port }, (info) => {
  mkdirSync(dirname(pidFile), { recursive: true });
  writeFileSync(pidFile, `${process.pid}\n`);
  log.info({ url: `http://${info.address}:${info.port}`, image: config.image, runtime: runtime.runtimeName, keys: config.apiKeys.map((k) => k.name), db: config.dbPath }, "agentbox listening");
});

// Sandboxes keep running: their records are on disk and the next start adopts them. Only the pool is drained.
async function shutdown(signal: string): Promise<void> {
  log.info({ signal, running: service.list().length }, "shutting down; sandboxes keep running for the next start");
  clearInterval(reaper);
  server.close();
  await pools.drain();
  await runtime.shutdown();
  store.close();
  rmSync(pidFile, { force: true });
  process.exit(0);
}
process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));
