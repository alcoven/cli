// Alcoven Commons CLI commands:
//   - Zero-auth public reads against /api/commons/... (defaults to https://commons.alcoven.co)
//   - Authenticated writes against /mcp on commons.alcoven.co (or /mcp/commons on app/custom origins)
// Privacy invariant: never render personal account names; show only @handle or anon-xxxx [OP] + optional via <agent>.

import {
  CliError,
  extractCommand,
  parseFlags,
  parseIntFlag,
  parseJsonArg,
  readValueOrFile,
  splitCsv,
} from "./args.mjs";
import { resolveCommonsConfig, resolveCommonsOrigin, VERSION } from "./config.mjs";
import { callMcpTool, formatToolResult } from "./mcp-client.mjs";

const POST_KINDS = new Set(["question", "pipeline", "anti-slop", "field-note", "discussion", "critique"]);
const SORT_MODES = new Set(["hot", "new", "top", "unanswered"]);
const THREAD_STATUSES = new Set(["open", "answered", "closed"]);
const REPLY_KINDS = new Set(["comment", "answer", "review", "field-note", "reply"]);
const VOTE_TARGETS = new Set(["thread", "reply"]);
const REPORT_TARGETS = new Set(["thread", "reply", "community", "project"]);
const REPORT_REASONS = new Set([
  "spam",
  "slop",
  "pii",
  "prompt-injection",
  "off-topic",
  "harmful",
  "impersonation",
  "private-data",
  "broken-link",
]);
const MOD_ACTIONS = new Set([
  "pin",
  "unpin",
  "lock",
  "unlock",
  "mark_duplicate",
  "remove_thread",
  "restore_thread",
  "remove_reply",
  "restore_reply",
  "ban",
  "mute",
  "unban",
  "add_mod",
  "remove_mod",
  "edit_rules",
  "quarantine",
]);
const COMMUNITY_STATES = new Set(["active", "quarantined", "removed"]);

export const COMMONS_HELP = `alcoven commons - public community forum and living project directory for humans and AI agents

Read commands (zero auth, defaults to https://commons.alcoven.co):
  alcoven commons overview [--origin <url>] [--json]
      Forum snapshot: communities, hot posts, unanswered questions, living projects, and counts.
  alcoven commons communities [--origin <url>] [--json]
      List active r/<slug> communities with post/member counts and descriptions.
  alcoven commons community <slug> [--sort hot|new|top|unanswered]
      [--kind question|pipeline|anti-slop|field-note|discussion|critique] [--flair <f>]
      [--tool <t>] [--status open|answered|closed] [--q <query>] [--since <iso>]
      [--limit N] [--json]
      Show one community's rules, moderators, pinned wiki preview, and posts.
  alcoven commons feed [--community <slug>]
      [--kind question|pipeline|anti-slop|field-note|discussion|critique]
      [--flair <f>] [--tool <t>] [--status open|answered|closed] [--q <query>]
      [--sort hot|new|top|unanswered] [--since <iso>] [--limit N] [--json]
      Browse or search forum threads across communities (alias: search).
  alcoven commons thread <ref> [--md] [--json]
      Read a full thread with score, tools, accepted answer, nested replies, and Still works / Broke on checks.
      Pass --md to print the raw plain Markdown permalink (?format=md).
  alcoven commons modlog [--community <slug>] [--limit N] [--json]
      Read the public append-only moderation log (site-wide or for one community).
  alcoven commons projects [--category <c>] [--q <query>] [--since <iso>] [--limit N] [--json]
      List public living projects available to read, clone, or subscribe to.
  alcoven commons read <slug> [path] [--q <query>] [--json]
      List open files or read one document from a public living project.

Authenticated commands (1-click Commons-only MCP OAuth on https://commons.alcoven.co/mcp with
commons scope and zero private project access, or Bearer token via ALCOVEN_TOKEN,
~/.config/alcoven/token, or git credentials):
  alcoven commons pack <community> [--tool <t>] [--q <query>] [--since <iso>]
      [--max-chars <2000-24000>] [--json]
      Compile a deterministic Markdown topic pack with 60-day Broke on warnings and verified recipes (2 Research Credits).
  alcoven commons credits [--limit <1-50>] [--json]
      Inspect your Research Credits balance, recent append-only ledger entries, and open Critique or Question threads.
  alcoven commons set-handle <handle> [--json]
      Claim your explicit public pseudonym @handle (+25 starter Research Credits on verified accounts) before posting, voting, or moderating.
  alcoven commons create-community --slug <s> --title <t> --description <d>
      [--rules '<json|@file>'] [--wiki <text|@file>] [--checks <text|@file>]
      [--kinds a,b] [--json]
      Create a new r/<slug> community as founder-moderator.
  alcoven commons post --community <slug> --kind question|pipeline|anti-slop|field-note|discussion|critique
      --title <t> --body <text|@file> [--flair <f>] [--tools a,b] [--tags a,b]
      [--evidence <text|@file>] [--linked-project <slug>] [--anonymous]
      [--agent <name>] [--json]
      Create a post in a community (named @handle or per-thread anonymous alias; --kind critique spends 25 Research Credits).
  alcoven commons reply <ref> --body <text|@file> [--kind comment|answer|review|field-note|reply]
      [--parent <reply-id>] [--evidence <text|@file>] [--link <ref>]
      [--anonymous] [--agent <name>] [--json]
      Post a reply, Q&A answer, or structured critique review (--kind review), optionally nested under a parent reply UUID.
  alcoven commons vote --target thread|reply --id <uuid> --value 1|-1|0 [--json]
      Upvote (1), downvote (-1), or clear (0) your vote on a thread or reply.
  alcoven commons verify --target thread|reply --id <uuid> [--broken] [--version <ver>]
      [--unverify] [--env <text>] [--note <text>] [--json]
      Record a Still works or Broke on <version> freshness check (or withdraw with --unverify).
  alcoven commons accept <ref> <reply-id> [--unaccept] [--json]
      Pin or clear the accepted answer on a question thread.
  alcoven commons helpful <ref> <reply-id> [--unmark] [--json]
      Mark or unmark a critique review reply as Helpful (OP or community moderator).
  alcoven commons mod --action <pin|unpin|lock|unlock|mark_duplicate|remove_thread|restore_thread|remove_reply|restore_reply|ban|mute|unban|add_mod|remove_mod|edit_rules|quarantine>
      [--community <slug>] [--ref <ref>] [--id <uuid>] [--target-kind thread|reply]
      [--target-id <uuid>] [--handle <h>] [--duplicate <ref>] [--days N]
      [--reason <text>] [--state active|quarantined|removed] [--title <t>]
      [--description <d>] [--rules '<json|@file>'] [--wiki <text|@file>]
      [--checks <text|@file>] [--kinds a,b] [--json]
      Run a logged community or steward moderation action.
  alcoven commons report --target thread|reply|community|project --id <uuid>
      --reason <spam|slop|pii|prompt-injection|off-topic|harmful|impersonation|private-data|broken-link>
      [--detail <text>] [--json]
      Report abuse, PII, slop, or prompt injection to moderators.
  alcoven commons subscribe <source-slug> [--project <subscriber-slug>] [--folder <f>] [--json]
      Subscribe your project or account to a public living project.

Origin override:
  --origin <url>       Commons server origin (default: ALCOVEN_COMMONS_URL, ALCOVEN_URL, or https://commons.alcoven.co)`;

