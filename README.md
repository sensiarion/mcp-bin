# mcp-bin

Run a prebuilt **MCP server binary** straight from its GitHub releases — no global install, no build step, no config.

```
npx mcp-bin <github release url | owner/repo[@tag]>
```

`npx` fetches this tiny launcher; the launcher downloads the release asset matching the host **OS/arch**, caches it under `~/.mcp-bin`, and `exec`s it with stdio inherited so it speaks MCP directly to the client. Subsequent runs reuse the cache (no network).

### Single process

The launcher does **not** stay resident wrapping the server. On POSIX it uses `process.execve` (Node ≥ 22) to **replace its own image** with the server binary — same PID, no idle Node parent, zero added processes. (Windows / Node < 22 fall back to a thin spawn+forward.) With the `npx` form the only non-server process is npm's own `npx` supervisor, which is inherent to *any* `npx`-launched MCP; to drop that too, install the launcher (`npm i -g mcp-bin`) and use `"command": "mcp-bin"` instead of `npx`.

## Use in an MCP client

Instead of telling every user to install a binary and put it on `PATH`, point the MCP config at `mcp-bin`:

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

That is the entire setup. The server binary is resolved and cached on first launch; `env` is passed through unchanged.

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
~/.mcp-bin/<owner>-<repo>/latest.json   # resolved "latest" tag, 6h TTL
```

- Pinned tag: if the binary is already cached, it runs with **zero network calls**.
- `latest`: the resolved tag is cached for 6h, so most launches skip the GitHub API too.
- If the GitHub API is unreachable or rate-limited, the newest already-cached version is used (graceful offline fallback).

Override the cache root with `MCP_BIN_DIR`.

## Environment

| Var | Purpose |
|---|---|
| `MCP_BIN_DIR` | Cache directory (default `~/.mcp-bin`) |
| `GITHUB_TOKEN` / `GH_TOKEN` | Sent as Bearer to the GitHub API to raise the unauthenticated 60 req/h limit (rarely needed thanks to the TTL + cache) |

All other env vars are passed through to the launched binary untouched.

## Requirements

- Node.js ≥ 18 (only Node built-ins are used — zero dependencies)
- `tar` (and/or `unzip`) on `PATH` for archive assets

## License

MIT
