import { readFileSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { Hono, type Context } from "hono";
import { streamSSE } from "hono/streaming";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { ConflictError, DomainError, ForbiddenError, LimitExceededError, NotFoundError, PayloadTooLargeError, ServiceUnavailableError, UnauthorizedError, UnsupportedMediaTypeError, ValidationError } from "../errors.js";
import type { Logger } from "../log.js";
import { LOCAL_OWNER, type ApiKey } from "../models/apiKey.js";
import type { Sandbox } from "../models/sandbox.js";
import type { SandboxService } from "../services/sandboxService.js";
import { bearerAuth } from "./auth.js";
import { parseCreateRequest, parseExecRequest, parseExtendRequest } from "./validation.js";

// The status page, read once; it polls /stats and /usage.
const STATUS_PAGE = readFileSync(fileURLToPath(new URL("./status.html", import.meta.url)), "utf8");

// Hostnames a keyless server answers to, so a page on another origin cannot reach it by rebinding a name to 127.0.0.1.
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

// The hostname from a Host header or URL authority, without the port or IPv6 brackets, lowercased.
function hostnameOf(authority: string): string {
  let name = authority.trim().toLowerCase();
  if (name.startsWith("[")) {
    const end = name.indexOf("]");
    name = end === -1 ? name.slice(1) : name.slice(1, end);
  } else {
    const colon = name.indexOf(":");
    if (colon !== -1) name = name.slice(0, colon);
  }
  return name.endsWith(".") ? name.slice(0, -1) : name;
}

// The public shape of a sandbox: everything except runtime bookkeeping.
function view(sandbox: Sandbox, maxLifetimeSeconds: number) {
  const { id, status, template, limits, network, startup, createdAt, expiresAt } = sandbox;
  // The sandbox's hard expiry: the latest expiresAt that extend will ever grant. Omitted when there is no lifetime cap.
  const maxExpiresAt = maxLifetimeSeconds > 0 ? new Date(createdAt.getTime() + maxLifetimeSeconds * 1000) : undefined;
  return { id, status, template, limits, network, startup, createdAt, expiresAt, ...(maxExpiresAt === undefined ? {} : { maxExpiresAt }) };
}

// Maps the error classes the service throws to HTTP status codes.
function statusFor(err: DomainError): ContentfulStatusCode {
  if (err instanceof ValidationError) return 400;
  if (err instanceof UnauthorizedError) return 401;
  if (err instanceof ForbiddenError) return 403;
  if (err instanceof NotFoundError) return 404;
  if (err instanceof ConflictError) return 409;
  if (err instanceof PayloadTooLargeError) return 413;
  if (err instanceof UnsupportedMediaTypeError) return 415;
  if (err instanceof LimitExceededError) return 429;
  if (err instanceof ServiceUnavailableError) return 503;
  return 500;
}

// Reads the JSON body; an empty body means "all defaults".
async function jsonBody(c: Context): Promise<unknown> {
  const text = await c.req.text();
  if (text.trim() === "") return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new ValidationError("body must be valid JSON");
  }
}

