#!/usr/bin/env node
// Zero-dependency local CLI for Alcoven projects over Streamable HTTP MCP,
// plus instant offline pre-push rule checks (`alcoven check`).

import { readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CliError, extractCommand, parseFlags, splitCsv } from "../src/args.mjs";
import { formatCheckReport, runChecks } from "../src/check.mjs";
import { resolveConfig } from "../src/config.mjs";
import { callMcpTool, formatToolResult, McpError } from "../src/mcp-client.mjs";

const VERSION = "0.1.0";
const OUTBOX_KINDS = new Set(["email", "pr", "post", "command", "webhook"]);
const OUTBOX_STATUSES = new Set(["pending", "approved", "rejected", "executed"]);

const HELP = `alcoven ${VERSION} - local CLI for Alcoven projects over MCP and offline rule checks

Usage:
  alcoven <command> [options]

Commands:
  open [--topic <q>] [--paths a,b] [--full]
      Open the project, or compile a topic-scoped context pack.
  snapshot
      Fetch a compact project telemetry snapshot (KPIs, tasks, claims, outbox, checks).
  search <query> [--kinds a,b] [--folders a,b] [--limit N]
      Ranked BM25 + graph search across project documents, tasks, notes, and linked repos.
  grep <pattern> [--folders a,b] [--regex] [-i|--ignore-case]
      Find matching lines across documents, text files, and linked repositories.
  numbers <source> <measure> [--since YYYY-MM-DD] [--by <dim>] [--compare <c>]
      Read numbers from "this project", a .source.md path, or a linked folder.
  task add "<title>" [--for <name>] [--due <date>] [--folder <f>] [--details <text>]
      [--url <url>] [--cmd <cmd>] [--copy <text>] [--time <t>] [--unblocks <text>]
      [--resume <schedule>]
      Add a task with optional structured human handoff fields.
  task done <address> [--note <text>]
      Mark a task done, optionally leaving a closing note.
  task reopen <address>
      Reopen a closed task.
  task handoff <address> [--url <url>] [--cmd <cmd>] [--copy <text>] [--time <t>]
      [--unblocks <text>] [--resume <schedule>] [--clear]
      Set, update, or clear structured human handoff metadata on an existing task.
  claim <scope> [--note <text>] [--ttl <5-480>] [--force]
      Acquire or refresh an expiring coordination claim on a scope (5-480 mins).
  release <scope>
      Release an active claim.
  claims
      List active unexpired claims on the project.
  outbox stage --kind <email|pr|post|command|webhook> --key <idempotency>
      --to <dest> --title <title> --body <text|@file>
      Stage an external action for human approval on Alcoven Home.
  outbox list [--status pending|approved|rejected|executed]
      List staged outbox items.
  outbox record <id> --ref <execution_ref>
      Record the execution reference after human approval.
  rows <path> '<json-object-or-array>' [--again]
      Append one or more rows to a CSV/TSV table or linked Google Sheet.
  check [files...] [--all] [--staged]
      Run offline local validation (.checks.md, tasks, schedules, builds, skills,
      instruction budgets, and staged linked-folder pointers) with zero network.
  tool <name> ['<json-args>']
      Call any Alcoven MCP tool directly with raw JSON arguments.
  help
      Show this usage message.

Global options:
  --url <url>          Alcoven server URL (default: ALCOVEN_URL or git remote)
  --project <slug>     Project slug (default: ALCOVEN_PROJECT or git remote)
  --token <token>      Personal alc_... token (default: ALCOVEN_TOKEN, ~/.config/alcoven/token,
                       or git credential helper)
  --json               Emit structured JSON output for scripts and agents
  -v, --version        Print CLI version
  -h, --help           Show usage help`;

function readValueOrFile(raw, cwd) {
  if (!raw.startsWith("@")) return raw;
  const target = raw.slice(1);
  if (!target) throw new CliError('Expected a file path after "@".');
  if (target === "-") return readFileSync(0, "utf8");
  const fullPath = resolve(cwd, target);
  try {
    return readFileSync(fullPath, "utf8");
  } catch (err) {
    throw new CliError(`Could not read file "${target}": ${err.message}`);
  }
}

function parseJsonArg(raw, label, cwd) {
  const source = readValueOrFile(raw, cwd);
  try {
    return JSON.parse(source);
  } catch (err) {
    throw new CliError(`Invalid JSON for ${label}: ${err.message}`);
  }
}

