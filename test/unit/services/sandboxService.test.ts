import assert from "node:assert/strict";
import test from "node:test";
import { FakeClock } from "../../../src/clock.js";
import { loadConfig } from "../../../src/config.js";
import { ConflictError, ForbiddenError, LimitExceededError, NotFoundError, PayloadTooLargeError, ValidationError } from "../../../src/errors.js";
import { CounterIdGenerator } from "../../../src/id.js";
import { InMemorySandboxRepository } from "../../../src/repositories/sandboxRepository.js";
import { InMemoryTemplateRepository } from "../../../src/repositories/templateRepository.js";
import { FakeRuntime } from "../../../src/runtime/fakeRuntime.js";
import { SandboxService } from "../../../src/services/sandboxService.js";
import { WarmPool, WarmPools } from "../../../src/services/warmPool.js";
import { captureLog } from "../../support/captureLog.js";

// Fresh service per test so tests never depend on each other. Pools are off unless a test sets POOL_SIZES.
function makeService(env: NodeJS.ProcessEnv = {}) {
  const config = loadConfig({ POOL_SIZES: "default:0", ...env });
  const clock = new FakeClock(new Date("2026-01-01T00:00:00Z"));
  const runtime = new FakeRuntime();
  const templates = new InMemoryTemplateRepository([{ name: "data-science", image: "agentbox/data-science:latest" }]);
  const pools = new WarmPools();
  for (const [template, size] of Object.entries(config.poolSizes)) {
    const image = template === "default" ? config.image : `agentbox/${template}:latest`;
    pools.add(template, new WarmPool(runtime, config.defaults, size, image, template));
  }
  const service = new SandboxService(new InMemorySandboxRepository(), templates, runtime, config, clock, new CounterIdGenerator("sbx_"), pools);
  return { service, runtime, clock, config, pools };
}

test("create starts a container with the server defaults and a TTL", async () => {
  const { service, runtime, clock, config } = makeService();
  const sandbox = await service.create();
  assert.equal(sandbox.id, "sbx_1");
  assert.equal(sandbox.status, "ready");
  assert.deepEqual(sandbox.limits, config.defaults);
  assert.equal(sandbox.expiresAt.getTime(), clock.now().getTime() + config.defaults.ttlSeconds * 1000);
  assert.equal(runtime.containers.size, 1);
  assert.equal(service.get("sbx_1").status, "ready");
});

test("a sandbox whose own deadline cannot be armed is destroyed, not handed out", async () => {
  const { service, runtime } = makeService();
  runtime.deadlineError = new Error("docker exec failed");
  await assert.rejects(service.create(), /docker exec failed/);
  assert.equal(runtime.containers.size, 0, "the container is destroyed");
  assert.equal(service.list(true).length, 0, "no record is left behind");
});

test("custom limits are passed to the runtime; above the maximum is rejected", async () => {
  const { service, runtime } = makeService({ MAX_MEMORY_MB: "1024" });
  const sandbox = await service.create({ memoryMb: 1024, cpus: 0.5 });
  assert.equal(sandbox.limits.memoryMb, 1024);
  assert.equal([...runtime.containers.values()][0]?.limits.cpus, 0.5);
  await assert.rejects(service.create({ memoryMb: 1025 }), ValidationError);
  await assert.rejects(service.create({ ttlSeconds: 3601 }), ValidationError);
});

test("the live sandbox cap is enforced and frees up after destroy", async () => {
  const { service } = makeService({ MAX_SANDBOXES: "1" });
  const first = await service.create();
  await assert.rejects(service.create(), LimitExceededError);
  await service.destroy(first.id);
  await service.create();
});

test("exec runs through the runtime with the default timeout", async () => {
  const { service, runtime, config } = makeService();
  const { id } = await service.create();
  const result = await service.exec(id, { cmd: ["python", "-c", "print(2+2)"] });
  assert.equal(result.stdout, "python -c print(2+2)");
  assert.deepEqual(runtime.execCalls[0]?.cmd, ["python", "-c", "print(2+2)"]);
  assert.equal(runtime.execCalls[0]?.options.timeoutMs, config.defaultExecTimeoutMs);
  assert.equal(runtime.execCalls[0]?.options.cwd, "/workspace");
  assert.equal(service.get(id).status, "ready");
  await assert.rejects(service.exec(id, { cmd: ["true"], timeoutMs: config.maxExecTimeoutMs + 1 }), ValidationError);
});

