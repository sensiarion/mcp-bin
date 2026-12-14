#!/usr/bin/env node
"use strict";

/*
 * mcp-bin — run a prebuilt MCP server binary from its GitHub/GitLab releases.
 *
 *   npx mcp-bin <release url | owner/repo[@tag]> [-- args...]
 *
 * Resolves the release asset matching the host OS/arch, caches it under
 * ~/.mcp-bin (override: MCP_BIN_DIR), and execs it with stdio inherited so it
 * speaks MCP directly to the client. No global install, no config.
 *
 * Public releases only. Private GitHub/GitLab repos are NOT supported: a
 * tokenless `git credential fill` reuse can't authenticate the releases API
 * anyway (which needs a PAT/OAuth scope, not basic auth), so trying it just
 * prompted users for passwords that wouldn't have worked. Use a public
 * release, or `cargo install` / `npm i -g` the tool directly.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const https = require("https");
const crypto = require("crypto");
const { spawnSync } = require("child_process");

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
      "  mcp-bin [--ttl <dur>] <release url | owner/repo[@tag]> [-- args...]\n" +
      "  mcp-bin expire <url | owner/repo> [--all]\n" +
      "\nPublic GitHub and GitLab releases (incl. self-hosted GitLab). Private\n" +
      "repos are not supported — use `cargo install` / `npm i -g` for those.\n" +
      "\nDefault: once a release is cached it is reused forever (no update\n" +
      "check, no network). Pass --ttl to re-check 'latest' after a duration,\n" +
      "or run `mcp-bin expire` to force the next launch to re-resolve.\n" +
      "\nA download is verified against its sha256/sha512 release asset when\n" +
      "one is published (cargo-dist ships these by default).\n" +
      "\n--ttl <dur>   s/m/h/d suffix or bare seconds; 0 = always check.\n" +
      "              e.g. 30s, 10m, 6h, 1d, 7d; unset = never re-check.\n" +
      "expire        clear the cached 'latest' pointer for a repo.\n" +
      "  --all       also delete every cached binary version for that repo.\n" +
      "\nExamples:\n" +
      "  mcp-bin https://github.com/sensiarion/youtrack-mcp/releases/latest\n" +
      "  mcp-bin --ttl 24h sensiarion/youtrack-mcp\n" +
      "  mcp-bin sensiarion/youtrack-mcp@v0.1.2\n" +
      "  mcp-bin expire sensiarion/youtrack-mcp --all\n" +
      "  mcp-bin https://gitlab.example.com/org/tool/-/releases/latest\n" +
      "  mcp-bin git@gitlab.example.com:org/tool@v1.0.0\n" +
      "\nEnv: MCP_BIN_DIR (cache dir, default ~/.mcp-bin), MCP_BIN_TTL (default ttl).\n"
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

// 'github' for github.com; 'gitlab' for everything else.
function detectProvider(host) {
  const h = host.toLowerCase();
  if (h === "github.com" || h.endsWith(".github.com")) return "github";
  return "gitlab";
}

// owner/repo + optional pinned tag from any supported URL or shorthand.
function parseSource(source) {
  // SSH URL: git@host:owner/repo.git[@tag]  or  ssh://git@host/owner/repo.git
  const sshMatch = source.match(
    /^(?:ssh:\/\/)?git@([^:/]+)[:/]+([^/]+)\/([^/@]+?)(?:\.git)?(?:@([^/]+))?$/
  );
  if (sshMatch) {
    const [, host, owner, repo, tag] = sshMatch;
    return { owner, repo, tag: tag || null, host, provider: detectProvider(host) };
  }

  // HTTPS URL with a recognisable domain (contains a dot in the first segment)
  const httpsMatch = source.match(
    /^(?:https?:\/\/)?([a-zA-Z0-9][a-zA-Z0-9.-]*\.[a-zA-Z]{2,})\/([^/]+)\/([^/#?]+?)(?:\.git)?(?:[/#?]|$)/i
  );
  if (httpsMatch) {
    const [, host, owner, repo] = httpsMatch;
    const provider = detectProvider(host);
    let tag = null;
    const tagMatch =
      provider === "github"
        ? source.match(/\/releases\/tag\/([^/#?]+)/i) ||
          source.match(/\/releases\/download\/([^/]+)\//i)
        : source.match(/\/-\/releases\/([^/#?]+)/i) ||
          source.match(/\/releases\/([^/#?]+)/i);
    const isLatest = /\/releases\/latest(\/|$|\?)/i.test(source);
    if (tagMatch && !isLatest) tag = decodeURIComponent(tagMatch[1]);
    return { owner, repo, tag, host, provider };
  }

  // Shorthand  owner/repo[@tag]  — always GitHub
  const shorthand = source.match(/^([^/\s]+)\/([^/@\s]+)(?:@(.+))?$/);
  if (!shorthand) {
    die(
      `cannot parse source '${source}' ` +
        "(expected github url, gitlab url, git@ url, or owner/repo)",
      2
    );
  }
  return {
    owner: shorthand[1],
    repo: shorthand[2],
    tag: shorthand[3] || null,
    host: "github.com",
    provider: "github",
  };
}

function httpGet(url, redirectsLeft = MAX_REDIRECTS) {
  return new Promise((resolve, reject) => {
    const request = https.get(
      url,
      { headers: { "User-Agent": "mcp-bin", Accept: "*/*" } },
      (response) => {
        const status = response.statusCode || 0;
        if (status >= 300 && status < 400 && response.headers.location) {
          response.resume();
          if (redirectsLeft <= 0) return reject(new Error("too many redirects"));
          const nextUrl = new URL(response.headers.location, url).toString();
          return resolve(httpGet(nextUrl, redirectsLeft - 1));
        }
        if (status !== 200) {
          response.resume();
          const err = new Error(`HTTP ${status} for ${url}`);
          err.status = status;
          return reject(err);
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
  const response = await httpGet(url);
  const chunks = [];
  for await (const chunk of response) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

// Name fragments a release asset must contain to match a host. Defaults to the host we run on;
// the parameters are there so the matcher can be tested against the hosts we do not.
function platformTokens(platform = process.platform, arch = process.arch) {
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
    arch: archByNodeArch[arch] || [arch],
    os: osByNodePlatform[platform] || [platform],
  };
}

// An OS token has to start at a name boundary instead of matching anywhere inside a word. Every
// naming convention writes the OS as its own dash/underscore-delimited segment, and without the
// rule the "win" token matches the "win" inside "darwin" — on Windows that hands the user a
// Mach-O binary. Arch tokens stay plain substrings on purpose: those do get fused into names
// like "linux64".
function hasOsToken(name, token) {
  for (let from = 0; ; ) {
    const at = name.indexOf(token, from);
    if (at === -1) return false;
    if (at === 0 || !/[a-z0-9]/.test(name[at - 1])) return true;
    from = at + 1;
  }
}

function pickAsset(assets, host = { platform: process.platform, arch: process.arch }) {
  const { arch: archTokens, os: osTokens } = platformTokens(host.platform, host.arch);
  const downloadable = assets.filter((asset) => {
    const name = asset.name.toLowerCase();
    if (SKIP_ASSET_TOKENS.some((token) => name.includes(token))) return false;
    return ARCHIVE_EXTS.some((ext) => name.endsWith(ext)) || !path.extname(name);
  });
  const matching = downloadable.filter((asset) => {
    const name = asset.name.toLowerCase();
    return (
      archTokens.some((token) => name.includes(token)) &&
      osTokens.some((token) => hasOsToken(name, token))
    );
  });
  if (matching.length === 0) {
    throw new Error(
      `no release asset for ${host.platform}/${host.arch}.\n` +
        `available: ${assets.map((a) => a.name).join(", ") || "(none)"}`
    );
  }
  // Shortest name = most specific match (e.g. no extra variant suffix).
  matching.sort((a, b) => a.name.length - b.name.length);
  return matching[0];
}

// Find the checksum asset that covers `assetName`: a per-asset sidecar
// (<asset>.sha256 / .sha512, the cargo-dist default) or a combined sums file
// (SHA256SUMS, checksums.txt). Returns { asset, algo } or null when none ship.
function pickChecksum(assets, assetName) {
  const lower = assetName.toLowerCase();
  const algoOf = (n) => (/512/.test(n) ? "sha512" : "sha256");

  const sidecar = assets.find((a) => {
    const n = a.name.toLowerCase();
    return n === `${lower}.sha256` || n === `${lower}.sha512`;
  });
  if (sidecar) return { asset: sidecar, algo: algoOf(sidecar.name) };

  const combined = assets.find((a) =>
    /^(.*[-_.])?(sha(256|512)sums?|checksums?)(\.txt)?$/i.test(a.name)
  );
  if (combined) return { asset: combined, algo: algoOf(combined.name) };

  return null;
}

// Pull the expected hex digest for `assetName` out of a checksum file body.
// Handles a bare digest, the `sha256sum` "<hex>  <file>" form, and a combined
// list with many lines. Returns lowercase hex or null.
function parseDigest(text, assetName) {
  const base = assetName.toLowerCase();
  const isHex = (s) => /^[0-9a-f]{32,128}$/i.test(s);
  const lines = text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

  // Single bare digest (a per-asset sidecar with no filename column).
  if (lines.length === 1) {
    const only = lines[0].split(/\s+/);
    if (only.length === 1 && isHex(only[0])) return only[0].toLowerCase();
  }

  for (const line of lines) {
    const parts = line.split(/\s+/);
    if (parts.length < 2) continue;
    const hex = parts.find(isHex);
    if (!hex) continue;
    // `*name` (binary mode) or bare `name`; match by basename.
    const named = parts.some((p) => p.replace(/^\*/, "").toLowerCase().endsWith(base));
    if (named) return hex.toLowerCase();
  }
  return null;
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
  const docFile = /(^|[/\\])(license|readme|changelog)/i;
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

// github.com gets no host prefix to stay backward-compatible with existing caches.
function cacheRootFor(owner, repo, host = "github.com") {
  const root = process.env.MCP_BIN_DIR || path.join(os.homedir(), ".mcp-bin");
  const hostPrefix = host === "github.com" ? "" : `${sanitize(host)}--`;
  return path.join(root, `${hostPrefix}${sanitize(owner)}-${sanitize(repo)}`);
}

// Cached binary path for a specific tag, or null if not present.
function binPathForTag(repoDir, tag) {
  const tagDir = path.join(repoDir, sanitize(tag));
  const meta = readJsonSafe(path.join(tagDir, ".bin.json"));
  if (meta && meta.bin) {
    const binFile = path.join(tagDir, meta.bin);
    if (fs.existsSync(binFile)) return binFile;
  }
  return null;
}

// Highest cached tag (lexicographic) that still has a usable binary.
function newestCached(repoDir) {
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
    const bin = binPathForTag(repoDir, tag);
    if (bin) return { tag, bin };
  }
  return null;
}

async function gitlabRelease(base, tag) {
  const url = tag ? `${base}/${encodeURIComponent(tag)}` : `${base}?per_page=1`;
  try {
    const raw = await httpJson(url);
    return Array.isArray(raw) ? raw[0] : raw;
  } catch (error) {
    if (!tag || error.status !== 403) throw error;
  }

  // GitLab can expose public releases but forbid tag lookup when the
  // repository is members-only. Never substitute another product or version.
  const perPage = 100;
  // Bound requests even if a proxy ignores the page parameter.
  for (let page = 1; page <= 100; page++) {
    const releases = await httpJson(`${base}?per_page=${perPage}&page=${page}`);
    if (!Array.isArray(releases)) throw new Error("invalid GitLab release list");
    const release = releases.find((entry) => entry?.tag_name === tag);
    if (release) return release;
    if (releases.length < perPage) {
      throw new Error("release not found in the public GitLab release list");
    }
  }
  throw new Error("GitLab release search exceeded 100 pages");
}

async function resolveRelease(
  owner,
  repo,
  pinnedTag,
  repoDir,
  ttlMs,
  provider = "github",
  host = "github.com"
) {
  if (pinnedTag) {
    // A pinned tag is immutable: a cached copy is always authoritative.
    const cachedBin = binPathForTag(repoDir, pinnedTag);
    if (cachedBin) return { tag: pinnedTag, cachedBin };
  } else if (ttlMs == null) {
    // Default no-update policy: any cached version wins, never hit the network.
    const newest = newestCached(repoDir);
    if (newest) return { tag: newest.tag, cachedBin: newest.bin };
  } else if (ttlMs > 0) {
    const record = readJsonSafe(path.join(repoDir, "latest.json"));
    if (record && record.tag && Date.now() - (record.ts || 0) < ttlMs) {
      const cachedBin = binPathForTag(repoDir, record.tag);
      if (cachedBin) return { tag: record.tag, cachedBin };
    }
  } // ttlMs === 0 → always re-resolve via the API below

  let tag, assets;
  try {
    if (provider === "github") {
      const apiUrl = pinnedTag
        ? `https://api.github.com/repos/${owner}/${repo}/releases/tags/${encodeURIComponent(pinnedTag)}`
        : `https://api.github.com/repos/${owner}/${repo}/releases/latest`;
      const release = await httpJson(apiUrl);
      tag = release.tag_name;
      assets = release.assets;
    } else {
      const encodedProject = encodeURIComponent(`${owner}/${repo}`);
      const base = `https://${host}/api/v4/projects/${encodedProject}/releases`;
      const release = await gitlabRelease(base, pinnedTag);
      tag = release?.tag_name;
      // Normalize GitLab links to the same shape GitHub assets use.
      assets = (release?.assets?.links || []).map((link) => ({
        name: link.name,
        browser_download_url: link.url,
      }));
    }
  } catch (err) {
    // 404 == release missing; an explicit ask wasn't found, so don't silently
    // serve a different cached version — say so plainly and exit.
    if (err.status === 404) {
      const ref = pinnedTag ? `@${pinnedTag}` : " (latest release)";
      die(
        `release not found: ${owner}/${repo}${ref} on ${host}.\n` +
          `verify the repo exists and is public, and that it has a release published.`,
        1
      );
    }
    if (pinnedTag) {
      throw new Error(`could not fetch ${owner}/${repo}@${pinnedTag}: ${err.message}`);
    }
    const newest = newestCached(repoDir);
    if (newest) {
      process.stderr.write(`mcp-bin: ${err.message}; using cached ${newest.tag}\n`);
      return { tag: newest.tag, cachedBin: newest.bin };
    }
    throw err;
  }

  if (pinnedTag && tag !== pinnedTag) {
    die(`expected release ${owner}/${repo}@${pinnedTag}, received ${tag || "no release tag"}`, 1);
  }
  if (!tag || !Array.isArray(assets)) die("release has no tag/assets", 1);
  if (!pinnedTag) {
    fs.mkdirSync(repoDir, { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, "latest.json"),
      JSON.stringify({ tag, ts: Date.now() })
    );
  }
  return { tag, assets, cachedBin: binPathForTag(repoDir, tag) };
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

async function download(asset, tagDir, repo, checksum = null) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-bin-"));
  try {
    const archivePath = path.join(tmpDir, asset.name);
    const response = await httpGet(asset.browser_download_url);
    await new Promise((done, fail) => {
      const writeStream = fs.createWriteStream(archivePath);
      response.pipe(writeStream);
      writeStream.on("finish", done);
      writeStream.on("error", fail);
      response.on("error", fail);
    });

    if (checksum) {
      const sumResponse = await httpGet(checksum.asset.browser_download_url);
      const sumChunks = [];
      for await (const chunk of sumResponse) sumChunks.push(chunk);
      const want = parseDigest(
        Buffer.concat(sumChunks).toString("utf8"),
        asset.name
      );
      if (!want) {
        die(`checksum file ${checksum.asset.name} has no digest for ${asset.name}`, 1);
      }
      const got = crypto
        .createHash(checksum.algo)
        .update(fs.readFileSync(archivePath))
        .digest("hex");
      if (got.toLowerCase() !== want) {
        die(
          `${checksum.algo} mismatch for ${asset.name}\n` +
            `  expected ${want}\n  got      ${got}`,
          1
        );
      }
    }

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

// Root of the cache (parent of every per-repo dir). Mirrors cacheRootFor.
function mcpBinRoot() {
  return process.env.MCP_BIN_DIR || path.join(os.homedir(), ".mcp-bin");
}

// Keep ~/.mcp-bin/bin/<name> pointing at the NEWEST cached version of this
// repo's binary, so cached MCP servers double as CLIs on PATH (one stable
// name per binary; newest wins). Best-effort: never breaks a launch.
function linkLatestBin(repoDir, fallbackBin) {
  try {
    const newest = newestCached(repoDir);
    const target = (newest && newest.bin) || fallbackBin;
    if (!target || !fs.existsSync(target)) return;

    const binDir = path.join(mcpBinRoot(), "bin");
    fs.mkdirSync(binDir, { recursive: true });
    const link = path.join(binDir, path.basename(target));

    // Replace any existing entry so only the latest version is exposed.
    try {
      fs.rmSync(link, { force: true });
    } catch {}

    try {
      // Windows file symlinks need privilege/Dev Mode; 'junction' is
      // dir-only, so fall back to a hard copy there.
      fs.symlinkSync(target, link, "file");
    } catch {
      fs.copyFileSync(target, link);
      if (process.platform !== "win32") fs.chmodSync(link, 0o755);
    }
  } catch {
    // symlink/copy is a convenience; a failure must not abort the server.
  }
}

function execServer(binPath, args) {
  if (process.platform === "win32") {
    // Windows has no execve equivalent: stay resident as a thin supervisor —
    // one extra Node process for the session, stdio passed straight through
    // so the client still speaks MCP to the binary. A real server asset is an
    // .exe (spawned directly, so its args can't be reinterpreted by a shell);
    // .cmd/.bat are only test shims and need the shell to run.
    const ext = path.extname(binPath).toLowerCase();
    const result = spawnSync(binPath, args, {
      stdio: "inherit",
      windowsHide: true,
      shell: ext === ".cmd" || ext === ".bat",
    });
    if (result.error) {
      die(`failed to launch ${binPath}: ${result.error.message}`, 1);
    }
    process.exit(result.status ?? (result.signal ? 1 : 0));
  }
  // POSIX: replace this process image with the binary — exactly ONE process
  // for the whole MCP session, no idle Node parent. Needs Node >= 22.
  if (typeof process.execve !== "function") {
    die(
      "process.execve unavailable — on macOS/Linux mcp-bin requires Node >= 22",
      1
    );
  }
  process.execve(binPath, [binPath, ...args], process.env);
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
    const { owner, repo, host } = parseSource(source);
    expire(owner, repo, cacheRootFor(owner, repo, host), rest.includes("--all"));
    process.exit(0);
  }

  const { ttlMs, source, forward } = parseArgs(argv);
  const { owner, repo, tag, host, provider } = parseSource(source);
  const repoDir = cacheRootFor(owner, repo, host);

  const resolved = await resolveRelease(
    owner,
    repo,
    tag,
    repoDir,
    ttlMs,
    provider,
    host
  );
  let binPath = resolved.cachedBin;
  if (!binPath) {
    try {
      const asset = pickAsset(resolved.assets || []);
      const checksum = pickChecksum(resolved.assets, asset.name);
      binPath = await download(
        asset,
        path.join(repoDir, sanitize(resolved.tag)),
        repo,
        checksum
      );
    } catch (error) {
      throw new Error(`could not download ${owner}/${repo}@${resolved.tag}: ${error.message}`);
    }
  }
  linkLatestBin(repoDir, binPath);
  execServer(binPath, forward);
}

if (require.main === module) {
  main().catch((err) => die(err && err.message ? err.message : String(err), 1));
}

module.exports = {
  parseDuration,
  detectProvider,
  parseSource,
  sanitize,
  platformTokens,
  hasOsToken,
  pickAsset,
  pickChecksum,
  parseDigest,
  parseArgs,
  cacheRootFor,
  mcpBinRoot,
  linkLatestBin,
};
