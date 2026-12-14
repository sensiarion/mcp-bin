"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const mb = require("../bin/mcp-bin.js");
const CLI = path.join(__dirname, "..", "bin", "mcp-bin.js");

function runCli(args, opts = {}) {
  return spawnSync(process.execPath, [...(opts.nodeArgs || []), CLI, ...args], {
    encoding: "utf8",
    input: opts.input || "",
    env: { ...process.env, ...(opts.env || {}) },
    timeout: 15000,
  });
}

// Cross-platform fake server binary in `tagDir`, plus the .bin.json that
// binPathForTag reads. POSIX: a chmod+x /bin/sh script; Windows: a .cmd shim.
// opts.line → echo a static line to stderr; opts.saw → echo "SAW=<$envVar>".
function writeFakeBin(tagDir, baseName, opts) {
  fs.mkdirSync(tagDir, { recursive: true });
  const isWin = process.platform === "win32";
  const binName = isWin ? `${baseName}.cmd` : baseName;
  let body;
  if (isWin) {
    const stmt = opts.saw
      ? `>&2 echo SAW=%${opts.saw}%`
      : `>&2 echo ${opts.line}`;
    body = `@echo off\r\n${stmt}\r\n`;
  } else {
    const stmt = opts.saw
      ? `printf 'SAW=%s\\n' "$${opts.saw}" >&2`
      : `echo "${opts.line}" >&2`;
    body = `#!/bin/sh\n${stmt}\n`;
  }
  const binFile = path.join(tagDir, binName);
  fs.writeFileSync(binFile, body);
  if (!isWin) fs.chmodSync(binFile, 0o755);
  fs.writeFileSync(
    path.join(tagDir, ".bin.json"),
    JSON.stringify({ bin: binName, asset: binName })
  );
}

// ---------- unit: parseDuration ----------

test("parseDuration: empty/never → null (no-update)", () => {
  assert.equal(mb.parseDuration(null), null);
  assert.equal(mb.parseDuration(""), null);
  assert.equal(mb.parseDuration(undefined), null);
  assert.equal(mb.parseDuration("never"), null);
  assert.equal(mb.parseDuration("off"), null);
});

test("parseDuration: 0/always → 0 (check every launch)", () => {
  assert.equal(mb.parseDuration("0"), 0);
  assert.equal(mb.parseDuration("always"), 0);
});

test("parseDuration: units", () => {
  assert.equal(mb.parseDuration("500ms"), 500);
  assert.equal(mb.parseDuration("90"), 90_000); // bare = seconds
  assert.equal(mb.parseDuration("30s"), 30_000);
  assert.equal(mb.parseDuration("10m"), 600_000);
  assert.equal(mb.parseDuration("6h"), 21_600_000);
  assert.equal(mb.parseDuration("2d"), 172_800_000);
  assert.equal(mb.parseDuration("1.5h"), 5_400_000);
  assert.equal(mb.parseDuration(" 24H "), 86_400_000);
});

// ---------- unit: detectProvider ----------

test("detectProvider: github.com → github", () => {
  assert.equal(mb.detectProvider("github.com"), "github");
  assert.equal(mb.detectProvider("GITHUB.COM"), "github");
});

test("detectProvider: anything else → gitlab", () => {
  assert.equal(mb.detectProvider("gitlab.com"), "gitlab");
  assert.equal(mb.detectProvider("gitlab.example.com"), "gitlab");
  assert.equal(mb.detectProvider("gitlab.uriit.ru"), "gitlab");
  assert.equal(mb.detectProvider("code.example.org"), "gitlab");
});

// ---------- unit: parseSource ----------

test("parseSource: shorthand owner/repo[@tag] → github", () => {
  assert.deepEqual(mb.parseSource("sensiarion/youtrack-mcp"), {
    owner: "sensiarion",
    repo: "youtrack-mcp",
    tag: null,
    host: "github.com",
    provider: "github",
  });
  assert.deepEqual(mb.parseSource("sensiarion/youtrack-mcp@v0.1.2"), {
    owner: "sensiarion",
    repo: "youtrack-mcp",
    tag: "v0.1.2",
    host: "github.com",
    provider: "github",
  });
});

