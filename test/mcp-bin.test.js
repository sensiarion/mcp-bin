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
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf8",
    input: opts.input || "",
    env: { ...process.env, ...(opts.env || {}) },
    timeout: 15000,
  });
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

// ---------- unit: parseSource ----------

test("parseSource: shorthand owner/repo[@tag]", () => {
  assert.deepEqual(mb.parseSource("sensiarion/youtrack-mcp"), {
    owner: "sensiarion",
    repo: "youtrack-mcp",
    tag: null,
  });
  assert.deepEqual(mb.parseSource("sensiarion/youtrack-mcp@v0.1.2"), {
    owner: "sensiarion",
    repo: "youtrack-mcp",
    tag: "v0.1.2",
  });
});

test("parseSource: url forms", () => {
  assert.deepEqual(
    mb.parseSource("https://github.com/o/r/releases/latest"),
    { owner: "o", repo: "r", tag: null }
  );
  assert.deepEqual(
    mb.parseSource("https://github.com/o/r/releases/tag/v1.2.3"),
    { owner: "o", repo: "r", tag: "v1.2.3" }
  );
  assert.deepEqual(
    mb.parseSource(
      "https://github.com/o/r/releases/download/v9/r-x86_64-unknown-linux-gnu.tar.xz"
    ),
    { owner: "o", repo: "r", tag: "v9" }
  );
  assert.deepEqual(mb.parseSource("https://github.com/o/r.git"), {
    owner: "o",
    repo: "r",
    tag: null,
  });
  // /releases/latest must NOT be read as a pinned tag
  assert.equal(
    mb.parseSource("https://github.com/o/r/releases/latest").tag,
    null
  );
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
  assert.equal(picked.name, hostName); // shortest matching, not the .sha256 or variant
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
    // explicit flag overrides env
    assert.equal(mb.parseArgs(["--ttl", "1h", "o/r"]).ttlMs, 3_600_000);
  } finally {
    if (prev == null) delete process.env.MCP_BIN_TTL;
    else process.env.MCP_BIN_TTL = prev;
  }
});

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

// Regression: env from the MCP config must reach the launched server.
// A pinned, pre-seeded fake "binary" avoids any network.
test("cli: config env is passed through to the launched binary", { skip: process.platform === "win32" }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mb-test-"));
  try {
    const tagDir = path.join(dir, "o-r", "faketag");
    fs.mkdirSync(tagDir, { recursive: true });
    const fake = path.join(tagDir, "server");
    fs.writeFileSync(fake, '#!/bin/sh\necho "SAW=$MB_PASSED" >&2\n');
    fs.chmodSync(fake, 0o755);
    fs.writeFileSync(
      path.join(tagDir, ".bin.json"),
      JSON.stringify({ bin: "server", asset: "server" })
    );
    const r = runCli(["o/r@faketag"], {
      env: { MCP_BIN_DIR: dir, MB_PASSED: "hello-from-config" },
    });
    assert.equal(r.status, 0);
    assert.match(r.stderr, /SAW=hello-from-config/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
