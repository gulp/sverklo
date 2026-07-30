# Native Sverklo owner service

`systemd/sverklo-owner.service` runs one user-owned Sverklo process at:

```text
http://127.0.0.1:8713/mcp
```

The unit executes the built checkout at `/home/gulp/src/sverklo`, sets the
process-wide profile to `nav`, restarts only after failure, and grants write
access only to `/home/gulp/.sverklo`. Its network policy permits loopback
traffic and denies other IP destinations.

## Requirements

- Node and project dependencies resolve through `mise`.
- `/home/gulp/src/sverklo` contains the checkout used by the unit.
- `npm run build` produces `/home/gulp/src/sverklo/dist/bin/sverklo.js`.
- Every served repository has an entry in `~/.sverklo/registry.json`.

If the checkout lives elsewhere, edit `WorkingDirectory`, `ExecStart`, and any
required `ReadWritePaths` in the unit source before installation.

## Build and install

```bash
cd /home/gulp/src/sverklo
npm install
npm run build
install -D -m 0644 systemd/sverklo-owner.service \
  /home/gulp/.config/systemd/user/sverklo-owner.service
systemctl --user daemon-reload
systemctl --user enable --now sverklo-owner.service
```

The service command is:

```text
/usr/bin/mise exec -- node /home/gulp/src/sverklo/dist/bin/sverklo.js serve --transport streamable-http --listen 127.0.0.1:8713
```

`sverklo serve` accepts only the `streamable-http` transport. Its listener
accepts only `127.0.0.1:<port>`. The default endpoint is
`http://127.0.0.1:8713/mcp`.

## Repository registration and client configuration

Register every repository under the stable name used by its clients:

```bash
sverklo register /absolute/path/to/project project
sverklo list
```

Project-scoped JSON clients use:

```json
{
  "mcpServers": {
    "sverklo": {
      "type": "http",
      "url": "http://127.0.0.1:8713/mcp?repo=project"
    }
  }
}
```

Codex uses:

```toml
[mcp_servers.sverklo]
url = "http://127.0.0.1:8713/mcp?repo=project"
```

Percent-encode registry names in URLs. The owner validates the selector during
initialization. Duplicate, empty, and unknown selectors receive HTTP 400. The
selector supplies the session default; an explicit tool or prompt `repo`
overrides it. `list_repos` remains global.

The profile belongs to the shared process. Every client connected to this unit
uses `nav`; client configuration does not set a separate profile.

## Operate and inspect

```bash
systemctl --user is-enabled sverklo-owner.service
systemctl --user is-active sverklo-owner.service
systemctl --user status sverklo-owner.service --no-pager -l
systemctl --user cat sverklo-owner.service
systemctl --user restart sverklo-owner.service
journalctl --user -u sverklo-owner.service -n 200 --no-pager
ss -ltnp
```

The socket appears as `127.0.0.1:8713`, never `0.0.0.0:8713` or
`[::]:8713`.

Systemd may report `active` before Node binds the socket. Gate dependent clients
on bounded HTTP readiness:

```bash
curl --retry 20 --retry-connrefused --retry-delay 1 \
  -sS -m 3 -i http://127.0.0.1:8713/mcp
```

Readiness returns the MCP JSON error for a missing `Mcp-Session-Id` with HTTP
400. Connection refusal means the listener is not ready.

## Real SDK verification

The probe uses two MCP SDK clients. It verifies repository listing, session
affinity, `status`, `lookup`, session DELETE, stale-session HTTP 404, peer
session survival, and an optional explicit cross-repository override.

```bash
SVERKLO_PROBE_REPO=sverklo \
SVERKLO_PROBE_SYMBOL=startGlobalHttpOwner \
SVERKLO_PROBE_SECOND_REPO=everything-tooling \
SVERKLO_PROBE_SECOND_SYMBOL=RenderProtectCanonical \
node scripts/probe-global-http.mjs
```

Inputs:

- `SVERKLO_HTTP_URL` selects the owner endpoint and defaults to
  `http://127.0.0.1:8713/mcp`.
- `SVERKLO_PROBE_REPO` selects the primary repository. It is optional only when
  the registry contains exactly one repository.
- `SVERKLO_PROBE_SYMBOL` is required.
- `SVERKLO_PROBE_SECOND_REPO` and `SVERKLO_PROBE_SECOND_SYMBOL` are optional as
  a pair.

The probe prints one `ok` line per phase and exits non-zero with the failed
phase and original cause when an assertion fails.

Run the readiness check and probe after each service restart:

```bash
systemctl --user restart sverklo-owner.service
curl --retry 20 --retry-connrefused --retry-delay 1 \
  -sS -m 3 -i http://127.0.0.1:8713/mcp
SVERKLO_PROBE_REPO=sverklo \
SVERKLO_PROBE_SYMBOL=startGlobalHttpOwner \
node scripts/probe-global-http.mjs
```

## Shutdown behavior

The owner stops listener admission, closes every starting and active MCP
session, waits for listener quiescence, drains active tool operations, and
closes the shared repository pool. Session cleanup is idempotent across DELETE,
transport close, initialization failure, and service shutdown.

Repository shutdown closes watchers, waits for serialized mutation queues, and
closes indexers. A tool handler that never settles keeps shutdown open. The unit
uses `TimeoutStopSec=30` and `KillMode=mixed`, so systemd enforces the host
boundary after the application drain.

## Troubleshooting

### The unit is active but clients cannot connect

Run the readiness curl and inspect the journal. An HTTP 400 proves the MCP
listener is reachable. Connection refusal means Node has not bound the socket.

### The service exits during startup

Run:

```bash
npm run build
systemctl --user status sverklo-owner.service --no-pager -l
journalctl --user -u sverklo-owner.service -n 200 --no-pager
```

Confirm that the paths in the installed unit exist and that
`/home/gulp/.sverklo/registry.json` parses as JSON.

### Initialization returns HTTP 400

Confirm that the URL contains at most one non-empty `repo` selector and that
`sverklo list` contains the exact decoded name. Use the bare `/mcp` endpoint
only for clients that supply `repo` on repository-bound calls.

### Initialization returns HTTP 403

Remove a browser-style `Origin` header from a non-browser client, or use a
canonical HTTP/HTTPS origin whose hostname is `localhost`, `127.0.0.1`, or
`[::1]`. Origins containing a path and non-loopback origins are rejected.

### A repository call reports an indexing or watcher failure

Inspect the service journal for the retained original cause. Initial indexing,
watcher readiness, and the first watcher runtime failure remain sticky for
repository-bound operations instead of falling back to an empty or stale index
without an error.

### Stop or remove the service

```bash
systemctl --user disable --now sverklo-owner.service
```

To remove the installed unit, delete
`/home/gulp/.config/systemd/user/sverklo-owner.service` and run:

```bash
systemctl --user daemon-reload
systemctl --user reset-failed sverklo-owner.service
```
