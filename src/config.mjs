// Server URL, project slug, and personal alc_... token discovery.
// Precedence:
//   URL / project: --url/--project -> ALCOVEN_URL/ALCOVEN_PROJECT -> git remote (alcoven, else /git/<slug>)
//   Token:         --token -> ALCOVEN_TOKEN -> ~/.config/alcoven/token -> git credential fill
// Tokens are never printed or included in error messages.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const VERSION = "0.2.0";
export const DEFAULT_ORIGIN = "https://app.alcoven.co";
const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: "0" };

/**
 * Parse an Alcoven git remote URL like https://app.alcoven.co/git/alcoven.git
 * into { origin, project }, stripping any embedded username/password from origin.
 */
export function parseGitRemoteUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return null;
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  const match = /^\/git\/([a-z0-9][a-z0-9._-]*?)(?:\.git)?\/?$/i.exec(parsed.pathname);
  if (!match) return null;
  return {
    origin: `${parsed.protocol}//${parsed.host}`,
    project: match[1],
  };
}

/**
 * Normalize a user-supplied URL (server origin or explicit /mcp[/<slug>] endpoint).
 */
export function parseServerUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`Invalid Alcoven URL: ${rawUrl}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Alcoven URL must use http or https: ${rawUrl}`);
  }
  const origin = `${parsed.protocol}//${parsed.host}`;
  const path = parsed.pathname.replace(/\/+$/, "");
  if (path === "" || path === "/") {
    return { origin, explicitEndpoint: null, project: null };
  }
  if (path === "/mcp") {
    return { origin, explicitEndpoint: `${origin}/mcp`, project: null };
  }
  const mcpSlug = /^\/mcp\/([^/]+)$/.exec(path);
  if (mcpSlug) {
    let decoded = mcpSlug[1];
    try { decoded = decodeURIComponent(mcpSlug[1]); } catch { /* keep raw */ }
    return { origin, explicitEndpoint: null, project: decoded };
  }
  const gitRemote = parseGitRemoteUrl(rawUrl);
  if (gitRemote) {
    return { origin: gitRemote.origin, explicitEndpoint: null, project: gitRemote.project };
  }
  return { origin, explicitEndpoint: `${origin}${path}`, project: null };
}

/**
 * Parse `git remote -v` lines and pick the `alcoven` remote first, else any remote matching /git/<slug>.
 */
export function pickAlcovenRemote(remoteOutput) {
  const candidates = [];
  const seen = new Set();
  for (const line of String(remoteOutput ?? "").split(/\r?\n/)) {
    const m = /^(\S+)\s+(\S+)\s+\((fetch|push)\)\s*$/.exec(line.trim());
    if (!m) continue;
    const [, name, url] = m;
    const key = `${name}\t${url}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const parsed = parseGitRemoteUrl(url);
    if (parsed) candidates.push({ name, url, ...parsed });
  }
  return candidates.find((c) => c.name === "alcoven") ?? candidates[0] ?? null;
}

export function detectGitRemote(cwd = process.cwd()) {
  try {
    const out = execFileSync("git", ["remote", "-v"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      env: GIT_ENV,
      timeout: 3000,
    });
    return pickAlcovenRemote(out);
  } catch {
    return null;
  }
}

export function readTokenFile(tokenPath) {
  if (!tokenPath || !existsSync(tokenPath)) return null;
  let raw;
  try {
    raw = readFileSync(tokenPath, "utf8").trim();
  } catch {
    return null;
  }
  if (!raw) return null;
  if (raw.startsWith("{")) {
    try {
      const parsed = JSON.parse(raw);
      const token = parsed.token ?? parsed.access_token ?? "";
      return typeof token === "string" && token.trim() ? token.trim() : null;
    } catch {
      return null;
    }
  }
  const firstLine = raw.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
  return firstLine || null;
}

/**
 * Ask git's configured credential helper (macOS Keychain, libsecret, credential-store, etc.)
 * for the stored Alcoven password/token for this origin, never prompting interactively.
 */
export function readGitCredential(origin, { cwd = process.cwd() } = {}) {
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    return null;
  }
  const protocol = parsed.protocol.replace(/:$/, "");
  const input = `protocol=${protocol}\nhost=${parsed.host}\n\n`;
  try {
    const out = execFileSync("git", ["credential", "fill"], {
      cwd,
      input,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "ignore"],
      env: GIT_ENV,
      timeout: 5000,
    });
    for (const line of out.split(/\r?\n/)) {
      if (line.startsWith("password=")) {
        const value = line.slice("password=".length).trim();
        if (value) return value;
      }
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Resolve server origin only (zero-auth path for public Commons reads).
 * Precedence: --url -> ALCOVEN_URL -> git remote origin -> https://app.alcoven.co.
 */
export function resolveOrigin(flags = {}, options = {}) {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const detectRemote = options.detectRemote ?? detectGitRemote;

  const rawUrl = flags.url ?? env.ALCOVEN_URL ?? null;
  if (rawUrl) return parseServerUrl(rawUrl).origin;
  return detectRemote(cwd)?.origin ?? DEFAULT_ORIGIN;
}

/**
 * Resolve full CLI connection configuration without logging or printing secrets.
 */
export function resolveConfig(flags = {}, options = {}) {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? homedir();
  const detectRemote = options.detectRemote ?? detectGitRemote;
  const credentialReader = options.readGitCredential ?? readGitCredential;

  const remote = detectRemote(cwd);
  const rawUrl = flags.url ?? env.ALCOVEN_URL ?? null;
  const parsedUrl = rawUrl ? parseServerUrl(rawUrl) : null;

  const origin = parsedUrl?.origin ?? remote?.origin ?? DEFAULT_ORIGIN;
  const flagProject = flags.project ? String(flags.project).trim() || null : null;
  const envProject = env.ALCOVEN_PROJECT ? String(env.ALCOVEN_PROJECT).trim() || null : null;
  const project =
    flagProject ??
    (flags.url ? parsedUrl?.project : null) ??
    envProject ??
    parsedUrl?.project ??
    remote?.project ??
    null;

  let endpoint;
  let passProjectArg = false;
  if (parsedUrl?.explicitEndpoint) {
    endpoint = parsedUrl.explicitEndpoint;
    passProjectArg = Boolean(project) && parsedUrl.explicitEndpoint.endsWith("/mcp");
  } else if (project) {
    endpoint = `${origin}/mcp/${encodeURIComponent(project)}`;
  } else {
    endpoint = `${origin}/mcp`;
  }

  let token = null;
  let tokenSource = null;
  if (flags.token && String(flags.token).trim()) {
    token = String(flags.token).trim();
    tokenSource = "flag";
  } else if (env.ALCOVEN_TOKEN && String(env.ALCOVEN_TOKEN).trim()) {
    token = String(env.ALCOVEN_TOKEN).trim();
    tokenSource = "env";
  } else {
    const fileToken = readTokenFile(join(homeDir, ".config", "alcoven", "token"));
    if (fileToken) {
      token = fileToken;
      tokenSource = "file";
    } else {
      const credToken = credentialReader(origin, { cwd });
      if (credToken) {
        token = credToken;
        tokenSource = "git-credential";
      }
    }
  }

  return { origin, endpoint, project, passProjectArg, token, tokenSource };
}
