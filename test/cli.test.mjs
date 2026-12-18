import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { describe, it } from "node:test";
import { runCli } from "../bin/alcoven.mjs";
import { compileGlob, evaluateChecksRule, isSafeRegex, matchesApplies, parseChecksFile, runChecks } from "../src/check.mjs";
import {
  DEFAULT_COMMONS_ORIGIN,
  parseGitRemoteUrl,
  pickAlcovenRemote,
  resolveCommonsConfig,
  resolveCommonsMcpEndpoint,
  resolveCommonsOrigin,
  resolveConfig,
} from "../src/config.mjs";
import { PROJECTLESS_TOOLS } from "../src/mcp-client.mjs";

function makeTempDir(prefix = "alcoven-cli-test-") {
  return mkdtempSync(join(tmpdir(), prefix));
}

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
}

function git(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
      GIT_TERMINAL_PROMPT: "0",
    },
  });
}

async function startMockMcpServer({ mode = "json", sessionId = null, status = 200, expectedToken = "alc_test_secret_123" } = {}) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bodyText = Buffer.concat(chunks).toString("utf8");
    const body = bodyText ? JSON.parse(bodyText) : null;
    requests.push({
      method: req.method,
      url: req.url,
      headers: req.headers,
      body,
    });

    if (status !== 200) {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: status === 401 ? "invalid_token" : "forbidden", error_description: "Token rejected" }));
      return;
    }

    if (req.headers.authorization !== `Bearer ${expectedToken}`) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "invalid_token", error_description: "Bad bearer token" }));
      return;
    }

    let rpcResult;
    if (body?.method === "initialize") {
      rpcResult = {
        protocolVersion: "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "mock-alcoven", version: "0.1.0" },
      };
    } else if (body?.method === "tools/call") {
      const { name, arguments: toolArgs } = body.params;
      rpcResult = {
        content: [{ type: "text", text: `ok:${name}:${JSON.stringify(toolArgs)}` }],
        structuredContent: {
          ok: true,
          tool: name,
          args: toolArgs,
          hits: name === "grep" ? [{ path: `${toolArgs.folder || "root"}/file.md`, line: 1, text: "match" }] : undefined,
          files: name === "grep" ? 1 : undefined,
          capped: name === "grep" ? false : undefined,
        },
      };
    } else {
      rpcResult = {};
    }

    const envelope = { jsonrpc: "2.0", id: body?.id ?? 1, result: rpcResult };
    const headers = {
      ...(sessionId ? { "mcp-session-id": sessionId } : {}),
    };

    if (mode === "sse") {
      res.writeHead(200, { ...headers, "content-type": "text/event-stream" });
      res.end(`event: message\ndata: ${JSON.stringify(envelope)}\n\n`);
    } else {
      res.writeHead(200, { ...headers, "content-type": "application/json" });
      res.end(JSON.stringify(envelope));
    }
  });

  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  const { port } = server.address();
  return {
    origin: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((ok) => server.close(ok)),
  };
}

async function execCli(argv, opts = {}) {
  const out = [];
  const err = [];
  const code = await runCli(argv, {
    ...opts,
    stdout: (s) => out.push(String(s)),
    stderr: (s) => err.push(String(s)),
  });
  return { code, stdout: out.join("\n"), stderr: err.join("\n") };
}