// Reads the request body but never holds more than `limit` bytes: it refuses a declared Content-Length over the limit and stops reading once the stream passes it.
async function readLimitedBody(c: Context, limit: number, what: string): Promise<Buffer> {
  const tooBig = () => new PayloadTooLargeError(`${what} is larger than the ${limit} byte limit`);
  const declared = Number(c.req.header("content-length"));
  if (Number.isFinite(declared) && declared > limit) throw tooBig();
  const body = c.req.raw.body;
  if (body === null) return Buffer.alloc(0);
  const chunks: Buffer[] = [];
  let total = 0;
  const reader = body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      throw tooBig();
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

export interface AppOptions {
  // When non-empty, every route except /health needs `Authorization: Bearer <key>` for one of these.
  apiKeys?: ApiKey[];
  // Names of the keys allowed to see server-global stats and the host block; auth off means everyone is admin.
  adminKeys?: string[];
  // Gets one line per request (except /health) and every unexpected error. Unset means no request log.
  logger?: Logger;
}

export function createApp(service: SandboxService, options: AppOptions = {}): Hono<{ Variables: { owner: string } }> {
  const app = new Hono<{ Variables: { owner: string } }>();
  const keys = options.apiKeys ?? [];
  const admins = new Set(options.adminKeys ?? []);
  // Who is asking: the key's name, or "local" when auth is off.
  const ownerOf = (c: Context<{ Variables: { owner: string } }>) => c.get("owner") ?? LOCAL_OWNER;
  // The sandbox id from the path, after checking it belongs to the caller.
  const own = (c: Context<{ Variables: { owner: string } }>) => service.get(c.req.param("id") ?? "", ownerOf(c)).id;
  // With auth off every caller is admin; otherwise only the keys named in AGENTBOX_ADMIN_KEYS.
  const isAdmin = (c: Context<{ Variables: { owner: string } }>) => keys.length === 0 || admins.has(ownerOf(c));
  const requireAdmin = (c: Context<{ Variables: { owner: string } }>) => {
    if (!isAdmin(c)) throw new ForbiddenError("server-global stats are for admin keys only; name this key in AGENTBOX_ADMIN_KEYS to grant access");
  };

  const log = options.logger;
  const unexpected = (err: unknown) => (log === undefined ? console.error(err) : log.error({ err }, "unexpected server error"));

  app.onError((err, c) => {
    if (err instanceof DomainError) return c.json({ error: err.name, message: err.message }, statusFor(err));
    unexpected(err);
    return c.json({ error: "InternalError", message: "unexpected server error" }, 500);
  });

  // Method, path, status, time to the response (for a stream, to its first byte), and the caller when auth is on.
  if (log !== undefined) {
    app.use(async (c, next) => {
      if (c.req.path === "/health") return next();
      const startedAt = performance.now();
      await next();
      log.info({ method: c.req.method, path: c.req.path, status: c.res.status, ms: Math.round(performance.now() - startedAt), ...(keys.length > 0 ? { owner: c.get("owner") ?? null } : {}) }, "request");
    });
  }

  // A keyless server is only safe on loopback, so it refuses a request addressed to any other host; that stops a web page from reaching it by rebinding a name it controls to 127.0.0.1.
  if (keys.length === 0) {
    app.use(async (c, next) => {
      if (c.req.path === "/health") return next();
      const authority = c.req.header("host") ?? new URL(c.req.url).host;
      if (!LOOPBACK_HOSTS.has(hostnameOf(authority))) throw new ForbiddenError("this server answers only on localhost; set AGENTBOX_API_KEY to reach it from another host");
      return next();
    });
  }

  // A POST is the one state-changing method a browser sends cross-origin without a CORS preflight, so requiring a JSON content type keeps a web page from forging one.
  app.use(async (c, next) => {
    if (c.req.method === "POST") {
      const type = (c.req.header("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
      if (type !== "application/json") throw new UnsupportedMediaTypeError("POST requests must use Content-Type: application/json");
    }
    return next();
  });

  // Open so load balancers and uptime checks can probe without the key.
  app.get("/health", (c) => c.json({ ok: true }));

  if (keys.length > 0) {
    const auth = bearerAuth(keys);
    app.use("/sandboxes/*", auth);
    app.use("/stats", auth);
    app.use("/usage", auth);
    app.use("/metrics", auth);
    app.use("/templates", auth);
  }

  // The page itself is open; the numbers it asks for are behind the key.
  app.get("/", (c) => c.html(STATUS_PAGE));

  app.get("/stats", (c) => {
    requireAdmin(c);
    return c.json(service.stats());
  });

  app.get("/usage", async (c) => c.json(await service.usage(ownerOf(c), isAdmin(c))));

  app.get("/metrics", (c) => {
    requireAdmin(c);
    return c.text(service.metricsText(), 200, { "content-type": "text/plain; version=0.0.4" });
  });

  app.get("/templates", async (c) => c.json(await service.listTemplates()));

  app.post("/sandboxes", async (c) => {
    const sandbox = await service.create(parseCreateRequest(await jsonBody(c)), ownerOf(c));
    return c.json(view(sandbox, service.maxLifetimeSeconds), 201);
  });

  app.get("/sandboxes", (c) => c.json(service.list(c.req.query("all") === "true", ownerOf(c)).map((s) => view(s, service.maxLifetimeSeconds))));

  app.get("/sandboxes/:id", (c) => c.json(view(service.get(own(c)), service.maxLifetimeSeconds)));

  // A client that goes away takes its command with it.
  app.post("/sandboxes/:id/exec", async (c) => {
    const result = await service.exec(own(c), parseExecRequest(await jsonBody(c)), undefined, c.req.raw.signal);
    return c.json(result);
  });

  /**
   * Same body as exec; the response is a Server-Sent Events stream.
   *   event: stdout | stderr   data: JSON string with the chunk
   *   event: exit              data: { exitCode, durationMs, timedOut, truncated, reason? }
   *   event: error             data: { error, message }, only when exec fails after the stream began
   * Each chunk is a JSON string so embedded newlines survive the SSE framing.
   */
  app.post("/sandboxes/:id/exec/stream", async (c) => {
    const id = own(c); // an unknown or foreign id is a plain 404 before any stream starts
    const request = parseExecRequest(await jsonBody(c));
    return streamSSE(c, async (stream) => {
      // One decoder per stream so a multibyte character split across chunks is not garbled.
      const decoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
      const send = (event: string, data: unknown) => stream.writeSSE({ event, data: JSON.stringify(data) }).catch(() => {});
      const gone = new AbortController();
      stream.onAbort(() => gone.abort());
      try {
        const { exitCode, durationMs, timedOut, truncated, reason } = await service.exec(
          id,
          request,
          (name, chunk) => void send(name, decoders[name].write(chunk)),
          gone.signal,
        );
        await send("exit", { exitCode, durationMs, timedOut, truncated, ...(reason === undefined ? {} : { reason }) });
      } catch (err) {
        const known = err instanceof DomainError;
        if (!known) unexpected(err);
        await send("error", { error: known ? err.name : "InternalError", message: known ? err.message : "unexpected server error" });
      }
    });
  });

  app.post("/sandboxes/:id/extend", async (c) => c.json(view(service.extend(own(c), parseExtendRequest(await jsonBody(c))), service.maxLifetimeSeconds)));

  // Whole trees as tar archives, so a repository goes in or out in one request.
  app.put("/sandboxes/:id/archive", async (c) => {
    const tar = await readLimitedBody(c, service.maxArchiveBytes, "archive");
    const path = await service.putArchive(own(c), c.req.query("path") ?? "/workspace", tar);
    return c.json({ path, bytes: tar.length });
  });

  app.get("/sandboxes/:id/archive", async (c) => {
    const tar = await service.getArchive(own(c), c.req.query("path") ?? "/workspace");
    return c.body(new Uint8Array(tar), 200, { "content-type": "application/x-tar" });
  });

  app.get("/sandboxes/:id/egress-log", async (c) => c.json(await service.egressLog(own(c))));

  app.delete("/sandboxes/:id", async (c) => c.json(view(await service.destroy(own(c)), service.maxLifetimeSeconds)));

  // Raw bytes in and out; the path travels in the query string so the body stays unencoded.
  app.put("/sandboxes/:id/files", async (c) => {
    const data = await readLimitedBody(c, service.maxFileBytes, "file");
    const path = await service.writeFile(own(c), c.req.query("path"), data);
    return c.json({ path, bytes: data.length });
  });

  app.get("/sandboxes/:id/files", async (c) => {
    const data = await service.readFile(own(c), c.req.query("path"));
    // Hono wants a plain Uint8Array; a Node Buffer does not satisfy its type.
    return c.body(new Uint8Array(data), 200, { "content-type": "application/octet-stream" });
  });

  return app;
}
