# Changelog

## 0.4.0

- BREAKING: every POST now requires `Content-Type: application/json`; a POST with any other content type, or none, is refused with 415. A POST is the one state-changing request a browser sends to another origin without a CORS preflight, so requiring a content type it cannot forge stops a web page the user is visiting from driving a server on their machine. The TypeScript and Python clients and the MCP server already send this header; only a raw HTTP or `curl` caller is affected.

  Migration: add the header to raw POSTs.

  ```
  # before
  curl -X POST localhost:7788/sandboxes -d '{}'
  # after
  curl -X POST localhost:7788/sandboxes -H 'Content-Type: application/json' -d '{}'
  ```

- BREAKING: a server with no API key now refuses any create that asks for a secret, with 403, and does not re-arm a secret sandbox after a restart. On loopback with no key, anything that can reach the port could otherwise mint a sandbox and read a secret out of it. This reverses 0.3.0's "when the server runs with no API keys, every secret is available"; secrets now always need `AGENTBOX_API_KEY` and the key named in each secret's `keys` list. The server logs a startup warning when `AGENTBOX_SECRETS` is set but no key is.

  Migration: set an API key and bind each secret to it.

  ```
  AGENTBOX_API_KEY=<key> AGENTBOX_SECRETS='{"api.openai.com":{"env":"OPENAI_API_KEY","keys":["default"]}}'
  ```

- A keyless server now answers only requests whose Host is a loopback name (`localhost`, `127.0.0.1`, `[::1]`, with or without a port) and refuses any other with 403, so a name an attacker rebinds to 127.0.0.1 cannot drive it. If you reached a keyless server through a custom hostname, use a loopback name or set `AGENTBOX_API_KEY`.

## 0.3.1

- The network allowlist and secrets work again on Docker 28. 0.3.0 pinned the proxy's address on a sandbox network whose subnet Docker had chosen, which Docker 29 allows but Docker 28 rejects, so every allowlisted or secret sandbox failed on Docker 28; each sandbox network is now created with its own /24 subnet from a pool (10.201.0.0/16 by default; set `AGENTBOX_NETWORK_POOL` to change it), so the pinned address is legal on Docker 28 and 29.
- A sandbox killed past its memory cap is detected reliably on slower runtimes. 0.3.0 decided from a single container inspect, which on the systrap platform could still show the container running a moment after the kill and leave the record `ready`; the check now watches the container briefly until it stops or is OOM-killed. A command that exits 137 or 128 without a timeout now waits out that short watch before the sandbox is confirmed alive.

## 0.3.0

- BREAKING: a secret in `AGENTBOX_SECRETS` is now available to an API key only when that key's name is in the secret's `keys` list. When the server runs with API keys, a secret with no `keys` list is usable by no key (and the server logs a startup warning); a create request for a secret the key is not allowed returns 403. When the server runs with no API keys, every secret is available as before.

  Migration: add the allowed key names to each secret.

  ```
  # before
  AGENTBOX_SECRETS='{"api.openai.com":"OPENAI_API_KEY"}'
  # after
  AGENTBOX_SECRETS='{"api.openai.com":{"env":"OPENAI_API_KEY","keys":["alice"]}}'
  ```

- BREAKING: the server-global views `GET /stats` and `GET /metrics`, and the host block of `GET /usage` (CPU count, load, memory), are now admin-only, so one tenant key cannot read the server's totals or the host's load. Admin keys are named in `AGENTBOX_ADMIN_KEYS` (comma-separated key names); when it is unset the key named `default` is the admin, so a single-key install is unchanged. A non-admin key gets 403 from `/stats` and `/metrics` and a `/usage` without the host block, but still sees its own sandboxes. With no API keys set, every route stays open. A name in `AGENTBOX_ADMIN_KEYS` that matches no configured key stops the server at startup.

  Migration: an operator that scrapes `/stats` or `/metrics` with a tenant key must use an admin key, or add that key's name to `AGENTBOX_ADMIN_KEYS`.

  ```
  AGENTBOX_API_KEYS="ops:<key>,bot:<key>"
  AGENTBOX_ADMIN_KEYS="ops"
  ```

- BREAKING: a sandbox now has a maximum lifetime from creation, `MAX_LIFETIME_SECONDS` (default 86400, one day; 0 disables), so a sandbox can no longer be kept alive indefinitely. `extend` cannot push a sandbox past it. The sandbox info includes `maxExpiresAt` (createdAt plus the cap), absent when the cap is 0.
- BREAKING: an exec whose `timeoutMs` is longer than the sandbox's remaining TTL is refused with 409 instead of being allowed to run; the default timeout is clamped to the remaining TTL, and a command stopped that way reports `timedOut` with `reason: "ttl"` so it is not mistaken for an ordinary timeout. The Python client's `ExecResult` gains an optional `reason` field carrying this.
- BREAKING: a file or archive upload larger than the limit now returns 413 (Payload Too Large) instead of 400.
- The egress proxy no longer breaks on bad requests or expired certificates: a malformed control-API body is answered with 400 instead of crashing the proxy (which would cut egress for every sandbox), an unexpected error makes the proxy process exit rather than run in an undefined state, a failed certificate issue is no longer cached, and leaf certificates are renewed before their 30-day expiry.
- The server now owns the egress proxy's certificate authority:
  - It is generated once with openssl, stored with a private key readable only by the server (0600) under the data directory, and handed to the proxy over the control API instead of an environment variable, so the key never sits in the proxy's environment. The proxy refuses to intercept a secret host until it has a CA, and the CA survives a restart.
  - A plain server restart reuses the running proxy, so networked sandboxes keep egress without interruption.
  - A networked create made while egress is unavailable (the proxy has not started, or it crashed) is now refused with 503, where egress-off-at-startup previously answered 400.
  - If the proxy crashes while the server runs, egress is marked unavailable and existing networked sandboxes keep running without egress; restarting the server re-registers them, and their egress comes back within about 40 seconds, once each sandbox's network stack drops the replaced proxy's old MAC.
- BREAKING for source installs: running the server from a clone now needs openssl on the host (the Docker image already installs it).
- A sandbox killed by its memory limit is marked destroyed when the exec that killed it returns, rather than staying `ready` until a reaper pass; a healthy sandbox whose command merely exits 137 or 128 on its own is left running and no longer waits on a death check.
- The MCP server keeps one sandbox per session and shares a single create across parallel tool calls, so a burst of tools does not leave extra sandboxes running.
- `agentbox stop` (and `npm stop`) stops the running server, found from the pid file next to `AGENTBOX_DB`.
- The npm package ships only the listed documentation files.
- Two servers can share a Docker host: each labels its containers, networks and proxy with its own id and only reaps its own.
- On the first start after an upgrade from a version before per-server labels (a database that predates this version, whatever its path, including the Docker image's `AGENTBOX_DB`), the server removes the sandbox containers, networks and egress proxy that version left behind, which the new per-server label filters would otherwise never reap: sandboxes still running from 0.2.x are destroyed on that first 0.3.0 start, not adopted. A fresh install removes nothing, and another server's containers are left untouched.
- The default database path moved to `~/.local/share/agentbox/agentbox.db` (under `XDG_DATA_HOME` when set). A server that already has `./data/agentbox.db` keeps using it and logs a notice, so upgrades do not lose data. Set `AGENTBOX_DB` to choose the path.