test("destroy removes the container; exec afterwards is a conflict, get still works", async () => {
  const { service, runtime } = makeService();
  const { id } = await service.create();
  await service.destroy(id);
  assert.equal(runtime.containers.size, 0);
  assert.equal(service.get(id).status, "destroyed");
  await assert.rejects(service.exec(id, { cmd: ["true"] }), ConflictError);
  await service.destroy(id); // idempotent
  assert.throws(() => service.get("sbx_99"), NotFoundError);
});

test("the reaper expires sandboxes past their TTL and removes orphaned containers", async () => {
  const { service, runtime, clock } = makeService({ DEFAULT_TTL_SECONDS: "60" });
  const { id } = await service.create();
  await runtime.start("sbx_from_previous_run", (await service.create()).limits, "x"); // the server never recorded this one

  clock.advance(30_000);
  let pass = await service.reap();
  assert.deepEqual(pass.expired, []);
  assert.deepEqual(pass.orphans, ["sbx_from_previous_run"]);

  clock.advance(31_000);
  pass = await service.reap();
  assert.ok(pass.expired.includes(id));
  assert.equal(service.get(id).status, "expired");
  assert.equal(runtime.containers.size, 0);
});

test("long-gone records are forgotten by the reaper", async () => {
  const { service, clock } = makeService({ DEFAULT_TTL_SECONDS: "60" });
  const { id } = await service.create();
  await service.destroy(id);
  clock.advance(60_000 + 11 * 60_000);
  await service.reap();
  assert.throws(() => service.get(id), NotFoundError);
});

test("files are written and read back under /workspace; bad paths and big files are refused", async () => {
  const { service, runtime } = makeService({ MAX_FILE_BYTES: "10" });
  const { id } = await service.create();
  assert.equal(await service.writeFile(id, "src/main.py", Buffer.from("print(1)")), "/workspace/src/main.py");
  assert.equal((await service.readFile(id, "/workspace/src/main.py")).toString(), "print(1)");
  assert.equal([...runtime.containers.values()][0]?.files.has("/workspace/src/main.py"), true);
  await assert.rejects(service.writeFile(id, "../escape.py", Buffer.from("x")), ValidationError);
  await assert.rejects(service.writeFile(id, "big.bin", Buffer.alloc(11)), PayloadTooLargeError);
  await assert.rejects(service.readFile(id, "missing.py"), NotFoundError);
  assert.equal(service.get(id).status, "ready");
});

test("create takes a container from the pool when the shape matches the defaults, otherwise starts cold", async () => {
  const { service, runtime, pools } = makeService({ POOL_SIZES: "default:1" });
  await pools.fill();
  const pooled = await service.create({ ttlSeconds: 60 }); // a custom TTL does not change the container
  assert.equal(pooled.startup.source, "pool");
  assert.equal(pooled.handle, "ctr-1");
  const cold = await service.create({ memoryMb: 256 });
  assert.equal(cold.startup.source, "cold");
  assert.equal(runtime.containers.get(cold.handle ?? "")?.limits.memoryMb, 256);
  await pools.fill();
  assert.deepEqual(service.stats(), { sandboxes: { live: 2, max: 20 }, pools: { default: { size: 1, ready: 1, starting: 0, hits: 1, misses: 0 } } });
});

test("the reaper leaves pool containers and claimed pool containers alone", async () => {
  const { service, runtime, pools } = makeService({ POOL_SIZES: "default:1" });
  await pools.fill();
  const claimed = await service.create();
  await runtime.start("sbx_orphan", claimed.limits, "x");
  const { orphans } = await service.reap();
  assert.deepEqual(orphans, ["sbx_orphan"]);
  assert.equal(service.get(claimed.id).status, "ready");
  assert.equal(pools.stats().default?.ready, 1);
  assert.equal(runtime.containers.size, 2);
});

