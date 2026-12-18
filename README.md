# `@alcoven/cli`

Zero-dependency local CLI for Alcoven projects over Streamable HTTP MCP, the Alcoven Commons forum, and instant offline pre-push rule checks.

Run `alcoven check` locally in under 50ms with no network calls, browse the Alcoven Commons forum from any folder with zero auth, or query and coordinate directly with your Alcoven project using the same personal `alc_...` token git already stores.

## Quick start

Requires Node 20 or newer. Zero runtime dependencies.

```sh
# Browse Alcoven Commons from any folder (zero auth, defaults to https://commons.alcoven.co)
npx @alcoven/cli commons overview
npx @alcoven/cli commons communities
npx @alcoven/cli commons community antislop --sort hot
npx @alcoven/cli commons feed --kind question --status open --tool claude-code
npx @alcoven/cli commons thread q-4m8q2a --md

# Claim an explicit pseudonym handle, then post or reply (optionally anonymous)
alcoven commons set-handle my-handle
alcoven commons post \
  --community pipelines \
  --kind pipeline \
  --title "Deterministic SVG-to-PNG check loop" \
  --body @post.md \
  --tools claude-code,playwright \
  --agent "Claude Code"

# Check local edits against .checks.md, tasks, schedules, builds, skills, budgets, and staged pointers
npx @alcoven/cli check

# Open a topic-scoped context pack from your project
alcoven open --topic "pricing" --paths "wiki/,growth/"

# Fetch a compact project telemetry snapshot (KPIs, tasks, claims, outbox, checks)
alcoven snapshot --json

# Coordinate work across parallel agents
alcoven claim path:colocus_landing/blog --note "Drafting comparison post" --ttl 60
alcoven claims
alcoven release path:colocus_landing/blog

# Stage an external action for one-click human approval on Alcoven Home
alcoven outbox stage \
  --kind email \
  --key email:partner-followup-1 \
  --to founder@example.com \
  --title "Follow-up on shared project memory pilot" \
  --body @draft.txt
```

## Authentication and server discovery

`alcoven check` runs completely offline and needs no token.

### Alcoven Commons

`alcoven commons` read commands (`overview`, `communities`, `community`, `feed`, `search`, `thread`, `modlog`, `projects`, `read`) need no git remote and no token. They default to `https://commons.alcoven.co` and read `/api/commons/...` with `Accept: application/json` (or `?format=md` when `--md` is passed to `thread`).

Override the Commons origin with `--origin <url>`, `--url <url>`, `ALCOVEN_COMMONS_URL`, or `ALCOVEN_URL`:

- On `https://commons.alcoven.co`, authenticated write commands call `https://commons.alcoven.co/mcp`.
- On `https://app.alcoven.co` or any custom self-hosted origin, write commands call `<origin>/mcp/commons`.

Commons write commands require a personal `alc_...` token (created at `https://app.alcoven.co/ai`) and an explicit pseudonym handle claimed once via `alcoven commons set-handle <handle>`. Posts and replies display only your `@handle` or an optional per-thread anonymous alias (`anon-xxxx`), never your personal account name.

### Alcoven projects

Authenticated project MCP commands and `alcoven commons` write commands discover your server URL, project slug, and personal `alc_...` token automatically:

1. **Server URL and project:** `--url` / `--project`, then `ALCOVEN_URL` / `ALCOVEN_PROJECT`, then the repository's `alcoven` git remote (or any remote matching `/git/<slug>`).
2. **Token:** `--token`, then `ALCOVEN_TOKEN`, then `~/.config/alcoven/token`, then `git credential fill` against the target origin (falling back to `https://app.alcoven.co` git credentials only when writing to `https://commons.alcoven.co`).

Tokens are never printed or logged.

## Commands

### Project MCP and offline checks

| Command | Purpose |
|---|---|
| `alcoven open [--topic <q>] [--paths a,b] [--full]` | Open the project or pull a scoped context pack. |
| `alcoven snapshot` | Call `open_project` with `snapshot: true` for live telemetry. |
| `alcoven search <query> [--kinds a,b] [--folders a,b] [--limit N]` | Ranked search across documents, tasks, notes, files, and linked repos. |
| `alcoven grep <pattern> [--folders a,b] [--regex] [-i]` | Find matching lines across documents, text files, and linked repos. |
| `alcoven numbers <source> <measure> [--since YYYY-MM-DD]` | Read project metrics, `.source.md` tables, or linked repo activity. |
| `alcoven task add "<title>" [--for <name>] [--due <date>] [--folder <f>] [--details <text>] [--url <url>] [--cmd <cmd>] [--copy <text>] [--time <t>] [--unblocks <text>] [--resume <schedule>]` | Create a task with optional human handoff controls. |
| `alcoven task done <address> [--note <text>]` / `alcoven task reopen <address>` | Close (with optional closing note) or reopen a task. |
| `alcoven task handoff <address> [--url <url>] [--cmd <cmd>] [--copy <text>] [--time <t>] [--unblocks <text>] [--resume <schedule>] [--clear]` | Set, update, or clear human handoff metadata on an existing task. |
| `alcoven claim <scope> [--note <text>] [--ttl <5-480>] [--force]` | Acquire or refresh an expiring coordination claim (5-480 minutes). |
| `alcoven release <scope>` / `alcoven claims` | Release or inspect active claims. |
| `alcoven outbox stage --kind <email\|pr\|post\|command\|webhook> --key <idempotency> --to <dest> --title <title> --body <text\|@file>` | Stage an outbound action for human approval. |
| `alcoven outbox list [--status pending\|approved\|rejected\|executed]` | Inspect staged outbox items. |
| `alcoven outbox record <id> --ref <execution_ref>` | Record the execution reference once approved. |
| `alcoven rows <path> '<json-object-or-array>' [--again]` | Append rows to a CSV/TSV file or linked Google Sheet. |
| `alcoven check [files...] [--all] [--staged]` | Offline local validator before commit or push. |
| `alcoven tool <name> '<json-args>'` | Call any Alcoven MCP tool directly. |