test("parseSource: github url forms", () => {
  assert.deepEqual(mb.parseSource("https://github.com/o/r/releases/latest"), {
    owner: "o", repo: "r", tag: null, host: "github.com", provider: "github",
  });
  assert.deepEqual(mb.parseSource("https://github.com/o/r/releases/tag/v1.2.3"), {
    owner: "o", repo: "r", tag: "v1.2.3", host: "github.com", provider: "github",
  });
  assert.deepEqual(
    mb.parseSource("https://github.com/o/r/releases/download/v9/r-x86_64-unknown-linux-gnu.tar.xz"),
    { owner: "o", repo: "r", tag: "v9", host: "github.com", provider: "github" }
  );
  assert.deepEqual(mb.parseSource("https://github.com/o/r.git"), {
    owner: "o", repo: "r", tag: null, host: "github.com", provider: "github",
  });
  // /releases/latest must NOT be read as a pinned tag
  assert.equal(mb.parseSource("https://github.com/o/r/releases/latest").tag, null);
});

test("parseSource: gitlab https url forms", () => {
  assert.deepEqual(mb.parseSource("https://gitlab.com/myorg/mytool/releases/latest"), {
    owner: "myorg", repo: "mytool", tag: null, host: "gitlab.com", provider: "gitlab",
  });
  assert.deepEqual(
    mb.parseSource("https://gitlab.com/myorg/mytool/-/releases/v2.0.0"),
    { owner: "myorg", repo: "mytool", tag: "v2.0.0", host: "gitlab.com", provider: "gitlab" }
  );
  assert.deepEqual(
    mb.parseSource("https://gitlab.example.com/org/tool/-/releases/v1.0.0"),
    { owner: "org", repo: "tool", tag: "v1.0.0", host: "gitlab.example.com", provider: "gitlab" }
  );
  // self-hosted, latest (no tag)
  assert.deepEqual(
    mb.parseSource("https://gitlab.uriit.ru/org/tool/releases/latest"),
    { owner: "org", repo: "tool", tag: null, host: "gitlab.uriit.ru", provider: "gitlab" }
  );
});

test("parseSource: SSH git@ urls", () => {
  assert.deepEqual(mb.parseSource("git@github.com:owner/repo.git"), {
    owner: "owner", repo: "repo", tag: null, host: "github.com", provider: "github",
  });
  assert.deepEqual(mb.parseSource("git@github.com:owner/repo.git@v1.2.3"), {
    owner: "owner", repo: "repo", tag: "v1.2.3", host: "github.com", provider: "github",
  });
  assert.deepEqual(mb.parseSource("git@gitlab.example.com:org/tool.git"), {
    owner: "org", repo: "tool", tag: null, host: "gitlab.example.com", provider: "gitlab",
  });
  assert.deepEqual(mb.parseSource("git@gitlab.uriit.ru:org/tool@v0.3.1"), {
    owner: "org", repo: "tool", tag: "v0.3.1", host: "gitlab.uriit.ru", provider: "gitlab",
  });
  // ssh:// scheme
  assert.deepEqual(mb.parseSource("ssh://git@gitlab.com/org/tool.git"), {
    owner: "org", repo: "tool", tag: null, host: "gitlab.com", provider: "gitlab",
  });
});

// ---------- unit: sanitize ----------

test("sanitize: keeps safe chars, replaces the rest", () => {
  assert.equal(mb.sanitize("v1.2.3"), "v1.2.3");
  assert.equal(mb.sanitize("feature/x y"), "feature_x_y");
  assert.equal(mb.sanitize("../etc"), ".._etc");
});

// ---------- unit: platformTokens + pickAsset ----------

test("platformTokens: non-empty arrays for the host", () => {
  const t = mb.platformTokens();
  assert.ok(Array.isArray(t.arch) && t.arch.length > 0);
  assert.ok(Array.isArray(t.os) && t.os.length > 0);
});

test("pickAsset: matches host, skips checksums/installers, prefers shortest", () => {
  const { arch, os: osTok } = mb.platformTokens();
  const hostName = `tool-${arch[0]}-${osTok[0]}.tar.xz`;
  const assets = [
    { name: hostName, browser_download_url: "u1" },
    { name: hostName + ".sha256", browser_download_url: "u2" },
    { name: `tool-${arch[0]}-${osTok[0]}-extra-variant.tar.xz`, browser_download_url: "u3" },
    { name: "tool-installer.sh", browser_download_url: "u4" },
    { name: "source.tar.gz", browser_download_url: "u5" },
  ];
  const picked = mb.pickAsset(assets);
  assert.equal(picked.name, hostName);
});