test("the service logs every sandbox event with the sandbox id", async () => {
  const { log, entries } = captureLog();
  const config = loadConfig({ POOL_SIZES: "default:0" });
  const runtime = new FakeRuntime();
  const service = new SandboxService(new InMemorySandboxRepository(), new InMemoryTemplateRepository(), runtime, config, new FakeClock(new Date("2026-01-01T00:00:00Z")), new CounterIdGenerator("sbx_"), new WarmPools(), log);
  const box = await service.create({}, "team");
  await service.exec(box.id, { cmd: ["python", "-c", "print(1)"], cwd: "app", env: { TOKEN: "hidden" } });
  await service.writeFile(box.id, "a.txt", Buffer.from("hi"));
  await service.destroy(box.id);
  const events = entries.map((e) => [e.msg, e.sandbox]);
  assert.deepEqual(events, [
    ["sandbox created", "sbx_1"],
    ["exec start", "sbx_1"],
    ["exec done", "sbx_1"],
    ["file written", "sbx_1"],
    ["sandbox destroyed", "sbx_1"],
  ]);
  const done = entries.find((e) => e.msg === "exec done");
  assert.equal(done?.cmd, "python -c print(1)");
  assert.equal(done?.cwd, "/workspace/app");
  assert.equal(done?.exitCode, 0);
  const start = entries.find((e) => e.msg === "exec start");
  assert.deepEqual(start?.env, ["TOKEN"], "environment variable names are logged, values are not");
  assert.equal(JSON.stringify(entries).includes("hidden"), false);
  assert.equal(entries.find((e) => e.msg === "sandbox created")?.owner, "team");
});

test("the reaper removes a pool container that died while waiting and refills the pool", async () => {
  const { service, runtime, pools } = makeService({ POOL_SIZES: "default:1" });
  await pools.fill();
  runtime.dead.add("ctr-1");
  const { orphans, dead } = await service.reap();
  assert.deepEqual(dead, ["pool_default_1"]);
  assert.deepEqual(orphans, ["pool_default_1"]);
  assert.equal(runtime.containers.has("ctr-1"), false);
  assert.equal(pools.stats().default?.ready, 1);
  assert.equal((await service.create()).handle, "ctr-2");
});

test("a template picks its image and its own pool; an unknown template is refused", async () => {
  const { service, runtime, pools } = makeService({ POOL_SIZES: "default:0,data-science:1" });
  await pools.fill();
  const cold = await service.create();
  assert.equal(runtime.containers.get(cold.handle ?? "")?.image, "python:3.12-slim");
  const pooled = await service.create({ template: "data-science" });
  assert.equal(pooled.template, "data-science");
  assert.equal(pooled.startup.source, "pool");
  assert.equal(runtime.containers.get(pooled.handle ?? "")?.image, "agentbox/data-science:latest");
  const coldTemplate = await service.create({ template: "data-science", memoryMb: 256 });
  assert.equal(coldTemplate.startup.source, "cold");
  assert.equal(runtime.containers.get(coldTemplate.handle ?? "")?.image, "agentbox/data-science:latest");
  await assert.rejects(service.create({ template: "nope" }), ValidationError);
  assert.deepEqual(await service.listTemplates(), [
    { name: "default", image: "python:3.12-slim" },
    { name: "data-science", image: "agentbox/data-science:latest" },
  ]);
});

