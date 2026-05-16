#!/usr/bin/env node
"use strict";

/*
 * mcp-bin — run a prebuilt MCP server binary from its GitHub releases.
 *
 *   npx mcp-bin <github release url | owner/repo[@tag]> [-- args...]
 *
 * Resolves the release asset matching the host OS/arch, caches it under
 * ~/.mcp-bin (override: MCP_BIN_DIR), and execs it with stdio inherited so it
 * speaks MCP directly to the client. No global install, no config.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const https = require("https");
const { spawn, spawnSync } = require("child_process");

const ARCHIVE_EXTS = [".tar.xz", ".tar.gz", ".tgz", ".tar.bz2", ".zip"];
const SKIP_ASSET = [
  ".sha256", ".sha512", ".sig", ".asc", ".pem", ".txt", ".md",
  "dist-manifest", "source.tar", "-installer.",
];

function die(msg, code) {
  process.stderr.write(`mcp-bin: ${msg}\n`);
  process.exit(code == null ? 1 : code);
}

function usage() {
  process.stderr.write(
    "Usage:\n" +
      "  mcp-bin [--ttl <dur>] <github release url | owner/repo[@tag]> [-- args...]\n" +
      "  mcp-bin expire <url | owner/repo> [--all]\n" +
      "\nDefault: once a release is cached it is reused forever (no update\n" +
      "check, no network). Pass --ttl to re-check 'latest' after a duration,\n" +
      "or run `mcp-bin expire` to force the next launch to re-resolve.\n" +
      "\n--ttl <dur>   s/m/h/d suffix or bare seconds; 0 = always check.\n" +
      "expire        clear the cached 'latest' pointer for a repo.\n" +
      "  --all       also delete every cached binary version for that repo.\n" +
      "\nExamples:\n" +
      "  mcp-bin https://github.com/sensiarion/youtrack-mcp/releases/latest\n" +
      "  mcp-bin --ttl 24h sensiarion/youtrack-mcp\n" +
      "  mcp-bin sensiarion/youtrack-mcp@v0.1.2\n" +
      "  mcp-bin expire sensiarion/youtrack-mcp --all\n" +
      "\nEnv: MCP_BIN_DIR (cache dir, default ~/.mcp-bin), " +
      "MCP_BIN_TTL (default ttl), GITHUB_TOKEN/GH_TOKEN (GitHub API auth).\n"
  );
}

// Duration → ms. "" / null → null (never re-check). "0"/"always" → 0.
function parseDuration(v) {
  if (v == null || v === "") return null;
  const s = String(v).trim().toLowerCase();
  if (s === "always" || s === "0") return 0;
  if (s === "never" || s === "off") return null;
  const m = s.match(/^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)?$/);
  if (!m) die(`bad duration '${v}' (use 30s, 10m, 6h, 1d, or seconds)`, 2);
  const n = parseFloat(m[1]);
  const mult =
    { ms: 1, s: 1e3, m: 60e3, h: 3600e3, d: 86400e3 }[m[2] || "s"];
  return Math.round(n * mult);
}

// owner/repo + optional pinned tag from any github URL or shorthand.
function parseSource(src) {
  let owner, repo, tag = null;
  const m = src.match(/github\.com[/:]+([^/]+)\/([^/#?]+?)(?:\.git)?(?:[/#?]|$)/i);
  if (m) {
    owner = m[1];
    repo = m[2];
    let t =
      src.match(/\/releases\/tag\/([^/#?]+)/i) ||
      src.match(/\/releases\/download\/([^/]+)\//i);
    if (t && !/\/releases\/latest(\/|$|\?)/i.test(src)) tag = decodeURIComponent(t[1]);
  } else {
    const sh = src.match(/^([^/\s]+)\/([^/@\s]+)(?:@(.+))?$/);
    if (!sh) die(`cannot parse source '${src}' (expected github url or owner/repo)`, 2);
    owner = sh[1];
    repo = sh[2];
    if (sh[3]) tag = sh[3];
  }
  return { owner, repo, tag };
}

function httpGet(url, headers, redirectsLeft) {
  if (redirectsLeft == null) redirectsLeft = 8;
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      { headers: Object.assign({ "User-Agent": "mcp-bin", "Accept": "*/*" }, headers) },
      (res) => {
        const sc = res.statusCode || 0;
        if (sc >= 300 && sc < 400 && res.headers.location) {
          res.resume();
          if (redirectsLeft <= 0) return reject(new Error("too many redirects"));
          const next = new URL(res.headers.location, url).toString();
          return resolve(httpGet(next, headers, redirectsLeft - 1));
        }
        if (sc !== 200) {
          res.resume();
          return reject(new Error(`HTTP ${sc} for ${url}`));
        }
        resolve(res);
      }
    );
    req.on("error", reject);
    req.setTimeout(30000, () => req.destroy(new Error("request timeout")));
  });
}

