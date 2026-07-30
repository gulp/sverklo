# Native Sverklo owner unit

This directory contains the reviewable source for the user unit installed at:

```text
/home/gulp/.config/systemd/user/sverklo-owner.service
```

The unit runs one loopback-only owner at `http://127.0.0.1:8713/mcp` with the
process-wide `nav` profile. A bare endpoint creates a session without a default
repository; calls must supply `repo`, and `list_repos` remains global. A
project-scoped client should use:

```text
http://127.0.0.1:8713/mcp?repo=<URL-encoded-registry-name>
```

That selector becomes the session default. An explicit tool or prompt `repo`
still overrides it. Affinity is session-local; it does not create another owner
or indexer.

Before installing it, capture the current unit and make a recoverable backup:

```bash
systemctl --user cat sverklo-owner.service
cp --no-clobber --preserve=all \
  /home/gulp/.config/systemd/user/sverklo-owner.service \
  /home/gulp/.config/systemd/user/sverklo-owner.service.pre-native
```

Install only after the source, build, unit, and foreground-owner preflight
passes:

```bash
install -D -m 0644 systemd/sverklo-owner.service \
  /home/gulp/.config/systemd/user/sverklo-owner.service
systemctl --user daemon-reload
systemctl --user enable --now sverklo-owner.service
```

Operate and inspect it with:

```bash
systemctl --user status sverklo-owner.service --no-pager -l
systemctl --user restart sverklo-owner.service
journalctl --user -u sverklo-owner.service -n 200 --no-pager
```

Before project migration, run the real SDK probe against known symbols:

```bash
SVERKLO_PROBE_REPO=sverklo \
SVERKLO_PROBE_SYMBOL=startGlobalHttpOwner \
SVERKLO_PROBE_SECOND_REPO=everything-tooling \
SVERKLO_PROBE_SECOND_SYMBOL=main \
node scripts/probe-global-http.mjs
```

The probe connects two clients, checks repository listing and affinity, calls
`status` and `lookup`, terminates one session, verifies its old ID returns 404,
and proves the other session survives. Run it once before and once after
`systemctl --user restart`. Systemd can report the process active before Node
binds the socket, so gate the post-restart probe on bounded HTTP readiness:

```bash
systemctl --user restart sverklo-owner.service
curl --retry 20 --retry-connrefused --retry-delay 1 \
  -sS -m 3 -i http://127.0.0.1:8713/mcp
node scripts/probe-global-http.mjs
```

The readiness request is successful when it reaches MCP and returns the
expected HTTP 400 missing-session response; connection refusal is not ready.

## Project configuration migration

The private manifest is the allowlist. Review every row and dry-run excerpt
before apply:

```bash
node /home/gulp/src/sverklo-workspace/scripts/migrate-sverklo-http-configs.mjs --audit
node /home/gulp/src/sverklo-workspace/scripts/migrate-sverklo-http-configs.mjs --dry-run
node /home/gulp/src/sverklo-workspace/scripts/migrate-sverklo-http-configs.mjs --apply
node /home/gulp/src/sverklo-workspace/scripts/migrate-sverklo-http-configs.mjs --check
```

Do not apply if audit reports an unmanifested entry, a registry mapping is
wrong, the service/probe is not green, or the dry-run changes anything outside
the Sverklo entry. The vault’s Codex configuration intentionally uses
`?repo=everything-tooling`; never retarget it to the vault. All former
per-client profiles converge on the owner’s `nav` profile.

After apply, parse each changed JSON/TOML file with its owning client, restart
representative Claude/Codex/Cursor clients, and call repository-local `status`
and `lookup` without an explicit `repo`. Commit each config only in its owning
repository—never as one cross-repository commit.

## Rollback

To restore the prior unit:

```bash
systemctl --user disable --now sverklo-owner.service
install -m 0644 \
  /home/gulp/.config/systemd/user/sverklo-owner.service.pre-native \
  /home/gulp/.config/systemd/user/sverklo-owner.service
systemctl --user daemon-reload
```

Do not claim the prior wrapper as a working owner if it still targets the
known-not-ready implementation. Restore project stdio entries only from the
reviewed migration manifest if configuration migration had already begun.
Restart affected clients and rerun their local status/lookup checks after either
service or config rollback.