// A Windows host looks for "win", and "darwin" contains it. Both names below are 34 characters,
// so the shortest-name tie-break cannot separate them either: with the darwin build listed first,
// a Windows user used to be handed a Mach-O binary.
test("pickAsset: 'win' does not match a darwin asset listed ahead of the Windows one", () => {
  const assets = [
    { name: "vcc-mcp-x86_64-apple-darwin.tar.gz", browser_download_url: "u1" },
    { name: "vcc-mcp-x86_64-pc-windows-msvc.zip", browser_download_url: "u2" },
  ];
  const picked = mb.pickAsset(assets, { platform: "win32", arch: "x64" });
  assert.equal(picked.name, "vcc-mcp-x86_64-pc-windows-msvc.zip");
});

// The bare "win" token still has to earn its place: plenty of projects publish win-x64 names.
test("pickAsset: bare 'win' still matches win-x64 names", () => {
  for (const name of ["tool-win-x64.zip", "tool_win_amd64.zip", "win-x64.zip"]) {
    const picked = mb.pickAsset([{ name, browser_download_url: "u" }], {
      platform: "win32",
      arch: "x64",
    });
    assert.equal(picked.name, name);
  }
});

test("pickAsset: a Windows asset is not a darwin match", () => {
  const assets = [
    { name: "vcc-mcp-x86_64-pc-windows-msvc.zip", browser_download_url: "u1" },
    { name: "vcc-mcp-x86_64-apple-darwin.tar.gz", browser_download_url: "u2" },
  ];
  const picked = mb.pickAsset(assets, { platform: "darwin", arch: "x64" });
  assert.equal(picked.name, "vcc-mcp-x86_64-apple-darwin.tar.gz");
});

test("hasOsToken: matches at a name boundary, not inside a word", () => {
  assert.equal(mb.hasOsToken("tool-x86_64-pc-windows-msvc.zip", "win"), true);
  assert.equal(mb.hasOsToken("tool_win_amd64.zip", "win"), true);
  assert.equal(mb.hasOsToken("win-x64.zip", "win"), true);
  assert.equal(mb.hasOsToken("tool-x86_64-apple-darwin.tar.gz", "win"), false);
  assert.equal(mb.hasOsToken("tool-darwin-arm64.tar.gz", "darwin"), true);
  assert.equal(mb.hasOsToken("tool-notmacos.tar.gz", "macos"), false);
});

test("platformTokens: an explicit host overrides the running one", () => {
  const t = mb.platformTokens("win32", "arm64");
  assert.ok(t.os.includes("pc-windows"));
  assert.ok(t.arch.includes("aarch64"));
});

// ---------- unit: pickChecksum ----------

test("pickChecksum: per-asset .sha256 sidecar (cargo-dist default)", () => {
  const assets = [
    { name: "tool-x86_64-linux.tar.xz", browser_download_url: "u1" },
    { name: "tool-x86_64-linux.tar.xz.sha256", browser_download_url: "u2" },
  ];
  const r = mb.pickChecksum(assets, "tool-x86_64-linux.tar.xz");
  assert.equal(r.asset.name, "tool-x86_64-linux.tar.xz.sha256");
  assert.equal(r.algo, "sha256");
});

test("pickChecksum: .sha512 sidecar → sha512 algo", () => {
  const assets = [
    { name: "tool.tar.gz", browser_download_url: "u1" },
    { name: "tool.tar.gz.sha512", browser_download_url: "u2" },
  ];
  const r = mb.pickChecksum(assets, "tool.tar.gz");
  assert.equal(r.algo, "sha512");
});

test("pickChecksum: combined SHA256SUMS / checksums.txt", () => {
  assert.equal(
    mb.pickChecksum(
      [{ name: "t.tar.xz" }, { name: "SHA256SUMS" }],
      "t.tar.xz"
    ).asset.name,
    "SHA256SUMS"
  );
  assert.equal(
    mb.pickChecksum(
      [{ name: "t.tar.xz" }, { name: "checksums.txt" }],
      "t.tar.xz"
    ).algo,
    "sha256"
  );
});

