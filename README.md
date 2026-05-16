# mcp-bin

Run a prebuilt **MCP server binary** straight from its GitHub releases — no global install, no build step, no config.

```
npx mcp-bin <github release url | owner/repo[@tag]>
```

`npx` fetches this tiny launcher; the launcher downloads the release asset matching the host **OS/arch**, caches it under `~/.mcp-bin`, and `exec`s it with stdio inherited so it speaks MCP directly to the client.

**Once cached, a server is reused forever — no update checks, no network.** This is deliberate: an MCP server must start instantly and deterministically. Moving to a newer release is an explicit action (`--ttl` or `mcp-bin expire`), never a surprise.

### Single process

The launcher does **not** stay resident wrapping the server. It uses `process.execve` (Node ≥ 22, POSIX) to **replace its own image** with the server binary — same PID, no idle Node parent, zero added processes. There is **no spawn fallback**: the single-process guarantee always holds, or the launcher exits with a clear error (Node < 22 / Windows are unsupported). With the `npx` form the only non-server process is npm's own `npx` supervisor, which is inherent to *any* `npx`-launched MCP; to drop that too, install the launcher (`npm i -g mcp-bin`) and use `"command": "mcp-bin"` instead of `npx`.

## Use in an MCP client

Instead of telling every user to install a binary and put it on `PATH`, point the MCP `command` at `mcp-bin` and pass the server's GitHub release as the first arg. The server is resolved & cached on first launch; `env` is passed through to it unchanged.

**Claude Code** — `~/.claude.json` (global) or project `.mcp.json`. **Cursor** — `~/.cursor/mcp.json` (global) or project `.cursor/mcp.json`. Same shape for both:

```json
{
  "mcpServers": {
    "youtrack": {
      "command": "npx",
      "args": ["-y", "mcp-bin", "https://github.com/sensiarion/youtrack-mcp/releases/latest"],
      "env": {
        "YOUTRACK_URL": "https://youtrack.example.com",
        "YOUTRACK_TOKEN": "perm-xxxx"
      }
    }
  }
}
```

Pin a known-good version (recommended for teams — reproducible, still zero-maintenance):

```json
{
  "mcpServers": {
    "youtrack": {
      "command": "npx",
      "args": ["-y", "mcp-bin", "sensiarion/youtrack-mcp@v0.1.2"],
      "env": { "YOUTRACK_URL": "https://youtrack.example.com", "YOUTRACK_TOKEN": "perm-xxxx" }
    }
  }
}
```

The cached binary lands at `~/.mcp-bin/<owner>-<repo>/<tag>/<binary>` (override the root with `MCP_BIN_DIR` in `env`). No global install, nothing on `PATH`.

## Source argument

Accepted forms (owner/repo and optional pinned tag are extracted from any of these):

- `https://github.com/OWNER/REPO/releases/latest` — newest release
- `https://github.com/OWNER/REPO/releases/tag/v1.2.3` — pinned
- `https://github.com/OWNER/REPO` — newest release
- `OWNER/REPO` — newest release
- `OWNER/REPO@v1.2.3` — pinned

Anything after the source is forwarded to the binary as arguments (a leading `--` is stripped):

```
npx mcp-bin OWNER/REPO -- --flag value
```

Full CLI:

```
mcp-bin [--ttl <dur>] <source> [-- server-args...]
mcp-bin expire <source> [--all]
```

## Updating

The default is a **no-update policy**: a cached server is reused forever. Move forward explicitly, two ways:

- **`mcp-bin expire <source>`** — clears the cached *latest* pointer so the next launch re-resolves and downloads the current newest release. Add **`--all`** to also delete every cached binary version for that repo.
  ```
  npx mcp-bin expire sensiarion/youtrack-mcp        # next 'latest' launch re-resolves
  npx mcp-bin expire sensiarion/youtrack-mcp --all  # purge all cached versions
  ```
- **`--ttl <dur>`** (or `MCP_BIN_TTL`) — opt into time-based refresh of `latest`: re-check only when the recorded resolution is older than the duration. Format: `30s`, `10m`, `6h`, `1d`, bare seconds; `0` = check every launch; unset = never (default). Pinned `@tag` is immutable and ignores ttl.
  ```json
  "args": ["-y", "mcp-bin", "--ttl", "7d", "sensiarion/youtrack-mcp"]
  ```

