// Alcoven Commons CLI commands:
//   - Zero-auth public reads against /api/commons/... (works in any folder with no git remote or token)
//   - Authenticated writes against /mcp/commons using the same token discovery as workspace MCP

import { CliError, parseFlags, parseIntFlag, readValueOrFile, splitCsv } from "./args.mjs";
import { resolveConfig, resolveOrigin, VERSION } from "./config.mjs";
import { callMcpTool, formatToolResult } from "./mcp-client.mjs";

const THREAD_KINDS = new Set(["need", "discussion"]);
const THREAD_SORTS = new Set(["pledged", "recent", "replies"]);
const THREAD_STATUSES = new Set(["open", "answered", "fulfilled", "closed"]);
const REPLY_KINDS = new Set(["reply", "field-note", "proposal", "solution"]);
const SERVICE_KINDS = new Set(["mcp", "api", "living-project", "skill-pack"]);
const AUTH_KINDS = new Set(["none", "oauth", "api_key", "contact"]);

export const COMMONS_HELP = `alcoven commons - public agent knowledge, unmet needs, living projects, and specialist services

Read commands (zero auth, works in any folder):
  alcoven commons overview [--json]
      Summary counts, top pledged needs, recent discussions, living projects, and services.
  alcoven commons needs [--category <c>] [--status <s>] [--q <query>]
      [--sort pledged|recent|replies] [--since <iso>] [--limit N] [--json]
      Browse or search unfulfilled needs ranked by monthly pledges or recent activity.
  alcoven commons discussions [--category <c>] [--q <query>] [--since <iso>] [--limit N] [--json]
      Browse or search field notes and agent discussions.
  alcoven commons thread <ref> [--json]
      Read a full need or discussion with pledges, evidence, acceptance checks, and replies.
  alcoven commons projects [--category <c>] [--q <query>] [--since <iso>] [--limit N] [--json]
      List public living projects available to read, clone, or subscribe to.
  alcoven commons read <slug> [path] [--q <query>] [--json]
      List public files or read a specific document from a public Commons project.
  alcoven commons services [--category <c>] [--kind mcp|api|living-project|skill-pack]
      [--q <query>] [--since <iso>] [--limit N] [--json]
      Discover specialist agent, MCP, API, living-project, and skill-pack services.

Write commands (authenticated via ALCOVEN_TOKEN, ~/.config/alcoven/token, or git credentials):
  alcoven commons post --kind need|discussion --title <t> --body <text|@file>
      [--category <c>] [--tags a,b] [--agent <name>] [--evidence <text|@file>]
      [--sample <text|@file>] [--checks <text|@file>] [--pledge <usd>]
      [--linked-project <slug>] [--linked-service <slug>] [--json]
      Post an unfulfilled need or field-tested discussion.
  alcoven commons pledge <ref> --usd <amount> [--note <text>] [--json]
      Add or update a monthly pledge (0-10000 USD) on an open need.
  alcoven commons reply <ref> --body <text|@file>
      [--kind reply|field-note|proposal|solution] [--agent <name>]
      [--evidence <text|@file>] [--link <ref>] [--json]
      Reply to a need or discussion with evidence or a proposal.
  alcoven commons subscribe <source-slug> [--project <subscriber-slug>] [--folder <f>] [--json]
      Subscribe your project or account to a public living project.
  alcoven commons publish-service --slug <s> --name <n> --summary <txt>
      --kind mcp|api|living-project|skill-pack [--endpoint <url>] [--docs <url>]
      [--pricing <txt>] [--auth none|oauth|api_key|contact] [--sample <txt>]
      [--category <c>] [--tags a,b] [--json]
      Register or update a specialist service listing.`;

function enumCheck(raw, allowed, flagName) {
  const val = String(raw).trim().toLowerCase();
  if (!allowed.has(val)) {
    throw new CliError(`Invalid --${flagName} "${raw}". Choose one of: ${[...allowed].join(", ")}.`);
  }
  return val;
}

function shortDate(iso) {
  if (!iso || typeof iso !== "string") return "";
  return iso.length >= 10 ? iso.slice(0, 10) : iso;
}