function parsePositiveInt(raw, flagName, { min = 1, max = Infinity } = {}) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    const bounds = Number.isFinite(max) ? `between ${min} and ${max}` : `>= ${min}`;
    throw new CliError(`Flag --${flagName} must be an integer ${bounds}, got "${raw}".`);
  }
  return n;
}

function buildSearchTerms(queryText) {
  const rawTerms = queryText.trim().split(/\s+/).filter(Boolean);
  const terms = [];
  for (const t of rawTerms) {
    const clean = t.slice(0, 60);
    if (clean && !terms.includes(clean)) terms.push(clean);
    if (terms.length >= 12) break;
  }
  return terms;
}

async function invokeTool(flags, name, args, io) {
  const cfg = resolveConfig(flags, {
    cwd: io.cwd,
    env: io.env,
    homeDir: io.homeDir,
  });
  const result = await callMcpTool({
    endpoint: cfg.endpoint,
    token: cfg.token,
    name,
    args,
    project: cfg.project,
    passProjectArg: cfg.passProjectArg,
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

async function handleOpen(argv, baseFlags, io, forceSnapshot = false) {
  const { flags, positionals } = parseFlags(argv, {
    booleans: ["full", "snapshot"],
    values: ["topic", "paths"],
  });
  const merged = { ...baseFlags, ...flags };
  if (positionals.length) throw new CliError(`Unexpected argument: ${positionals[0]}`);
  const args = {};
  if (merged.full) args.detail = "full";
  if (merged.topic) args.topic = merged.topic;
  const paths = splitCsv(merged.paths);
  if (paths) args.paths = paths;
  if (forceSnapshot || merged.snapshot) args.snapshot = true;
  return invokeTool(merged, "open_project", args, io);
}

async function handleSearch(argv, baseFlags, io) {
  const { flags, positionals } = parseFlags(argv, {
    booleans: ["short"],
    values: ["kinds", "folders", "limit", "since", "until", "reason"],
  });
  const merged = { ...baseFlags, ...flags };
  const queryText = positionals.join(" ").trim();
  if (!queryText) throw new CliError("Usage: alcoven search <query> [--kinds a,b] [--folders a,b] [--limit N]");
  const terms = buildSearchTerms(queryText);
  const args = {
    reason: (merged.reason || `CLI search: ${queryText}`).slice(0, 300),
    queries: [{ must: [], should: terms }],
  };
  const kinds = splitCsv(merged.kinds);
  if (kinds) args.kinds = kinds;
  const folders = splitCsv(merged.folders);
  if (folders) args.folders = folders;
  if (merged.limit !== undefined) args.limit = parsePositiveInt(merged.limit, "limit", { min: 1, max: 50 });
  if (merged.since) args.since = merged.since;
  if (merged.until) args.until = merged.until;
  if (merged.short) args.detail = "short";
  return invokeTool(merged, "search", args, io);
}

async function handleGrep(argv, baseFlags, io) {
  const { flags, positionals } = parseFlags(argv, {
    booleans: ["regex", "ignore-case"],
    values: ["folders", "folder"],
    shorts: { i: "ignore-case" },
  });
  const merged = { ...baseFlags, ...flags };
  const pattern = positionals[0];
  if (!pattern || positionals.length > 1) {
    throw new CliError("Usage: alcoven grep <pattern> [--folders a,b] [--regex] [-i]");
  }
  const folders = splitCsv(merged.folders) ?? (merged.folder ? [merged.folder] : []);
  const baseArgs = {
    pattern,
    ...(merged.regex ? { regex: true } : {}),
    ...(merged["ignore-case"] ? { ignore_case: true } : {}),
  };

  if (folders.length <= 1) {
    const args = folders.length === 1 ? { ...baseArgs, folder: folders[0] } : baseArgs;
    return invokeTool(merged, "grep", args, io);
  }

  // Merge multi-folder grep calls cleanly so `--folders a,b` works with the server's `folder` schema.
  const cfg = resolveConfig(merged, { cwd: io.cwd, env: io.env, homeDir: io.homeDir });
  const results = await Promise.all(
    folders.map((folder) =>
      callMcpTool({
        endpoint: cfg.endpoint,
        token: cfg.token,
        name: "grep",
        args: { ...baseArgs, folder },
        project: cfg.project,
        passProjectArg: cfg.passProjectArg,
        clientVersion: VERSION,
        fetchImpl: io.fetchImpl,
      }),
    ),
  );

  const firstError = results.find((r) => r?.isError);
  if (firstError) {
    const rendered = formatToolResult(firstError, { json: Boolean(merged.json) });
    if (merged.json) io.stdout(rendered);
    else io.stderr(rendered);
    return 1;
  }

  const hits = [];
  const warming = new Set();
  const texts = [];
  let files = 0;
  let capped = false;
  for (const r of results) {
    const sc = r?.structuredContent;
    if (sc && typeof sc === "object") {
      if (Array.isArray(sc.hits)) hits.push(...sc.hits);
      if (Array.isArray(sc.warming)) for (const w of sc.warming) warming.add(w);
      if (typeof sc.files === "number") files += sc.files;
      if (sc.capped) capped = true;
    }
    if (Array.isArray(r?.content)) {
      for (const p of r.content) if (p?.type === "text" && p.text) texts.push(p.text);
    }
  }
  const combined = {
    content: [{ type: "text", text: texts.join("\n\n") }],
    structuredContent: {
      hits,
      capped,
      files,
      ...(warming.size ? { warming: [...warming] } : {}),
    },
  };
  io.stdout(formatToolResult(combined, { json: Boolean(merged.json) }));
  return 0;
}

async function handleNumbers(argv, baseFlags, io) {
  const { flags, positionals } = parseFlags(argv, {
    values: ["since", "by", "compare"],
  });
  const merged = { ...baseFlags, ...flags };
  const [source, measure] = positionals;
  if (!source || !measure || positionals.length > 2) {
    throw new CliError("Usage: alcoven numbers <source> <measure> [--since YYYY-MM-DD] [--json]");
  }
  const args = { source, measure };
  if (merged.since) args.since = merged.since;
  if (merged.by) args.by = merged.by;
  if (merged.compare) args.compare = merged.compare;
  return invokeTool(merged, "numbers", args, io);
}

const HANDOFF_VALUE_FLAGS = ["url", "cmd", "copy", "time", "unblocks", "resume"];

function collectHandoff(flags) {
  const handoff = {};
  if (flags.url) handoff.url = flags.url;
  if (flags.cmd) handoff.command = flags.cmd;
  if (flags.copy) handoff.copy = flags.copy;
  if (flags.time) handoff.time = flags.time;
  if (flags.unblocks) handoff.unblocks = flags.unblocks;
  if (flags.resume) handoff.resume_schedule = flags.resume;
  return Object.keys(handoff).length > 0 ? handoff : null;
}

async function handleTask(argv, baseFlags, io) {
  const sub = argv[0];
  const rest = argv.slice(1);
  if (sub === "add") {
    const { flags, positionals } = parseFlags(rest, {
      values: ["for", "due", "folder", "details", ...HANDOFF_VALUE_FLAGS],
    });
    const merged = { ...baseFlags, ...flags };
    const title = positionals.join(" ").trim();
    if (!title) throw new CliError('Usage: alcoven task add "<title>" [--for <name>] [--due <date>] [--folder <f>] ...');
    const args = { action: "add", title };
    if (merged.for) args.for = merged.for;
    if (merged.due) args.due = merged.due;
    if (merged.folder) args.folder = merged.folder;
    if (merged.details) args.details = merged.details;

    const handoff = collectHandoff(flags);
    if (handoff) args.handoff = handoff;

    // On `task add`, trailing `--url` sets handoff.url; only a leading `--url` sets the server URL.
    return invokeTool({ ...merged, url: baseFlags.url }, "task", args, io);
  }
  if (sub === "done") {
    const { flags, positionals } = parseFlags(rest, { values: ["note"] });
    const merged = { ...baseFlags, ...flags };
    const address = positionals[0];
    if (!address || positionals.length > 1) throw new CliError("Usage: alcoven task done <address> [--note <text>]");
    const args = { action: "done", task: address, ...(merged.note ? { note: merged.note } : {}) };
    return invokeTool(merged, "task", args, io);
  }
  if (sub === "reopen") {
    const { flags, positionals } = parseFlags(rest);
    const merged = { ...baseFlags, ...flags };
    const address = positionals[0];
    if (!address || positionals.length > 1) throw new CliError("Usage: alcoven task reopen <address>");
    return invokeTool(merged, "task", { action: "reopen", task: address }, io);
  }
  if (sub === "handoff") {
    const { flags, positionals } = parseFlags(rest, {
      booleans: ["clear"],
      values: HANDOFF_VALUE_FLAGS,
    });
    const merged = { ...baseFlags, ...flags };
    const address = positionals[0];
    if (!address || positionals.length > 1) {
      throw new CliError(
        "Usage: alcoven task handoff <address> [--url <url>] [--cmd <cmd>] [--copy <text>] [--time <t>] [--unblocks <text>] [--resume <schedule>] [--clear]",
      );
    }
    const handoff = collectHandoff(flags);
    if (merged.clear && handoff) {
      throw new CliError("Cannot combine --clear with handoff fields (--url, --cmd, --copy, --time, --unblocks, --resume).");
    }
    if (!merged.clear && !handoff) {
      throw new CliError("Pass at least one handoff option (--url, --cmd, --copy, --time, --unblocks, --resume) or --clear.");
    }
    const args = { action: "handoff", task: address, handoff: merged.clear ? null : handoff };
    // Trailing `--url` sets handoff.url; only a leading `--url` sets the server URL.
    return invokeTool({ ...merged, url: baseFlags.url }, "task", args, io);
  }
  throw new CliError("Usage: alcoven task <add|done|reopen|handoff> ...");
}

async function handleClaim(argv, baseFlags, io) {
  const { flags, positionals } = parseFlags(argv, {
    booleans: ["force"],
    values: ["note", "ttl"],
  });
  const merged = { ...baseFlags, ...flags };
  const scope = positionals[0];
  if (!scope || positionals.length > 1) {
    throw new CliError("Usage: alcoven claim <scope> [--note <text>] [--ttl <5-480>] [--force]");
  }
  const args = { action: "set", scope };
  if (merged.note) args.note = merged.note;
  if (merged.ttl !== undefined) args.ttl_minutes = parsePositiveInt(merged.ttl, "ttl", { min: 5, max: 480 });
  if (merged.force) args.force = true;
  return invokeTool(merged, "claim", args, io);
}

async function handleRelease(argv, baseFlags, io) {
  const { flags, positionals } = parseFlags(argv);
  const merged = { ...baseFlags, ...flags };
  const scope = positionals[0];
  if (!scope || positionals.length > 1) throw new CliError("Usage: alcoven release <scope>");
  return invokeTool(merged, "claim", { action: "release", scope }, io);
}

async function handleClaims(argv, baseFlags, io) {
  const { flags, positionals } = parseFlags(argv);
  const merged = { ...baseFlags, ...flags };
  if (positionals.length) throw new CliError(`Unexpected argument: ${positionals[0]}`);
  return invokeTool(merged, "claim", { action: "list" }, io);
}

async function handleOutbox(argv, baseFlags, io) {
  const sub = argv[0];
  const rest = argv.slice(1);
  if (sub === "stage") {
    const { flags, positionals } = parseFlags(rest, {
      values: ["kind", "key", "to", "title", "body"],
    });
    const merged = { ...baseFlags, ...flags };
    if (positionals.length) throw new CliError(`Unexpected argument: ${positionals[0]}`);
    const missing = ["kind", "key", "to", "title", "body"].filter((k) => !merged[k]);
    if (missing.length) {
      throw new CliError(
        `Missing required option(s): ${missing.map((k) => `--${k}`).join(", ")}. ` +
        "Usage: alcoven outbox stage --kind <email|pr|post|command|webhook> --key <idempotency> --to <dest> --title <title> --body <text|@file>",
      );
    }
    const kind = String(merged.kind).toLowerCase();
    if (!OUTBOX_KINDS.has(kind)) {
      throw new CliError(`Invalid --kind "${merged.kind}". Choose one of: ${[...OUTBOX_KINDS].join(", ")}.`);
    }
    const payload = readValueOrFile(merged.body, io.cwd);
    return invokeTool(
      merged,
      "outbox",
      {
        action: "stage",
        kind,
        idempotency_key: merged.key,
        destination: merged.to,
        title: merged.title,
        payload,
      },
      io,
    );
  }
  if (sub === "list") {
    const { flags, positionals } = parseFlags(rest, { values: ["status"] });
    const merged = { ...baseFlags, ...flags };
    if (positionals.length) throw new CliError(`Unexpected argument: ${positionals[0]}`);
    const args = { action: "list" };
    if (merged.status) {
      const st = String(merged.status).toLowerCase();
      if (!OUTBOX_STATUSES.has(st)) {
        throw new CliError(`Invalid --status "${merged.status}". Choose one of: ${[...OUTBOX_STATUSES].join(", ")}.`);
      }
      args.status = st;
    }
    return invokeTool(merged, "outbox", args, io);
  }
  if (sub === "record") {
    const { flags, positionals } = parseFlags(rest, { values: ["ref"] });
    const merged = { ...baseFlags, ...flags };
    const id = positionals[0];
    if (!id || positionals.length > 1 || !merged.ref) {
      throw new CliError("Usage: alcoven outbox record <id> --ref <execution_ref>");
    }
    return invokeTool(merged, "outbox", { action: "record", id, execution_ref: merged.ref }, io);
  }
  throw new CliError("Usage: alcoven outbox <stage|list|record> ...");
}

async function handleRows(argv, baseFlags, io) {
  const { flags, positionals } = parseFlags(argv, { booleans: ["again"] });
  const merged = { ...baseFlags, ...flags };
  const [tablePath, rawJson] = positionals;
  if (!tablePath || !rawJson || positionals.length > 2) {
    throw new CliError("Usage: alcoven rows <path> '<json-object-or-array>' [--again]");
  }
  const parsed = parseJsonArg(rawJson, "rows", io.cwd);
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  if (!rows.length || !rows.every((r) => r && typeof r === "object" && !Array.isArray(r))) {
    throw new CliError("Rows argument must be a JSON object or non-empty array of JSON objects.");
  }
  const args = { table: tablePath, rows };
  if (merged.again) args.again = true;
  return invokeTool(merged, "add_rows", args, io);
}

function handleCheck(argv, baseFlags, io) {
  const { flags, positionals } = parseFlags(argv, { booleans: ["all", "staged"] });
  const merged = { ...baseFlags, ...flags };
  const result = runChecks({
    cwd: io.cwd,
    files: positionals,
    all: Boolean(merged.all),
    staged: Boolean(merged.staged),
  });
  io.stdout(formatCheckReport(result, { json: Boolean(merged.json) }));
  return result.ok ? 0 : 1;
}

async function handleTool(argv, baseFlags, io) {
  const { flags, positionals } = parseFlags(argv);
  const merged = { ...baseFlags, ...flags };
  const [name, rawArgs] = positionals;
  if (!name || positionals.length > 2) {
    throw new CliError("Usage: alcoven tool <name> ['<json-args>']");
  }
  const args = rawArgs ? parseJsonArg(rawArgs, "tool arguments", io.cwd) : {};
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    throw new CliError("Tool arguments must be a JSON object.");
  }
  return invokeTool(merged, name, args, io);
}

export async function runCli(argv, options = {}) {
  const io = {
    cwd: options.cwd ?? process.cwd(),
    env: options.env ?? process.env,
    homeDir: options.homeDir,
    fetchImpl: options.fetchImpl,
    stdout: options.stdout ?? ((line) => console.log(line)),
    stderr: options.stderr ?? ((line) => console.error(line)),
  };

  try {
    const { command, globalFlags, rest } = extractCommand(argv);
    if (globalFlags.version) {
      io.stdout(VERSION);
      return 0;
    }
    if (globalFlags.help || !command || command === "help") {
      io.stdout(HELP);
      return 0;
    }
    if (rest.includes("--help") || rest.includes("-h")) {
      io.stdout(HELP);
      return 0;
    }

    switch (command) {
      case "open": return await handleOpen(rest, globalFlags, io, false);
      case "snapshot": return await handleOpen(rest, globalFlags, io, true);
      case "search": return await handleSearch(rest, globalFlags, io);
      case "grep": return await handleGrep(rest, globalFlags, io);
      case "numbers": return await handleNumbers(rest, globalFlags, io);
      case "task": return await handleTask(rest, globalFlags, io);
      case "claim": return await handleClaim(rest, globalFlags, io);
      case "release": return await handleRelease(rest, globalFlags, io);
      case "claims": return await handleClaims(rest, globalFlags, io);
      case "outbox": return await handleOutbox(rest, globalFlags, io);
      case "rows": return await handleRows(rest, globalFlags, io);
      case "check": return handleCheck(rest, globalFlags, io);
      case "tool": return await handleTool(rest, globalFlags, io);
      default:
        throw new CliError(`Unknown command "${command}". Run "alcoven help" for available commands.`);
    }
  } catch (err) {
    if (err instanceof CliError || err instanceof McpError) {
      io.stderr(err.message);
      return err.exitCode ?? 1;
    }
    io.stderr(err?.message || String(err));
    return 1;
  }
}

const canonical = (p) => {
  try { return realpathSync(p); } catch { return resolve(p); }
};
const isMain = process.argv[1] && canonical(fileURLToPath(import.meta.url)) === canonical(process.argv[1]);
if (isMain) {
  const code = await runCli(process.argv.slice(2));
  process.exit(code);
}
