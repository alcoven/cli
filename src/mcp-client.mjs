// Streamable HTTP MCP client for Alcoven (/mcp or /mcp/<slug>).
// Zero dependencies: uses built-in Node 20+ fetch, handles both stateless JSON and SSE responses,
// carries Mcp-Session-Id when returned, and never prints or leaks bearer tokens.

import { VERSION } from "./config.mjs";

const DEFAULT_PROTOCOL_VERSION = "2025-06-18";
// Tools with `project: false` in alcoven-core (and public Commons MCP tools) that do not accept a `project` argument.
export const PROJECTLESS_TOOLS = new Set([
  "create_project",
  "list_teams",
  "create_team",
  "commons",
  "commons_overview",
  "commons_communities",
  "commons_read_community",
  "commons_search",
  "commons_read_thread",
  "commons_modlog",
  "commons_projects",
  "commons_read_project",
  "commons_pack",
  "commons_credits",
  "commons_set_handle",
  "commons_create_community",
  "commons_post",
  "commons_reply",
  "commons_vote",
  "commons_verify",
  "commons_accept_answer",
  "commons_mark_helpful",
  "commons_moderate",
  "commons_report",
  "commons_subscribe",
  "commons_publish_project",
]);

export class McpError extends Error {
  constructor(message, { status = null, code = null } = {}) {
    super(message);
    this.name = "McpError";
    this.status = status;
    this.code = code;
  }
}

/**
 * Parse a text/event-stream body into JSON-RPC message objects.
 */
export function parseSse(body) {
  const messages = [];
  const blocks = String(body ?? "").split(/\r?\n\r?\n/);
  for (const block of blocks) {
    const dataLines = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("data:")) {
        const value = line.slice(5);
        dataLines.push(value.startsWith(" ") ? value.slice(1) : value);
      }
    }
    if (!dataLines.length) continue;
    const raw = dataLines.join("\n").trim();
    if (!raw || raw === "[DONE]") continue;
    try {
      messages.push(JSON.parse(raw));
    } catch {
      // Ignore non-JSON SSE keepalives or comments.
    }
  }
  return messages;
}

function pickRpcMessage(parsed, expectedId) {
  const list = Array.isArray(parsed) ? parsed : [parsed];
  const byId = list.find((m) => m && typeof m === "object" && m.id === expectedId);
  if (byId) return byId;
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i];
    if (m && typeof m === "object" && ("result" in m || "error" in m)) return m;
  }
  return null;
}

async function readRpcResponse(res, expectedId, endpoint) {
  const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
  const raw = await res.text();

  if (!res.ok) {
    let detail = "";
    try {
      const errJson = JSON.parse(raw);
      detail = errJson.error_description || errJson.error?.message || (typeof errJson.error === "string" ? errJson.error : "") || errJson.message || "";
    } catch {
      detail = raw.trim().slice(0, 240);
    }
    if (res.status === 401) {
      throw new McpError(
        `Authentication failed (401) at ${endpoint}${detail ? `: ${detail}` : ""}. ` +
        `Check ALCOVEN_TOKEN, ~/.config/alcoven/token, or run "git fetch alcoven" to refresh your git credentials.`,
        { status: 401 },
      );
    }
    if (res.status === 403) {
      throw new McpError(
        `Access denied (403) at ${endpoint}${detail ? `: ${detail}` : ""}. ` +
        `Your token may be read-only or lack access to this project.`,
        { status: 403 },
      );
    }
    throw new McpError(
      `MCP request failed (${res.status} ${res.statusText || "Error"}) at ${endpoint}${detail ? `: ${detail}` : ""}.`,
      { status: res.status },
    );
  }

  let msg = null;
  if (contentType.includes("text/event-stream") || /^(?:event:|data:)/m.test(raw.trimStart())) {
    msg = pickRpcMessage(parseSse(raw), expectedId);
  } else if (raw.trim()) {
    try {
      msg = pickRpcMessage(JSON.parse(raw), expectedId);
    } catch {
      throw new McpError(`Invalid JSON response from ${endpoint}.`);
    }
  }

  if (!msg) {
    throw new McpError(`Empty MCP response from ${endpoint}.`);
  }
  if (msg.error) {
    const message = msg.error.message || JSON.stringify(msg.error);
    throw new McpError(`MCP error${msg.error.code !== undefined ? ` (${msg.error.code})` : ""}: ${message}`, {
      code: msg.error.code ?? null,
    });
  }
  return msg.result;
}

async function postRpc(fetchImpl, endpoint, headers, payload) {
  let res;
  try {
    res = await fetchImpl(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    });
  } catch (err) {
    const reason = err?.cause?.message || err?.message || String(err);
    throw new McpError(`Could not reach ${endpoint}: ${reason}`);
  }
  return res;
}

/**
 * Perform Streamable HTTP MCP initialize + tools/call against an Alcoven endpoint.
 */
export async function callMcpTool({
  endpoint,
  token,
  name,
  args = {},
  project = null,
  passProjectArg = false,
  clientVersion = VERSION,
  fetchImpl = globalThis.fetch,
}) {
  if (!token) {
    throw new McpError(
      `No Alcoven token found for ${endpoint}. ` +
      `Pass --token, set ALCOVEN_TOKEN, save your alc_... token to ~/.config/alcoven/token, or sign in via git credentials.`,
    );
  }

  const baseHeaders = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "User-Agent": `alcoven-cli/${clientVersion}`,
  };

  // 1. Lightweight initialize handshake.
  const initRes = await postRpc(fetchImpl, endpoint, baseHeaders, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: DEFAULT_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "alcoven-cli", version: clientVersion },
    },
  });

  const sessionId = initRes.headers.get("mcp-session-id");
  const initResult = await readRpcResponse(initRes, 1, endpoint);
  const protocolVersion =
    typeof initResult?.protocolVersion === "string" && initResult.protocolVersion
      ? initResult.protocolVersion
      : DEFAULT_PROTOCOL_VERSION;

  // 2. Call the requested tool.
  const callHeaders = {
    ...baseHeaders,
    "MCP-Protocol-Version": protocolVersion,
    ...(sessionId ? { "Mcp-Session-Id": sessionId } : {}),
  };

  const finalArgs = { ...args };
  if (passProjectArg && project && !("project" in finalArgs) && !PROJECTLESS_TOOLS.has(name)) {
    finalArgs.project = project;
  }

  const callRes = await postRpc(fetchImpl, endpoint, callHeaders, {
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: {
      name,
      arguments: finalArgs,
    },
  });

  return readRpcResponse(callRes, 2, endpoint);
}

/**
 * Format an MCP tool result for either --json (structuredContent fallback to raw result) or human/agent text.
 */
export function formatToolResult(result, { json = false } = {}) {
  if (json) {
    const payload = result && typeof result === "object" && result.structuredContent !== undefined
      ? result.structuredContent
      : result;
    return JSON.stringify(payload, null, 2);
  }
  if (result && Array.isArray(result.content)) {
    const texts = result.content
      .filter((part) => part && part.type === "text" && typeof part.text === "string")
      .map((part) => part.text);
    if (texts.length) return texts.join("\n\n");
  }
  return JSON.stringify(result?.structuredContent ?? result ?? {}, null, 2);
}
