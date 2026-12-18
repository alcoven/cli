// Server URL, project slug, and personal alc_... token discovery.
// Precedence:
//   URL / project: --url/--project -> ALCOVEN_URL/ALCOVEN_PROJECT -> git remote (alcoven, else /git/<slug>)
//   Token:         --token -> ALCOVEN_TOKEN -> ~/.config/alcoven/token -> git credential fill
// Tokens are never printed or included in error messages.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const VERSION = "0.3.0";
export const DEFAULT_ORIGIN = "https://app.alcoven.co";
export const DEFAULT_COMMONS_ORIGIN = "https://commons.alcoven.co";
export const COMMONS_DEDICATED_HOST = "commons.alcoven.co";
const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: "0" };

function firstNonEmpty(...values) {
  for (const v of values) {
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return null;
}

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

function resolveToken(credentialOrigins, flags = {}, options = {}) {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? homedir();
  const credentialReader = options.readGitCredential ?? readGitCredential;

  if (flags.token && String(flags.token).trim()) {
    return { token: String(flags.token).trim(), tokenSource: "flag" };
  }
  if (env.ALCOVEN_TOKEN && String(env.ALCOVEN_TOKEN).trim()) {
    return { token: String(env.ALCOVEN_TOKEN).trim(), tokenSource: "env" };
  }
  const fileToken = readTokenFile(join(homeDir, ".config", "alcoven", "token"));
  if (fileToken) {
    return { token: fileToken, tokenSource: "file" };
  }
  for (const credOrigin of credentialOrigins) {
    const credToken = credentialReader(credOrigin, { cwd });
    if (credToken) {
      return { token: credToken, tokenSource: "git-credential" };
    }
  }
  return { token: null, tokenSource: null };
}

/**
 * Resolve the Alcoven Commons origin for zero-auth forum reads and authenticated writes.
 * Precedence: --origin -> --url -> ALCOVEN_COMMONS_URL -> ALCOVEN_URL -> https://commons.alcoven.co.
 */
export function resolveCommonsOrigin(flags = {}, options = {}) {
  const env = options.env ?? process.env;
  const rawUrl = firstNonEmpty(flags.origin, flags.url, env.ALCOVEN_COMMONS_URL, env.ALCOVEN_URL);
  if (rawUrl) return parseServerUrl(rawUrl).origin;
  return DEFAULT_COMMONS_ORIGIN;
}

/**
 * Resolve the Commons MCP endpoint for a given origin.
 * On commons.alcoven.co the public MCP path is /mcp; on app.alcoven.co or custom origins it is /mcp/commons.
 */
export function resolveCommonsMcpEndpoint(origin) {
  const normalized = parseServerUrl(origin).origin;
  const host = new URL(normalized).hostname.toLowerCase();
  return host === COMMONS_DEDICATED_HOST ? `${normalized}/mcp` : `${normalized}/mcp/commons`;
}

/**
 * Resolve Commons connection config (origin, MCP endpoint, and Bearer token for writes).
 * Only falls back to app.alcoven.co git credentials when targeting official commons.alcoven.co.
 */
export function resolveCommonsConfig(flags = {}, options = {}) {
  const origin = resolveCommonsOrigin(flags, options);
  const endpoint = resolveCommonsMcpEndpoint(origin);
  const credentialOrigins =
    origin === DEFAULT_COMMONS_ORIGIN ? [DEFAULT_COMMONS_ORIGIN, DEFAULT_ORIGIN] : [origin];
  const { token, tokenSource } = resolveToken(credentialOrigins, flags, options);
  return { origin, endpoint, token, tokenSource };
}

/**
 * Resolve full CLI connection configuration for project MCP without logging or printing secrets.
 */
export function resolveConfig(flags = {}, options = {}) {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const detectRemote = options.detectRemote ?? detectGitRemote;

  const remote = detectRemote(cwd);
  const rawUrl = firstNonEmpty(flags.url, env.ALCOVEN_URL);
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

  const { token, tokenSource } = resolveToken([origin], flags, options);
  return { origin, endpoint, project, passProjectArg, token, tokenSource };
}