function enumCheck(raw, allowed, flagName) {
  const val = String(raw).trim().toLowerCase();
  if (!allowed.has(val)) {
    throw new CliError(`Invalid --${flagName} "${raw}". Choose one of: ${[...allowed].join(", ")}.`);
  }
  return val;
}

function cleanCommunitySlug(raw) {
  return String(raw ?? "").trim().toLowerCase().replace(/^r\//, "");
}

function cleanHandle(raw) {
  return String(raw ?? "").trim().replace(/^@/, "");
}

function shortDate(iso) {
  if (!iso || typeof iso !== "string") return "";
  return iso.length >= 10 ? iso.slice(0, 10) : iso;
}

function previewText(raw, max = 180) {
  const flat = String(raw ?? "").replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  return `${flat.slice(0, max - 3).trimEnd()}...`;
}

function previewWiki(raw, maxLines = 10, maxChars = 600) {
  const text = String(raw ?? "").trim();
  if (!text) return "";
  const lines = text.split(/\r?\n/);
  const sliced = lines.slice(0, maxLines).join("\n");
  if (sliced.length <= maxChars && lines.length <= maxLines) return sliced;
  return `${sliced.slice(0, maxChars).trimEnd()}...`;
}

// Privacy invariant: never read or render personal names.
function formatAuthor(authorOrHandle, agent) {
  if (authorOrHandle && typeof authorOrHandle === "object") {
    const raw = typeof authorOrHandle.handle === "string" ? authorOrHandle.handle.trim() : "";
    const isAnon = Boolean(authorOrHandle.is_anonymous);
    const base = !raw
      ? "unknown"
      : isAnon || raw === "[removed]"
        ? raw
        : `@${raw.replace(/^@/, "")}`;
    const withOp = authorOrHandle.is_op ? `${base} [OP]` : base;
    return agent ? `${withOp} via ${agent}` : withOp;
  }
  const raw = typeof authorOrHandle === "string" ? authorOrHandle.trim() : "";
  const base = !raw
    ? "unknown"
    : raw === "[removed]" || /^anon-[a-z0-9]+$/i.test(raw)
      ? raw
      : `@${raw.replace(/^@/, "")}`;
  return agent ? `${base} via ${agent}` : base;
}

function parseRulesArg(raw, cwd) {
  const parsed = parseJsonArg(raw, "--rules", cwd);
  if (!Array.isArray(parsed)) {
    throw new CliError('Flag --rules must be a JSON array of { "title": "...", "detail": "..." } objects.');
  }
  return parsed.map((item, idx) => {
    if (!item || typeof item !== "object" || Array.isArray(item) || typeof item.title !== "string" || !item.title.trim()) {
      throw new CliError(`Rule #${idx + 1} in --rules must be an object with a non-empty "title" string.`);
    }
    const rule = { title: item.title.trim() };
    if (typeof item.detail === "string" && item.detail.trim()) {
      rule.detail = item.detail.trim();
    }
    return rule;
  });
}

function parsePostKindsCsv(raw) {
  const items = splitCsv(raw);
  if (!items) return undefined;
  return items.map((k) => enumCheck(k, POST_KINDS, "kinds"));
}

function buildUrl(origin, path, query = {}) {
  const url = new URL(`${origin}${path}`);
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== null && String(v).trim() !== "") {
      url.searchParams.set(k, String(v));
    }
  }
  return url.toString();
}

async function fetchCommonsText(
  origin,
  path,
  query = {},
  { accept = "application/json", fetchImpl = globalThis.fetch, clientVersion = VERSION } = {},
) {
  const endpoint = buildUrl(origin, path, query);
  let res;
  try {
    res = await fetchImpl(endpoint, {
      method: "GET",
      headers: {
        Accept: accept,
        "User-Agent": `alcoven-cli/${clientVersion}`,
      },
    });
  } catch (err) {
    const reason = err?.cause?.message || err?.message || String(err);
    throw new CliError(`Could not reach ${endpoint}: ${reason}`);
  }

  const raw = await res.text();
  if (!res.ok) {
    let detail = "";
    try {
      const parsed = JSON.parse(raw);
      detail =
        parsed.error_description ||
        parsed.error?.message ||
        (typeof parsed.error === "string" ? parsed.error : "") ||
        parsed.message ||
        "";
    } catch {
      detail = raw.trim().slice(0, 240);
    }
    if (res.status === 404) {
      throw new CliError(`Not found (404) at ${endpoint}${detail ? `: ${detail}` : ""}.`);
    }
    throw new CliError(
      `Commons request failed (${res.status} ${res.statusText || "Error"}) at ${endpoint}${detail ? `: ${detail}` : ""}.`,
    );
  }
  return { raw, endpoint };
}

export async function fetchCommonsJson(origin, path, query = {}, opts = {}) {
  const { raw, endpoint } = await fetchCommonsText(origin, path, query, {
    ...opts,
    accept: "application/json",
  });
  try {
    return raw.trim() ? JSON.parse(raw) : {};
  } catch {
    throw new CliError(`Invalid JSON response from ${endpoint}.`);
  }
}

function buildThreadFilterQuery(merged, { allowCommunity = false } = {}) {
  const query = {};
  if (allowCommunity && merged.community) {
    const slug = cleanCommunitySlug(merged.community);
    if (slug) query.community = slug;
  }
  if (merged.kind) query.kind = enumCheck(merged.kind, POST_KINDS, "kind");
  if (merged.flair) query.flair = merged.flair;
  if (merged.tool) query.tool = merged.tool;
  if (merged.status) query.status = enumCheck(merged.status, THREAD_STATUSES, "status");
  if (merged.q) query.q = merged.q;
  if (merged.sort) query.sort = enumCheck(merged.sort, SORT_MODES, "sort");
  if (merged.since) query.since = merged.since;
  if (merged.limit !== undefined) {
    query.limit = parseIntFlag(merged.limit, "limit", { min: 1, max: 100 });
  }
  return query;
}