test("allowHosts and secrets become an egress policy; the value comes from the server config and never touches the record", async () => {
  const { service, runtime, pools } = makeService({
    POOL_SIZES: "default:1",
    AGENTBOX_API_KEYS: "default:k",
    OPENAI_API_KEY: "sk-test",
    AGENTBOX_SECRETS: '{"api.openai.com":{"env":"OPENAI_API_KEY","keys":["default"]},"api.anthropic.com":{"env":"OPENAI_API_KEY","header":"x-api-key","keys":["default"]}}',
  });
  await pools.fill();
  const box = await service.create({ allowHosts: ["pypi.org"], secrets: ["api.openai.com", "api.anthropic.com"] }, "default");
  assert.equal(box.startup.source, "cold", "a sandbox with a network never comes from the pool");
  assert.deepEqual(box.network, { allowHosts: ["pypi.org", "api.openai.com", "api.anthropic.com"], secretHosts: ["api.openai.com", "api.anthropic.com"] });
  assert.deepEqual(runtime.containers.get(box.handle ?? "")?.egress, {
    allowHosts: ["pypi.org", "api.openai.com", "api.anthropic.com"],
    secrets: { "api.openai.com": { header: "Authorization", value: "Bearer sk-test" }, "api.anthropic.com": { header: "x-api-key", value: "sk-test" } },
  });
  assert.equal(JSON.stringify(box).includes("sk-test"), false);
  await assert.rejects(service.create({ secrets: ["api.unconfigured.com"] }, "default"), /no secret is configured for api.unconfigured.com/);
  const plain = await service.create();
  assert.equal(plain.network, undefined);
  assert.equal(runtime.containers.get(plain.handle ?? "")?.egress, undefined);
  assert.deepEqual(await service.egressLog(plain.id), { allowHosts: [], denied: [] });
  runtime.deniedLogs.set(box.id, [{ at: "now", method: "CONNECT", host: "example.com", port: 443, reason: "host not in allowHosts" }]);
  assert.equal((await service.egressLog(box.id)).denied.length, 1);
  await service.destroy(box.id);
  await assert.rejects(service.egressLog(box.id), ConflictError);
});

test("a secret is injected only for an API key named in its keys list, and refused for any other key", async () => {
  const { service, runtime } = makeService({
    AGENTBOX_API_KEYS: "alice:key-alice,bob:key-bob",
    OPENAI_API_KEY: "sk-openai",
    AGENTBOX_SECRETS: '{"api.openai.com":{"env":"OPENAI_API_KEY","keys":["alice"]}}',
  });
  const box = await service.create({ secrets: ["api.openai.com"] }, "alice");
  assert.deepEqual(runtime.containers.get(box.handle ?? "")?.egress?.secrets, {
    "api.openai.com": { header: "Authorization", value: "Bearer sk-openai" },
  });
  const before = runtime.containers.size;
  await assert.rejects(service.create({ secrets: ["api.openai.com"] }, "bob"), ForbiddenError);
  assert.equal(runtime.containers.size, before, "a refused request must not create a sandbox");
});

test("secrets are refused when auth is off, and a secret with no keys list is refused when auth is on", async () => {
  const off = makeService({ OPENAI_API_KEY: "sk", AGENTBOX_SECRETS: '{"api.openai.com":"OPENAI_API_KEY"}' });
  await assert.rejects(off.service.create({ secrets: ["api.openai.com"] }), ForbiddenError);
  assert.equal(off.runtime.containers.size, 0, "a refused request must not create a sandbox");
  const on = makeService({ AGENTBOX_API_KEYS: "alice:key-alice", OPENAI_API_KEY: "sk", AGENTBOX_SECRETS: '{"api.openai.com":"OPENAI_API_KEY"}' });
  await assert.rejects(on.service.create({ secrets: ["api.openai.com"] }, "alice"), ForbiddenError);
});

test("exec passes a validated cwd and per-command env to the runtime", async () => {
  const { service, runtime } = makeService();
  const { id } = await service.create();
  await service.exec(id, { cmd: ["npm", "test"], cwd: "app/", env: { CI: "1" } });
  assert.deepEqual(runtime.execCalls[0]?.options, { timeoutMs: 30_000, cwd: "/workspace/app", env: { CI: "1" } });
  await service.exec(id, { cmd: ["ls"], cwd: "/workspace" });
  assert.equal(runtime.execCalls[1]?.options.cwd, "/workspace");
  await assert.rejects(service.exec(id, { cmd: ["ls"], cwd: "../" }), ValidationError);
});

test("archives go to and from a directory under /workspace, within the size limit", async () => {
  const { service, runtime } = makeService({ MAX_ARCHIVE_BYTES: "100" });
  const { id } = await service.create();
  assert.equal(await service.putArchive(id, "repo", Buffer.from("tar-bytes")), "/workspace/repo");
  assert.equal([...runtime.containers.values()][0]?.files.get("/workspace/repo.tar")?.toString(), "tar-bytes");
  assert.equal((await service.getArchive(id, "repo/")).toString(), "tar-bytes");
  await assert.rejects(service.putArchive(id, "repo", Buffer.alloc(101)), PayloadTooLargeError);
  await assert.rejects(service.putArchive(id, "../x", Buffer.from("t")), ValidationError);
  await assert.rejects(service.getArchive(id, "missing"), NotFoundError);
});

