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
import { parseGitRemoteUrl, pickAlcovenRemote, resolveConfig } from "../src/config.mjs";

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
        "--for", "Alperen",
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
        for: "Alperen",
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

      // projectless tools (list_teams, create_team, create_project) do not get `project` injected on /mcp
      for (const toolName of ["list_teams", "create_team", "create_project"]) {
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
      assert.equal(rVer.stdout.trim(), "0.1.0");

      const rHelp = await execCli(["help"], { cwd: workDir, env: {} });
      assert.equal(rHelp.code, 0);
      assert.match(rHelp.stdout, /check \[files\.\.\.\]/);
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