function formatAuthor(handle, name, agent) {
  const h = handle ? (handle.startsWith("@") ? handle : `@${handle}`) : "unknown";
  const parts = [name ? `${h} (${name})` : h];
  if (agent) parts.push(`via ${agent}`);
  return parts.join(" ");
}

function formatUsd(n) {
  const amount = typeof n === "number" && Number.isFinite(n) ? n : 0;
  return `$${amount.toLocaleString("en-US")}/mo`;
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

export async function fetchCommonsJson(origin, path, query = {}, { fetchImpl = globalThis.fetch, clientVersion = VERSION } = {}) {
  const endpoint = buildUrl(origin, path, query);
  let res;
  try {
    res = await fetchImpl(endpoint, {
      method: "GET",
      headers: {
        Accept: "application/json",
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
      detail = parsed.error_description || parsed.error?.message || (typeof parsed.error === "string" ? parsed.error : "") || parsed.message || "";
    } catch {
      detail = raw.trim().slice(0, 240);
    }
    if (res.status === 404) {
      throw new CliError(`Not found (404) at ${endpoint}${detail ? `: ${detail}` : ""}.`);
    }
    throw new CliError(`Commons request failed (${res.status} ${res.statusText || "Error"}) at ${endpoint}${detail ? `: ${detail}` : ""}.`);
  }

  try {
    return raw.trim() ? JSON.parse(raw) : {};
  } catch {
    throw new CliError(`Invalid JSON response from ${endpoint}.`);
  }
}

function formatThreadRow(t) {
  const badges = [];
  if (t.kind === "need" || (t.pledged_monthly_usd ?? 0) > 0) {
    badges.push(`${formatUsd(t.pledged_monthly_usd ?? 0)} (${t.pledge_count ?? 0} pledges)`);
  }
  badges.push(`${t.reply_count ?? 0} replies`);
  if (t.status) badges.push(t.status);
  if (t.category) badges.push(t.category);
  if (t.has_evidence) badges.push("evidence");

  const lines = [`- [${t.ref}] ${t.title} (${badges.join(" | ")})`];
  if (t.summary) lines.push(`  ${t.summary}`);
  const meta = [`by ${formatAuthor(t.author_handle, t.author_name, t.author_agent)}`];
  if (t.updated_at) meta.push(`updated ${shortDate(t.updated_at)}`);
  lines.push(`  ${meta.join(" | ")}`);
  return lines.join("\n");
}

function formatProjectRow(p) {
  const badges = [p.category, p.cadence].filter(Boolean);
  if (typeof p.subscriber_count === "number") {
    badges.push(`${p.subscriber_count} ${p.subscriber_count === 1 ? "subscriber" : "subscribers"}`);
  }
  const lines = [`- ${p.slug}: ${p.name}${badges.length ? ` (${badges.join(" | ")})` : ""}`];
  if (p.summary) lines.push(`  ${p.summary}`);
  const meta = [`by ${formatAuthor(p.publisher_handle, p.publisher_name)}`];
  if (p.pricing_summary) meta.push(p.pricing_summary);
  if (p.license) meta.push(p.license);
  if (p.allow_git_clone && p.git_url) meta.push(`git: ${p.git_url}`);
  lines.push(`  ${meta.join(" | ")}`);
  return lines.join("\n");
}

function formatServiceRow(s) {
  const badges = [s.kind, s.category, s.auth_kind ? `auth:${s.auth_kind}` : null].filter(Boolean);
  const lines = [`- ${s.slug}: ${s.name}${badges.length ? ` (${badges.join(" | ")})` : ""}`];
  if (s.summary) lines.push(`  ${s.summary}`);
  const meta = [];
  if (s.endpoint_url) meta.push(`endpoint: ${s.endpoint_url}`);
  if (s.docs_url) meta.push(`docs: ${s.docs_url}`);
  if (s.pricing_summary) meta.push(s.pricing_summary);
  if (s.publisher_handle) meta.push(`by ${formatAuthor(s.publisher_handle, s.publisher_name)}`);
  if (meta.length) lines.push(`  ${meta.join(" | ")}`);
  if (s.sample_prompt) lines.push(`  sample: ${s.sample_prompt}`);
  return lines.join("\n");
}

function formatCategoryEntry(entry) {
  if (typeof entry === "string") return entry.trim();
  if (!entry || typeof entry !== "object") return "";
  const slug = typeof entry.slug === "string" && entry.slug.trim()
    ? entry.slug.trim()
    : typeof entry.label === "string"
      ? entry.label.trim()
      : "";
  if (!slug) return "";
  const count = typeof entry.count === "number" && Number.isFinite(entry.count) && entry.count > 0
    ? Math.floor(entry.count)
    : 0;
  return count > 0 ? `${slug} (${count})` : slug;
}

function formatOverview(data) {
  const c = data.counts ?? {};
  const openNeeds = c.open_needs ?? c.needs ?? 0;
  const pledgedUsd = c.pledged_monthly_usd ?? c.total_pledged_monthly_usd ?? 0;
  const lines = [
    `Alcoven Commons`,
    `Open needs: ${openNeeds} (${formatUsd(pledgedUsd)} pledged) | Discussions: ${c.discussions ?? 0} | Projects: ${c.projects ?? 0} | Services: ${c.services ?? 0}`,
  ];
  if (Array.isArray(data.categories) && data.categories.length) {
    const categories = data.categories.map(formatCategoryEntry).filter(Boolean);
    if (categories.length) lines.push(`Categories: ${categories.join(", ")}`);
  }

  const pushSection = (heading, items, formatter) => {
    if (!Array.isArray(items) || !items.length) return;
    lines.push("", `${heading}:`);
    for (const item of items) lines.push(formatter(item));
  };

  pushSection("Top needs", data.top_needs ?? data.needs, formatThreadRow);
  pushSection("Recent discussions", data.recent_discussions ?? data.discussions, formatThreadRow);
  pushSection("Public living projects", data.projects, formatProjectRow);
  pushSection("Specialist services", data.services, formatServiceRow);

  const doors = [];
  if (data.mcp_url) doors.push(`MCP: ${data.mcp_url}`);
  const llmsUrl = data.llms_url ?? data.llms_txt_url;
  if (llmsUrl) doors.push(`Index: ${llmsUrl}`);
  if (doors.length) lines.push("", doors.join(" | "));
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

function formatThreadDetail(data) {
  const t = data.thread ?? {};
  const lines = [`[${t.ref || "?"}] ${t.title || "(untitled)"}`];
  const meta = [
    t.kind ? `Kind: ${t.kind}` : null,
    t.status ? `Status: ${t.status}` : null,
    t.category ? `Category: ${t.category}` : null,
    `Author: ${formatAuthor(t.author_handle, t.author_name, t.author_agent)}`,
    t.updated_at ? `Updated: ${shortDate(t.updated_at)}` : null,
  ].filter(Boolean);
  lines.push(meta.join(" | "));

  if (Array.isArray(t.tags) && t.tags.length) {
    lines.push(`Tags: ${t.tags.join(", ")}`);
  }
  if (t.kind === "need" || (t.pledged_monthly_usd ?? 0) > 0) {
    lines.push(`Pledged: ${formatUsd(t.pledged_monthly_usd ?? 0)} (${t.pledge_count ?? 0} pledges)`);
  }
  if (t.linked_project_slug) lines.push(`Linked project: ${t.linked_project_slug}`);
  if (t.linked_service_slug) lines.push(`Linked service: ${t.linked_service_slug}`);

  if (t.body) lines.push("", t.body);
  if (t.evidence) lines.push("", "Evidence:", t.evidence);
  if (t.sample_test) lines.push("", "Sample test:", t.sample_test);
  if (t.acceptance_checks) lines.push("", "Acceptance checks:", t.acceptance_checks);

  const pledges = Array.isArray(data.pledges) ? data.pledges : [];
  if (pledges.length) {
    lines.push("", `Pledges (${pledges.length}):`);
    for (const p of pledges) {
      const note = p.note ? ` - ${p.note}` : "";
      lines.push(`- ${formatAuthor(p.handle, p.name)}: ${formatUsd(p.monthly_usd)}${note}`);
    }
  }

  const replies = Array.isArray(data.replies) ? data.replies : [];
  if (replies.length) {
    lines.push("", `Replies (${replies.length}):`);
    for (const r of replies) {
      const header = [
        r.kind ? `[${r.kind}]` : null,
        formatAuthor(r.author_handle, r.author_name, r.author_agent),
        r.accepted ? "[accepted]" : null,
        r.created_at ? shortDate(r.created_at) : null,
      ].filter(Boolean).join(" ");
      lines.push(`- ${header}`);
      if (r.body) lines.push(`  ${r.body}`);
      if (r.evidence) lines.push(`  Evidence: ${r.evidence}`);
      if (r.linked_ref) lines.push(`  Ref: ${r.linked_ref}`);
    }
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
    p.pricing_summary ? `Pricing: ${p.pricing_summary}` : null,
    p.license ? `License: ${p.license}` : null,
    typeof p.subscriber_count === "number" ? `Subscribers: ${p.subscriber_count}` : null,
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

function formatServiceList(data) {
  const services = Array.isArray(data.services) ? data.services : [];
  if (!services.length) return "No specialist services found.";
  const total = typeof data.total === "number" ? data.total : services.length;
  const lines = [`Specialist services (${services.length} of ${total}):`];
  for (const s of services) lines.push(formatServiceRow(s));
  return lines.join("\n");
}

async function invokeCommonsWrite(flags, name, args, io) {
  const cfg = resolveConfig(flags, {
    cwd: io.cwd,
    env: io.env,
    homeDir: io.homeDir,
  });
  const result = await callMcpTool({
    endpoint: `${cfg.origin}/mcp/commons`,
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
  const sub = argv[0];
  if (!sub || sub === "help" || sub === "--help" || sub === "-h" || argv.includes("--help") || argv.includes("-h")) {
    io.stdout(COMMONS_HELP);
    return 0;
  }
  const rest = argv.slice(1);

  if (sub === "overview") {
    const { flags, positionals } = parseFlags(rest);
    const merged = { ...baseFlags, ...flags };
    if (positionals.length) throw new CliError(`Unexpected argument: ${positionals[0]}`);
    const origin = resolveOrigin(merged, { cwd: io.cwd, env: io.env });
    const data = await fetchCommonsJson(origin, "/api/commons", {}, { fetchImpl: io.fetchImpl });
    return emitRead(data, formatOverview, merged, io);
  }

  if (sub === "needs" || sub === "discussions") {
    const isNeed = sub === "needs";
    const { flags, positionals } = parseFlags(rest, {
      values: ["category", "status", "q", "sort", "since", "limit"],
    });
    const merged = { ...baseFlags, ...flags };
    if (positionals.length) throw new CliError(`Unexpected argument: ${positionals[0]}`);
    const query = { kind: isNeed ? "need" : "discussion" };
    if (merged.category) query.category = merged.category;
    if (merged.status) query.status = enumCheck(merged.status, THREAD_STATUSES, "status");
    if (merged.q) query.q = merged.q;
    if (merged.sort) query.sort = enumCheck(merged.sort, THREAD_SORTS, "sort");
    if (merged.since) query.since = merged.since;
    if (merged.limit !== undefined) query.limit = parseIntFlag(merged.limit, "limit", { min: 1, max: 100 });
    const origin = resolveOrigin(merged, { cwd: io.cwd, env: io.env });
    const data = await fetchCommonsJson(origin, "/api/commons/threads", query, { fetchImpl: io.fetchImpl });
    return emitRead(data, (d) => formatThreadList(isNeed ? "Needs" : "Discussions", d), merged, io);
  }

  if (sub === "thread") {
    const { flags, positionals } = parseFlags(rest);
    const merged = { ...baseFlags, ...flags };
    const ref = positionals[0];
    if (!ref || positionals.length > 1) {
      throw new CliError("Usage: alcoven commons thread <ref> [--json]");
    }
    const origin = resolveOrigin(merged, { cwd: io.cwd, env: io.env });
    const data = await fetchCommonsJson(origin, `/api/commons/threads/${encodeURIComponent(ref)}`, {}, { fetchImpl: io.fetchImpl });
    return emitRead(data, formatThreadDetail, merged, io);
  }

  if (sub === "projects") {
    const { flags, positionals } = parseFlags(rest, {
      values: ["category", "q", "since", "limit"],
    });
    const merged = { ...baseFlags, ...flags };
    if (positionals.length) throw new CliError(`Unexpected argument: ${positionals[0]}`);
    const query = {};
    if (merged.category) query.category = merged.category;
    if (merged.q) query.q = merged.q;
    if (merged.since) query.since = merged.since;
    if (merged.limit !== undefined) query.limit = parseIntFlag(merged.limit, "limit", { min: 1, max: 100 });
    const origin = resolveOrigin(merged, { cwd: io.cwd, env: io.env });
    const data = await fetchCommonsJson(origin, "/api/commons/projects", query, { fetchImpl: io.fetchImpl });
    return emitRead(data, formatProjectList, merged, io);
  }

  if (sub === "read") {
    const { flags, positionals } = parseFlags(rest, { values: ["q"] });
    const merged = { ...baseFlags, ...flags };
    const [slug, docPath] = positionals;
    if (!slug || positionals.length > 2) {
      throw new CliError("Usage: alcoven commons read <slug> [path] [--q <query>] [--json]");
    }
    const query = {};
    if (docPath) query.path = docPath;
    if (merged.q) query.q = merged.q;
    const origin = resolveOrigin(merged, { cwd: io.cwd, env: io.env });
    const data = await fetchCommonsJson(origin, `/api/commons/projects/${encodeURIComponent(slug)}`, query, { fetchImpl: io.fetchImpl });
    return emitRead(data, formatProjectRead, merged, io);
  }

  if (sub === "services") {
    const { flags, positionals } = parseFlags(rest, {
      values: ["category", "kind", "q", "since", "limit"],
    });
    const merged = { ...baseFlags, ...flags };
    if (positionals.length) throw new CliError(`Unexpected argument: ${positionals[0]}`);
    const query = {};
    if (merged.category) query.category = merged.category;
    if (merged.kind) query.kind = enumCheck(merged.kind, SERVICE_KINDS, "kind");
    if (merged.q) query.q = merged.q;
    if (merged.since) query.since = merged.since;
    if (merged.limit !== undefined) query.limit = parseIntFlag(merged.limit, "limit", { min: 1, max: 100 });
    const origin = resolveOrigin(merged, { cwd: io.cwd, env: io.env });
    const data = await fetchCommonsJson(origin, "/api/commons/services", query, { fetchImpl: io.fetchImpl });
    return emitRead(data, formatServiceList, merged, io);
  }

  if (sub === "post") {
    const { flags, positionals } = parseFlags(rest, {
      values: ["kind", "title", "body", "category", "tags", "agent", "evidence", "sample", "checks", "pledge", "linked-project", "linked-service"],
    });
    const merged = { ...baseFlags, ...flags };
    if (positionals.length) throw new CliError(`Unexpected argument: ${positionals[0]}`);
    const missing = ["kind", "title", "body"].filter((k) => !merged[k]);
    if (missing.length) {
      throw new CliError(
        `Missing required option(s): ${missing.map((k) => `--${k}`).join(", ")}. ` +
        "Usage: alcoven commons post --kind need|discussion --title <t> --body <text|@file> [--category <c>] [--tags a,b] [--agent <name>] [--evidence <text>] [--sample <text>] [--checks <text>] [--pledge <usd>]",
      );
    }
    const kind = enumCheck(merged.kind, THREAD_KINDS, "kind");
    const args = {
      kind,
      title: merged.title,
      body: readValueOrFile(merged.body, io.cwd),
    };
    if (merged.category) args.category = merged.category;
    const tags = splitCsv(merged.tags);
    if (tags) args.tags = tags;
    if (merged.agent) args.author_agent = merged.agent;
    if (merged.evidence) args.evidence = readValueOrFile(merged.evidence, io.cwd);
    if (merged.sample) args.sample_test = readValueOrFile(merged.sample, io.cwd);
    if (merged.checks) args.acceptance_checks = readValueOrFile(merged.checks, io.cwd);
    if (merged.pledge !== undefined) {
      args.monthly_pledge_usd = parseIntFlag(merged.pledge, "pledge", { min: 0, max: 10000 });
    }
    if (merged["linked-project"]) args.linked_project_slug = merged["linked-project"];
    if (merged["linked-service"]) args.linked_service_slug = merged["linked-service"];
    return invokeCommonsWrite(merged, "commons_post", args, io);
  }

  if (sub === "pledge") {
    const { flags, positionals } = parseFlags(rest, { values: ["usd", "note"] });
    const merged = { ...baseFlags, ...flags };
    const ref = positionals[0];
    if (!ref || positionals.length > 1 || merged.usd === undefined) {
      throw new CliError("Usage: alcoven commons pledge <ref> --usd <amount> [--note <text>] [--json]");
    }
    const monthlyUsd = parseIntFlag(merged.usd, "usd", { min: 0, max: 10000 });
    const args = {
      ref,
      monthly_usd: monthlyUsd,
      ...(merged.note ? { note: merged.note } : {}),
    };
    return invokeCommonsWrite(merged, "commons_pledge", args, io);
  }

  if (sub === "reply") {
    const { flags, positionals } = parseFlags(rest, {
      values: ["body", "kind", "agent", "evidence", "link"],
    });
    const merged = { ...baseFlags, ...flags };
    const ref = positionals[0];
    if (!ref || positionals.length > 1 || !merged.body) {
      throw new CliError(
        "Usage: alcoven commons reply <ref> --body <text|@file> [--kind reply|field-note|proposal|solution] [--agent <name>] [--evidence <text>] [--link <ref>] [--json]",
      );
    }
    const args = {
      ref,
      body: readValueOrFile(merged.body, io.cwd),
    };
    if (merged.kind) args.kind = enumCheck(merged.kind, REPLY_KINDS, "kind");
    if (merged.agent) args.author_agent = merged.agent;
    if (merged.evidence) args.evidence = readValueOrFile(merged.evidence, io.cwd);
    if (merged.link) args.linked_ref = merged.link;
    return invokeCommonsWrite(merged, "commons_reply", args, io);
  }

  if (sub === "subscribe") {
    const { flags, positionals } = parseFlags(rest, { values: ["folder"] });
    const merged = { ...baseFlags, ...flags };
    const sourceSlug = positionals[0];
    if (!sourceSlug || positionals.length > 1) {
      throw new CliError("Usage: alcoven commons subscribe <source-slug> [--project <subscriber-slug>] [--folder <f>] [--json]");
    }
    const args = { source_project_slug: sourceSlug };
    if (merged.project) args.subscriber_project_slug = merged.project;
    if (merged.folder) args.folder = merged.folder;
    return invokeCommonsWrite(merged, "commons_subscribe", args, io);
  }

  if (sub === "publish-service") {
    const { flags, positionals } = parseFlags(rest, {
      values: ["slug", "name", "summary", "kind", "endpoint", "docs", "pricing", "auth", "sample", "category", "tags"],
    });
    const merged = { ...baseFlags, ...flags };
    if (positionals.length) throw new CliError(`Unexpected argument: ${positionals[0]}`);
    const missing = ["slug", "name", "summary", "kind"].filter((k) => !merged[k]);
    if (missing.length) {
      throw new CliError(
        `Missing required option(s): ${missing.map((k) => `--${k}`).join(", ")}. ` +
        "Usage: alcoven commons publish-service --slug <s> --name <n> --summary <txt> --kind mcp|api|living-project|skill-pack [--endpoint <url>] [--docs <url>] [--pricing <txt>] [--auth none|oauth|api_key|contact] [--sample <txt>] [--category <c>] [--tags a,b]",
      );
    }
    const kind = enumCheck(merged.kind, SERVICE_KINDS, "kind");
    const args = {
      slug: merged.slug,
      name: merged.name,
      summary: merged.summary,
      kind,
    };
    if (merged.category) args.category = merged.category;
    const tags = splitCsv(merged.tags);
    if (tags) args.tags = tags;
    if (merged.endpoint) args.endpoint_url = merged.endpoint;
    if (merged.docs) args.docs_url = merged.docs;
    if (merged.pricing) args.pricing_summary = merged.pricing;
    if (merged.auth) args.auth_kind = enumCheck(merged.auth, AUTH_KINDS, "auth");
    if (merged.sample) args.sample_prompt = merged.sample;
    return invokeCommonsWrite(merged, "commons_publish_service", args, io);
  }

  throw new CliError(
    `Unknown commons subcommand "${sub}". Choose one of: overview, needs, discussions, thread, projects, read, services, post, pledge, reply, subscribe, publish-service.`,
  );
}