test("extend moves the expiry forward from now, within the maximum, and only for live sandboxes", async () => {
  const { service, clock, config } = makeService({ DEFAULT_TTL_SECONDS: "60" });
  const { id } = await service.create();
  clock.advance(50_000);
  assert.equal(service.extend(id).expiresAt.getTime(), clock.now().getTime() + 60_000);
  assert.equal(service.extend(id, 600).expiresAt.getTime(), clock.now().getTime() + 600_000);
  assert.throws(() => service.extend(id, config.maximums.ttlSeconds + 1), ValidationError);
  await service.destroy(id);
  assert.throws(() => service.extend(id), ConflictError);
});

test("an explicit exec timeout past the remaining TTL is a conflict; a default timeout is clamped and reports reason ttl", async () => {
  const { service, runtime, clock } = makeService();
  const box = await service.create();
  await assert.rejects(service.exec(box.id, { cmd: ["sleep", "700"], timeoutMs: 700_000 }), ConflictError);
  clock.advance(595_000); // 5 s of the 600 s TTL remain, less than the default 30 s timeout
  runtime.nextExecResult = { timedOut: true, exitCode: 137 };
  const r = await service.exec(box.id, { cmd: ["sleep", "60"] });
  assert.equal(runtime.execCalls.at(-1)?.options.timeoutMs, 5_000, "the default timeout is clamped to the remaining TTL");
  assert.equal(r.reason, "ttl");
});

test("a timeout within the remaining TTL reports as an ordinary timeout, with no reason", async () => {
  const { service, runtime } = makeService();
  const box = await service.create();
  runtime.nextExecResult = { timedOut: true, exitCode: 137 };
  const r = await service.exec(box.id, { cmd: ["sleep", "5"], timeoutMs: 5_000 });
  assert.equal(r.timedOut, true);
  assert.equal(r.reason, undefined);
});

test("extend cannot push a sandbox past its maximum lifetime", async () => {
  const { service, clock } = makeService({ DEFAULT_TTL_SECONDS: "60", MAX_LIFETIME_SECONDS: "100" });
  const box = await service.create();
  assert.equal(box.expiresAt.getTime(), box.createdAt.getTime() + 60_000, "create uses the default TTL, within the lifetime cap");
  clock.advance(50_000);
  assert.equal(service.extend(box.id).expiresAt.getTime(), box.createdAt.getTime() + 100_000, "extend within the cap clamps to the lifetime limit");
  clock.advance(60_000); // 110 s past creation, beyond the 100 s cap
  assert.throws(() => service.extend(box.id), ConflictError);
});

test("exec at the lifetime cap refuses with a message to create a new sandbox, since extend cannot help there", async () => {
  const { service, clock } = makeService({ DEFAULT_TTL_SECONDS: "60", MAX_LIFETIME_SECONDS: "100" });
  const box = await service.create();
  clock.advance(100_000); // at the 100 s lifetime cap; both the TTL and the cap are reached
  await assert.rejects(service.exec(box.id, { cmd: ["true"] }), /maximum lifetime of 100 s; extend cannot help, so create a new sandbox/);
});

test("an exec timeout longer than the time left before the lifetime cap says to create a new sandbox, not extend", async () => {
  const { service, clock } = makeService({ DEFAULT_TTL_SECONDS: "60", MAX_LIFETIME_SECONDS: "100" });
  const box = await service.create();
  clock.advance(55_000); // 5 s of TTL remain, and the lifetime cap is 45 s away
  await assert.rejects(
    service.exec(box.id, { cmd: ["sleep"], timeoutMs: 50_000 }),
    /longer than the 45000 ms left before sandbox sbx_1 reaches its maximum lifetime; extend cannot help, so create a new sandbox/,
  );
});

