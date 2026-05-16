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
const SKIP_ASSET_TOKENS = [
  ".sha256", ".sha512", ".sig", ".asc", ".pem", ".txt", ".md",
  "dist-manifest", "source.tar", "-installer.",
];
const DURATION_UNIT_MS = { ms: 1, s: 1e3, m: 60e3, h: 3600e3, d: 86400e3 };
const HTTP_TIMEOUT_MS = 30000;
const MAX_REDIRECTS = 8;

function die(message, exitCode) {
  process.stderr.write(`mcp-bin: ${message}\n`);
  process.exit(exitCode == null ? 1 : exitCode);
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
function parseDuration(value) {
  if (value == null || value === "") return null;
  const text = String(value).trim().toLowerCase();
  if (text === "always" || text === "0") return 0;
  if (text === "never" || text === "off") return null;
  const match = text.match(/^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)?$/);
  if (!match) die(`bad duration '${value}' (use 30s, 10m, 6h, 1d, or seconds)`, 2);
  const amount = parseFloat(match[1]);
  return Math.round(amount * DURATION_UNIT_MS[match[2] || "s"]);
}

// owner/repo + optional pinned tag from any github URL or shorthand.
function parseSource(source) {
  const urlMatch = source.match(
    /github\.com[/:]+([^/]+)\/([^/#?]+?)(?:\.git)?(?:[/#?]|$)/i
  );
  if (urlMatch) {
    const [, owner, repo] = urlMatch;
    let tag = null;
    const tagMatch =
      source.match(/\/releases\/tag\/([^/#?]+)/i) ||
      source.match(/\/releases\/download\/([^/]+)\//i);
    const isLatest = /\/releases\/latest(\/|$|\?)/i.test(source);
    if (tagMatch && !isLatest) tag = decodeURIComponent(tagMatch[1]);
    return { owner, repo, tag };
  }
  const shorthand = source.match(/^([^/\s]+)\/([^/@\s]+)(?:@(.+))?$/);
  if (!shorthand) {
    die(`cannot parse source '${source}' (expected github url or owner/repo)`, 2);
  }
  return { owner: shorthand[1], repo: shorthand[2], tag: shorthand[3] || null };
}

function httpGet(url, headers, redirectsLeft = MAX_REDIRECTS) {
  return new Promise((resolve, reject) => {
    const request = https.get(
      url,
      { headers: { "User-Agent": "mcp-bin", Accept: "*/*", ...headers } },
      (response) => {
        const status = response.statusCode || 0;
        if (status >= 300 && status < 400 && response.headers.location) {
          response.resume();
          if (redirectsLeft <= 0) return reject(new Error("too many redirects"));
          const nextUrl = new URL(response.headers.location, url).toString();
          return resolve(httpGet(nextUrl, headers, redirectsLeft - 1));
        }
        if (status !== 200) {
          response.resume();
          return reject(new Error(`HTTP ${status} for ${url}`));
        }
        resolve(response);
      }
    );
    request.on("error", reject);
    request.setTimeout(HTTP_TIMEOUT_MS, () =>
      request.destroy(new Error("request timeout"))
    );
  });
}

async function httpJson(url) {
  const headers = { Accept: "application/vnd.github+json" };
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await httpGet(url, headers);
  const chunks = [];
  for await (const chunk of response) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

// Name fragments a release asset must contain to match this host.
function platformTokens() {
  const archByNodeArch = {
    x64: ["x86_64", "amd64", "x64"],
    arm64: ["aarch64", "arm64"],
    ia32: ["i686", "i386", "x86"],
  };
  const osByNodePlatform = {
    darwin: ["apple-darwin", "darwin", "macos", "osx"],
    linux: ["unknown-linux", "linux"],
    win32: ["pc-windows", "windows", "win32", "win"],
  };
  return {
    arch: archByNodeArch[process.arch] || [process.arch],
    os: osByNodePlatform[process.platform] || [process.platform],
  };
}

function pickAsset(assets) {
  const { arch: archTokens, os: osTokens } = platformTokens();
  const downloadable = assets.filter((asset) => {
    const name = asset.name.toLowerCase();
    if (SKIP_ASSET_TOKENS.some((token) => name.includes(token))) return false;
    return ARCHIVE_EXTS.some((ext) => name.endsWith(ext)) || !path.extname(name);
  });
  const matching = downloadable.filter((asset) => {
    const name = asset.name.toLowerCase();
    return (
      archTokens.some((token) => name.includes(token)) &&
      osTokens.some((token) => name.includes(token))
    );
  });
  if (matching.length === 0) {
    die(
      `no release asset for ${process.platform}/${process.arch}.\n` +
        `available: ${assets.map((a) => a.name).join(", ") || "(none)"}`,
      1
    );
  }
  // Shortest name = most specific match (e.g. no extra variant suffix).
  matching.sort((a, b) => a.name.length - b.name.length);
  return matching[0];
}

function runQuiet(command, args) {
  const result = spawnSync(command, args, { stdio: "ignore" });
  return !result.error && result.status === 0;
}

function extract(archivePath, destDir) {
  const lower = archivePath.toLowerCase();
  if (!ARCHIVE_EXTS.some((ext) => lower.endsWith(ext))) {
    // Raw binary asset, no archive.
    fs.copyFileSync(archivePath, path.join(destDir, path.basename(archivePath)));
    return;
  }
  // bsdtar (macOS/Windows) reads .zip and .tar.* alike; GNU tar handles
  // .tar.* (xz/gz autodetected). Fall back to unzip for .zip on GNU tar.
  if (runQuiet("tar", ["-xf", archivePath, "-C", destDir])) return;
  if (lower.endsWith(".zip") && runQuiet("unzip", ["-oq", archivePath, "-d", destDir])) {
    return;
  }
  die(`failed to extract ${path.basename(archivePath)} (need tar or unzip)`, 1);
}

function findBinary(rootDir, repo) {
  const files = [];
  (function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(fullPath);
      else if (entry.isFile()) files.push(fullPath);
    }
  })(rootDir);

  const isWindows = process.platform === "win32";
  const wantedName = (isWindows ? `${repo}.exe` : repo).toLowerCase();
  const byName = files.find((f) => path.basename(f).toLowerCase() === wantedName);
  if (byName) return byName;
  if (isWindows) {
    const anyExe = files.find((f) => f.toLowerCase().endsWith(".exe"));
    if (anyExe) return anyExe;
  }

  const metadataExt = /\.(sha256|sha512|sig|asc|txt|md|json|pem)$/i;
  const docFile = /(^|\/)(license|readme|changelog)/i;
  const candidates = files.filter(
    (f) => !metadataExt.test(f) && !docFile.test(f)
  );
  if (candidates.length === 1) return candidates[0];
  if (candidates.length > 1) {
    candidates.sort((a, b) => fs.statSync(b).size - fs.statSync(a).size);
    return candidates[0]; // largest = the executable, not stray data files
  }
  die("could not locate the binary inside the release asset", 1);
}

function readJsonSafe(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function sanitize(value) {
  return String(value).replace(/[^A-Za-z0-9._@+-]/g, "_");
}

function cacheRootFor(owner, repo) {
  const root = process.env.MCP_BIN_DIR || path.join(os.homedir(), ".mcp-bin");
  return path.join(root, `${sanitize(owner)}-${sanitize(repo)}`);
}

// Cached binary path for a specific tag, or null if not present.
function binPathForTag(repoDir, tag, repo) {
  const tagDir = path.join(repoDir, sanitize(tag));
  const meta = readJsonSafe(path.join(tagDir, ".bin.json"));
  if (meta && meta.bin) {
    const binFile = path.join(tagDir, meta.bin);
    if (fs.existsSync(binFile)) return binFile;
  }
  return null;
}

// Highest cached tag (lexicographic) that still has a usable binary.
function newestCached(repoDir, repo) {
  let tagDirs;
  try {
    tagDirs = fs
      .readdirSync(repoDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return null;
  }
  tagDirs.sort().reverse();
  for (const tag of tagDirs) {
    const bin = binPathForTag(repoDir, tag, repo);
    if (bin) return { tag, bin };
  }
  return null;
}

async function resolveRelease(owner, repo, pinnedTag, repoDir, ttlMs) {
  if (pinnedTag) {
    // A pinned tag is immutable: cached copy is always authoritative.
    const cachedBin = binPathForTag(repoDir, pinnedTag, repo);
    if (cachedBin) return { tag: pinnedTag, cachedBin };
  } else if (ttlMs == null) {
    // Default no-update policy: any cached version wins, never hit the
    // network. `mcp-bin expire` (or --ttl) is the only way to move forward.
    const newest = newestCached(repoDir, repo);
    if (newest) return { tag: newest.tag, cachedBin: newest.bin };
  } else if (ttlMs > 0) {
    // Opt-in staleness: reuse the recorded 'latest' only while fresh.
    const record = readJsonSafe(path.join(repoDir, "latest.json"));
    if (record && record.tag && Date.now() - (record.ts || 0) < ttlMs) {
      const cachedBin = binPathForTag(repoDir, record.tag, repo);
      if (cachedBin) return { tag: record.tag, cachedBin };
    }
  } // ttlMs === 0 → always re-resolve via the API below

  const apiUrl = pinnedTag
    ? `https://api.github.com/repos/${owner}/${repo}/releases/tags/${encodeURIComponent(pinnedTag)}`
    : `https://api.github.com/repos/${owner}/${repo}/releases/latest`;
  let release;
  try {
    release = await httpJson(apiUrl);
  } catch (err) {
    // Network/rate-limit: fall back to newest already-cached version.
    const newest = newestCached(repoDir, repo);
    if (newest) {
      process.stderr.write(`mcp-bin: ${err.message}; using cached ${newest.tag}\n`);
      return { tag: newest.tag, cachedBin: newest.bin };
    }
    throw err;
  }

  const tag = release.tag_name || pinnedTag;
  if (!tag || !Array.isArray(release.assets)) die("release has no tag/assets", 1);
  if (!pinnedTag) {
    fs.mkdirSync(repoDir, { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, "latest.json"),
      JSON.stringify({ tag, ts: Date.now() })
    );
  }
  return {
    tag,
    assets: release.assets,
    cachedBin: binPathForTag(repoDir, tag, repo),
  };
}

function expire(owner, repo, repoDir, removeAllVersions) {
  const removed = [];
  try {
    fs.rmSync(path.join(repoDir, "latest.json"));
    removed.push("latest.json");
  } catch {} // absent → nothing to clear

  if (removeAllVersions) {
    let entries = [];
    try {
      entries = fs.readdirSync(repoDir, { withFileTypes: true });
    } catch {}
    for (const entry of entries) {
      if (entry.isDirectory()) {
        fs.rmSync(path.join(repoDir, entry.name), { recursive: true, force: true });
        removed.push(entry.name + "/");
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
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-bin-"));
  try {
    const archivePath = path.join(tmpDir, asset.name);
    const response = await httpGet(asset.browser_download_url, {});
    await new Promise((done, fail) => {
      const writeStream = fs.createWriteStream(archivePath);
      response.pipe(writeStream);
      writeStream.on("finish", done);
      writeStream.on("error", fail);
      response.on("error", fail);
    });

    const extractDir = path.join(tmpDir, "x");
    fs.mkdirSync(extractDir);
    extract(archivePath, extractDir);

    const extractedBin = findBinary(extractDir, repo);
    const binName = path.basename(extractedBin);
    const finalPath = path.join(tagDir, binName);
    const stagePath = `${finalPath}.tmp-${process.pid}`;

    fs.mkdirSync(tagDir, { recursive: true });
    fs.copyFileSync(extractedBin, stagePath);
    if (process.platform !== "win32") fs.chmodSync(stagePath, 0o755);
    fs.renameSync(stagePath, finalPath); // atomic publish into the cache
    fs.writeFileSync(
      path.join(tagDir, ".bin.json"),
      JSON.stringify({ bin: binName, asset: asset.name })
    );
    return finalPath;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function execServer(binPath, args) {
  // Replace this Node process with the binary so there is exactly ONE
  // process for the whole MCP session (no idle Node parent holding pipes).
  // process.execve is POSIX-only (Node >= 22); fall back to spawn elsewhere.
  if (process.platform !== "win32" && typeof process.execve === "function") {
    try {
      process.execve(binPath, [binPath, ...args], process.env);
      return; // unreachable on success — image replaced
    } catch (err) {
      process.stderr.write(`mcp-bin: execve failed (${err.message}); spawning\n`);
    }
  }
  const child = spawn(binPath, args, { stdio: "inherit" });
  const forwardSignal = (signal) => {
    try {
      child.kill(signal);
    } catch {}
  };
  process.on("SIGINT", () => forwardSignal("SIGINT"));
  process.on("SIGTERM", () => forwardSignal("SIGTERM"));
  process.on("SIGHUP", () => forwardSignal("SIGHUP"));
  child.on("error", (err) => die(`failed to start binary: ${err.message}`, 1));
  child.on("exit", (code, signal) => {
    if (signal) process.kill(process.pid, signal);
    else process.exit(code == null ? 0 : code);
  });
}

// Split argv into mcp-bin options, the source, and server passthrough args.
function parseArgs(argv) {
  let ttlRaw = process.env.MCP_BIN_TTL || null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--ttl") {
      ttlRaw = argv[++i];
      if (ttlRaw == null) die("--ttl requires a value", 2);
    } else if (arg.startsWith("--ttl=")) {
      ttlRaw = arg.slice("--ttl=".length);
    } else {
      // First non-option token: source, then everything else is passthrough.
      const rest = argv.slice(i);
      const source = rest[0];
      if (!source) die("missing <source> (github url or owner/repo)", 2);
      let forward = rest.slice(1);
      if (forward[0] === "--") forward = forward.slice(1);
      return { ttlMs: parseDuration(ttlRaw), source, forward };
    }
  }
  die("missing <source> (github url or owner/repo)", 2);
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv[0] === "-h" || argv[0] === "--help") {
    usage();
    process.exit(argv.length === 0 ? 2 : 0);
  }

  if (argv[0] === "expire") {
    const rest = argv.slice(1);
    const source = rest.find((arg) => !arg.startsWith("-"));
    if (!source) die("expire requires a url or owner/repo", 2);
    const { owner, repo } = parseSource(source);
    expire(owner, repo, cacheRootFor(owner, repo), rest.includes("--all"));
    process.exit(0);
  }

  const { ttlMs, source, forward } = parseArgs(argv);
  const { owner, repo, tag } = parseSource(source);
  const repoDir = cacheRootFor(owner, repo);

  const resolved = await resolveRelease(owner, repo, tag, repoDir, ttlMs);
  let binPath = resolved.cachedBin;
  if (!binPath) {
    if (!resolved.assets) die("no assets to download for resolved release", 1);
    const asset = pickAsset(resolved.assets);
    binPath = await download(asset, path.join(repoDir, sanitize(resolved.tag)), repo);
  }
  execServer(binPath, forward);
}

if (require.main === module) {
  main().catch((err) => die(err && err.message ? err.message : String(err), 1));
}

module.exports = {
  parseDuration,
  parseSource,
  sanitize,
  platformTokens,
  pickAsset,
  parseArgs,
  cacheRootFor,
};