async function httpJson(url) {
  const headers = { Accept: "application/vnd.github+json" };
  const tok = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (tok) headers.Authorization = `Bearer ${tok}`;
  const res = await httpGet(url, headers);
  const chunks = [];
  for await (const c of res) chunks.push(c);
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function platformTokens() {
  const a = process.arch;
  const arch =
    a === "x64" ? ["x86_64", "amd64", "x64"]
    : a === "arm64" ? ["aarch64", "arm64"]
    : a === "ia32" ? ["i686", "i386", "x86"]
    : [a];
  const p = process.platform;
  const o =
    p === "darwin" ? ["apple-darwin", "darwin", "macos", "osx"]
    : p === "linux" ? ["unknown-linux", "linux"]
    : p === "win32" ? ["pc-windows", "windows", "win32", "win"]
    : [p];
  return { arch, os: o };
}

function pickAsset(assets) {
  const { arch, os: oss } = platformTokens();
  const usable = assets.filter((x) => {
    const n = x.name.toLowerCase();
    if (SKIP_ASSET.some((s) => n.includes(s))) return false;
    return ARCHIVE_EXTS.some((e) => n.endsWith(e)) || !path.extname(n);
  });
  const match = usable.filter((x) => {
    const n = x.name.toLowerCase();
    return arch.some((t) => n.includes(t)) && oss.some((t) => n.includes(t));
  });
  if (match.length === 0) {
    die(
      `no release asset for ${process.platform}/${process.arch}.\n` +
        `available: ${assets.map((a) => a.name).join(", ") || "(none)"}`,
      1
    );
  }
  match.sort((a, b) => a.name.length - b.name.length);
  return match[0];
}

function run(cmd, args) {
  const r = spawnSync(cmd, args, { stdio: "ignore" });
  return !r.error && r.status === 0;
}

function extract(archive, destDir) {
  const n = archive.toLowerCase();
  if (ARCHIVE_EXTS.some((e) => n.endsWith(e))) {
    // bsdtar (macOS/Windows) reads .zip and .tar.* alike; GNU tar handles
    // .tar.* (xz/gz autodetected). Fall back to unzip for .zip on GNU tar.
    if (run("tar", ["-xf", archive, "-C", destDir])) return;
    if (n.endsWith(".zip") && run("unzip", ["-oq", archive, "-d", destDir])) return;
    die(`failed to extract ${path.basename(archive)} (need tar or unzip)`, 1);
  } else {
    // Raw binary asset, no archive.
    fs.copyFileSync(archive, path.join(destDir, path.basename(archive)));
  }
}

function findBinary(dir, repo) {
  const files = [];
  (function walk(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const fp = path.join(d, e.name);
      if (e.isDirectory()) walk(fp);
      else if (e.isFile()) files.push(fp);
    }
  })(dir);
  const win = process.platform === "win32";
  const want = win ? `${repo}.exe` : repo;
  const byName = files.find((f) => path.basename(f).toLowerCase() === want.toLowerCase());
  if (byName) return byName;
  if (win) {
    const exe = files.find((f) => f.toLowerCase().endsWith(".exe"));
    if (exe) return exe;
  }
  const junk = /\.(sha256|sha512|sig|asc|txt|md|json|pem)$/i;
  const named = /(^|\/)(license|readme|changelog)/i;
  const cand = files.filter((f) => !junk.test(f) && !named.test(f));
  if (cand.length === 1) return cand[0];
  if (cand.length > 1) {
    cand.sort((a, b) => fs.statSync(b).size - fs.statSync(a).size);
    return cand[0];
  }
  die("could not locate the binary inside the release asset", 1);
}