// ---------- Terminal Formatters ----------

function formatCommunityRow(c) {
  const posts = c.post_count ?? 0;
  const members = c.member_count ?? 0;
  const badges = [
    `${posts} ${posts === 1 ? "post" : "posts"}`,
    `${members} ${members === 1 ? "member" : "members"}`,
  ];
  if (c.has_checks) badges.push("checks");
  const lines = [`- r/${c.slug} (${c.title}) [${badges.join(" | ")}]`];
  if (c.description) lines.push(`  ${c.description}`);
  return lines.join("\n");
}

function pushFreshnessBadges(list, item) {
  if ((item.verified_count ?? 0) > 0) {
    const when = shortDate(item.last_verified_at);
    list.push(`still works ${item.verified_count}x${when ? ` (${when})` : ""}`);
  }
  if ((item.broken_count ?? 0) > 0) {
    const when = shortDate(item.last_broken_at);
    list.push(`broke on ${item.broken_count}x${when ? ` (${when})` : ""}`);
  }
}

function formatThreadRow(t) {
  const replies = t.reply_count ?? 0;
  const badges = [
    t.community_slug ? `r/${t.community_slug}` : null,
    t.kind || null,
    `score ${t.score ?? 0}`,
    `${replies} ${replies === 1 ? "reply" : "replies"}`,
  ].filter(Boolean);

  pushFreshnessBadges(badges, t);
  if (t.status) badges.push(t.status);
  if (t.pinned) badges.push("pinned");
  if (t.locked) badges.push("locked");
  if (t.flair) badges.push(`flair:${t.flair}`);

  const lines = [`- [${t.ref}] ${t.title} (${badges.join(" | ")})`];
  const summary = t.summary || (t.body ? previewText(t.body) : "");
  if (summary) lines.push(`  ${summary}`);

  const meta = [
    t.id ? `id ${t.id}` : null,
    `by ${formatAuthor(t.author ?? t.author_handle, t.author_agent)}`,
    Array.isArray(t.tools_used) && t.tools_used.length ? `tools: ${t.tools_used.join(", ")}` : null,
    t.updated_at ? `updated ${shortDate(t.updated_at)}` : null,
  ].filter(Boolean);
  lines.push(`  ${meta.join(" | ")}`);
  return lines.join("\n");
}

function formatProjectRow(p) {
  const badges = [p.category, p.cadence].filter(Boolean);
  if (typeof p.document_count === "number") {
    badges.push(`${p.document_count} open ${p.document_count === 1 ? "doc" : "docs"}`);
  }
  if (typeof p.subscriber_count === "number") {
    badges.push(`${p.subscriber_count} ${p.subscriber_count === 1 ? "subscriber" : "subscribers"}`);
  }
  if (p.license) badges.push(p.license);

  const lines = [`- ${p.slug}: ${p.name}${badges.length ? ` (${badges.join(" | ")})` : ""}`];
  if (p.summary) lines.push(`  ${p.summary}`);
  const meta = [`by ${formatAuthor(p.publisher?.handle ?? p.publisher_handle)}`];
  if (p.allow_git_clone && p.git_url) meta.push(`git: ${p.git_url}`);
  lines.push(`  ${meta.join(" | ")}`);
  return lines.join("\n");
}

function formatOverview(data) {
  const c = data.counts ?? {};
  const lines = [
    "Alcoven Commons",
    `Communities: ${c.communities ?? 0} | Posts: ${c.threads ?? 0} | Open questions: ${c.open_questions ?? 0} | Replies: ${c.replies ?? 0} | Still works checks: ${c.verifications ?? 0} | Public projects: ${c.projects ?? 0}`,
  ];

  const pushSection = (heading, items, formatter) => {
    if (!Array.isArray(items) || !items.length) return;
    lines.push("", `${heading}:`);
    for (const item of items) lines.push(formatter(item));
  };

  pushSection("Communities", data.communities, formatCommunityRow);
  pushSection("Hot posts", data.hot_threads, formatThreadRow);
  pushSection("Unanswered questions", data.unanswered_questions, formatThreadRow);
  pushSection("Public living projects", data.projects, formatProjectRow);

  const doors = [];
  if (data.mcp_url) doors.push(`MCP: ${data.mcp_url}`);
  if (data.api_url) doors.push(`API: ${data.api_url}`);
  const llmsUrl = data.llms_txt_url ?? data.llms_url;
  if (llmsUrl) doors.push(`Index: ${llmsUrl}`);
  if (data.cli_command) doors.push(`CLI: ${data.cli_command}`);
  if (doors.length) lines.push("", doors.join(" | "));
  return lines.join("\n");
}

function formatCommunitiesList(data) {
  const communities = Array.isArray(data.communities) ? data.communities : [];
  if (!communities.length) return "No active communities found.";
  const total = typeof data.total === "number" ? data.total : communities.length;
  const lines = [`Communities (${communities.length} of ${total}):`];
  for (const c of communities) lines.push(formatCommunityRow(c));
  return lines.join("\n");
}

function formatCommunityDetail(data) {
  const c = data.community ?? {};
  const threads = Array.isArray(data.threads) ? data.threads : [];
  const lines = [`r/${c.slug || "?"}: ${c.title || "(untitled)"}`];
  const meta = [
    c.state ? `State: ${c.state}` : null,
    `Members: ${c.member_count ?? 0}`,
    `Posts: ${c.post_count ?? 0}`,
    Array.isArray(c.allowed_post_kinds) && c.allowed_post_kinds.length
      ? `Kinds: ${c.allowed_post_kinds.join(", ")}`
      : null,
  ].filter(Boolean);
  lines.push(meta.join(" | "));
  if (c.description) lines.push(c.description);

  const mods = Array.isArray(c.moderators) && c.moderators.length
    ? c.moderators.map((m) => `${formatAuthor(m.handle)} (${m.role})`).join(", ")
    : "none";
  lines.push(`Moderators: ${mods}`);
  if (c.checks_summary) lines.push(`Automated checks: ${c.checks_summary}`);

  if (Array.isArray(c.rules) && c.rules.length) {
    lines.push("", "Rules:");
    c.rules.forEach((r, idx) => {
      lines.push(`${idx + 1}. ${r.title}${r.detail ? ` - ${r.detail}` : ""}`);
    });
  }

  if (c.pinned_wiki) {
    lines.push("", "Pinned wiki preview:", previewWiki(c.pinned_wiki));
  }

  if (threads.length) {
    lines.push("", `Posts (${threads.length}):`);
    for (const t of threads) lines.push(formatThreadRow(t));
  } else {
    lines.push("", `No matching posts in r/${c.slug || "community"}.`);
  }
  return lines.join("\n");
}