test("pickChecksum: none published → null", () => {
  assert.equal(
    mb.pickChecksum([{ name: "t.tar.xz" }, { name: "t.tar.xz.sig" }], "t.tar.xz"),
    null
  );
});

// ---------- unit: parseDigest ----------

const HEX = "a".repeat(64);
const HEX2 = "b".repeat(64);

test("parseDigest: bare digest (sidecar, no filename column)", () => {
  assert.equal(mb.parseDigest(`${HEX}\n`, "tool.tar.xz"), HEX);
});

test("parseDigest: sha256sum '<hex>  <file>' form", () => {
  assert.equal(mb.parseDigest(`${HEX}  tool.tar.xz\n`, "tool.tar.xz"), HEX);
  // binary-mode marker `*name`
  assert.equal(mb.parseDigest(`${HEX} *tool.tar.xz`, "tool.tar.xz"), HEX);
});

test("parseDigest: combined list picks the matching line", () => {
  const body = `${HEX}  other.tar.xz\n${HEX2}  tool.tar.xz\n`;
  assert.equal(mb.parseDigest(body, "tool.tar.xz"), HEX2);
});

test("parseDigest: digest is returned lowercased", () => {
  assert.equal(
    mb.parseDigest(`${"A".repeat(64)}  tool.tar.xz`, "tool.tar.xz"),
    "a".repeat(64)
  );
});

test("parseDigest: no entry for the asset → null", () => {
  assert.equal(mb.parseDigest(`${HEX}  somethingelse.tar.xz\n`, "tool.tar.xz"), null);
  assert.equal(mb.parseDigest("not a checksum file", "tool.tar.xz"), null);
});

// ---------- unit: parseArgs ----------

test("parseArgs: source only → no-update (ttlMs null)", () => {
  const r = mb.parseArgs(["sensiarion/youtrack-mcp"]);
  assert.equal(r.source, "sensiarion/youtrack-mcp");
  assert.equal(r.ttlMs, null);
  assert.deepEqual(r.forward, []);
});

test("parseArgs: --ttl and --ttl= and passthrough", () => {
  assert.equal(mb.parseArgs(["--ttl", "7d", "o/r"]).ttlMs, 604_800_000);
  assert.equal(mb.parseArgs(["--ttl=6h", "o/r"]).ttlMs, 21_600_000);
  const r = mb.parseArgs(["o/r", "--", "--server-flag", "v"]);
  assert.deepEqual(r.forward, ["--server-flag", "v"]);
});

test("parseArgs: MCP_BIN_TTL env is the default ttl", () => {
  const prev = process.env.MCP_BIN_TTL;
  process.env.MCP_BIN_TTL = "12h";
  try {
    assert.equal(mb.parseArgs(["o/r"]).ttlMs, 43_200_000);
    assert.equal(mb.parseArgs(["--ttl", "1h", "o/r"]).ttlMs, 3_600_000);
  } finally {
    if (prev == null) delete process.env.MCP_BIN_TTL;
    else process.env.MCP_BIN_TTL = prev;
  }
});

// ---------- unit: cacheRootFor ----------

test("cacheRootFor: honors MCP_BIN_DIR", () => {
  const prev = process.env.MCP_BIN_DIR;
  process.env.MCP_BIN_DIR = "/tmp/xcache";
  try {
    assert.equal(
      mb.cacheRootFor("Some/One", "re po"),
      path.join("/tmp/xcache", "Some_One-re_po")
    );
  } finally {
    if (prev == null) delete process.env.MCP_BIN_DIR;
    else process.env.MCP_BIN_DIR = prev;
  }
});

test("cacheRootFor: github.com has no host prefix (backward-compat)", () => {
  const prev = process.env.MCP_BIN_DIR;
  process.env.MCP_BIN_DIR = "/tmp/xcache";
  try {
    const p = mb.cacheRootFor("owner", "repo", "github.com");
    assert.equal(p, path.join("/tmp/xcache", "owner-repo"));
    assert.ok(!p.includes("github"));
  } finally {
    if (prev == null) delete process.env.MCP_BIN_DIR;
    else process.env.MCP_BIN_DIR = prev;
  }
});