function readJsonSafe(p) {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return null;
  }
}

async function resolve(owner, repo, pinnedTag, repoDir, ttlMs) {
  if (pinnedTag) {
    // A pinned tag is immutable: cached copy is always authoritative.
    const cachedBin = binPathFor(repoDir, pinnedTag, repo);
    if (cachedBin) return { tag: pinnedTag, cachedBin };
  } else if (ttlMs == null) {
    // Default: no-update policy. Any cached version wins; never hit the
    // network. `mcp-bin expire` (or --ttl) is the only way to move forward.
    const newest = newestCached(repoDir, repo);
    if (newest) return { tag: newest.tag, cachedBin: newest.bin };
  } else if (ttlMs > 0) {
    // Opt-in staleness: reuse the recorded 'latest' only while fresh.
    const c = readJsonSafe(path.join(repoDir, "latest.json"));
    if (c && c.tag && Date.now() - (c.ts || 0) < ttlMs) {
      const cachedBin = binPathFor(repoDir, c.tag, repo);
      if (cachedBin) return { tag: c.tag, cachedBin };
    }
  } // ttlMs === 0 → always re-resolve via API below
  const api = pinnedTag
    ? `https://api.github.com/repos/${owner}/${repo}/releases/tags/${encodeURIComponent(pinnedTag)}`
    : `https://api.github.com/repos/${owner}/${repo}/releases/latest`;
  let rel;
  try {
    rel = await httpJson(api);
  } catch (e) {
    // Network/rate-limit: fall back to newest already-cached version.
    const newest = newestCached(repoDir, repo);
    if (newest) {
      process.stderr.write(`mcp-bin: ${e.message}; using cached ${newest.tag}\n`);
      return { tag: newest.tag, cachedBin: newest.bin };
    }
    throw e;
  }
  const tag = rel.tag_name || pinnedTag;
  if (!tag || !Array.isArray(rel.assets)) die("release has no tag/assets", 1);
  if (!pinnedTag) {
    fs.mkdirSync(repoDir, { recursive: true });
    fs.writeFileSync(path.join(repoDir, "latest.json"), JSON.stringify({ tag, ts: Date.now() }));
  }
  return { tag, assets: rel.assets, cachedBin: binPathFor(repoDir, tag, repo) };
}