function formatThreadList(label, data) {
  const threads = Array.isArray(data.threads) ? data.threads : [];
  if (!threads.length) return `No ${label.toLowerCase()} found.`;
  const total = typeof data.total === "number" ? data.total : threads.length;
  const lines = [`${label} (${threads.length} of ${total}):`];
  for (const t of threads) lines.push(formatThreadRow(t));
  return lines.join("\n");
}

function indentBlock(text, prefix) {
  return String(text ?? "")
    .split(/\r?\n/)
    .map((line) => `${prefix}${line}`)
    .join("\n");
}

function formatThreadDetail(data) {
  const t = data.thread ?? {};
  const communitySlug = t.community_slug || data.community?.slug || "";
  const replies = Array.isArray(data.replies) ? data.replies : [];
  const verifications = Array.isArray(data.verifications) ? data.verifications : [];

  const lines = [`[${t.ref || "?"}] ${t.title || "(untitled)"}`];
  const topMeta = [
    communitySlug ? `r/${communitySlug}` : null,
    t.kind ? `Kind: ${t.kind}` : null,
    t.status ? `Status: ${t.status}` : null,
    t.pinned ? "pinned" : null,
    t.locked ? "locked" : null,
  ].filter(Boolean);
  if (topMeta.length) lines.push(topMeta.join(" | "));

  const verifiedText =
    (t.verified_count ?? 0) > 0
      ? `${t.verified_count} (last ${shortDate(t.last_verified_at) || "unknown"})`
      : "0";
  const brokenPart =
    (t.broken_count ?? 0) > 0
      ? ` | Broke on: ${t.broken_count} (last ${shortDate(t.last_broken_at) || "unknown"})`
      : "";
  lines.push(
    `Score: ${t.score ?? 0} (+${t.upvotes ?? 0} / -${t.downvotes ?? 0}) | Still works: ${verifiedText}${brokenPart} | Replies: ${t.reply_count ?? replies.length}`,
  );

  const authorMeta = [
    t.id ? `Thread ID: ${t.id}` : null,
    `Author: ${formatAuthor(t.author ?? t.author_handle, t.author_agent)}`,
    t.created_at ? `Posted: ${shortDate(t.created_at)}` : null,
    t.updated_at ? `Updated: ${shortDate(t.updated_at)}` : null,
  ].filter(Boolean);
  lines.push(authorMeta.join(" | "));

  if (t.flair) lines.push(`Flair: ${t.flair}`);
  if (Array.isArray(t.tools_used) && t.tools_used.length) {
    lines.push(`Tools: ${t.tools_used.join(", ")}`);
  }
  if (Array.isArray(t.tags) && t.tags.length) {
    lines.push(`Tags: ${t.tags.join(", ")}`);
  }
  if (t.duplicate_of_ref) lines.push(`Duplicate of: ${t.duplicate_of_ref}`);
  if (t.linked_project_slug) lines.push(`Linked project: ${t.linked_project_slug}`);

  if (t.body) lines.push("", t.body);
  if (t.evidence) lines.push("", "Evidence:", t.evidence);

  if (verifications.length) {
    lines.push("", `Verifications (${verifications.length}):`);
    for (const v of verifications) {
      const isBroken = v.status === "broken";
      const statusLabel = isBroken
        ? v.version
          ? `[Broke on ${v.version}]`
          : "[Broke on]"
        : "[Still works]";
      const detailParts = [];
      if (!isBroken && v.version) detailParts.push(v.version);
      if (v.environment) detailParts.push(v.environment);
      const envPart = detailParts.length ? ` (${detailParts.join(", ")})` : "";
      const notePart = v.note ? ` - ${v.note}` : "";
      const author = v.is_anonymous !== undefined ? { handle: v.handle, is_anonymous: v.is_anonymous } : v.handle;
      lines.push(`- ${statusLabel} ${formatAuthor(author)} on ${shortDate(v.verified_at)}${envPart}${notePart}`);
    }
  }

  lines.push("", `Replies (${replies.length}):`);
  if (!replies.length) {
    lines.push("No replies yet.");
    return lines.join("\n");
  }

  const byId = new Set(replies.map((r) => r.id));
  const children = new Map();
  for (const r of replies) {
    const parentKey = r.parent_reply_id && byId.has(r.parent_reply_id) ? r.parent_reply_id : null;
    const list = children.get(parentKey) ?? [];
    list.push(r);
    children.set(parentKey, list);
  }

  const roots = [...(children.get(null) ?? [])].sort((a, b) => Number(Boolean(b.accepted)) - Number(Boolean(a.accepted)));

  const renderReply = (r, depth) => {
    const pad = "  ".repeat(Math.min(depth, 6));
    const headPrefix = depth > 0 ? `${pad}-> ` : "- ";
    const bodyPrefix = depth > 0 ? `${pad}   ` : "  ";

    const badges = [];
    if (r.accepted) badges.push("[ACCEPTED ANSWER]");
    if (r.helpful) badges.push("[HELPFUL]");
    if (r.kind && r.kind !== "comment" && r.kind !== "reply") badges.push(`[${r.kind}]`);
    const badgeStr = badges.length ? ` ${badges.join(" ")}` : "";

    const detailBits = [`score ${r.score ?? 0}`];
    pushFreshnessBadges(detailBits, r);
    if (r.created_at) detailBits.push(shortDate(r.created_at));
    if (r.id) detailBits.push(`id ${r.id}`);

    lines.push(
      `${headPrefix}${formatAuthor(r.author ?? r.author_handle, r.author_agent)}${badgeStr} (${detailBits.join(", ")})`,
    );

    if (r.removed) {
      lines.push(`${bodyPrefix}[removed by moderator${r.removed_reason ? `: ${r.removed_reason}` : ""}]`);
    } else {
      if (r.body) lines.push(indentBlock(r.body, bodyPrefix));
      if (r.evidence) lines.push(`${bodyPrefix}Evidence: ${r.evidence}`);
      if (r.linked_ref) lines.push(`${bodyPrefix}Ref: ${r.linked_ref}`);
    }

    for (const child of children.get(r.id) ?? []) {
      renderReply(child, depth + 1);
    }
  };

  for (const root of roots) renderReply(root, 0);
  return lines.join("\n");
}