test("cacheRootFor: non-github host gets prefix, isolating caches", () => {
  const prev = process.env.MCP_BIN_DIR;
  process.env.MCP_BIN_DIR = "/tmp/xcache";
  try {
    const gl = mb.cacheRootFor("org", "tool", "gitlab.example.com");
    const gh = mb.cacheRootFor("org", "tool", "github.com");
    assert.ok(gl.includes("gitlab.example.com") || gl.includes("gitlab_example_com"));
    assert.notEqual(gl, gh);
  } finally {
    if (prev == null) delete process.env.MCP_BIN_DIR;
    else process.env.MCP_BIN_DIR = prev;
  }
});

// ---------- CLI integration (no network) ----------

test("cli: no args → usage, exit 2", () => {
  const r = runCli([]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /Usage:/);
});

test("cli: --help → exit 0", () => {
  const r = runCli(["--help"]);
  assert.equal(r.status, 0);
});

test("cli: bad duration → exit 2", () => {
  const r = runCli(["--ttl", "9z", "o/r"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /bad duration/);
});

test("cli: unparseable source → exit 2", () => {
  const r = runCli(["not a repo"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /cannot parse source/);
});

test("cli: expire on empty cache → exit 0, reports nothing", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mb-test-"));
  try {
    const r = runCli(["expire", "sensiarion/youtrack-mcp"], {
      env: { MCP_BIN_DIR: dir },
    });
    assert.equal(r.status, 0);
    assert.match(r.stderr, /nothing cached/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("cli: expire --all purges cached version dirs", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mb-test-"));
  try {
    const repoDir = path.join(dir, "o-r");
    fs.mkdirSync(path.join(repoDir, "v1"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, "latest.json"), "{}");
    fs.writeFileSync(path.join(repoDir, "v1", "bin"), "x");
    const r = runCli(["expire", "o/r", "--all"], { env: { MCP_BIN_DIR: dir } });
    assert.equal(r.status, 0);
    assert.equal(fs.existsSync(path.join(repoDir, "v1")), false);
    assert.equal(fs.existsSync(path.join(repoDir, "latest.json")), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("cli: expire gitlab url uses host-prefixed cache dir", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mb-test-"));
  try {
    // Seed a GitLab-style cache dir
    const glDir = path.join(dir, "gitlab.example.com--org-tool");
    fs.mkdirSync(glDir, { recursive: true });
    fs.writeFileSync(path.join(glDir, "latest.json"), "{}");

    const r = runCli(
      ["expire", "https://gitlab.example.com/org/tool"],
      { env: { MCP_BIN_DIR: dir } }
    );
    assert.equal(r.status, 0);
    assert.match(r.stderr, /expired/);
    assert.equal(fs.existsSync(path.join(glDir, "latest.json")), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Regression: env from the MCP config must reach the launched server.
// A pinned, pre-seeded fake "binary" avoids any network.
test("cli: config env is passed through to the launched binary", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mb-test-"));
  try {
    writeFakeBin(path.join(dir, "o-r", "faketag"), "server", {
      saw: "MB_PASSED",
    });
    const r = runCli(["o/r@faketag"], {
      env: { MCP_BIN_DIR: dir, MB_PASSED: "hello-from-config" },
    });
    assert.equal(r.status, 0);
    assert.match(r.stderr, /SAW=hello-from-config/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// GitLab: cached binary served from host-prefixed dir.
test("cli: gitlab cached binary is found and exec'd", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mb-test-"));
  try {
    const repoDir = path.join(dir, "gitlab.example.com--org-tool");
    writeFakeBin(path.join(repoDir, "v1.0.0"), "tool", { line: "GITLAB_OK" });
    const r = runCli(
      ["https://gitlab.example.com/org/tool/-/releases/v1.0.0"],
      { env: { MCP_BIN_DIR: dir } }
    );
    assert.equal(r.status, 0);
    assert.match(r.stderr, /GITLAB_OK/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("cli: failed pinned release fetches never launch another cached server", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mb-test-"));
  try {
    const repoDir = path.join(dir, "gitlab.example.com--org-releases");
    writeFakeBin(path.join(repoDir, "vcc-mcp-v0.1.4"), "vcc-mcp", { line: "VCC_FIXTURE" });
    const mock = path.join(dir, "mock-https.cjs");
    fs.writeFileSync(mock, `
      const https = require("node:https");
      const { EventEmitter } = require("node:events");
      const { Readable } = require("node:stream");
      https.get = (url, _options, callback) => {
        const request = new EventEmitter();
        request.setTimeout = () => {};
        queueMicrotask(() => {
          const failure = process.env.TEST_RELEASE_RESPONSE;
          if (failure === "network") {
            request.emit("error", new Error("request timeout"));
          } else {
            let body = "invalid json";
            const links = [];
            if (failure === "mismatch") body = JSON.stringify({ tag_name: "vcc-mcp-v0.1.4", assets: { links } });
            if (failure === "missing-tag") body = JSON.stringify({ assets: { links } });
            if (failure === "asset-error" || failure === "missing-asset") {
              if (failure === "asset-error") {
                links.push({ name: "max-mcp-" + process.arch + "-" + process.platform + ".tar.gz", url: "https://gitlab.example.com/assets/binary" });
              }
              body = JSON.stringify({ tag_name: "max-mcp-v0.1.2", assets: { links } });
            }
            const response = Readable.from([Buffer.from(body)]);
            response.statusCode = String(url).includes("/assets/") ? 502 : Number(failure) || 200;
            response.headers = {};
            callback(response);
          }
        });
        return request;
      };
    `);
    const source = "https://gitlab.example.com/org/releases/-/releases";
    const run = (tag, response, flags = []) => runCli([...flags, `${source}/${tag}`], {
      env: { MCP_BIN_DIR: dir, TEST_RELEASE_RESPONSE: response },
      nodeArgs: ["--require", mock],
    });
    for (const [response, detail] of [
      ["403", /HTTP 403/],
      ["404", /release not found/],
      ["500", /HTTP 500/],
      ["network", /request timeout/],
      ["malformed", /JSON/],
      ["mismatch", /received vcc-mcp-v0\.1\.4/],
      ["missing-tag", /no release tag/],
      ["missing-asset", /no release asset/],
      ["asset-error", /HTTP 502/],
    ]) {
      const result = run("max-mcp-v0.1.2", response);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /max-mcp-v0\.1\.2/);
      assert.match(result.stderr, detail);
      assert.doesNotMatch(result.stderr, /VCC_FIXTURE|using cached/);
    }

    const latest = run("latest", "403", ["--ttl", "0"]);
    assert.equal(latest.status, 0, latest.stderr);
    assert.match(latest.stderr, /using cached vcc-mcp-v0\.1\.4/);
    assert.match(latest.stderr, /VCC_FIXTURE/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// SSH URL: cached binary resolved the same as HTTPS for the same provider/host.
test("cli: ssh git@ url resolves cache same as https for gitlab", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mb-test-"));
  try {
    const repoDir = path.join(dir, "gitlab.example.com--org-tool");
    writeFakeBin(path.join(repoDir, "v2.0.0"), "tool", { line: "SSH_OK" });
    const r = runCli(
      ["git@gitlab.example.com:org/tool@v2.0.0"],
      { env: { MCP_BIN_DIR: dir } }
    );
    assert.equal(r.status, 0);
    assert.match(r.stderr, /SSH_OK/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- ~/.mcp-bin/bin latest-symlink feature ----------

test("linkLatestBin: exposes the newest cached version under <root>/bin", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mb-test-"));
  const prev = process.env.MCP_BIN_DIR;
  process.env.MCP_BIN_DIR = dir;
  try {
    const repoDir = path.join(dir, "owner-tool");
    writeFakeBin(path.join(repoDir, "v0.1.0"), "tool", { line: "OLD" });
    writeFakeBin(path.join(repoDir, "v0.2.0"), "tool", { line: "NEW" });

    mb.linkLatestBin(repoDir, null);

    const isWin = process.platform === "win32";
    const linked = path.join(dir, "bin", isWin ? "tool.cmd" : "tool");
    assert.ok(fs.existsSync(linked), "bin/<name> should exist");
    // Resolves to the v0.2.0 copy, never v0.1.0.
    const real = fs.realpathSync(linked);
    assert.match(real.replace(/\\/g, "/"), /v0\.2\.0/);
    assert.doesNotMatch(real.replace(/\\/g, "/"), /v0\.1\.0/);
  } finally {
    if (prev === undefined) delete process.env.MCP_BIN_DIR;
    else process.env.MCP_BIN_DIR = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("linkLatestBin: re-link replaces an older entry (only latest kept)", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mb-test-"));
  const prev = process.env.MCP_BIN_DIR;
  process.env.MCP_BIN_DIR = dir;
  try {
    const repoDir = path.join(dir, "owner-tool");
    writeFakeBin(path.join(repoDir, "v0.1.0"), "tool", { line: "OLD" });
    mb.linkLatestBin(repoDir, null);
    writeFakeBin(path.join(repoDir, "v0.2.0"), "tool", { line: "NEW" });
    mb.linkLatestBin(repoDir, null);

    const isWin = process.platform === "win32";
    const linked = path.join(dir, "bin", isWin ? "tool.cmd" : "tool");
    assert.match(
      fs.realpathSync(linked).replace(/\\/g, "/"),
      /v0\.2\.0/,
      "stale v0.1.0 link must be replaced by v0.2.0"
    );
  } finally {
    if (prev === undefined) delete process.env.MCP_BIN_DIR;
    else process.env.MCP_BIN_DIR = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("cli: launching a cached server also drops it in <root>/bin", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mb-test-"));
  try {
    const repoDir = path.join(dir, "owner-tool");
    writeFakeBin(path.join(repoDir, "v1.0.0"), "tool", { line: "RAN" });
    const r = runCli(["owner/tool@v1.0.0"], { env: { MCP_BIN_DIR: dir } });
    assert.equal(r.status, 0);
    const isWin = process.platform === "win32";
    const linked = path.join(dir, "bin", isWin ? "tool.cmd" : "tool");
    assert.ok(fs.existsSync(linked), "bin/<name> created on launch");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("cli: GitLab 403 searches only for the pinned tag and checks the chosen asset", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mb-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const mock = path.join(dir, "gitlab.cjs");
  fs.writeFileSync(mock, `
    const { Readable } = require("node:stream");
    const { EventEmitter } = require("node:events");
    const base = "https://gitlab.example.com/api/v4/projects/org%2Freleases/releases";
    const tag = "tool-v1";
    const name = "tool-" + process.platform + "-" + process.arch;
    const links = [
      { name, url: "https://gitlab.example.com/tool" },
      { name: name + ".sha256", url: "https://gitlab.example.com/sum" },
    ];
    require("node:https").get = (url, opts, callback) => {
      const mode = process.env.TEST_MODE;
      const response = (statusCode, body) => {
        const stream = Readable.from([Buffer.from(body)]);
        queueMicrotask(() => callback(Object.assign(stream, { statusCode, headers: {} })));
        return Object.assign(new EventEmitter(), { setTimeout() {} });
      };
      if (url === base + "/" + tag) return response(mode === "busy" ? 429 : 403, "");
      if (url === base + "?per_page=100&page=1") {
        if (mode === "malformed") return response(200, "{}");
        const other = { tag_name: "tool-v10", assets: { links } };
        return response(200, JSON.stringify(Array(100).fill(other)));
      }
      if (url === base + "?per_page=100&page=2") {
        if (mode === "error") return response(502, "");
        const page = mode === "missing" ? [] : [{ tag_name: tag, assets: { links } }];
        return response(200, JSON.stringify(page));
      }
      const script = "#!/bin/sh\\necho exact-version\\n";
      if (url === "https://gitlab.example.com/tool") return response(200, script);
      if (url === "https://gitlab.example.com/sum") {
        const digest = require("node:crypto").createHash("sha256").update(script).digest("hex");
        return response(200, mode === "checksum" ? "0".repeat(64) : digest);
      }
      throw new Error("Unexpected request " + url);
    };
  `);
  const run = (mode) => runCli(["https://gitlab.example.com/org/releases/-/releases/tool-v1"], {
    nodeArgs: ["--require", mock],
    env: { MCP_BIN_DIR: dir, TEST_MODE: mode, TMPDIR: dir, TEMP: dir, TMP: dir },
  });
  for (const [mode, reason] of [
    ["checksum", /sha256 mismatch/],
    ["missing", /release not found/],
    ["malformed", /invalid GitLab release list/],
    ["error", /HTTP 502/],
    ["busy", /HTTP 429/],
  ]) {
    const result = run(mode);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, reason);
    assert.equal(fs.existsSync(path.join(dir, "gitlab.example.com--org-releases", "tool-v1")), false);
  }
  if (process.platform !== "win32") {
    const result = run("valid");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), "exact-version");
  }
});