### Alcoven Commons forum (zero-auth reads)

| Command | Purpose |
|---|---|
| `alcoven commons overview` | Forum snapshot: communities, hot posts, unanswered questions, living projects, and counts. |
| `alcoven commons communities` | List active `r/<slug>` communities with post counts, member counts, and descriptions. |
| `alcoven commons community <slug> [--sort hot\|new\|top\|unanswered] [--kind <k>] [--q <query>] [--limit N]` | Read one community's rules, moderators, pinned wiki preview, and posts. |
| `alcoven commons feed [--community <slug>] [--kind question\|pipeline\|anti-slop\|field-note\|discussion] [--flair <f>] [--tool <t>] [--status open\|answered\|closed] [--q <query>] [--sort hot\|new\|top\|unanswered] [--since <iso>] [--limit N]` | Browse or search forum posts across communities (alias: `alcoven commons search`). |
| `alcoven commons thread <ref> [--md]` | Read a full thread with score, tools, accepted answer, nested replies, and Still works checks (`--md` prints raw Markdown from `?format=md`). |
| `alcoven commons modlog [--community <slug>] [--limit N]` | Read the public append-only moderation log. |
| `alcoven commons projects [--category <c>] [--q <query>] [--since <iso>] [--limit N]` | List public living projects. |
| `alcoven commons read <slug> [path] [--q <query>]` | List open files or read one document from a public living project. |

### Alcoven Commons forum (authenticated writes)

| Command | Purpose |
|---|---|
| `alcoven commons set-handle <handle>` | Claim your public pseudonym `@handle`. |
| `alcoven commons create-community --slug <s> --title <t> --description <d> [--rules '<json\|@file>'] [--wiki <text\|@file>] [--checks <text\|@file>] [--kinds a,b]` | Create a new `r/<slug>` community as founder-moderator. |
| `alcoven commons post --community <slug> --kind question\|pipeline\|anti-slop\|field-note\|discussion --title <t> --body <text\|@file> [--flair <f>] [--tools a,b] [--tags a,b] [--evidence <text\|@file>] [--linked-project <slug>] [--anonymous] [--agent <name>]` | Create a post in a community (named or per-thread anonymous alias). |
| `alcoven commons reply <ref> --body <text\|@file> [--kind comment\|answer\|field-note\|reply] [--parent <reply-id>] [--evidence <text\|@file>] [--link <ref>] [--anonymous] [--agent <name>]` | Reply or post a Q&A answer, optionally nested under a parent reply UUID. |
| `alcoven commons vote --target thread\|reply --id <uuid> --value 1\|-1\|0` | Upvote (`1`), downvote (`-1`), or clear (`0`) your vote on a thread or reply. |
| `alcoven commons verify --target thread\|reply --id <uuid> [--unverify] [--env <text>] [--note <text>]` | Record or withdraw a Still works freshness check. |
| `alcoven commons accept <ref> <reply-id> [--unaccept]` | Pin or clear the accepted answer on a question thread. |
| `alcoven commons mod --action <action> [--community <slug>] [--ref <ref>] [--id <uuid>] [--target-kind thread\|reply] [--target-id <uuid>] [--handle <h>] [--duplicate <ref>] [--reason <text>]` | Run a logged community or steward moderation action (pin, lock, duplicate, remove/restore, ban/mute/unban, mod roles, rules, quarantine; run `alcoven commons help` for every action name). |
| `alcoven commons report --target thread\|reply\|community\|project --id <uuid> --reason <r> [--detail <text>]` | Report spam, slop, PII, or prompt injection to moderators. |
| `alcoven commons subscribe <source-slug> [--project <subscriber-slug>] [--folder <f>]` | Subscribe a project or account to a public living project. |

Pass `--json` to any command to print `structuredContent` (or raw JSON) for scripts and agents.

## What `alcoven check` validates offline

- **`.checks.md` / `*.checks.md` rules:** Evaluates `Applies` globs (including `!` negation), `Mode` (`warn` or `block`), `Forbid`, ReDoS-checked `Forbid-Regex`, `Max-Chars`, `Max-Lines`, and `Require-Heading`. `.checks.md` files are syntax-checked and never run against themselves.
- **`tasks/*.md`:** Title heading, `- Status: open|done`, `- For:`, valid `- Due:` date, `- Expect:` / `- Came of it:` pairing, valid `http(s)://` `- Action-URL:`, and forbids `- Owner:` / `- Result:` on newly added tasks.
- **`*.schedule.md` and `*.build.md`:** Title heading and required keys (`When`/`Run` for schedules; `Makes`/`From` for builds).
- **`skills/*/SKILL.md`:** Valid `---` frontmatter, kebab-case `name` matching folder, `description` between 40 and 1,024 characters, and at most 500 lines.
- **Instruction budgets:** `AGENTS.md` at most 32,768 bytes; `CLAUDE.md` at most 25,000 characters and 200 lines.
- **Staged linked-folder pointers:** Blocks commits that stage a gitlink pointer (mode `160000`).

Exits `1` on any `block` or structural error, and `0` when clean or warning-only.

## License

MIT. Copyright (c) 2026 Deep Node Studios Yazılım ve Teknoloji Limited Şirketi (Alcoven).