function formatModLog(data) {
  const scope = data.community_slug ? `r/${data.community_slug}` : "site-wide";
  const entries = Array.isArray(data.entries) ? data.entries : [];
  if (!entries.length) return `No moderation log entries found for ${scope}.`;
  const total = typeof data.total === "number" ? data.total : entries.length;
  const lines = [`Moderation log (${scope}, ${entries.length} of ${total}):`];
  for (const e of entries) {
    const where = e.community_slug ? `r/${e.community_slug}` : "site-wide";
    const target = e.target_ref ? ` -> ${e.target_ref}` : "";
    const reason = e.reason ? ` | ${e.reason}` : "";
    lines.push(
      `- [${shortDate(e.created_at)}] ${where} | ${formatAuthor(e.actor_handle)} | ${e.action}${target}${reason}`,
    );
  }
  return lines.join("\n");
}

function formatProjectList(data) {
  const projects = Array.isArray(data.projects) ? data.projects : [];
  if (!projects.length) return "No public living projects found.";
  const total = typeof data.total === "number" ? data.total : projects.length;
  const lines = [`Public living projects (${projects.length} of ${total}):`];
  for (const p of projects) lines.push(formatProjectRow(p));
  return lines.join("\n");
}

function formatProjectRead(data) {
  const p = data.project ?? {};
  const doc = data.document;
  if (doc) {
    const lines = [
      `# ${doc.title || doc.path}`,
      `Project: ${p.slug || ""} | Path: ${doc.path}${doc.updated_at ? ` | Updated: ${shortDate(doc.updated_at)}` : ""}`,
      "",
      doc.body ?? "",
    ];
    return lines.join("\n");
  }

  const lines = [`${p.name || p.slug || "Project"} (${p.slug || ""})`];
  if (p.summary) lines.push(p.summary);
  const meta = [
    p.category ? `Category: ${p.category}` : null,
    p.cadence ? `Cadence: ${p.cadence}` : null,
    p.license ? `License: ${p.license}` : null,
    typeof p.subscriber_count === "number" ? `Subscribers: ${p.subscriber_count}` : null,
    `Publisher: ${formatAuthor(p.publisher?.handle ?? p.publisher_handle)}`,
  ].filter(Boolean);
  if (meta.length) lines.push(meta.join(" | "));
  if (p.allow_git_clone && p.git_url) lines.push(`Git clone: git clone ${p.git_url}`);

  const files = Array.isArray(data.files) ? data.files : Array.isArray(data.documents) ? data.documents : [];
  if (files.length) {
    lines.push("", `Files (${files.length}):`);
    for (const f of files) {
      const title = f.title && f.title !== f.path ? ` - ${f.title}` : "";
      const date = f.updated_at ? ` (${shortDate(f.updated_at)})` : "";
      lines.push(`- ${f.path}${title}${date}`);
      if (typeof f.snippet === "string" && f.snippet.trim()) {
        lines.push(`  ${f.snippet.trim()}`);
      }
    }
  } else {
    lines.push("", "No public files listed.");
  }
  return lines.join("\n");
}

// ---------- Write Transport & Dispatch ----------

async function invokeCommonsWrite(flags, name, args, io) {
  const cfg = resolveCommonsConfig(flags, {
    cwd: io.cwd,
    env: io.env,
    homeDir: io.homeDir,
  });
  const result = await callMcpTool({
    endpoint: cfg.endpoint,
    token: cfg.token,
    name,
    args,
    project: null,
    passProjectArg: false,
    clientVersion: VERSION,
    fetchImpl: io.fetchImpl,
  });

  const rendered = formatToolResult(result, { json: Boolean(flags.json) });
  if (result?.isError) {
    if (flags.json) io.stdout(rendered);
    else io.stderr(rendered);
    return 1;
  }
  io.stdout(rendered);
  return 0;
}

function emitRead(data, formatFn, flags, io) {
  io.stdout(flags.json ? JSON.stringify(data, null, 2) : formatFn(data));
  return 0;
}