## Asset selection

The launcher picks the release asset whose name contains both an arch token and an OS token for the host:

| Host | Arch tokens | OS tokens |
|---|---|---|
| macOS | `aarch64`/`arm64`, `x86_64`/`amd64` | `apple-darwin`, `darwin`, `macos` |
| Linux | `x86_64`/`amd64`, `aarch64`/`arm64` | `unknown-linux`, `linux` |
| Windows | `x86_64`/`amd64`, `aarch64` | `pc-windows`, `windows`, `win` |

Archives (`.tar.xz`, `.tar.gz`, `.tgz`, `.tar.bz2`, `.zip`) and raw binary assets are supported. Checksums, signatures, installers and `source.*` are ignored. This is the standard [cargo-dist](https://opensource.axo.dev/cargo-dist/) layout, so any cargo-dist-released MCP works out of the box; other release layouts work as long as asset names carry the arch/OS tokens.

Extraction uses the system `tar` (bsdtar on macOS/Windows reads `.zip` and `.tar.*`; GNU tar reads `.tar.*`), falling back to `unzip` for `.zip` on GNU tar.

## Caching

```
~/.mcp-bin/<owner>-<repo>/<tag>/<binary>
~/.mcp-bin/<owner>-<repo>/latest.json   # last resolved "latest" tag + timestamp
```

- **Pinned `@tag`**: immutable — once cached, runs with **zero network calls**, ever.
- **`latest` (default)**: if *any* version is cached, the newest cached one runs with **zero network calls** (no-update policy). The GitHub API is contacted only when nothing is cached yet, when `--ttl` says the record is stale, or after `mcp-bin expire`.
- If the GitHub API is unreachable or rate-limited, the newest already-cached version is used (graceful offline fallback).

Override the cache root with `MCP_BIN_DIR`.

## Environment

| Var | Purpose |
|---|---|
| `MCP_BIN_DIR` | Cache directory (default `~/.mcp-bin`) |
| `MCP_BIN_TTL` | Default `--ttl` for `latest` refresh (e.g. `7d`); unset = never re-check |
| `GITHUB_TOKEN` / `GH_TOKEN` | Sent as Bearer to the GitHub API to raise the unauthenticated 60 req/h limit (rarely needed — the no-update default means the API is hit ~once per repo) |

All other env vars are passed through to the launched binary untouched.

## Requirements

- **Node.js ≥ 22 on a POSIX OS (macOS/Linux)** — hard requirement. The single-process design relies on `process.execve`; there is no fallback, so Node < 22 or Windows exits with a clear error instead of silently degrading. Only Node built-ins are used; zero dependencies.
- `tar` (and/or `unzip`) on `PATH` for archive assets

## Development

Single file, no deps, no build. Run it straight from source:

```sh
node bin/mcp-bin.js sensiarion/youtrack-mcp
node -c bin/mcp-bin.js          # syntax check
node --test                     # test suite (Node built-in runner, no deps)
MCP_BIN_DIR=$(mktemp -d) node bin/mcp-bin.js OWNER/REPO   # isolated cache for testing
```

Tests (`test/*.test.js`) are unit (pure helpers) + offline CLI integration — no network. CI (`.github/workflows/ci.yml`) runs them on Node 18/20/22 × Linux/macOS for every push & PR; the publish workflow re-runs them before `npm publish`.

### Release (publish to npm)

`.github/workflows/publish.yml` publishes to npm on every `v*` tag (with provenance). One-time: add an `NPM_TOKEN` repo secret (npm automation token, publish scope).

To cut a release:

```sh
# 1. bump version in package.json (must equal the tag, sans leading v)
npm version patch        # or: minor / major  — creates the commit + vX.Y.Z tag
git push origin main --follow-tags
```

The workflow verifies `package.json` version == tag, runs a CLI sanity check, then `npm publish --provenance --access public`. (`npm version` already created the tag; just push it. To tag manually instead: `git tag vX.Y.Z && git push origin vX.Y.Z`.)

## License

MIT