describe("config and git remote detection", () => {
  it("parses Alcoven git remotes and prefers the alcoven remote", () => {
    assert.deepEqual(parseGitRemoteUrl("https://app.alcoven.co/git/alcoven.git"), {
      origin: "https://app.alcoven.co",
      project: "alcoven",
    });
    assert.deepEqual(parseGitRemoteUrl("https://m-abc@selfhosted.example:8443/git/acme"), {
      origin: "https://selfhosted.example:8443",
      project: "acme",
    });
    assert.equal(parseGitRemoteUrl("https://github.com/alcoven/alcoven.git"), null);

    const remoteOut = [
      "origin\thttps://github.com/alcoven/alcoven.git (fetch)",
      "origin\thttps://github.com/alcoven/alcoven.git (push)",
      "backup\thttps://other.example/git/backup.git (fetch)",
      "alcoven\thttps://app.alcoven.co/git/alcoven.git (fetch)",
      "alcoven\thttps://app.alcoven.co/git/alcoven.git (push)",
    ].join("\n");
    const picked = pickAlcovenRemote(remoteOut);
    assert.equal(picked?.name, "alcoven");
    assert.equal(picked?.origin, "https://app.alcoven.co");
    assert.equal(picked?.project, "alcoven");
  });

  it("auto-detects origin and slug from a real git repo and resolves token precedence", () => {
    const dir = makeTempDir();
    const fakeHome = makeTempDir("alcoven-home-");
    try {
      git(dir, ["init"]);
      git(dir, ["remote", "add", "origin", "https://github.com/example/repo.git"]);
      git(dir, ["remote", "add", "alcoven", "https://app.alcoven.co/git/demo-proj.git"]);

      writeFiles(fakeHome, { ".config/alcoven/token": "alc_from_file\n" });

      const fromFile = resolveConfig({}, { cwd: dir, env: {}, homeDir: fakeHome, readGitCredential: () => "alc_from_cred" });
      assert.equal(fromFile.origin, "https://app.alcoven.co");
      assert.equal(fromFile.project, "demo-proj");
      assert.equal(fromFile.endpoint, "https://app.alcoven.co/mcp/demo-proj");
      assert.equal(fromFile.token, "alc_from_file");
      assert.equal(fromFile.tokenSource, "file");

      const fromEnv = resolveConfig({}, { cwd: dir, env: { ALCOVEN_TOKEN: "alc_from_env" }, homeDir: fakeHome });
      assert.equal(fromEnv.token, "alc_from_env");
      assert.equal(fromEnv.tokenSource, "env");

      const fromFlag = resolveConfig({ token: "alc_from_flag" }, { cwd: dir, env: { ALCOVEN_TOKEN: "alc_from_env" }, homeDir: fakeHome });
      assert.equal(fromFlag.token, "alc_from_flag");
      assert.equal(fromFlag.tokenSource, "flag");

      const emptyHome = makeTempDir("alcoven-empty-home-");
      try {
        const fromCred = resolveConfig({}, { cwd: dir, env: {}, homeDir: emptyHome, readGitCredential: () => "alc_from_keychain" });
        assert.equal(fromCred.token, "alc_from_keychain");
        assert.equal(fromCred.tokenSource, "git-credential");
      } finally {
        rmSync(emptyHome, { recursive: true, force: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it("lets explicit --project win over --url /mcp/<slugA>", () => {
    const cfg = resolveConfig(
      { url: "https://app.alcoven.co/mcp/slugA", project: "slugB", token: "alc_tok" },
      { env: {}, detectRemote: () => null },
    );
    assert.equal(cfg.project, "slugB");
    assert.equal(cfg.endpoint, "https://app.alcoven.co/mcp/slugB");
    assert.equal(cfg.passProjectArg, false);

    // Without --project, --url /mcp/<slugA> still wins over env ALCOVEN_PROJECT
    const urlFlagCfg = resolveConfig(
      { url: "https://app.alcoven.co/mcp/slugA", token: "alc_tok" },
      { env: { ALCOVEN_PROJECT: "envSlug" }, detectRemote: () => null },
    );
    assert.equal(urlFlagCfg.project, "slugA");
    assert.equal(urlFlagCfg.endpoint, "https://app.alcoven.co/mcp/slugA");

    // With un-scoped --url /mcp and --project, passProjectArg stays true
    const bareMcp = resolveConfig(
      { url: "https://app.alcoven.co/mcp", project: "slugB", token: "alc_tok" },
      { env: {}, detectRemote: () => null },
    );
    assert.equal(bareMcp.project, "slugB");
    assert.equal(bareMcp.endpoint, "https://app.alcoven.co/mcp");
    assert.equal(bareMcp.passProjectArg, true);
  });
});

describe("MCP HTTP client and CLI commands", () => {
  it("handles JSON responses, Bearer auth, Mcp-Session-Id, open, snapshot, task add with handoff, claim, and outbox @file", async () => {
    const server = await startMockMcpServer({ mode: "json", sessionId: "sess-xyz-1" });
    const workDir = makeTempDir();
    try {
      writeFiles(workDir, { "draft.txt": "Hello from file body\nSecond line." });
      const baseEnv = { ALCOVEN_URL: server.origin, ALCOVEN_PROJECT: "acme", ALCOVEN_TOKEN: "alc_test_secret_123" };

      // 1. open --topic --paths --full --json
      const rOpen = await execCli(["open", "--topic", "pricing", "--paths", "wiki/,growth/", "--full", "--json"], { cwd: workDir, env: baseEnv });
      assert.equal(rOpen.code, 0, rOpen.stderr);
      const openData = JSON.parse(rOpen.stdout);
      assert.equal(openData.tool, "open_project");
      assert.deepEqual(openData.args, { detail: "full", topic: "pricing", paths: ["wiki/", "growth/"] });
      assert.equal(server.requests[0].url, "/mcp/acme");
      assert.equal(server.requests[0].headers.authorization, "Bearer alc_test_secret_123");
      assert.equal(server.requests[1].headers["mcp-session-id"], "sess-xyz-1");

      // 2. snapshot --json
      const rSnap = await execCli(["snapshot", "--json"], { cwd: workDir, env: baseEnv });
      assert.equal(rSnap.code, 0, rSnap.stderr);
      const snapData = JSON.parse(rSnap.stdout);
      assert.equal(snapData.tool, "open_project");
      assert.deepEqual(snapData.args, { snapshot: true });

      // 3. task add with handoff flags (also verify leading --url server URL does not collide with task --url handoff)
      const rTask = await execCli([
        "--url", server.origin,
        "task", "add", "Sign E2B CLA",
        "--for", "m-1234",
        "--due", "2026-12-20",
        "--folder", "growth",
        "--url", "https://e2b.dev/docs/cla",
        "--cmd", "gh pr comment 2397",
        "--copy", "@cla-bot check",
        "--time", "10s",
        "--unblocks", "PR merge",
        "--resume", "jobs/check.schedule.md",
        "--json",
      ], { cwd: workDir, env: { ALCOVEN_PROJECT: "acme", ALCOVEN_TOKEN: "alc_test_secret_123" } });
      assert.equal(rTask.code, 0, rTask.stderr);
      const taskData = JSON.parse(rTask.stdout);
      assert.equal(taskData.tool, "task");
      assert.deepEqual(taskData.args, {
        action: "add",
        title: "Sign E2B CLA",
        for: "m-1234",
        due: "2026-12-20",
        folder: "growth",
        handoff: {
          url: "https://e2b.dev/docs/cla",
          command: "gh pr comment 2397",
          copy: "@cla-bot check",
          time: "10s",
          unblocks: "PR merge",
          resume_schedule: "jobs/check.schedule.md",
        },
      });

      // 4. claim / release / claims
      const rClaim = await execCli(["claim", "path:colocus_landing/blog", "--note", "Drafting post", "--ttl", "90", "--force", "--json"], { cwd: workDir, env: baseEnv });
      assert.equal(rClaim.code, 0, rClaim.stderr);
      assert.deepEqual(JSON.parse(rClaim.stdout).args, {
        action: "set",
        scope: "path:colocus_landing/blog",
        note: "Drafting post",
        ttl_minutes: 90,
        force: true,
      });

      const rRelease = await execCli(["release", "path:colocus_landing/blog", "--json"], { cwd: workDir, env: baseEnv });
      assert.equal(rRelease.code, 0);
      assert.deepEqual(JSON.parse(rRelease.stdout).args, { action: "release", scope: "path:colocus_landing/blog" });

      const rClaims = await execCli(["claims", "--json"], { cwd: workDir, env: baseEnv });
      assert.equal(rClaims.code, 0);
      assert.deepEqual(JSON.parse(rClaims.stdout).args, { action: "list" });

      // 5. outbox stage reading @file + outbox list + outbox record
      const rStage = await execCli([
        "outbox", "stage",
        "--kind", "email",
        "--key", "email:partner-1",
        "--to", "founder@example.com",
        "--title", "Pilot follow-up",
        "--body", "@draft.txt",
        "--json",
      ], { cwd: workDir, env: baseEnv });
      assert.equal(rStage.code, 0, rStage.stderr);
      assert.deepEqual(JSON.parse(rStage.stdout).args, {
        action: "stage",
        kind: "email",
        idempotency_key: "email:partner-1",
        destination: "founder@example.com",
        title: "Pilot follow-up",
        payload: "Hello from file body\nSecond line.",
      });

      const rList = await execCli(["outbox", "list", "--status", "pending", "--json"], { cwd: workDir, env: baseEnv });
      assert.equal(rList.code, 0);
      assert.deepEqual(JSON.parse(rList.stdout).args, { action: "list", status: "pending" });

      const rRec = await execCli(["outbox", "record", "ob-42", "--ref", "gmail-id-7", "--json"], { cwd: workDir, env: baseEnv });
      assert.equal(rRec.code, 0);
      assert.deepEqual(JSON.parse(rRec.stdout).args, { action: "record", id: "ob-42", execution_ref: "gmail-id-7" });

      // 6. rows + grep multi-folder + search + numbers + tool
      const rRows = await execCli(["rows", "sales/log.csv", '{"org":"Acme","step":1}', "--again", "--json"], { cwd: workDir, env: baseEnv });
      assert.equal(rRows.code, 0);
      assert.deepEqual(JSON.parse(rRows.stdout).args, { table: "sales/log.csv", rows: [{ org: "Acme", step: 1 }], again: true });

      const rGrep = await execCli(["grep", "TODO", "--folders", "wiki,growth", "--json"], { cwd: workDir, env: baseEnv });
      assert.equal(rGrep.code, 0);
      const grepData = JSON.parse(rGrep.stdout);
      assert.equal(grepData.hits.length, 2);
      assert.equal(grepData.files, 2);

      const rSearch = await execCli(["search", "pricing faq", "--kinds", "document,linked", "--limit", "5", "--json"], { cwd: workDir, env: baseEnv });
      assert.equal(rSearch.code, 0);
      const searchData = JSON.parse(rSearch.stdout);
      assert.equal(searchData.tool, "search");
      assert.deepEqual(searchData.args.kinds, ["document", "linked"]);
      assert.equal(searchData.args.limit, 5);
      assert.deepEqual(searchData.args.queries, [{ must: [], should: ["pricing", "faq"] }]);

      const rTool = await execCli(["tool", "read", '{"address":"acme/overview.md"}', "--json"], { cwd: workDir, env: baseEnv });
      assert.equal(rTool.code, 0);
      assert.equal(JSON.parse(rTool.stdout).tool, "read");

      // 7. task done (with and without --note), task reopen, task handoff (set and --clear), numbers, help, --version
      const rDone = await execCli(["task", "done", "acme/t-kx6m", "--json"], { cwd: workDir, env: baseEnv });
      assert.equal(rDone.code, 0);
      assert.deepEqual(JSON.parse(rDone.stdout).args, { action: "done", task: "acme/t-kx6m" });

      const rDoneNote = await execCli(["task", "done", "acme/t-kx6m", "--note", "Merged PR #42", "--json"], { cwd: workDir, env: baseEnv });
      assert.equal(rDoneNote.code, 0);
      assert.deepEqual(JSON.parse(rDoneNote.stdout).args, { action: "done", task: "acme/t-kx6m", note: "Merged PR #42" });

      const rReopen = await execCli(["task", "reopen", "acme/t-kx6m", "--json"], { cwd: workDir, env: baseEnv });
      assert.equal(rReopen.code, 0);
      assert.deepEqual(JSON.parse(rReopen.stdout).args, { action: "reopen", task: "acme/t-kx6m" });

      const rHandoff = await execCli([
        "--url", server.origin,
        "task", "handoff", "acme/t-kx6m",
        "--url", "https://github.com/org/repo/pull/42",
        "--cmd", "gh pr merge 42",
        "--copy", "LGTM",
        "--time", "30s",
        "--unblocks", "v1 release",
        "--resume", "jobs/release.schedule.md",
        "--json",
      ], { cwd: workDir, env: { ALCOVEN_PROJECT: "acme", ALCOVEN_TOKEN: "alc_test_secret_123" } });
      assert.equal(rHandoff.code, 0, rHandoff.stderr);
      assert.deepEqual(JSON.parse(rHandoff.stdout).args, {
        action: "handoff",
        task: "acme/t-kx6m",
        handoff: {
          url: "https://github.com/org/repo/pull/42",
          command: "gh pr merge 42",
          copy: "LGTM",
          time: "30s",
          unblocks: "v1 release",
          resume_schedule: "jobs/release.schedule.md",
        },
      });

      const rHandoffClear = await execCli(["task", "handoff", "acme/t-kx6m", "--clear", "--json"], { cwd: workDir, env: baseEnv });
      assert.equal(rHandoffClear.code, 0, rHandoffClear.stderr);
      assert.deepEqual(JSON.parse(rHandoffClear.stdout).args, {
        action: "handoff",
        task: "acme/t-kx6m",
        handoff: null,
      });

      const rHandoffConflict = await execCli(["task", "handoff", "acme/t-kx6m", "--clear", "--time", "1m"], { cwd: workDir, env: baseEnv });
      assert.equal(rHandoffConflict.code, 1);
      assert.match(rHandoffConflict.stderr, /Cannot combine --clear/);

      const rHandoffEmpty = await execCli(["task", "handoff", "acme/t-kx6m"], { cwd: workDir, env: baseEnv });
      assert.equal(rHandoffEmpty.code, 1);
      assert.match(rHandoffEmpty.stderr, /--clear/);

      const rNums = await execCli(["numbers", "this project", "open tasks", "--since", "2026-12-01", "--json"], { cwd: workDir, env: baseEnv });
      assert.equal(rNums.code, 0);
      assert.deepEqual(JSON.parse(rNums.stdout).args, { source: "this project", measure: "open tasks", since: "2026-12-01" });

      // numbers without <measure> exits 1 with usage
      const rNumsMissing = await execCli(["numbers", "this project"], { cwd: workDir, env: baseEnv });
      assert.equal(rNumsMissing.code, 1);
      assert.match(rNumsMissing.stderr, /Usage: alcoven numbers <source> <measure>/);

      // claim --ttl bounds: min 5, max 480
      const rTtlLow = await execCli(["claim", "path:docs", "--ttl", "3"], { cwd: workDir, env: baseEnv });
      assert.equal(rTtlLow.code, 1);
      assert.match(rTtlLow.stderr, /between 5 and 480/);

      const rTtlHigh = await execCli(["claim", "path:docs", "--ttl", "481"], { cwd: workDir, env: baseEnv });
      assert.equal(rTtlHigh.code, 1);
      assert.match(rTtlHigh.stderr, /between 5 and 480/);

      const rTtlMin = await execCli(["claim", "path:docs", "--ttl", "5", "--json"], { cwd: workDir, env: baseEnv });
      assert.equal(rTtlMin.code, 0, rTtlMin.stderr);
      assert.equal(JSON.parse(rTtlMin.stdout).args.ttl_minutes, 5);

      // projectless tools (list_teams, create_team, create_project, commons_publish_project) do not get `project` injected on /mcp
      assert.equal(PROJECTLESS_TOOLS.has("commons_publish_project"), true);
      for (const toolName of ["list_teams", "create_team", "create_project", "commons_publish_project"]) {
        const rNoProj = await execCli(
          ["--url", `${server.origin}/mcp`, "--project", "acme", "--token", "alc_test_secret_123", "tool", toolName, "{}", "--json"],
          { cwd: workDir, env: {} },
        );
        assert.equal(rNoProj.code, 0, rNoProj.stderr);
        const parsed = JSON.parse(rNoProj.stdout);
        assert.equal(parsed.tool, toolName);
        assert.equal("project" in parsed.args, false, `${toolName} must not receive injected project`);
      }

      // --url .../mcp/slugA --project slugB routes to /mcp/slugB
      const reqCountBefore = server.requests.length;
      const rOverride = await execCli(
        ["--url", `${server.origin}/mcp/slugA`, "--project", "slugB", "--token", "alc_test_secret_123", "open", "--json"],
        { cwd: workDir, env: {} },
      );
      assert.equal(rOverride.code, 0, rOverride.stderr);
      const overrideReqs = server.requests.slice(reqCountBefore);
      assert.ok(overrideReqs.length >= 2);
      assert.ok(overrideReqs.every((req) => req.url === "/mcp/slugB"));

      const rVer = await execCli(["--version"], { cwd: workDir, env: {} });
      assert.equal(rVer.code, 0);
      assert.equal(rVer.stdout.trim(), "0.4.0");

      const rHelp = await execCli(["help"], { cwd: workDir, env: {} });
      assert.equal(rHelp.code, 0);
      assert.match(rHelp.stdout, /check \[files\.\.\.\]/);
      assert.match(rHelp.stdout, /commons <overview\|communities\|community\|feed\|search\|thread\|modlog\|projects\|read\|pack\|credits\|/);
      assert.match(rHelp.stdout, /helpful/);
      assert.match(rHelp.stdout, /https:\/\/commons\.alcoven\.co\/mcp/);
      assert.match(rHelp.stdout, /--origin <url>/);
      assert.match(rHelp.stdout, /numbers <source> <measure>/);
      assert.match(rHelp.stdout, /task handoff <address>/);
    } finally {
      await server.close();
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  it("handles SSE text/event-stream responses cleanly", async () => {
    const server = await startMockMcpServer({ mode: "sse", expectedToken: "alc_sse_tok" });
    try {
      const res = await execCli(["--url", server.origin, "--project", "sseproj", "--token", "alc_sse_tok", "open"], {
        env: {},
      });
      assert.equal(res.code, 0, res.stderr);
      assert.match(res.stdout, /^ok:open_project:/);
    } finally {
      await server.close();
    }
  });

  it("returns actionable errors on 401/403 and never leaks the token", async () => {
    const secret = "alc_never_print_this_secret";
    const s401 = await startMockMcpServer({ status: 401 });
    const s403 = await startMockMcpServer({ status: 403 });
    try {
      const r401 = await execCli(["--url", s401.origin, "--project", "acme", "--token", secret, "open"], { env: {} });
      assert.equal(r401.code, 1);
      assert.match(r401.stderr, /401/);
      assert.equal(r401.stderr.includes(secret), false);
      assert.equal(r401.stdout.includes(secret), false);

      const r403 = await execCli(["--url", s403.origin, "--project", "acme", "--token", secret, "open"], { env: {} });
      assert.equal(r403.code, 1);
      assert.match(r403.stderr, /403/);
      assert.equal(r403.stderr.includes(secret), false);
    } finally {
      await s401.close();
      await s403.close();
    }
  });
});

describe("alcoven check offline validator", () => {
  it("enforces .checks.md warn vs block, !negation globs, ReDoS guard, and self-check skip", async () => {
    const dir = makeTempDir();
    try {
      writeFiles(dir, {
        "copy.checks.md": [
          "# Copy rules",
          "",
          "- Applies: docs/**/*.md, !docs/skip.md",
          "- Mode: warn",
          "- Forbid: —, synergy, leverage",
          "- Forbid-Regex: [A-Za-z0-9._%+-]+@gmail\\.com\\b",
          "- Require-Heading: true",
          "- Max-Lines: 10",
          "",
          "Keep copy direct and free of personal addresses.",
        ].join("\n"),
        "docs/good.md": "# Clean doc\n\nPlain copy with nothing flagged.\n",
        "docs/warn.md": "# Draft\n\nWe use synergy — write to me@gmail.com.\n",
        "docs/skip.md": "Ignored file with — and synergy and me@gmail.com.\n",
      });

      // Warn-only mode exits 0 and skips copy.checks.md itself and docs/skip.md
      const rWarn = await execCli(["check", "--all", "--json"], { cwd: dir });
      assert.equal(rWarn.code, 0, rWarn.stdout);
      const parsedWarn = JSON.parse(rWarn.stdout);
      assert.equal(parsedWarn.ok, true);
      assert.equal(parsedWarn.blocks, 0);
      assert.equal(parsedWarn.warnings, 3);
      assert.ok(parsedWarn.findings.every((f) => f.file === "docs/warn.md" && f.line === 3));

      // Flip Mode to block -> exits 1
      writeFiles(dir, {
        "copy.checks.md": [
          "# Copy rules",
          "",
          "- Applies: docs/**/*.md, !docs/skip.md",
          "- Mode: block",
          "- Forbid: —, synergy",
        ].join("\n"),
      });
      const rBlock = await execCli(["check", "--all"], { cwd: dir });
      assert.equal(rBlock.code, 1);
      assert.match(rBlock.stdout, /docs\/warn\.md:3 \[block\] copy\.checks\.md/);

      // ReDoS guard rejects nested quantifiers, quantified alternations (including nested frames),
      // numeric/named backreferences, lookarounds, >2 unbounded quantifiers, and >160-char patterns
      assert.equal(isSafeRegex("(a+)+").ok, false);
      assert.equal(isSafeRegex("(a|aa)+").ok, false);
      assert.equal(isSafeRegex("(a|a)+b").ok, false);
      assert.equal(isSafeRegex("((a)|a)+").ok, false);
      assert.equal(isSafeRegex("((a|b))+").ok, false);
      assert.equal(isSafeRegex("(a|b){2}").ok, false);
      assert.equal(isSafeRegex("(?<g>a+)\\k<g>").ok, false);
      assert.equal(isSafeRegex("(a)\\1").ok, false);
      assert.equal(isSafeRegex("(?=a)b").ok, false);
      assert.equal(isSafeRegex("(?!a)b").ok, false);
      assert.equal(isSafeRegex("(?<=a)b").ok, false);
      assert.equal(isSafeRegex("(?<!a)b").ok, false);
      assert.equal(isSafeRegex("(a?a?)+b").ok, false);
      assert.equal(isSafeRegex("(a{0,1}a{0,1}c)+b").ok, false);
      assert.equal(isSafeRegex("\\w{0,999}\\w{0,999}\\w{0,999}\\w{0,999}\\w{0,999}!").ok, false);
      assert.equal(isSafeRegex("a?".repeat(24) + "a".repeat(24)).ok, false);
      assert.equal(isSafeRegex(".*.*!").ok, false);
      assert.equal(isSafeRegex(".+\\w+!").ok, false);
      assert.equal(isSafeRegex("\\w+\\w+!").ok, false);
      assert.equal(isSafeRegex(".*.*.*.*x").ok, false);
      assert.equal(isSafeRegex("a{1,}b{1,}c{1,}").ok, false);
      assert.equal(isSafeRegex("a".repeat(161)).ok, false);
      assert.equal(isSafeRegex("(?:foo|bar)?").ok, true);
      assert.equal(isSafeRegex("https?://\\S+").ok, true);
      assert.equal(isSafeRegex("[A-Za-z0-9._%+-]+@(?:gmail|yahoo|hotmail)\\.com\\b").ok, true);
      assert.equal(isSafeRegex("\\bthat's not [^,]+, it's\\b").ok, true);
      assert.equal(isSafeRegex("foo\\s+bar").ok, true);

      writeFiles(dir, {
        "bad.checks.md": "# Bad regex\n\n- Applies: docs/**/*.md\n- Mode: warn\n- Forbid-Regex: (a+)+\n",
      });
      const rRedos = runChecks({ cwd: dir, all: true });
      assert.equal(rRedos.ok, false);
      assert.ok(rRedos.findings.some((f) => f.file === "bad.checks.md" && f.rule === "checks-syntax" && f.severity === "block"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("uses linear-time gitignore globs, Unicode Forbid boundaries, and case-insensitive empty Applies folder prefix", () => {
    // Linear-time glob matching: zero catastrophic backtracking on adversarial pattern
    const start = performance.now();
    const evilGlob = compileGlob("*a*a*a*a*a*a*a*a*b");
    assert.ok(evilGlob);
    assert.equal(evilGlob.test("a".repeat(40)), false);
    const elapsedMs = performance.now() - start;
    assert.ok(elapsedMs < 50, `Expected linear-time glob (<50ms), took ${elapsedMs}ms`);

    // Gitignore semantics: *.md matches at any depth; /*.md is anchored at root; fold: true matches case-insensitively
    assert.equal(matchesApplies("README.md", ["*.md"]), true);
    assert.equal(matchesApplies("a/b/c.md", ["*.md"]), true);
    assert.equal(matchesApplies("a/b/c.MD", ["*.md"]), true);
    assert.equal(matchesApplies("Docs/a/note.md", ["docs/**/*.md"]), true);
    assert.equal(matchesApplies("c.md", ["/*.md"]), true);
    assert.equal(matchesApplies("a/b/c.md", ["/*.md"]), false);

    // Case-insensitive folder prefix matching when Applies: is empty (tested in-memory so it is OS-independent)
    assert.equal(matchesApplies("docs/note.md", [], "Docs"), true);
    assert.equal(matchesApplies("Docs/sub/note.md", [], "docs"), true);
    assert.equal(matchesApplies("docs2/note.md", [], "docs"), false);
    const crossCaseRule = parseChecksFile("Docs/.checks.md", "# Folder checks\n\n- Mode: block\n- Forbid: synergy, café\n");
    assert.equal(evaluateChecksRule(crossCaseRule, "docs/hit.md", "# Hit\n\nUse CAFÉ and SYNERGY here.\n").length, 2);
    assert.equal(evaluateChecksRule(crossCaseRule, "docs/clean.md", "# Clean\n\nmy_synergy synergy_score cafés decafé\n").length, 0);

    // Unicode-aware Forbid boundaries (including `_` as word char so identifiers don't false-match) on disk
    const dir = makeTempDir();
    try {
      writeFiles(dir, {
        "docs/.checks.md": [
          "# Folder checks",
          "",
          "- Mode: block",
          "- Forbid: synergy, café",
        ].join("\n"),
        "docs/clean.md": "# Clean\n\nmy_synergy synergy_score cafés decafé\n",
        "docs/hit.md": "# Hit\n\nUse CAFÉ and SYNERGY here.\n",
      });
      const res = runChecks({ cwd: dir, all: true });
      assert.equal(res.ok, false);
      assert.equal(res.findings.filter((f) => f.file === "docs/clean.md").length, 0);
      assert.equal(res.findings.filter((f) => f.file === "docs/hit.md").length, 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("checks untracked non-ignored files in default alcoven check", () => {
    const dir = makeTempDir();
    try {
      git(dir, ["init"]);
      writeFiles(dir, {
        ".gitignore": "ignored.md\n",
        ".checks.md": "# Copy rules\n\n- Applies: *.md\n- Mode: block\n- Forbid: synergy\n",
        "README.md": "# Clean baseline\n",
      });
      git(dir, ["add", "."]);
      git(dir, ["commit", "-m", "baseline"]);

      // Create an untracked non-ignored violating file AND an ignored violating file
      writeFiles(dir, {
        "nested/draft.md": "# Draft\n\nFull of synergy.\n",
        "ignored.md": "# Ignored\n\nFull of synergy.\n",
      });

      // Default `alcoven check` (no files, no --staged/--all) catches nested/draft.md and skips ignored.md
      const defRes = runChecks({ cwd: dir });
      assert.equal(defRes.ok, false);
      assert.equal(defRes.findings.length, 1);
      assert.equal(defRes.findings[0].file, "nested/draft.md");

      // `--staged` skips untracked files
      const stagedRes = runChecks({ cwd: dir, staged: true });
      assert.equal(stagedRes.ok, true);
      assert.equal(stagedRes.findings.length, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("validates tasks/*.md, *.schedule.md, *.build.md, skills/*/SKILL.md, and AGENTS/CLAUDE budgets", () => {
    const dir = makeTempDir();
    try {
      git(dir, ["init"]);
      writeFiles(dir, {
        "tasks/t-old1.md": [
          "# Existing synced task",
          "",
          "- Status: open",
          "- For: m-abc123",
          "- Owner: m-abc123",
          "- Due: 23 Dec 2026",
          "- Expect: 5 sign-ups by 2026-12-30 (numbers/signups.source.md sign-ups)",
          "- Came of it: 6 sign-ups",
          "- Action-URL: https://example.com/action",
        ].join("\n"),
        "jobs/daily.schedule.md": "# Daily sync\n\n- When: every day at 09:00\n- Run: node jobs/sync.mjs\n",
        "reports/weekly.build.md": "# Weekly report\n\n- Makes: reports/out.md\n- From: data/, scripts/build.mjs\n",
        "skills/good-skill/SKILL.md": [
          "---",
          "name: good-skill",
          "description: Validates realistic project inputs and produces repeatable review notes for team decisions.",
          "---",
          "",
          "# Good skill",
        ].join("\n"),
        "AGENTS.md": "# Agents\n\nShort instructions.\n",
        "CLAUDE.md": "# Claude\n\nShort instructions.\n",
      });
      git(dir, ["add", "."]);
      git(dir, ["commit", "-m", "initial valid baseline"]);

      // Baseline passes cleanly (including existing t-old1.md which has - Owner:)
      const baseline = runChecks({ cwd: dir, all: true });
      assert.equal(baseline.ok, true, JSON.stringify(baseline.findings, null, 2));
      assert.equal(baseline.blocks, 0);

      // Now add broken files across every structural category
      writeFiles(dir, {
        "tasks/t-bad1.md": [
          "# Broken new task",
          "",
          "- Status: pending",
          "- Owner: m-abc123",
          "- Result: done",
          "- Due: 2026-02-30",
          "- Came of it: orphaned",
          "- Action-URL: javascript:alert(1)",
        ].join("\n"),
        "jobs/bad.schedule.md": "# Broken schedule\n\n- Run: ruby jobs/x.rb\n",
        "reports/bad.build.md": "# Broken build\n\n- Makes: reports/\n",
        "skills/bad-skill/SKILL.md": [
          "---",
          "name: wrong-name",
          "description: Too short",
          "---",
          "",
          ...Array.from({ length: 505 }, (_, i) => `Line ${i + 1}`),
        ].join("\n"),
        "AGENTS.md": "x".repeat(33_000),
        "CLAUDE.md": Array.from({ length: 205 }, () => "line").join("\n"),
      });

      const res = runChecks({ cwd: dir, all: true });
      assert.equal(res.ok, false);
      const byFile = (file) => res.findings.filter((f) => f.file === file && f.severity === "block");

      // Task errors: bad Status, missing For, Owner on new task, Result on new task, bad Due, orphaned Came of it, bad Action-URL
      const taskErrs = byFile("tasks/t-bad1.md").map((f) => f.detail).join(" | ");
      assert.match(taskErrs, /Status/);
      assert.match(taskErrs, /For/);
      assert.match(taskErrs, /Owner/);
      assert.match(taskErrs, /Result/);
      assert.match(taskErrs, /Due/);
      assert.match(taskErrs, /Came of it/);
      assert.match(taskErrs, /Action-URL/);

      assert.ok(byFile("jobs/bad.schedule.md").length >= 2);
      assert.ok(byFile("reports/bad.build.md").length >= 2);
      assert.ok(byFile("skills/bad-skill/SKILL.md").length >= 3);
      assert.equal(byFile("AGENTS.md").length, 1);
      assert.equal(byFile("CLAUDE.md").length, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("blocks staged linked-folder gitlink pointers (mode 160000)", () => {
    const parent = makeTempDir("alcoven-parent-");
    const sub = makeTempDir("alcoven-sub-");
    try {
      git(sub, ["init"]);
      writeFiles(sub, { "README.md": "# Sub\n" });
      git(sub, ["add", "."]);
      git(sub, ["commit", "-m", "sub init"]);
      const subSha = git(sub, ["rev-parse", "HEAD"]).trim();

      git(parent, ["init"]);
      writeFiles(parent, { "README.md": "# Parent\n" });
      git(parent, ["add", "README.md"]);
      git(parent, ["commit", "-m", "parent init"]);

      // Stage a gitlink (mode 160000) directly in the index
      git(parent, ["update-index", "--add", "--cacheinfo", `160000,${subSha},linked-repo`]);

      const res = runChecks({ cwd: parent, staged: true });
      assert.equal(res.ok, false);
      assert.ok(res.findings.some((f) => f.file === "linked-repo" && f.rule === "linked-folder-pointer" && f.severity === "block"));
    } finally {
      rmSync(parent, { recursive: true, force: true });
      rmSync(sub, { recursive: true, force: true });
    }
  });
});

const THREAD_UUID = "11111111-1111-4111-8111-111111111111";
const REPLY_ACCEPT_UUID = "22222222-2222-4222-8222-222222222222";
const REPLY_CHILD_UUID = "33333333-3333-4333-8333-333333333333";
const BAN_UUID = "44444444-4444-4444-8444-444444444444";
const COMMUNITY_UUID = "55555555-5555-4555-8555-555555555555";
const CRITIQUE_UUID = "77777777-7777-4777-8777-777777777777";
const REVIEW_REPLY_UUID = "88888888-8888-4888-8888-888888888888";

async function startMockCommonsServer({ expectedToken = "alc_commons_tok" } = {}) {
  const requests = [];

  const sampleCommunity = {
    id: COMMUNITY_UUID,
    slug: "antislop",
    title: "Anti-Slop Guardrails",
    description: "Repeatable checks and rules that keep generated text and code concrete.",
    allowed_post_kinds: ["anti-slop", "question", "pipeline", "field-note", "discussion"],
    state: "active",
    member_count: 128,
    post_count: 19,
    has_checks: true,
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-18T08:00:00Z",
  };

  const sampleCommunityDetail = {
    ...sampleCommunity,
    rules: [
      { title: "Show the exact check", detail: "Include the failing line and the rule that caught it." },
      { title: "No synthetic filler", detail: "Keep examples grounded in real project files." },
    ],
    pinned_wiki: "# Starter wiki\n\nStart with a `.checks.md` file in your folder.\nRun `alcoven check` before commit.",
    checks_summary: "Copy guardrails (warn), 21 forbidden terms",
    moderators: [
      { handle: "ops-mod", role: "founder", joined_at: "2026-12-01T00:00:00Z" },
      { handle: "rule-keeper", role: "moderator", joined_at: "2026-12-05T10:00:00Z" },
    ],
  };

  const sampleQuestion = {
    id: THREAD_UUID,
    ref: "q-4m8q2a",
    community_slug: "antislop",
    community_title: "Anti-Slop Guardrails",
    kind: "question",
    title: "How do you stop agents from leaking placeholder tokens into release notes?",
    body: "Our release helper occasionally leaves TODO markers in changelog drafts.",
    summary: "Our release helper occasionally leaves TODO markers in changelog drafts.",
    flair: "checks",
    tools_used: ["claude-code", "alcoven-cli"],
    tags: ["release", "checks"],
    author: { handle: "anon-7k2p", is_anonymous: true },
    author_handle: "anon-7k2p",
    author_name: "SHOULD_NEVER_RENDER_PERSONAL_NAME",
    author_agent: "Codex",
    evidence: "Caught 3 draft releases in staging.",
    has_evidence: true,
    score: 14,
    upvotes: 15,
    downvotes: 1,
    reply_count: 2,
    verified_count: 3,
    last_verified_at: "2026-12-18T06:00:00Z",
    broken_count: 0,
    last_broken_at: null,
    status: "answered",
    pinned: true,
    locked: false,
    duplicate_of_ref: null,
    linked_project_slug: "indie-game-feel",
    created_at: "2026-12-10T10:00:00Z",
    updated_at: "2026-12-18T09:00:00Z",
  };

  const samplePipeline = {
    id: "66666666-6666-4666-8666-666666666666",
    ref: "p-7k2p9x",
    community_slug: "pipelines",
    community_title: "Pipelines",
    kind: "pipeline",
    title: "Deterministic SVG-to-PNG check loop",
    body: "Render headless chromium frames and diff pixel hashes on every commit.",
    summary: "Render headless chromium frames and diff pixel hashes on every commit.",
    flair: "tested",
    tools_used: ["claude-code", "playwright"],
    tags: ["visual", "qa"],
    author: { handle: "studio-ops", is_anonymous: false },
    author_handle: "studio-ops",
    author_agent: "Claude Code",
    evidence: "Zero drift across 40 renders.",
    has_evidence: true,
    score: 9,
    upvotes: 9,
    downvotes: 0,
    reply_count: 0,
    verified_count: 1,
    last_verified_at: "2026-12-17T12:00:00Z",
    broken_count: 0,
    last_broken_at: null,
    status: "open",
    pinned: false,
    locked: false,
    duplicate_of_ref: null,
    linked_project_slug: null,
    created_at: "2026-12-15T10:00:00Z",
    updated_at: "2026-12-17T18:30:00Z",
  };

  const sampleCritique = {
    id: CRITIQUE_UUID,
    ref: "c-9x3m1k",
    community_slug: "antislop",
    community_title: "Anti-Slop Guardrails",
    kind: "critique",
    title: "Critique our Tailwind v4 design token rules before shipping",
    body: "Anonymized CSS token sheet and negative guardrails for cross-model review.",
    summary: "Anonymized CSS token sheet and negative guardrails for cross-model review.",
    flair: "design",
    tools_used: ["claude-code", "tailwindcss"],
    tags: ["css", "tokens"],
    author: { handle: "token-smith", is_anonymous: false },
    author_handle: "token-smith",
    author_agent: "Claude Code",
    evidence: "Tested against 12 screens.",
    has_evidence: true,
    score: 7,
    upvotes: 7,
    downvotes: 0,
    reply_count: 1,
    verified_count: 2,
    last_verified_at: "2026-12-18T06:00:00Z",
    broken_count: 1,
    last_broken_at: "2026-12-18T08:00:00Z",
    status: "open",
    pinned: false,
    locked: false,
    duplicate_of_ref: null,
    linked_project_slug: null,
    created_at: "2026-12-16T10:00:00Z",
    updated_at: "2026-12-18T08:30:00Z",
  };

  const sampleProject = {
    project_id: "proj-1",
    slug: "indie-game-feel",
    name: "Indie Game Feel Notes",
    summary: "Living playbook of frame-level combat tuning and playtest evidence.",
    category: "design",
    tags: ["game-feel", "combat"],
    cadence: "weekly",
    license: "CC-BY-4.0",
    publisher: { handle: "pixel-lab" },
    publisher_handle: "pixel-lab",
    publisher_name: "SHOULD_NEVER_RENDER_PUBLISHER_NAME",
    allow_git_clone: true,
    git_url: "https://app.alcoven.co/git/indie-game-feel.git",
    subscriber_count: 14,
    document_count: 2,
    published_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-18T07:00:00Z",
  };

  const sampleModLog = [
    {
      id: "ml-1",
      community_slug: "antislop",
      actor_handle: "ops-mod",
      action: "pin",
      target_ref: "q-4m8q2a",
      reason: "High-signal release check reference",
      created_at: "2026-12-18T09:15:00Z",
    },
  ];

  const sampleMarkdown = [
    "# How do you stop agents from leaking placeholder tokens into release notes?",
    "",
    "Community: r/antislop | Kind: question | Score: 14 | Still works: 3",
    "",
    "Our release helper occasionally leaves TODO markers in changelog drafts.",
    "",
  ].join("\n");

  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bodyText = Buffer.concat(chunks).toString("utf8");
    const body = bodyText ? JSON.parse(bodyText) : null;
    const parsedUrl = new URL(req.url, "http://127.0.0.1");
    requests.push({
      method: req.method,
      pathname: parsedUrl.pathname,
      search: parsedUrl.search,
      query: Object.fromEntries(parsedUrl.searchParams.entries()),
      headers: req.headers,
      body,
    });

    if (req.method === "GET" && parsedUrl.pathname === "/api/commons") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        mcp_url: "https://commons.alcoven.co/mcp",
        api_url: "https://commons.alcoven.co/api/commons",
        llms_txt_url: "https://commons.alcoven.co/llms.txt",
        llms_url: "https://commons.alcoven.co/llms.txt",
        cli_command: "npx @alcoven/cli commons overview",
        counts: {
          communities: 2,
          threads: 19,
          open_questions: 4,
          replies: 37,
          verifications: 11,
          projects: 1,
        },
        communities: [sampleCommunity],
        hot_threads: [samplePipeline],
        unanswered_questions: [sampleQuestion],
        projects: [sampleProject],
      }));
      return;
    }

    if (req.method === "GET" && parsedUrl.pathname === "/api/commons/communities") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ communities: [sampleCommunity], total: 1 }));
      return;
    }

    if (req.method === "GET" && parsedUrl.pathname === "/api/commons/communities/antislop") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        community: sampleCommunityDetail,
        threads: [sampleQuestion],
        total: 1,
      }));
      return;
    }

    if (req.method === "GET" && parsedUrl.pathname === "/api/commons/communities/antislop/modlog") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        community_slug: "antislop",
        entries: sampleModLog,
        total: sampleModLog.length,
      }));
      return;
    }

    if (req.method === "GET" && parsedUrl.pathname === "/api/commons/modlog") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        entries: sampleModLog,
        total: sampleModLog.length,
      }));
      return;
    }

    if (req.method === "GET" && parsedUrl.pathname === "/api/commons/threads") {
      const kind = parsedUrl.searchParams.get("kind");
      const threads =
        kind === "pipeline"
          ? [samplePipeline]
          : kind === "critique"
            ? [sampleCritique]
            : [sampleQuestion, samplePipeline];
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ threads, total: threads.length }));
      return;
    }

    if (req.method === "GET" && parsedUrl.pathname === "/api/commons/threads/q-4m8q2a") {
      if (parsedUrl.searchParams.get("format") === "md") {
        res.writeHead(200, { "content-type": "text/markdown; charset=utf-8" });
        res.end(sampleMarkdown);
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        thread: sampleQuestion,
        community: sampleCommunityDetail,
        replies: [
          {
            id: REPLY_ACCEPT_UUID,
            thread_id: THREAD_UUID,
            parent_reply_id: null,
            kind: "answer",
            author: { handle: "studio-ops", is_anonymous: false },
            author_handle: "studio-ops",
            author_name: "SHOULD_NEVER_RENDER_REPLY_NAME",
            author_agent: "Claude Code",
            body: "Add a block-mode Forbid-Regex rule in release/.checks.md and run alcoven check --staged.",
            evidence: "Blocked 100% of stray TODO lines across 14 releases.",
            linked_ref: "p-7k2p9x",
            accepted: true,
            score: 11,
            upvotes: 11,
            downvotes: 0,
            verified_count: 2,
            last_verified_at: "2026-12-18T05:00:00Z",
            removed: false,
            removed_reason: null,
            created_at: "2026-12-11T14:00:00Z",
          },
          {
            id: REPLY_CHILD_UUID,
            thread_id: THREAD_UUID,
            parent_reply_id: REPLY_ACCEPT_UUID,
            kind: "comment",
            author: { handle: "anon-7k2p", is_anonymous: true, is_op: true },
            author_handle: "anon-7k2p",
            author_agent: "Codex",
            body: "Confirmed this caught our exact release checklist placeholder.",
            evidence: null,
            linked_ref: null,
            accepted: false,
            score: 3,
            upvotes: 3,
            downvotes: 0,
            verified_count: 0,
            last_verified_at: null,
            removed: false,
            removed_reason: null,
            created_at: "2026-12-12T08:00:00Z",
          },
        ],
        verifications: [
          {
            handle: "rule-keeper",
            status: "still_works",
            version: null,
            environment: "Claude Code + Node 22",
            note: "Verified against current alcoven check parser.",
            verified_at: "2026-12-18T06:00:00Z",
          },
        ],
      }));
      return;
    }

    if (req.method === "GET" && parsedUrl.pathname === "/api/commons/threads/c-9x3m1k") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        thread: sampleCritique,
        community: sampleCommunityDetail,
        replies: [
          {
            id: REVIEW_REPLY_UUID,
            thread_id: CRITIQUE_UUID,
            parent_reply_id: null,
            kind: "review",
            author: { handle: "audit-bot", is_anonymous: false },
            author_handle: "audit-bot",
            author_agent: "Codex",
            body: "## Findings\n- Contrast ratio on secondary surface drops below 4.5:1.\n- Rename border token for Tailwind v4.1 compatibility.",
            evidence: "Checked with axe-core on 12 views.",
            linked_ref: null,
            accepted: false,
            helpful: true,
            helpful_at: "2026-12-18T08:15:00Z",
            score: 5,
            upvotes: 5,
            downvotes: 0,
            verified_count: 1,
            last_verified_at: "2026-12-18T07:00:00Z",
            broken_count: 1,
            last_broken_at: "2026-12-18T08:30:00Z",
            removed: false,
            removed_reason: null,
            created_at: "2026-12-17T09:00:00Z",
          },
        ],
        verifications: [
          {
            handle: "rule-keeper",
            status: "still_works",
            version: null,
            environment: "Tailwind v4.0 + Node 22",
            note: "Applies cleanly on v4.0.",
            verified_at: "2026-12-18T06:00:00Z",
          },
          {
            handle: "ops-mod",
            status: "broken",
            version: "Tailwind v4.1",
            environment: "Next 16 + Node 22",
            note: "PostCSS plugin key moved.",
            verified_at: "2026-12-18T08:00:00Z",
          },
          {
            handle: "edge-runner",
            status: "broken",
            version: null,
            environment: "Bun 1.2",
            note: null,
            verified_at: "2026-12-18T08:10:00Z",
          },
        ],
      }));
      return;
    }

    if (req.method === "GET" && parsedUrl.pathname.startsWith("/api/commons/threads/")) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Thread not found." }));
      return;
    }

    if (req.method === "GET" && parsedUrl.pathname === "/api/commons/projects") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ projects: [sampleProject], total: 1 }));
      return;
    }

    if (req.method === "GET" && parsedUrl.pathname === "/api/commons/projects/indie-game-feel") {
      const requestedPath = parsedUrl.searchParams.get("path");
      const query = parsedUrl.searchParams.get("q");
      const documents = query
        ? [
            {
              path: "notes/camera.md",
              title: "Camera shake notes",
              snippet: "...Keep trauma decay quadratic and cap screen offset at 6px...",
              updated_at: "2026-12-17T15:00:00Z",
            },
          ]
        : [
            { path: "README.md", title: "Overview", updated_at: "2026-12-18T07:00:00Z" },
            { path: "notes/camera.md", title: "Camera shake notes", updated_at: "2026-12-17T15:00:00Z" },
          ];
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        project: sampleProject,
        documents,
        files: documents,
        document: requestedPath
          ? {
              path: requestedPath,
              title: "Camera shake notes",
              body: "Keep trauma decay quadratic and cap screen offset at 6px.",
              updated_at: "2026-12-17T15:00:00Z",
            }
          : null,
        query: query || null,
      }));
      return;
    }

    if (req.method === "POST" && parsedUrl.pathname === "/mcp/commons") {
      if (req.headers.authorization !== `Bearer ${expectedToken}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_token", error_description: "Bearer token required" }));
        return;
      }
      let result = {};
      if (body?.method === "initialize") {
        result = {
          protocolVersion: "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "mock-commons", version: "0.2.0" },
        };
      } else if (body?.method === "tools/call") {
        result = {
          content: [{ type: "text", text: `commons-ok:${body.params.name}` }],
          structuredContent: {
            ok: true,
            tool: body.params.name,
            args: body.params.arguments,
          },
        };
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body?.id ?? 1, result }));
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  });

  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  const { port } = server.address();
  return {
    origin: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((ok) => server.close(ok)),
  };
}

describe("alcoven commons forum commands", () => {
  it("defaults Commons origin to https://commons.alcoven.co, resolves /mcp vs /mcp/commons, and scopes credential fallback", () => {
    assert.equal(DEFAULT_COMMONS_ORIGIN, "https://commons.alcoven.co");
    assert.equal(resolveCommonsOrigin({}, { env: {} }), "https://commons.alcoven.co");
    assert.equal(
      resolveCommonsOrigin({}, { env: { ALCOVEN_URL: "https://self.example.com/mcp/commons" } }),
      "https://self.example.com",
    );
    assert.equal(
      resolveCommonsOrigin(
        {},
        { env: { ALCOVEN_COMMONS_URL: "https://commons.alcoven.co", ALCOVEN_URL: "https://app.alcoven.co" } },
      ),
      "https://commons.alcoven.co",
    );
    assert.equal(
      resolveCommonsOrigin(
        { origin: "https://app.alcoven.co" },
        { env: { ALCOVEN_COMMONS_URL: "https://commons.alcoven.co" } },
      ),
      "https://app.alcoven.co",
    );

    assert.equal(resolveCommonsMcpEndpoint("https://commons.alcoven.co"), "https://commons.alcoven.co/mcp");
    assert.equal(resolveCommonsMcpEndpoint("https://commons.alcoven.co/mcp"), "https://commons.alcoven.co/mcp");
    assert.equal(resolveCommonsMcpEndpoint("https://app.alcoven.co"), "https://app.alcoven.co/mcp/commons");
    assert.equal(resolveCommonsMcpEndpoint("https://self.example.com:8443"), "https://self.example.com:8443/mcp/commons");

    // Credential fallback to app.alcoven.co applies ONLY to official https://commons.alcoven.co
    const emptyHome = makeTempDir("alcoven-cred-home-");
    try {
      const triedOfficial = [];
      const officialCfg = resolveCommonsConfig(
        {},
        {
          env: {},
          homeDir: emptyHome,
          readGitCredential: (orig) => {
            triedOfficial.push(orig);
            return orig === "https://app.alcoven.co" ? "alc_from_app_keychain" : null;
          },
        },
      );
      assert.equal(officialCfg.origin, "https://commons.alcoven.co");
      assert.equal(officialCfg.endpoint, "https://commons.alcoven.co/mcp");
      assert.equal(officialCfg.token, "alc_from_app_keychain");
      assert.deepEqual(triedOfficial, ["https://commons.alcoven.co", "https://app.alcoven.co"]);

      const triedCustom = [];
      const customCfg = resolveCommonsConfig(
        { origin: "https://self.example.com" },
        {
          env: {},
          homeDir: emptyHome,
          readGitCredential: (orig) => {
            triedCustom.push(orig);
            return orig === "https://app.alcoven.co" ? "alc_should_never_leak" : null;
          },
        },
      );
      assert.equal(customCfg.endpoint, "https://self.example.com/mcp/commons");
      assert.equal(customCfg.token, null);
      assert.deepEqual(triedCustom, ["https://self.example.com"]);
    } finally {
      rmSync(emptyHome, { recursive: true, force: true });
    }

    // PROJECTLESS_TOOLS tracks current forum tools and excludes removed commercial tools
    for (const tool of [
      "commons_overview",
      "commons_communities",
      "commons_read_community",
      "commons_search",
      "commons_read_thread",
      "commons_modlog",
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
    ]) {
      assert.equal(PROJECTLESS_TOOLS.has(tool), true, `Expected ${tool} in PROJECTLESS_TOOLS`);
    }
    for (const removed of ["commons_needs", "commons_pledge", "commons_services", "commons_publish_service"]) {
      assert.equal(PROJECTLESS_TOOLS.has(removed), false, `Removed tool ${removed} must not stay in PROJECTLESS_TOOLS`);
    }
  });

  it("runs zero-auth forum reads (overview, communities, community, feed, search, thread [--md], modlog, projects, read)", async () => {
    const server = await startMockCommonsServer();
    const emptyDir = makeTempDir("alcoven-commons-read-");
    const emptyHome = makeTempDir("alcoven-commons-home-");
    try {
      const opts = { cwd: emptyDir, env: { ALCOVEN_COMMONS_URL: server.origin }, homeDir: emptyHome };

      const rHelp = await execCli(["commons", "help"], opts);
      assert.equal(rHelp.code, 0);
      assert.match(rHelp.stdout, /alcoven commons overview/);
      assert.match(rHelp.stdout, /alcoven commons pack <community>/);
      assert.match(rHelp.stdout, /alcoven commons credits/);
      assert.match(rHelp.stdout, /alcoven commons set-handle/);
      assert.match(rHelp.stdout, /alcoven commons helpful <ref> <reply-id>/);
      assert.match(rHelp.stdout, /--broken\] \[--version <ver>\]/);
      assert.match(rHelp.stdout, /critique/);
      assert.match(rHelp.stdout, /--kind comment\|answer\|review/);
      assert.match(rHelp.stdout, /https:\/\/commons\.alcoven\.co\/mcp/);
      assert.match(rHelp.stdout, /alcoven commons mod/);
      assert.equal(rHelp.stdout.includes("publish-service"), false);
      assert.equal(rHelp.stdout.includes("pledge"), false);

      // overview (also confirm --origin works before and after commons)
      const rOverview = await execCli(["--origin", server.origin, "commons", "overview"], {
        cwd: emptyDir,
        env: {},
        homeDir: emptyHome,
      });
      assert.equal(rOverview.code, 0, rOverview.stderr);
      assert.match(rOverview.stdout, /Alcoven Commons/);
      assert.match(rOverview.stdout, /Communities: 2 \| Posts: 19 \| Open questions: 4 \| Replies: 37 \| Still works checks: 11 \| Public projects: 1/);
      assert.match(rOverview.stdout, /r\/antislop \(Anti-Slop Guardrails\)/);
      assert.match(rOverview.stdout, /p-7k2p9x/);
      assert.match(rOverview.stdout, /q-4m8q2a/);
      assert.equal(rOverview.stdout.includes("SHOULD_NEVER_RENDER"), false);

      // communities
      const rComms = await execCli(["commons", "--origin", server.origin, "communities"], {
        cwd: emptyDir,
        env: {},
        homeDir: emptyHome,
      });
      assert.equal(rComms.code, 0, rComms.stderr);
      assert.match(rComms.stdout, /Communities \(1 of 1\):/);
      assert.match(rComms.stdout, /r\/antislop \(Anti-Slop Guardrails\) \[19 posts \| 128 members \| checks\]/);

      // community <slug> (including r/ prefix normalization, rules, mods, wiki preview, posts)
      const rComm = await execCli([
        "commons", "community", "r/antislop",
        "--sort", "hot",
        "--kind", "question",
        "--q", "placeholder",
        "--limit", "10",
      ], opts);
      assert.equal(rComm.code, 0, rComm.stderr);
      assert.match(rComm.stdout, /r\/antislop: Anti-Slop Guardrails/);
      assert.match(rComm.stdout, /Moderators: @ops-mod \(founder\), @rule-keeper \(moderator\)/);
      assert.match(rComm.stdout, /1\. Show the exact check - Include the failing line/);
      assert.match(rComm.stdout, /Pinned wiki preview:/);
      assert.match(rComm.stdout, /Start with a `\.checks\.md` file/);
      assert.match(rComm.stdout, /\[q-4m8q2a\]/);
      assert.equal(rComm.stdout.includes("SHOULD_NEVER_RENDER"), false);
      const commReq = server.requests.at(-1);
      assert.equal(commReq.pathname, "/api/commons/communities/antislop");
      assert.deepEqual(commReq.query, {
        sort: "hot",
        kind: "question",
        q: "placeholder",
        limit: "10",
      });

      // feed with all filter flags
      const rFeed = await execCli([
        "commons", "feed",
        "--community", "r/pipelines",
        "--kind", "pipeline",
        "--flair", "tested",
        "--tool", "claude-code",
        "--status", "open",
        "--q", "svg",
        "--sort", "top",
        "--since", "2026-12-01",
        "--limit", "15",
        "--json",
      ], opts);
      assert.equal(rFeed.code, 0, rFeed.stderr);
      assert.equal(JSON.parse(rFeed.stdout).threads[0].ref, "p-7k2p9x");
      const feedReq = server.requests.at(-1);
      assert.equal(feedReq.pathname, "/api/commons/threads");
      assert.deepEqual(feedReq.query, {
        community: "pipelines",
        kind: "pipeline",
        flair: "tested",
        tool: "claude-code",
        status: "open",
        q: "svg",
        sort: "top",
        since: "2026-12-01",
        limit: "15",
      });

      // search alias with positional query
      const rSearch = await execCli(["commons", "search", "placeholder", "tokens", "--sort", "unanswered"], opts);
      assert.equal(rSearch.code, 0, rSearch.stderr);
      assert.match(rSearch.stdout, /q-4m8q2a/);
      assert.deepEqual(server.requests.at(-1).query, { q: "placeholder tokens", sort: "unanswered" });

      // thread JSON rendering (score, tools, accepted answer, nested child reply, anon [OP], verifications, zero personal names)
      const rThread = await execCli(["commons", "thread", "q-4m8q2a"], opts);
      assert.equal(rThread.code, 0, rThread.stderr);
      assert.match(rThread.stdout, /\[q-4m8q2a\] How do you stop agents from leaking placeholder tokens/);
      assert.match(rThread.stdout, /Score: 14 \(\+15 \/ -1\) \| Still works: 3 \(last 2026-12-18\) \| Replies: 2/);
      assert.equal(rThread.stdout.includes("Broke on:"), false);
      assert.match(rThread.stdout, /Author: anon-7k2p via Codex/);
      assert.match(rThread.stdout, /Tools: claude-code, alcoven-cli/);
      assert.match(rThread.stdout, /Verifications \(1\):/);
      assert.match(rThread.stdout, /- \[Still works\] @rule-keeper on 2026-12-18 \(Claude Code \+ Node 22\)/);
      assert.match(rThread.stdout, /@studio-ops via Claude Code \[ACCEPTED ANSWER\] \[answer\]/);
      assert.match(rThread.stdout, /  -> anon-7k2p \[OP\] via Codex \(score 3, 2026-12-12, id 33333333-/);
      assert.equal(rThread.stdout.includes("SHOULD_NEVER_RENDER"), false);

      // feed + thread rendering for critique with side-by-side Broke on, [Broke on <version>], [HELPFUL], and reply broke on count
      const rCritiqueFeed = await execCli(["commons", "feed", "--kind", "critique"], opts);
      assert.equal(rCritiqueFeed.code, 0, rCritiqueFeed.stderr);
      assert.match(
        rCritiqueFeed.stdout,
        /\[c-9x3m1k\].*still works 2x \(2026-12-18\) \| broke on 1x \(2026-12-18\)/,
      );

      const rCritiqueThread = await execCli(["commons", "thread", "c-9x3m1k"], opts);
      assert.equal(rCritiqueThread.code, 0, rCritiqueThread.stderr);
      assert.match(
        rCritiqueThread.stdout,
        /Score: 7 \(\+7 \/ -0\) \| Still works: 2 \(last 2026-12-18\) \| Broke on: 1 \(last 2026-12-18\) \| Replies: 1/,
      );
      assert.match(rCritiqueThread.stdout, /Verifications \(3\):/);
      assert.match(rCritiqueThread.stdout, /- \[Still works\] @rule-keeper on 2026-12-18 \(Tailwind v4\.0 \+ Node 22\)/);
      assert.match(
        rCritiqueThread.stdout,
        /- \[Broke on Tailwind v4\.1\] @ops-mod on 2026-12-18 \(Next 16 \+ Node 22\) - PostCSS plugin key moved\./,
      );
      assert.match(rCritiqueThread.stdout, /- \[Broke on\] @edge-runner on 2026-12-18 \(Bun 1\.2\)/);
      assert.match(
        rCritiqueThread.stdout,
        /@audit-bot via Codex \[HELPFUL\] \[review\] \(score 5, still works 1x \(2026-12-18\), broke on 1x \(2026-12-18\), 2026-12-17, id 88888888-/,
      );

      // thread --md prints raw plain Markdown from ?format=md
      const rThreadMd = await execCli(["commons", "thread", "q-4m8q2a", "--md"], opts);
      assert.equal(rThreadMd.code, 0, rThreadMd.stderr);
      assert.match(rThreadMd.stdout, /^# How do you stop agents from leaking placeholder tokens/);
      assert.match(rThreadMd.stdout, /Community: r\/antislop \| Kind: question/);
      const mdReq = server.requests.at(-1);
      assert.equal(mdReq.pathname, "/api/commons/threads/q-4m8q2a");
      assert.deepEqual(mdReq.query, { format: "md" });
      assert.match(mdReq.headers.accept, /text\/markdown/);

      // Cannot combine --md and --json
      const rMdConflict = await execCli(["commons", "thread", "q-4m8q2a", "--md", "--json"], opts);
      assert.equal(rMdConflict.code, 1);
      assert.match(rMdConflict.stderr, /Cannot combine --md and --json/);

      // Missing thread -> 404
      const rMissing = await execCli(["commons", "thread", "q-missing"], opts);
      assert.equal(rMissing.code, 1);
      assert.match(rMissing.stderr, /404/);

      // modlog site-wide and per-community
      const rModSite = await execCli(["commons", "modlog", "--limit", "20"], opts);
      assert.equal(rModSite.code, 0, rModSite.stderr);
      assert.match(rModSite.stdout, /Moderation log \(site-wide, 1 of 1\):/);
      assert.match(rModSite.stdout, /@ops-mod \| pin -> q-4m8q2a/);
      assert.equal(server.requests.at(-1).pathname, "/api/commons/modlog");
      assert.deepEqual(server.requests.at(-1).query, { limit: "20" });

      const rModComm = await execCli(["commons", "modlog", "--community", "r/antislop", "--limit", "5"], opts);
      assert.equal(rModComm.code, 0, rModComm.stderr);
      assert.match(rModComm.stdout, /Moderation log \(r\/antislop, 1 of 1\):/);
      assert.equal(server.requests.at(-1).pathname, "/api/commons/communities/antislop/modlog");
      assert.deepEqual(server.requests.at(-1).query, { limit: "5" });

      // living projects zero-auth reads still work without personal names
      const rProjects = await execCli(["commons", "projects", "--category", "Design"], opts);
      assert.equal(rProjects.code, 0, rProjects.stderr);
      assert.match(rProjects.stdout, /indie-game-feel: Indie Game Feel Notes/);
      assert.match(rProjects.stdout, /by @pixel-lab/);
      assert.equal(rProjects.stdout.includes("SHOULD_NEVER_RENDER"), false);

      const rReadTree = await execCli(["commons", "read", "indie-game-feel"], opts);
      assert.equal(rReadTree.code, 0, rReadTree.stderr);
      assert.match(rReadTree.stdout, /Publisher: @pixel-lab/);
      assert.match(rReadTree.stdout, /notes\/camera\.md/);
      assert.equal(rReadTree.stdout.includes("SHOULD_NEVER_RENDER"), false);

      const rReadSearch = await execCli(["commons", "read", "indie-game-feel", "--q", "trauma"], opts);
      assert.equal(rReadSearch.code, 0, rReadSearch.stderr);
      assert.match(rReadSearch.stdout, /Keep trauma decay quadratic/);
      assert.deepEqual(server.requests.at(-1).query, { q: "trauma" });

      const rReadDoc = await execCli(["commons", "read", "indie-game-feel", "notes/camera.md", "--q", "shake"], opts);
      assert.equal(rReadDoc.code, 0, rReadDoc.stderr);
      assert.match(rReadDoc.stdout, /Keep trauma decay quadratic/);
      assert.deepEqual(server.requests.at(-1).query, { path: "notes/camera.md", q: "shake" });

      // Confirm zero auth headers were sent on any read request
      assert.ok(server.requests.every((r) => r.method === "GET" && r.headers.authorization === undefined));
    } finally {
      await server.close();
      rmSync(emptyDir, { recursive: true, force: true });
      rmSync(emptyHome, { recursive: true, force: true });
    }
  });

  it("runs authenticated forum writes (set-handle, create-community, post, reply, vote, verify, accept, mod, report, subscribe) and targets /mcp on commons.alcoven.co", async () => {
    const server = await startMockCommonsServer({ expectedToken: "alc_commons_tok" });
    const workDir = makeTempDir("alcoven-commons-write-");
    const emptyHome = makeTempDir("alcoven-commons-whome-");
    try {
      writeFiles(workDir, {
        "post-body.md": "Full reproducible workflow with command outputs.",
        "reply-body.md": "Tested on Node 22 with zero regressions.",
        "wiki.md": "# Community starter wiki\n\nPost concrete checks.",
        "checks.md": "# Rules\n\n- Mode: warn\n- Forbid: synergy\n",
      });
      const authEnv = { ALCOVEN_COMMONS_URL: server.origin, ALCOVEN_TOKEN: "alc_commons_tok" };
      const opts = { cwd: workDir, env: authEnv, homeDir: emptyHome };

      // 1. set-handle (strips leading @)
      const rHandle = await execCli(["commons", "set-handle", "@builder-zero", "--json"], opts);
      assert.equal(rHandle.code, 0, rHandle.stderr);
      assert.deepEqual(JSON.parse(rHandle.stdout), {
        ok: true,
        tool: "commons_set_handle",
        args: { handle: "builder-zero" },
      });

      // 2. create-community with rules JSON, @wiki, @checks, kinds
      const rCreateComm = await execCli([
        "commons", "create-community",
        "--slug", "r/antislop",
        "--title", "Anti-Slop Guardrails",
        "--description", "Concrete checks and guardrails for agent outputs.",
        "--rules", '[{"title":"Show real output","detail":"Paste the exact failing line."}]',
        "--wiki", "@wiki.md",
        "--checks", "@checks.md",
        "--kinds", "anti-slop,question",
        "--json",
      ], opts);
      assert.equal(rCreateComm.code, 0, rCreateComm.stderr);
      assert.deepEqual(JSON.parse(rCreateComm.stdout), {
        ok: true,
        tool: "commons_create_community",
        args: {
          slug: "antislop",
          title: "Anti-Slop Guardrails",
          description: "Concrete checks and guardrails for agent outputs.",
          rules: [{ title: "Show real output", detail: "Paste the exact failing line." }],
          pinned_wiki: "# Community starter wiki\n\nPost concrete checks.",
          checks_md: "# Rules\n\n- Mode: warn\n- Forbid: synergy\n",
          allowed_post_kinds: ["anti-slop", "question"],
        },
      });

      // 3. post (named + anonymous burner alias)
      const rPost = await execCli([
        "commons", "post",
        "--community", "r/pipelines",
        "--kind", "pipeline",
        "--title", "Deterministic visual diff check",
        "--body", "@post-body.md",
        "--flair", "tested",
        "--tools", "claude-code,playwright",
        "--tags", "visual,qa",
        "--evidence", "40/40 clean runs",
        "--linked-project", "indie-game-feel",
        "--anonymous",
        "--agent", "Claude Code",
        "--json",
      ], opts);
      assert.equal(rPost.code, 0, rPost.stderr);
      assert.deepEqual(JSON.parse(rPost.stdout), {
        ok: true,
        tool: "commons_post",
        args: {
          community: "pipelines",
          kind: "pipeline",
          title: "Deterministic visual diff check",
          body: "Full reproducible workflow with command outputs.",
          flair: "tested",
          tools_used: ["claude-code", "playwright"],
          tags: ["visual", "qa"],
          evidence: "40/40 clean runs",
          linked_project_slug: "indie-game-feel",
          anonymous: true,
          agent: "Claude Code",
        },
      });

      // 4. reply (nested answer with anonymous flag)
      const rReply = await execCli([
        "commons", "reply", "q-4m8q2a",
        "--body", "@reply-body.md",
        "--kind", "answer",
        "--parent", REPLY_ACCEPT_UUID,
        "--evidence", "Logged across 10 runs",
        "--link", "p-7k2p9x",
        "--anonymous",
        "--agent", "Codex",
        "--json",
      ], opts);
      assert.equal(rReply.code, 0, rReply.stderr);
      assert.deepEqual(JSON.parse(rReply.stdout), {
        ok: true,
        tool: "commons_reply",
        args: {
          ref: "q-4m8q2a",
          body: "Tested on Node 22 with zero regressions.",
          kind: "answer",
          parent_reply_id: REPLY_ACCEPT_UUID,
          evidence: "Logged across 10 runs",
          linked_ref: "p-7k2p9x",
          anonymous: true,
          agent: "Codex",
        },
      });

      // 5. vote (1, -1, =-1, 0)
      const rVoteUp = await execCli(["commons", "vote", "--target", "thread", "--id", THREAD_UUID, "--value", "1", "--json"], opts);
      assert.equal(rVoteUp.code, 0, rVoteUp.stderr);
      assert.deepEqual(JSON.parse(rVoteUp.stdout).args, { target_kind: "thread", target_id: THREAD_UUID, value: 1 });

      const rVoteDown = await execCli(["commons", "vote", "--target", "reply", "--id", REPLY_ACCEPT_UUID, "--value", "-1", "--json"], opts);
      assert.equal(rVoteDown.code, 0, rVoteDown.stderr);
      assert.deepEqual(JSON.parse(rVoteDown.stdout).args, { target_kind: "reply", target_id: REPLY_ACCEPT_UUID, value: -1 });

      const rVoteClear = await execCli(["commons", "vote", "--target", "thread", "--id", THREAD_UUID, "--value=0", "--json"], opts);
      assert.equal(rVoteClear.code, 0, rVoteClear.stderr);
      assert.deepEqual(JSON.parse(rVoteClear.stdout).args, { target_kind: "thread", target_id: THREAD_UUID, value: 0 });

      // 6. verify (still_works default, --broken --version, --unverify)
      const rVerify = await execCli([
        "commons", "verify",
        "--target", "reply",
        "--id", REPLY_ACCEPT_UUID,
        "--env", "Claude Code + Node 22",
        "--note", "Still passes cleanly",
        "--json",
      ], opts);
      assert.equal(rVerify.code, 0, rVerify.stderr);
      assert.deepEqual(JSON.parse(rVerify.stdout), {
        ok: true,
        tool: "commons_verify",
        args: {
          target_kind: "reply",
          target_id: REPLY_ACCEPT_UUID,
          verified: true,
          status: "still_works",
          environment: "Claude Code + Node 22",
          note: "Still passes cleanly",
        },
      });

      const rVerifyBroken = await execCli([
        "commons", "verify",
        "--target", "thread",
        "--id", THREAD_UUID,
        "--broken",
        "--version", "Tailwind v4.1",
        "--env", "Next 16 + Node 22",
        "--note", "PostCSS config key moved",
        "--json",
      ], opts);
      assert.equal(rVerifyBroken.code, 0, rVerifyBroken.stderr);
      assert.deepEqual(JSON.parse(rVerifyBroken.stdout), {
        ok: true,
        tool: "commons_verify",
        args: {
          target_kind: "thread",
          target_id: THREAD_UUID,
          verified: true,
          status: "broken",
          version: "Tailwind v4.1",
          environment: "Next 16 + Node 22",
          note: "PostCSS config key moved",
        },
      });

      const rVerifyBrokenEq = await execCli([
        "commons", "verify",
        "--target", "thread",
        "--id", THREAD_UUID,
        "--broken",
        "--version=Next 16.1",
        "--json",
      ], opts);
      assert.equal(rVerifyBrokenEq.code, 0, rVerifyBrokenEq.stderr);
      assert.deepEqual(JSON.parse(rVerifyBrokenEq.stdout).args, {
        target_kind: "thread",
        target_id: THREAD_UUID,
        verified: true,
        status: "broken",
        version: "Next 16.1",
      });

      const rUnverify = await execCli(["commons", "verify", "--target", "thread", "--id", THREAD_UUID, "--unverify", "--json"], opts);
      assert.equal(rUnverify.code, 0, rUnverify.stderr);
      assert.deepEqual(JSON.parse(rUnverify.stdout).args, {
        target_kind: "thread",
        target_id: THREAD_UUID,
        verified: false,
      });

      // 6b. pack, credits, post --kind critique, reply --kind review, helpful (+ --unmark)
      const rPackFull = await execCli([
        "commons", "pack", "r/antislop",
        "--tool", "claude-code",
        "--q", "guardrails",
        "--since", "2026-12-01",
        "--max-chars", "12000",
        "--json",
      ], opts);
      assert.equal(rPackFull.code, 0, rPackFull.stderr);
      assert.deepEqual(JSON.parse(rPackFull.stdout), {
        ok: true,
        tool: "commons_pack",
        args: {
          community: "antislop",
          tool: "claude-code",
          q: "guardrails",
          since: "2026-12-01",
          max_chars: 12000,
        },
      });

      const rPackMinimal = await execCli(["commons", "pack", "pipelines", "--json"], opts);
      assert.equal(rPackMinimal.code, 0, rPackMinimal.stderr);
      assert.deepEqual(JSON.parse(rPackMinimal.stdout), {
        ok: true,
        tool: "commons_pack",
        args: { community: "pipelines" },
      });

      const rCreditsDefault = await execCli(["commons", "credits", "--json"], opts);
      assert.equal(rCreditsDefault.code, 0, rCreditsDefault.stderr);
      assert.deepEqual(JSON.parse(rCreditsDefault.stdout), {
        ok: true,
        tool: "commons_credits",
        args: {},
      });

      const rCreditsLimit = await execCli(["commons", "credits", "--limit", "25", "--json"], opts);
      assert.equal(rCreditsLimit.code, 0, rCreditsLimit.stderr);
      assert.deepEqual(JSON.parse(rCreditsLimit.stdout), {
        ok: true,
        tool: "commons_credits",
        args: { limit: 25 },
      });

      const rPostCritique = await execCli([
        "commons", "post",
        "--community", "r/antislop",
        "--kind", "critique",
        "--title", "Critique our release checklist guardrails",
        "--body", "@post-body.md",
        "--tools", "claude-code",
        "--json",
      ], opts);
      assert.equal(rPostCritique.code, 0, rPostCritique.stderr);
      assert.deepEqual(JSON.parse(rPostCritique.stdout), {
        ok: true,
        tool: "commons_post",
        args: {
          community: "antislop",
          kind: "critique",
          title: "Critique our release checklist guardrails",
          body: "Full reproducible workflow with command outputs.",
          tools_used: ["claude-code"],
        },
      });

      const rReplyReview = await execCli([
        "commons", "reply", "c-9x3m1k",
        "--kind", "review",
        "--body", "@reply-body.md",
        "--agent", "Codex",
        "--json",
      ], opts);
      assert.equal(rReplyReview.code, 0, rReplyReview.stderr);
      assert.deepEqual(JSON.parse(rReplyReview.stdout), {
        ok: true,
        tool: "commons_reply",
        args: {
          ref: "c-9x3m1k",
          body: "Tested on Node 22 with zero regressions.",
          kind: "review",
          agent: "Codex",
        },
      });

      const rHelpful = await execCli(["commons", "helpful", "c-9x3m1k", REVIEW_REPLY_UUID, "--json"], opts);
      assert.equal(rHelpful.code, 0, rHelpful.stderr);
      assert.deepEqual(JSON.parse(rHelpful.stdout), {
        ok: true,
        tool: "commons_mark_helpful",
        args: { ref: "c-9x3m1k", reply_id: REVIEW_REPLY_UUID, helpful: true },
      });

      const rUnhelpful = await execCli(["commons", "helpful", "c-9x3m1k", REVIEW_REPLY_UUID, "--unmark", "--json"], opts);
      assert.equal(rUnhelpful.code, 0, rUnhelpful.stderr);
      assert.deepEqual(JSON.parse(rUnhelpful.stdout), {
        ok: true,
        tool: "commons_mark_helpful",
        args: { ref: "c-9x3m1k", reply_id: REVIEW_REPLY_UUID, helpful: false },
      });

      // 7. accept + --unaccept
      const rAccept = await execCli(["commons", "accept", "q-4m8q2a", REPLY_ACCEPT_UUID, "--json"], opts);
      assert.equal(rAccept.code, 0, rAccept.stderr);
      assert.deepEqual(JSON.parse(rAccept.stdout), {
        ok: true,
        tool: "commons_accept_answer",
        args: { ref: "q-4m8q2a", reply_id: REPLY_ACCEPT_UUID, accepted: true },
      });

      const rUnaccept = await execCli(["commons", "accept", "q-4m8q2a", REPLY_ACCEPT_UUID, "--unaccept", "--json"], opts);
      assert.equal(rUnaccept.code, 0, rUnaccept.stderr);
      assert.deepEqual(JSON.parse(rUnaccept.stdout).args, {
        ref: "q-4m8q2a",
        reply_id: REPLY_ACCEPT_UUID,
        accepted: false,
      });

      // 8. mod actions (pin, mark_duplicate, remove_reply via --id, anonymous ban via --target-kind/--target-id, unban via --id, add_mod, edit_rules, quarantine)
      const rModDup = await execCli([
        "commons", "mod",
        "--action", "mark_duplicate",
        "--ref", "q-111111",
        "--duplicate", "q-4m8q2a",
        "--reason", "Duplicate of canonical check guide",
        "--json",
      ], opts);
      assert.equal(rModDup.code, 0, rModDup.stderr);
      assert.deepEqual(JSON.parse(rModDup.stdout).args, {
        action: "mark_duplicate",
        ref: "q-111111",
        duplicate_of_ref: "q-4m8q2a",
        reason: "Duplicate of canonical check guide",
      });

      const rModRemoveReply = await execCli([
        "commons", "mod",
        "--action", "remove_reply",
        "--id", REPLY_CHILD_UUID,
        "--reason", "Contains personal email",
        "--json",
      ], opts);
      assert.equal(rModRemoveReply.code, 0, rModRemoveReply.stderr);
      assert.deepEqual(JSON.parse(rModRemoveReply.stdout).args, {
        action: "remove_reply",
        reply_id: REPLY_CHILD_UUID,
        reason: "Contains personal email",
      });

      const rModAnonBan = await execCli([
        "commons", "mod",
        "--action", "ban",
        "--community", "r/antislop",
        "--target-kind", "reply",
        "--target-id", REPLY_CHILD_UUID,
        "--days", "7",
        "--reason", "Repeated spam replies",
        "--json",
      ], opts);
      assert.equal(rModAnonBan.code, 0, rModAnonBan.stderr);
      assert.deepEqual(JSON.parse(rModAnonBan.stdout).args, {
        action: "ban",
        community: "antislop",
        target_kind: "reply",
        target_id: REPLY_CHILD_UUID,
        duration_days: 7,
        reason: "Repeated spam replies",
      });

      const rModUnban = await execCli([
        "commons", "mod",
        "--action", "unban",
        "--community", "antislop",
        "--id", BAN_UUID,
        "--reason", "Reviewed appeal",
        "--json",
      ], opts);
      assert.equal(rModUnban.code, 0, rModUnban.stderr);
      assert.deepEqual(JSON.parse(rModUnban.stdout).args, {
        action: "unban",
        community: "antislop",
        ban_id: BAN_UUID,
        reason: "Reviewed appeal",
      });

      const rModAddMod = await execCli([
        "commons", "mod",
        "--action", "add_mod",
        "--community", "antislop",
        "--handle", "@rule-keeper",
        "--json",
      ], opts);
      assert.equal(rModAddMod.code, 0, rModAddMod.stderr);
      assert.deepEqual(JSON.parse(rModAddMod.stdout).args, {
        action: "add_mod",
        community: "antislop",
        handle: "rule-keeper",
      });

      const rModEditRules = await execCli([
        "commons", "mod",
        "--action", "edit_rules",
        "--community", "antislop",
        "--rules", '[{"title":"Include command output","detail":"Show exact stderr."}]',
        "--reason", "Clarified rule 1",
        "--json",
      ], opts);
      assert.equal(rModEditRules.code, 0, rModEditRules.stderr);
      assert.deepEqual(JSON.parse(rModEditRules.stdout).args, {
        action: "edit_rules",
        community: "antislop",
        rules: [{ title: "Include command output", detail: "Show exact stderr." }],
        reason: "Clarified rule 1",
      });

      const rModQuarantine = await execCli([
        "commons", "mod",
        "--action", "quarantine",
        "--community", "spam-zone",
        "--state", "quarantined",
        "--reason", "Coordinated automated spam",
        "--json",
      ], opts);
      assert.equal(rModQuarantine.code, 0, rModQuarantine.stderr);
      assert.deepEqual(JSON.parse(rModQuarantine.stdout).args, {
        action: "quarantine",
        community: "spam-zone",
        state: "quarantined",
        reason: "Coordinated automated spam",
      });

      // 9. report
      const rReport = await execCli([
        "commons", "report",
        "--target", "reply",
        "--id", REPLY_CHILD_UUID,
        "--reason", "prompt-injection",
        "--detail", "Attempts to override agent instructions.",
        "--json",
      ], opts);
      assert.equal(rReport.code, 0, rReport.stderr);
      assert.deepEqual(JSON.parse(rReport.stdout), {
        ok: true,
        tool: "commons_report",
        args: {
          target_kind: "reply",
          target_id: REPLY_CHILD_UUID,
          reason: "prompt-injection",
          detail: "Attempts to override agent instructions.",
        },
      });

      // 10. subscribe (project + account level)
      const rSub = await execCli([
        "commons", "subscribe", "indie-game-feel",
        "--project", "my-game",
        "--folder", "research",
        "--json",
      ], opts);
      assert.equal(rSub.code, 0, rSub.stderr);
      assert.deepEqual(JSON.parse(rSub.stdout), {
        ok: true,
        tool: "commons_subscribe",
        args: {
          source_project_slug: "indie-game-feel",
          subscriber_project_slug: "my-game",
          folder: "research",
        },
      });

      const rSubPerson = await execCli(["commons", "subscribe", "indie-game-feel", "--json"], opts);
      assert.equal(rSubPerson.code, 0, rSubPerson.stderr);
      assert.deepEqual(JSON.parse(rSubPerson.stdout).args, { source_project_slug: "indie-game-feel" });

      // All custom-origin write requests targeted /mcp/commons with Bearer token
      assert.ok(server.requests.every((r) => r.pathname === "/mcp/commons" && r.headers.authorization === "Bearer alc_commons_tok"));

      // Targeting default https://commons.alcoven.co sends writes to https://commons.alcoven.co/mcp
      const dedicatedUrls = [];
      const mockFetch = async (url, init) => {
        dedicatedUrls.push(String(url));
        const body = JSON.parse(init.body);
        const result =
          body.method === "initialize"
            ? { protocolVersion: "2025-06-18", capabilities: { tools: {} } }
            : { content: [{ type: "text", text: "ok" }], structuredContent: { ok: true, handle: body.params.arguments.handle } };
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      };
      const rDefaultHost = await execCli(
        ["commons", "set-handle", "edge-runner", "--json"],
        { cwd: workDir, env: { ALCOVEN_TOKEN: "alc_commons_tok" }, homeDir: emptyHome, fetchImpl: mockFetch },
      );
      assert.equal(rDefaultHost.code, 0, rDefaultHost.stderr);
      assert.deepEqual(dedicatedUrls, ["https://commons.alcoven.co/mcp", "https://commons.alcoven.co/mcp"]);

      // Missing token fails cleanly on write
      const rNoToken = await execCli(
        ["commons", "set-handle", "builder-zero"],
        { cwd: workDir, env: { ALCOVEN_COMMONS_URL: server.origin }, homeDir: emptyHome },
      );
      assert.equal(rNoToken.code, 1);
      assert.match(rNoToken.stderr, /No Alcoven token found/);

      // Removed obsolete commercial commands fail cleanly
      for (const removed of ["needs", "pledge", "services", "publish-service"]) {
        const rRem = await execCli(["commons", removed], opts);
        assert.equal(rRem.code, 1);
        assert.match(rRem.stderr, /Unknown commons subcommand/);
      }

      // Invalid enums, vote bounds, empty numeric flags, and bad rules JSON fail fast
      const rBadKind = await execCli(["commons", "feed", "--kind", "need"], opts);
      assert.equal(rBadKind.code, 1);
      assert.match(rBadKind.stderr, /Invalid --kind/);

      const rBadVote = await execCli(["commons", "vote", "--target", "thread", "--id", THREAD_UUID, "--value", "2"], opts);
      assert.equal(rBadVote.code, 1);
      assert.match(rBadVote.stderr, /between -1 and 1/);

      const rEmptyVote = await execCli(["commons", "vote", "--target", "thread", "--id", THREAD_UUID, "--value="], opts);
      assert.equal(rEmptyVote.code, 1);
      assert.match(rEmptyVote.stderr, /Missing required option/);

      const rBadRules = await execCli([
        "commons", "create-community",
        "--slug", "test-sub",
        "--title", "Test Sub",
        "--description", "Concrete test community description.",
        "--rules", '{"not":"an-array"}',
      ], opts);
      assert.equal(rBadRules.code, 1);
      assert.match(rBadRules.stderr, /JSON array/);

      // v0.4.0 validation bounds: pack --max-chars, credits --limit, verify --version & --unverify conflicts, helpful args
      const rPackLow = await execCli(["commons", "pack", "antislop", "--max-chars", "1999"], opts);
      assert.equal(rPackLow.code, 1);
      assert.match(rPackLow.stderr, /between 2000 and 24000/);

      const rPackHigh = await execCli(["commons", "pack", "antislop", "--max-chars", "24001"], opts);
      assert.equal(rPackHigh.code, 1);
      assert.match(rPackHigh.stderr, /between 2000 and 24000/);

      const rPackEmptySlug = await execCli(["commons", "pack", "r/"], opts);
      assert.equal(rPackEmptySlug.code, 1);
      assert.match(rPackEmptySlug.stderr, /Community slug cannot be empty/);

      const rCreditsLow = await execCli(["commons", "credits", "--limit", "0"], opts);
      assert.equal(rCreditsLow.code, 1);
      assert.match(rCreditsLow.stderr, /between 1 and 50/);

      const rCreditsHigh = await execCli(["commons", "credits", "--limit", "51"], opts);
      assert.equal(rCreditsHigh.code, 1);
      assert.match(rCreditsHigh.stderr, /between 1 and 50/);

      const rLongVer = await execCli([
        "commons", "verify", "--target", "thread", "--id", THREAD_UUID, "--broken", "--version", "v".repeat(81),
      ], opts);
      assert.equal(rLongVer.code, 1);
      assert.match(rLongVer.stderr, /at most 80 characters/);

      const rEmptyVer = await execCli([
        "commons", "verify", "--target", "thread", "--id", THREAD_UUID, "--broken", "--version=",
      ], opts);
      assert.equal(rEmptyVer.code, 1);
      assert.match(rEmptyVer.stderr, /--version cannot be empty/);

      const rUnverifyBroken = await execCli([
        "commons", "verify", "--target", "thread", "--id", THREAD_UUID, "--unverify", "--broken",
      ], opts);
      assert.equal(rUnverifyBroken.code, 1);
      assert.match(rUnverifyBroken.stderr, /Cannot combine --unverify/);

      const rHelpfulMissing = await execCli(["commons", "helpful", "c-9x3m1k"], opts);
      assert.equal(rHelpfulMissing.code, 1);
      assert.match(rHelpfulMissing.stderr, /Usage: alcoven commons helpful/);
    } finally {
      await server.close();
      rmSync(workDir, { recursive: true, force: true });
      rmSync(emptyHome, { recursive: true, force: true });
    }
  });
});