function binPathFor(repoDir, tag, repo) {
  const dir = path.join(repoDir, sanitize(tag));
  const meta = readJsonSafe(path.join(dir, ".bin.json"));
  if (meta && meta.bin) {
    const p = path.join(dir, meta.bin);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function newestCached(repoDir, repo) {
  let dirs;
  try {
    dirs = fs
      .readdirSync(repoDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch {
    return null;
  }
  dirs.sort().reverse();
  for (const d of dirs) {
    const b = binPathFor(repoDir, d, repo);
    if (b) return { tag: d, bin: b };
  }
  return null;
}

function sanitize(s) {
  return String(s).replace(/[^A-Za-z0-9._@+-]/g, "_");
}

function expire(owner, repo, repoDir, all) {
  const removed = [];
  const lf = path.join(repoDir, "latest.json");
  if (fs.existsSync(lf)) {
    fs.rmSync(lf);
    removed.push("latest.json");
  }
  if (all) {
    let ents = [];
    try {
      ents = fs.readdirSync(repoDir, { withFileTypes: true });
    } catch {}
    for (const e of ents) {
      if (e.isDirectory()) {
        fs.rmSync(path.join(repoDir, e.name), { recursive: true, force: true });
        removed.push(e.name + "/");
      }
    }
  }
  process.stderr.write(
    removed.length
      ? `mcp-bin: expired ${owner}/${repo}: ${removed.join(", ")}\n`
      : `mcp-bin: nothing cached for ${owner}/${repo}\n`
  );
}

async function download(asset, tagDir, repo) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-bin-"));
  try {
    const archivePath = path.join(tmp, asset.name);
    const res = await httpGet(asset.browser_download_url, {});
    await new Promise((ok, bad) => {
      const ws = fs.createWriteStream(archivePath);
      res.pipe(ws);
      ws.on("finish", ok);
      ws.on("error", bad);
      res.on("error", bad);
    });
    const exDir = path.join(tmp, "x");
    fs.mkdirSync(exDir);
    extract(archivePath, exDir);
    const bin = findBinary(exDir, repo);
    if (process.platform !== "win32") fs.chmodSync(bin, 0o755);
    fs.mkdirSync(tagDir, { recursive: true });
    const finalName = path.basename(bin);
    const finalPath = path.join(tagDir, finalName);
    const stage = finalPath + ".tmp-" + process.pid;
    fs.copyFileSync(bin, stage);
    if (process.platform !== "win32") fs.chmodSync(stage, 0o755);
    fs.renameSync(stage, finalPath);
    fs.writeFileSync(
      path.join(tagDir, ".bin.json"),
      JSON.stringify({ bin: finalName, asset: asset.name })
    );
    return finalPath;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function exec(binPath, args) {
  // Replace this Node process with the binary so there is exactly ONE
  // process for the whole MCP session (no idle Node parent holding pipes).
  // process.execve is POSIX-only (Node >= 22); fall back to spawn elsewhere.
  if (process.platform !== "win32" && typeof process.execve === "function") {
    try {
      process.execve(binPath, [binPath, ...args], process.env);
      return; // unreachable on success — image replaced
    } catch (e) {
      process.stderr.write(`mcp-bin: execve failed (${e.message}); spawning\n`);
    }
  }
  const child = spawn(binPath, args, { stdio: "inherit" });
  const fwd = (sig) => {
    try {
      child.kill(sig);
    } catch {}
  };
  process.on("SIGINT", () => fwd("SIGINT"));
  process.on("SIGTERM", () => fwd("SIGTERM"));
  process.on("SIGHUP", () => fwd("SIGHUP"));
  child.on("error", (e) => die(`failed to start binary: ${e.message}`, 1));
  child.on("exit", (code, signal) => {
    if (signal) process.kill(process.pid, signal);
    else process.exit(code == null ? 0 : code);
  });
}

function cacheRootFor(owner, repo) {
  const root = process.env.MCP_BIN_DIR || path.join(os.homedir(), ".mcp-bin");
  return path.join(root, `${sanitize(owner)}-${sanitize(repo)}`);
}

async function main() {
  let argv = process.argv.slice(2);
  if (argv.length === 0 || argv[0] === "-h" || argv[0] === "--help") {
    usage();
    process.exit(argv.length === 0 ? 2 : 0);
  }

  // Subcommand: expire <source> [--all]
  if (argv[0] === "expire") {
    const rest = argv.slice(1);
    const all = rest.includes("--all");
    const src = rest.find((a) => !a.startsWith("-"));
    if (!src) die("expire requires a url or owner/repo", 2);
    const { owner, repo } = parseSource(src);
    expire(owner, repo, cacheRootFor(owner, repo), all);
    process.exit(0);
  }

  // Options (before the source): --ttl <dur> | --ttl=<dur>
  let ttlRaw = process.env.MCP_BIN_TTL || null;
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      rest.push(...argv.slice(i));
      break;
    }
    if (a === "--ttl") {
      ttlRaw = argv[++i];
      if (ttlRaw == null) die("--ttl requires a value", 2);
    } else if (a.startsWith("--ttl=")) {
      ttlRaw = a.slice(6);
    } else {
      rest.push(...argv.slice(i));
      break;
    }
  }
  const source = rest[0];
  if (!source) die("missing <source> (github url or owner/repo)", 2);
  let forward = rest.slice(1);
  if (forward[0] === "--") forward = forward.slice(1);
  const ttlMs = parseDuration(ttlRaw);

  const { owner, repo, tag } = parseSource(source);
  const repoDir = cacheRootFor(owner, repo);

  const r = await resolve(owner, repo, tag, repoDir, ttlMs);
  let binPath = r.cachedBin;
  if (!binPath) {
    if (!r.assets) die("no assets to download for resolved release", 1);
    const asset = pickAsset(r.assets);
    binPath = await download(asset, path.join(repoDir, sanitize(r.tag)), repo);
  }
  exec(binPath, forward);
}

main().catch((e) => die(e && e.message ? e.message : String(e), 1));