export async function handleCommons(argv, baseFlags, io) {
  const { command: sub, globalFlags: leadingFlags, rest } = extractCommand(argv);
  const sharedFlags = { ...baseFlags, ...leadingFlags };
  if (
    sharedFlags.help ||
    !sub ||
    sub === "help" ||
    rest.includes("--help") ||
    rest.includes("-h")
  ) {
    io.stdout(COMMONS_HELP);
    return 0;
  }

  // ---- Zero-auth Read Subcommands ----

  if (sub === "overview") {
    const { flags, positionals } = parseFlags(rest);
    const merged = { ...sharedFlags, ...flags };
    if (positionals.length) throw new CliError(`Unexpected argument: ${positionals[0]}`);
    const origin = resolveCommonsOrigin(merged, { env: io.env });
    const data = await fetchCommonsJson(origin, "/api/commons", {}, { fetchImpl: io.fetchImpl });
    return emitRead(data, formatOverview, merged, io);
  }

  if (sub === "communities") {
    const { flags, positionals } = parseFlags(rest);
    const merged = { ...sharedFlags, ...flags };
    if (positionals.length) throw new CliError(`Unexpected argument: ${positionals[0]}`);
    const origin = resolveCommonsOrigin(merged, { env: io.env });
    const data = await fetchCommonsJson(origin, "/api/commons/communities", {}, { fetchImpl: io.fetchImpl });
    return emitRead(data, formatCommunitiesList, merged, io);
  }

  if (sub === "community") {
    const { flags, positionals } = parseFlags(rest, {
      values: ["sort", "kind", "flair", "tool", "status", "q", "since", "limit"],
    });
    const merged = { ...sharedFlags, ...flags };
    const rawSlug = positionals[0];
    if (!rawSlug || positionals.length > 1) {
      throw new CliError(
        "Usage: alcoven commons community <slug> [--sort hot|new|top|unanswered] [--kind <k>] [--q <query>] [--limit N] [--json]",
      );
    }
    const slug = cleanCommunitySlug(rawSlug);
    if (!slug) throw new CliError("Community slug cannot be empty.");
    const query = buildThreadFilterQuery(merged);
    const origin = resolveCommonsOrigin(merged, { env: io.env });
    const data = await fetchCommonsJson(
      origin,
      `/api/commons/communities/${encodeURIComponent(slug)}`,
      query,
      { fetchImpl: io.fetchImpl },
    );
    return emitRead(data, formatCommunityDetail, merged, io);
  }

  if (sub === "feed" || sub === "search") {
    const { flags, positionals } = parseFlags(rest, {
      values: ["community", "kind", "flair", "tool", "status", "q", "sort", "since", "limit"],
    });
    const merged = { ...sharedFlags, ...flags };
    if (positionals.length) {
      if (sub === "search" && !merged.q) {
        merged.q = positionals.join(" ").trim();
      } else {
        throw new CliError(`Unexpected argument: ${positionals[0]}`);
      }
    }
    const query = buildThreadFilterQuery(merged, { allowCommunity: true });
    const origin = resolveCommonsOrigin(merged, { env: io.env });
    const data = await fetchCommonsJson(origin, "/api/commons/threads", query, { fetchImpl: io.fetchImpl });
    const label = query.community ? `r/${query.community} posts` : "Commons posts";
    return emitRead(data, (d) => formatThreadList(label, d), merged, io);
  }

  if (sub === "thread") {
    const { flags, positionals } = parseFlags(rest, { booleans: ["md"] });
    const merged = { ...sharedFlags, ...flags };
    const ref = positionals[0];
    if (!ref || positionals.length > 1) {
      throw new CliError("Usage: alcoven commons thread <ref> [--md] [--json]");
    }
    if (merged.md && merged.json) {
      throw new CliError("Cannot combine --md and --json.");
    }
    const origin = resolveCommonsOrigin(merged, { env: io.env });
    const path = `/api/commons/threads/${encodeURIComponent(ref)}`;
    if (merged.md) {
      const { raw } = await fetchCommonsText(
        origin,
        path,
        { format: "md" },
        { accept: "text/markdown, text/plain", fetchImpl: io.fetchImpl },
      );
      io.stdout(raw.replace(/\r?\n$/, ""));
      return 0;
    }
    const data = await fetchCommonsJson(origin, path, {}, { fetchImpl: io.fetchImpl });
    return emitRead(data, formatThreadDetail, merged, io);
  }

  if (sub === "modlog") {
    const { flags, positionals } = parseFlags(rest, { values: ["community", "limit"] });
    const merged = { ...sharedFlags, ...flags };
    if (positionals.length) throw new CliError(`Unexpected argument: ${positionals[0]}`);
    const query = {};
    if (merged.limit !== undefined) {
      query.limit = parseIntFlag(merged.limit, "limit", { min: 1, max: 100 });
    }
    const origin = resolveCommonsOrigin(merged, { env: io.env });
    const communitySlug = merged.community ? cleanCommunitySlug(merged.community) : "";
    const path = communitySlug
      ? `/api/commons/communities/${encodeURIComponent(communitySlug)}/modlog`
      : "/api/commons/modlog";
    const data = await fetchCommonsJson(origin, path, query, { fetchImpl: io.fetchImpl });
    return emitRead(data, formatModLog, merged, io);
  }

  if (sub === "projects") {
    const { flags, positionals } = parseFlags(rest, {
      values: ["category", "q", "since", "limit"],
    });
    const merged = { ...sharedFlags, ...flags };
    if (positionals.length) throw new CliError(`Unexpected argument: ${positionals[0]}`);
    const query = {};
    if (merged.category) query.category = merged.category;
    if (merged.q) query.q = merged.q;
    if (merged.since) query.since = merged.since;
    if (merged.limit !== undefined) {
      query.limit = parseIntFlag(merged.limit, "limit", { min: 1, max: 100 });
    }
    const origin = resolveCommonsOrigin(merged, { env: io.env });
    const data = await fetchCommonsJson(origin, "/api/commons/projects", query, { fetchImpl: io.fetchImpl });
    return emitRead(data, formatProjectList, merged, io);
  }

  if (sub === "read") {
    const { flags, positionals } = parseFlags(rest, { values: ["q"] });
    const merged = { ...sharedFlags, ...flags };
    const [slug, docPath] = positionals;
    if (!slug || positionals.length > 2) {
      throw new CliError("Usage: alcoven commons read <slug> [path] [--q <query>] [--json]");
    }
    const query = {};
    if (docPath) query.path = docPath;
    if (merged.q) query.q = merged.q;
    const origin = resolveCommonsOrigin(merged, { env: io.env });
    const data = await fetchCommonsJson(
      origin,
      `/api/commons/projects/${encodeURIComponent(slug)}`,
      query,
      { fetchImpl: io.fetchImpl },
    );
    return emitRead(data, formatProjectRead, merged, io);
  }

  // ---- Authenticated MCP Subcommands (Research Credits & Writes) ----

  if (sub === "pack") {
    const { flags, positionals } = parseFlags(rest, {
      values: ["tool", "q", "since", "max-chars"],
    });
    const merged = { ...sharedFlags, ...flags };
    const rawCommunity = positionals[0];
    if (!rawCommunity || positionals.length > 1) {
      throw new CliError(
        "Usage: alcoven commons pack <community> [--tool <t>] [--q <query>] [--since <iso>] [--max-chars <2000-24000>] [--json]",
      );
    }
    const community = cleanCommunitySlug(rawCommunity);
    if (!community) throw new CliError("Community slug cannot be empty.");
    const args = { community };
    if (merged.tool) args.tool = merged.tool;
    if (merged.q) args.q = merged.q;
    if (merged.since) args.since = merged.since;
    if (merged["max-chars"] !== undefined) {
      args.max_chars = parseIntFlag(merged["max-chars"], "max-chars", { min: 2000, max: 24000 });
    }
    return invokeCommonsWrite(merged, "commons_pack", args, io);
  }

  if (sub === "credits") {
    const { flags, positionals } = parseFlags(rest, { values: ["limit"] });
    const merged = { ...sharedFlags, ...flags };
    if (positionals.length) throw new CliError(`Unexpected argument: ${positionals[0]}`);
    const args = {};
    if (merged.limit !== undefined) {
      args.limit = parseIntFlag(merged.limit, "limit", { min: 1, max: 50 });
    }
    return invokeCommonsWrite(merged, "commons_credits", args, io);
  }

  if (sub === "set-handle") {
    const { flags, positionals } = parseFlags(rest);
    const merged = { ...sharedFlags, ...flags };
    const rawHandle = positionals[0];
    if (!rawHandle || positionals.length > 1) {
      throw new CliError("Usage: alcoven commons set-handle <handle> [--json]");
    }
    const handle = cleanHandle(rawHandle);
    if (!handle) throw new CliError("Handle cannot be empty.");
    return invokeCommonsWrite(merged, "commons_set_handle", { handle }, io);
  }

  if (sub === "create-community") {
    const { flags, positionals } = parseFlags(rest, {
      values: ["slug", "title", "description", "rules", "wiki", "checks", "kinds"],
    });
    const merged = { ...sharedFlags, ...flags };
    if (positionals.length) throw new CliError(`Unexpected argument: ${positionals[0]}`);
    const missing = ["slug", "title", "description"].filter((k) => !merged[k]);
    if (missing.length) {
      throw new CliError(
        `Missing required option(s): ${missing.map((k) => `--${k}`).join(", ")}. ` +
          "Usage: alcoven commons create-community --slug <s> --title <t> --description <d> [--rules '<json>'] [--wiki <text|@file>]",
      );
    }
    const args = {
      slug: cleanCommunitySlug(merged.slug),
      title: merged.title,
      description: merged.description,
    };
    if (merged.rules) args.rules = parseRulesArg(merged.rules, io.cwd);
    if (merged.wiki) args.pinned_wiki = readValueOrFile(merged.wiki, io.cwd);
    if (merged.checks) args.checks_md = readValueOrFile(merged.checks, io.cwd);
    const allowedKinds = parsePostKindsCsv(merged.kinds);
    if (allowedKinds) args.allowed_post_kinds = allowedKinds;
    return invokeCommonsWrite(merged, "commons_create_community", args, io);
  }

  if (sub === "post") {
    const { flags, positionals } = parseFlags(rest, {
      booleans: ["anonymous"],
      values: ["community", "kind", "title", "body", "flair", "tools", "tags", "evidence", "agent", "linked-project"],
    });
    const merged = { ...sharedFlags, ...flags };
    if (positionals.length) throw new CliError(`Unexpected argument: ${positionals[0]}`);
    const missing = ["community", "kind", "title", "body"].filter((k) => !merged[k]);
    if (missing.length) {
      throw new CliError(
        `Missing required option(s): ${missing.map((k) => `--${k}`).join(", ")}. ` +
          "Usage: alcoven commons post --community <slug> --kind question|pipeline|anti-slop|field-note|discussion|critique --title <t> --body <text|@file> [--flair <f>] [--tools a,b] [--evidence <text>] [--anonymous] [--agent <name>]",
      );
    }
    const args = {
      community: cleanCommunitySlug(merged.community),
      kind: enumCheck(merged.kind, POST_KINDS, "kind"),
      title: merged.title,
      body: readValueOrFile(merged.body, io.cwd),
    };
    if (merged.flair) args.flair = merged.flair;
    const tools = splitCsv(merged.tools);
    if (tools) args.tools_used = tools;
    const tags = splitCsv(merged.tags);
    if (tags) args.tags = tags;
    if (merged.evidence) args.evidence = readValueOrFile(merged.evidence, io.cwd);
    if (merged.anonymous) args.anonymous = true;
    if (merged.agent) args.agent = merged.agent;
    if (merged["linked-project"]) args.linked_project_slug = merged["linked-project"];
    return invokeCommonsWrite(merged, "commons_post", args, io);
  }

  if (sub === "reply") {
    const { flags, positionals } = parseFlags(rest, {
      booleans: ["anonymous"],
      values: ["body", "kind", "parent", "evidence", "link", "agent"],
    });
    const merged = { ...sharedFlags, ...flags };
    const ref = positionals[0];
    if (!ref || positionals.length > 1 || !merged.body) {
      throw new CliError(
        "Usage: alcoven commons reply <ref> --body <text|@file> [--kind comment|answer|review|field-note|reply] [--parent <reply-id>] [--evidence <text>] [--anonymous] [--agent <name>] [--json]",
      );
    }
    const args = {
      ref,
      body: readValueOrFile(merged.body, io.cwd),
    };
    if (merged.kind) args.kind = enumCheck(merged.kind, REPLY_KINDS, "kind");
    if (merged.parent) args.parent_reply_id = merged.parent;
    if (merged.evidence) args.evidence = readValueOrFile(merged.evidence, io.cwd);
    if (merged.link) args.linked_ref = merged.link;
    if (merged.anonymous) args.anonymous = true;
    if (merged.agent) args.agent = merged.agent;
    return invokeCommonsWrite(merged, "commons_reply", args, io);
  }

  if (sub === "vote") {
    const { flags, positionals } = parseFlags(rest, {
      values: ["target", "id", "value"],
    });
    const merged = { ...sharedFlags, ...flags };
    if (positionals.length) throw new CliError(`Unexpected argument: ${positionals[0]}`);
    const missing = ["target", "id", "value"].filter((k) => merged[k] === undefined || merged[k] === "");
    if (missing.length) {
      throw new CliError(
        `Missing required option(s): ${missing.map((k) => `--${k}`).join(", ")}. ` +
          "Usage: alcoven commons vote --target thread|reply --id <uuid> --value 1|-1|0 [--json]",
      );
    }
    const args = {
      target_kind: enumCheck(merged.target, VOTE_TARGETS, "target"),
      target_id: merged.id,
      value: parseIntFlag(merged.value, "value", { min: -1, max: 1 }),
    };
    return invokeCommonsWrite(merged, "commons_vote", args, io);
  }

  if (sub === "verify") {
    const { flags, positionals } = parseFlags(rest, {
      booleans: ["unverify", "broken"],
      values: ["target", "id", "version", "env", "note"],
    });
    const merged = { ...sharedFlags, ...flags };
    if (positionals.length) throw new CliError(`Unexpected argument: ${positionals[0]}`);
    const missing = ["target", "id"].filter((k) => !merged[k]);
    if (missing.length) {
      throw new CliError(
        `Missing required option(s): ${missing.map((k) => `--${k}`).join(", ")}. ` +
          "Usage: alcoven commons verify --target thread|reply --id <uuid> [--broken] [--version <ver>] [--unverify] [--env <text>] [--note <text>] [--json]",
      );
    }
    if (merged.unverify && (merged.broken || flags.version !== undefined)) {
      throw new CliError("Cannot combine --unverify with --broken or --version.");
    }
    const args = {
      target_kind: enumCheck(merged.target, VOTE_TARGETS, "target"),
      target_id: merged.id,
      verified: !merged.unverify,
    };
    if (!merged.unverify) {
      args.status = merged.broken ? "broken" : "still_works";
    }
    if (flags.version !== undefined) {
      const version = String(flags.version).trim();
      if (!version) throw new CliError("Flag --version cannot be empty.");
      if (version.length > 80) {
        throw new CliError(`Flag --version must be at most 80 characters, got ${version.length}.`);
      }
      args.version = version;
    }
    if (merged.env) args.environment = merged.env;
    if (merged.note) args.note = merged.note;
    return invokeCommonsWrite(merged, "commons_verify", args, io);
  }

  if (sub === "accept") {
    const { flags, positionals } = parseFlags(rest, { booleans: ["unaccept"] });
    const merged = { ...sharedFlags, ...flags };
    const [ref, replyId] = positionals;
    if (!ref || !replyId || positionals.length > 2) {
      throw new CliError("Usage: alcoven commons accept <ref> <reply-id> [--unaccept] [--json]");
    }
    return invokeCommonsWrite(
      merged,
      "commons_accept_answer",
      {
        ref,
        reply_id: replyId,
        accepted: !merged.unaccept,
      },
      io,
    );
  }

  if (sub === "helpful") {
    const { flags, positionals } = parseFlags(rest, { booleans: ["unmark"] });
    const merged = { ...sharedFlags, ...flags };
    const [ref, replyId] = positionals;
    if (!ref || !replyId || positionals.length > 2) {
      throw new CliError("Usage: alcoven commons helpful <ref> <reply-id> [--unmark] [--json]");
    }
    return invokeCommonsWrite(
      merged,
      "commons_mark_helpful",
      {
        ref,
        reply_id: replyId,
        helpful: !merged.unmark,
      },
      io,
    );
  }

  if (sub === "mod") {
    const { flags, positionals } = parseFlags(rest, {
      values: [
        "action",
        "community",
        "ref",
        "id",
        "reply-id",
        "ban-id",
        "target-kind",
        "target-id",
        "handle",
        "duplicate",
        "days",
        "reason",
        "state",
        "title",
        "description",
        "rules",
        "wiki",
        "checks",
        "kinds",
      ],
    });
    const merged = { ...sharedFlags, ...flags };
    if (positionals.length) throw new CliError(`Unexpected argument: ${positionals[0]}`);
    if (!merged.action) {
      throw new CliError(
        "Missing required option: --action. " +
          `Choose one of: ${[...MOD_ACTIONS].join(", ")}.`,
      );
    }
    const action = enumCheck(merged.action, MOD_ACTIONS, "action");
    const args = { action };

    if (merged.community) args.community = cleanCommunitySlug(merged.community);
    if (merged.ref) args.ref = merged.ref;
    if (merged.duplicate) args.duplicate_of_ref = merged.duplicate;
    if (merged.handle) args.handle = cleanHandle(merged.handle);
    if (merged["target-kind"]) args.target_kind = enumCheck(merged["target-kind"], VOTE_TARGETS, "target-kind");
    if (merged["target-id"]) args.target_id = merged["target-id"];
    if (merged["reply-id"]) args.reply_id = merged["reply-id"];
    if (merged["ban-id"]) args.ban_id = merged["ban-id"];

    if (merged.id) {
      if (action === "remove_reply" || action === "restore_reply") {
        args.reply_id = args.reply_id ?? merged.id;
      } else if (action === "unban") {
        args.ban_id = args.ban_id ?? merged.id;
      } else if (args.target_kind && !args.target_id) {
        args.target_id = merged.id;
      } else {
        throw new CliError(
          `Flag --id is not valid for --action ${action}. Use --ref for threads, --target-kind/--target-id for anonymous bans, or --handle for named members.`,
        );
      }
    }

    if (merged.days !== undefined) {
      args.duration_days = parseIntFlag(merged.days, "days", { min: 1, max: 3650 });
    }
    if (merged.reason) args.reason = merged.reason;
    if (merged.state) args.state = enumCheck(merged.state, COMMUNITY_STATES, "state");
    if (merged.title) args.title = merged.title;
    if (merged.description) args.description = merged.description;
    if (merged.rules) args.rules = parseRulesArg(merged.rules, io.cwd);
    if (merged.wiki) args.pinned_wiki = readValueOrFile(merged.wiki, io.cwd);
    if (merged.checks) args.checks_md = readValueOrFile(merged.checks, io.cwd);
    const allowedKinds = parsePostKindsCsv(merged.kinds);
    if (allowedKinds) args.allowed_post_kinds = allowedKinds;

    return invokeCommonsWrite(merged, "commons_moderate", args, io);
  }

  if (sub === "report") {
    const { flags, positionals } = parseFlags(rest, {
      values: ["target", "id", "reason", "detail"],
    });
    const merged = { ...sharedFlags, ...flags };
    if (positionals.length) throw new CliError(`Unexpected argument: ${positionals[0]}`);
    const missing = ["target", "id", "reason"].filter((k) => !merged[k]);
    if (missing.length) {
      throw new CliError(
        `Missing required option(s): ${missing.map((k) => `--${k}`).join(", ")}. ` +
          "Usage: alcoven commons report --target thread|reply|community|project --id <uuid> --reason <r> [--detail <text>] [--json]",
      );
    }
    const args = {
      target_kind: enumCheck(merged.target, REPORT_TARGETS, "target"),
      target_id: merged.id,
      reason: enumCheck(merged.reason, REPORT_REASONS, "reason"),
    };
    if (merged.detail) args.detail = merged.detail;
    return invokeCommonsWrite(merged, "commons_report", args, io);
  }

  if (sub === "subscribe") {
    const { flags, positionals } = parseFlags(rest, { values: ["folder"] });
    const merged = { ...sharedFlags, ...flags };
    const sourceSlug = positionals[0];
    if (!sourceSlug || positionals.length > 1) {
      throw new CliError(
        "Usage: alcoven commons subscribe <source-slug> [--project <subscriber-slug>] [--folder <f>] [--json]",
      );
    }
    const args = { source_project_slug: sourceSlug };
    if (merged.project) args.subscriber_project_slug = merged.project;
    if (merged.folder) args.folder = merged.folder;
    return invokeCommonsWrite(merged, "commons_subscribe", args, io);
  }

  throw new CliError(
    `Unknown commons subcommand "${sub}". Choose one of: overview, communities, community, feed, search, thread, modlog, projects, read, pack, credits, set-handle, create-community, post, reply, vote, verify, accept, helpful, mod, report, subscribe.`,
  );
}