test("adopt after a restart: running containers come back ready, gone ones are expired, networked ones are destroyed if egress cannot be re-registered", async () => {
  const { service, runtime } = makeService({ OPENAI_API_KEY: "sk" });
  const plain = await service.create();
  const networked = await service.create({ allowHosts: ["pypi.org"] });
  const vanished = await service.create();
  runtime.containers.delete(vanished.handle ?? "");
  // Simulate the restart: records persist, in-flight state does not.
  plain.status = "busy";
  plain.activeExecs = 1;

  let result = await service.adopt();
  assert.deepEqual(result, { adopted: [plain.id, networked.id], lost: [vanished.id] });
  assert.equal(service.get(plain.id).status, "ready");
  assert.equal(service.get(plain.id).activeExecs, 0);
  assert.equal(service.get(vanished.id).status, "expired");

  runtime.egressReadoptSucceeds = false;
  result = await service.adopt();
  assert.deepEqual(result, { adopted: [plain.id], lost: [networked.id] });
  assert.equal(service.get(networked.id).status, "destroyed");
  assert.equal(runtime.containers.has(networked.handle ?? ""), false);
});

test("adopt destroys a networked sandbox whose egress policy cannot be re-registered, so it is not left unable to recover", async () => {
  const { service, runtime } = makeService({ OPENAI_API_KEY: "sk" });
  const networked = await service.create({ allowHosts: ["pypi.org"] });
  runtime.egressReadoptSucceeds = false;
  const result = await service.adopt();
  assert.deepEqual(result, { adopted: [], lost: [networked.id] });
  assert.equal(service.get(networked.id).status, "destroyed");
});

test("adopt does not bring back a sandbox whose container exited while the server was down", async () => {
  const { service, runtime } = makeService();
  const box = await service.create();
  runtime.dead.add(box.handle ?? ""); // the container exited while the server was down, though it is still listed
  const result = await service.adopt();
  assert.deepEqual(result, { adopted: [], lost: [box.id] });
  assert.equal(service.get(box.id).status, "expired");
});

test("adopt destroys a networked sandbox whose owner key has lost access to a secret it used, so revocation applies on restart", async () => {
  const { service, runtime, config } = makeService({ AGENTBOX_API_KEYS: "alice:key-alice", OPENAI_API_KEY: "sk", AGENTBOX_SECRETS: '{"api.openai.com":{"env":"OPENAI_API_KEY","keys":["alice"]}}' });
  const box = await service.create({ secrets: ["api.openai.com"] }, "alice");
  const handle = box.handle;
  // The operator removes alice from the secret's keys, then the server restarts.
  config.secrets["api.openai.com"]!.keys = [];
  const result = await service.adopt();
  assert.deepEqual(result, { adopted: [], lost: [box.id] });
  assert.equal(service.get(box.id).status, "destroyed");
  assert.equal(runtime.containers.has(handle ?? ""), false);
});
test("create and extend hand the runtime the sandbox's deadline, so it can end itself while the server is down", async () => {
  const { service, runtime, clock } = makeService();
  const box = await service.create({ ttlSeconds: 60 });
  assert.equal(runtime.deadlines.get(box.handle as string)?.getTime(), clock.now().getTime() + 60_000);
  service.extend(box.id, 120);
  assert.equal(runtime.deadlines.get(box.handle as string)?.getTime(), clock.now().getTime() + 120_000);
});

test("the reaper closes a sandbox whose container exited on its own, and removes the container", async () => {
  const { service, runtime } = makeService();
  const { id, handle } = await service.create();
  runtime.dead.add(handle as string);
  const { died, orphans } = await service.reap();
  assert.deepEqual(died, [id]);
  assert.deepEqual(orphans, []);
  assert.equal(service.get(id).status, "destroyed");
  assert.equal(runtime.containers.size, 0);
  await assert.rejects(service.exec(id, { cmd: ["true"] }), ConflictError);
});

test("a command that takes its container down leaves the record destroyed, not ready", async () => {
  const { service, runtime } = makeService();
  const { id } = await service.create();
  runtime.nextExecResult = { exitCode: 137, timedOut: true, lost: true };
  const r = await service.exec(id, { cmd: ["sh", "-c", "setsid sleep 300 &"] });
  assert.equal(r.timedOut, true);
  assert.equal("lost" in r, false);
  assert.equal(service.get(id).status, "destroyed");
  assert.equal(runtime.containers.size, 0);
  await assert.rejects(service.exec(id, { cmd: ["true"] }), ConflictError);
});
