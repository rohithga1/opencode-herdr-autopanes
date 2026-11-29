# v0.2.2 — Discover the running OpenCode version

**Experimental GitHub prerelease; not published to npm.**

## Fix

Server discovery now uses the connected server's reported version instead of
requiring OpenCode 2.3.2. Starting OpenCode normally inside Herdr no longer fails
with “Cannot reproduce this TUI's server/authentication context” solely because
OpenCode was upgraded.

The plugin still checks server PID, hostname and version before opening a
viewer. Authentication handling, URL validation and redirect protection are
unchanged. This avoids a hardcoded version restriction, not future API
compatibility requirements.

## Verification and compatibility

- 29 TypeScript tests and typecheck pass.
- 4 unified setup tests pass.
- Regression coverage checks discovery with OpenCode 2.4.3 and rejection of a
  different server identity.
- Live connection verification passed against the local OpenCode 2.4.3 service.
- SDK dependencies remain pinned at 2.3.2; no dependency upgrades are included.
- Existing viewer, sidebar and cleanup behavior is unchanged. Full Herdr UI
  acceptance was not repeated for this patch.

Use the README's versioned install/upgrade steps. For a local checkout already
registered with OpenCode, run `/reload`, then `/herdr-autopanes-retry`.

See the [release receipt](https://github.com/rohithga1/opencode-herdr-autopanes/blob/v0.2.2/release-checks/0.2.2.md) for verification scope.
Previous releases and assets are preserved.
