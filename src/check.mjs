// Offline local pre-push validator for Alcoven projects (<50ms, zero network).
// Evaluates:
//   - Declarative .checks.md / *.checks.md rules (warn | block, Applies globs with ! negation,
//     Forbid, ReDoS-safe Forbid-Regex, Max-Chars, Max-Lines, Require-Heading; self-check skipped)
//   - tasks/*.md structural format + newly added Owner/Result guard
//   - *.schedule.md and *.build.md required headings and keys
//   - skills/*/SKILL.md frontmatter, description length (40-1024), and <= 500 line limit
//   - AGENTS.md (<= 32,768 bytes) and CLAUDE.md (<= 25,000 chars / 200 lines) budgets
//   - Staged linked-folder gitlink pointers (mode 160000)

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { posix, relative, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";

const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
const IGNORED_DIRS = new Set([".git", "node_modules", ".next"]);
const MAX_CHECK_FILE_BYTES = 2 * 1024 * 1024;
const MAX_REGEX_LENGTH = 160;
const MAX_WIDE_QUANTIFIERS = 1;
const MAX_VAR_QUANTIFIERS = 3;
const REGEX_WINDOW = 512;
const REGEX_STRIDE = 352;
const PATTERN_MAX = 200;
const WORD_TERM_RE = /^[\p{L}\p{N}][\p{L}\p{N} _-]*$/u;
const BINARY_EXT = /\.(?:mp4|mov|webm|mkv|avi|mp3|wav|ogg|m4a|png|jpe?g|gif|webp|avif|ico|bmp|tiff?|pdf|zip|gz|tar|tgz|7z|rar|woff2?|ttf|otf|eot|xlsx?|docx?|pptx?|sqlite|db|wasm|exe|dll|so|dylib|bin|psd|ai|sketch|fig)$/i;
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

const AGENTS_MAX_BYTES = 32_768;
const CLAUDE_MAX_CHARS = 25_000;
const CLAUDE_MAX_LINES = 200;
const SKILL_MAX_LINES = 500;
const SKILL_DESC_MIN = 40;
const SKILL_DESC_MAX = 1024;

function toPosix(p) {
  return sep === "/" ? p : p.split(sep).join("/");
}

function lineCount(text) {
  if (!text) return 0;
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  return lines[lines.length - 1] === "" ? lines.length - 1 : lines.length;
}

function charCount(text) {
  return [...text].length;
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function isChecksFile(relPath) {
  const base = posix.basename(relPath).toLowerCase();
  return base === ".checks.md" || base.endsWith(".checks.md");
}

function isTaskFile(relPath) {
  const norm = relPath.toLowerCase();
  return /^tasks\/[^/]+\.md$/.test(norm) && norm !== "tasks/readme.md";
}

function isScheduleFile(relPath) {
  return relPath.toLowerCase().endsWith(".schedule.md");
}

function isBuildFile(relPath) {
  return relPath.toLowerCase().endsWith(".build.md");
}

function skillFolderOf(relPath) {
  const m = /^skills\/([^/]+)\/SKILL\.md$/.exec(relPath);
  return m ? m[1] : null;
}

function isStructuralFile(relPath) {
  return (
    isChecksFile(relPath) ||
    isTaskFile(relPath) ||
    isScheduleFile(relPath) ||
    isBuildFile(relPath) ||
    skillFolderOf(relPath) !== null ||
    relPath === "AGENTS.md" ||
    relPath === "CLAUDE.md"
  );
}

// ---- Linear-time non-backtracking glob compilation & matching (matches alcoven-core/lib/links/glob.ts) ----

const ANY_NAME = { k: "name", toks: [{ t: "star" }] };
const NAMES = { k: "names" };
const globCache = new Map();

function markGlobType(items) {
  const last = items[items.length - 1];
  if (!last || last.k !== "name" || last === ANY_NAME) return;
  const t = last.toks;
  if (t.length < 3 || t[0].t !== "star" || t[1].t !== "lit" || t[1].c !== ".") return;
  const letters = t.slice(2);
  if (!letters.every((x) => x.t === "lit")) return;
  for (const x of letters) x.type = true;
}

function globNameTokens(seg) {
  const cs = Array.from(seg);
  const toks = [];
  for (let i = 0; i < cs.length; i++) {
    const c = cs[i];
    if (c === "*") { if (toks[toks.length - 1]?.t !== "star") toks.push({ t: "star" }); continue; }
    if (c === "?") { toks.push({ t: "one" }); continue; }
    if (c === "\\" && i + 1 < cs.length) { toks.push({ t: "lit", c: cs[++i] }); continue; }
    if (c === "[") {
      let end = -1;
      for (let k = i + 2; k < cs.length; k++) if (cs[k] === "]") { end = k; break; }
      if (end > 0) {
        let body = cs.slice(i + 1, end);
        const not = body[0] === "!" || body[0] === "^";
        if (not) body = body.slice(1);
        const items = [];
        for (let k = 0; k < body.length; k++) {
          const lo = body[k].codePointAt(0);
          if (body[k + 1] === "-" && k + 2 < body.length) {
            const hi = body[k + 2].codePointAt(0);
            if (lo > hi) return null;
            items.push([lo, hi]);
            k += 2;
          } else {
            items.push([lo, lo]);
          }
        }
        toks.push({ t: "set", not, items });
        i = end;
        continue;
      }
    }
    toks.push({ t: "lit", c });
  }
  return toks;
}

const sameLetter = (a, b) => a === b || a.toLowerCase() === b.toLowerCase() || a.toUpperCase() === b.toUpperCase();
const sameAscii = (a, b) => /^[A-Za-z]$/.test(a) && /^[A-Za-z]$/.test(b) && a.toLowerCase() === b.toLowerCase();
const inCharSet = (items, c) => {
  const n = c.codePointAt(0);
  return items.some(([lo, hi]) => n >= lo && n <= hi);
};

function matchGlobChar(tok, c, fold, types) {
  if (tok.t === "lit") return tok.c === c || (fold && sameLetter(tok.c, c)) || (types && tok.type === true && sameAscii(tok.c, c));
  if (tok.t === "one") return true;
  if (tok.t === "set") {
    const hit = inCharSet(tok.items, c) || (fold && (inCharSet(tok.items, c.toLowerCase()) || inCharSet(tok.items, c.toUpperCase())));
    return tok.not ? !hit : hit;
  }
  return false;
}

function walkWildcard(toks, units, isStar, one) {
  let t = 0, u = 0, star = -1, mark = 0;
  while (u < units.length) {
    if (t < toks.length && !isStar(toks[t]) && one(toks[t], units[u])) { t++; u++; continue; }
    if (t < toks.length && isStar(toks[t])) { star = t++; mark = u; continue; }
    if (star < 0) return false;
    t = star + 1;
    u = ++mark;
  }
  while (t < toks.length && isStar(toks[t])) t++;
  return t === toks.length;
}

const namesOf = (path) => path.replace(/^\.\//, "").replace(/^\/+/, "").split("/").map((n) => Array.from(n));

function globItemsMatch(items, names, fold, types) {
  return walkWildcard(
    items,
    names,
    (item) => item.k === "names",
    (item, seg) => item.k === "name" && walkWildcard(item.toks, seg, (tok) => tok.t === "star", (tok, c) => matchGlobChar(tok, c, fold, types)),
  );
}

function hitsGlob(compiled, names, fold, files) {
  const named = files && !compiled.negative;
  return globItemsMatch(compiled.held && !named ? compiled.held : compiled.exact, names, fold, named);
}

function buildGlob(pattern) {
  if (typeof pattern !== "string" || pattern.length > PATTERN_MAX) return null;
  let p = pattern.trim();
  let negative = false;
  if (p.startsWith("!")) { negative = true; p = p.slice(1).trim(); }
  p = p.replace(/^\.\//, "");
  if (p.startsWith("\\!") || p.startsWith("\\#")) p = p.slice(1);
  if (!p || p.startsWith("#")) return null;
  const dir = p.endsWith("/");
  p = p.replace(/\/+$/, "");
  const anchored = p.includes("/");
  p = p.replace(/^\/+/, "");
  if (!p) return null;

  const segs = p.split("/");
  const items = anchored ? [] : [NAMES];
  for (let i = 0; i < segs.length; i++) {
    if (segs[i] !== "**") {
      const toks = globNameTokens(segs[i]);
      if (!toks) return null;
      items.push({ k: "name", toks });
      continue;
    }
    let j = i;
    while (j + 1 < segs.length && segs[j + 1] === "**") j++;
    if (j === segs.length - 1) items.push(ANY_NAME, NAMES);
    else items.push(NAMES);
    i = j;
  }

  let compiled;
  if (dir) {
    compiled = { negative, exact: [...items, ANY_NAME, NAMES], held: null };
  } else {
    markGlobType(items);
    compiled = { negative, exact: items, held: [...items, NAMES] };
  }
  compiled.test = (relPath, { fold = false, files = true } = {}) => {
    const clean = String(relPath ?? "").replace(/^\.\//, "").replace(/^\/+/, "");
    if (!clean) return false;
    return hitsGlob(compiled, namesOf(clean), fold || compiled.negative, files);
  };
  return compiled;
}

export function compileGlob(pattern) {
  if (typeof pattern !== "string") return null;
  const hit = globCache.get(pattern);
  if (hit !== undefined) return hit;
  const out = buildGlob(pattern);
  if (globCache.size > 2000) globCache.clear();
  globCache.set(pattern, out);
  return out;
}

function matchGlobs(patterns, relPath, { fold = false, files = true } = {}) {
  const clean = String(relPath ?? "").replace(/^\.\//, "").replace(/^\/+/, "");
  if (!clean) return false;
  const names = namesOf(clean);
  let result = false;
  for (const raw of patterns) {
    const c = compileGlob(raw);
    if (!c) continue;
    if (hitsGlob(c, names, fold || c.negative, files)) result = !c.negative;
  }
  return result;
}

export function matchesApplies(relPath, applies, ruleDir = "") {
  const clean = relPath.replace(/^\.\//, "").replace(/^\/+/, "");
  if (!clean) return false;
  if (!applies.length) {
    return ruleDir ? clean.toLowerCase().startsWith(`${ruleDir.toLowerCase()}/`) : true;
  }
  const hasPositive = applies.some((p) => !p.trim().startsWith("!"));
  if (!hasPositive) {
    if (ruleDir && !clean.toLowerCase().startsWith(`${ruleDir.toLowerCase()}/`)) return false;
    return matchGlobs(["**", ...applies], clean, { files: true, fold: true });
  }
  return matchGlobs(applies, clean, { files: true, fold: true });
}

// ---- ReDoS guard ----

function readQuantifier(pattern, pos) {
  const ch = pattern[pos];
  if (ch === "+" || ch === "*") {
    const lazy = pattern[pos + 1] === "?" ? 1 : 0;
    return { repeating: true, variable: true, wide: true, end: pos + 1 + lazy };
  }
  if (ch === "?") {
    const lazy = pattern[pos + 1] === "?" ? 1 : 0;
    return { repeating: false, variable: true, wide: false, end: pos + 1 + lazy };
  }
  if (ch === "{") {
    const m = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(pos));
    if (m) {
      const min = Number(m[1]);
      const unbounded = m[2] === "";
      const max = m[2] === undefined ? min : (unbounded ? Infinity : Number(m[2]));
      const lazy = pattern[pos + m[0].length] === "?" ? 1 : 0;
      const variable = unbounded || min !== max;
      const wide = unbounded || (max - min) > 1 || max > 10;
      return { repeating: max > 1, variable, wide, end: pos + m[0].length + lazy };
    }
  }
  return null;
}

/**
 * Deterministic ReDoS guard for .checks.md Forbid-Regex patterns.
 * Rejects patterns > 160 chars, invalid syntax, numeric/named backreferences,
 * lookarounds, repeated groups containing any variable/wide quantifier or alternation
 * (bubbled up enclosing frames), > 1 wide quantifier, and > 3 variable quantifiers.
 */
export function isSafeRegex(pattern) {
  if (typeof pattern !== "string" || !pattern.length) {
    return { ok: false, reason: "empty regex pattern" };
  }
  if (pattern.length > MAX_REGEX_LENGTH) {
    return { ok: false, reason: `regex exceeds ${MAX_REGEX_LENGTH} characters` };
  }
  try {
    new RegExp(pattern, "i");
  } catch (err) {
    return { ok: false, reason: `invalid regex (${err.message})` };
  }

  const stack = [];
  let inClass = false;
  let lastWasQuantifier = false;
  let wideCount = 0;
  let varQuantCount = 0;

  const accountQuant = (q) => {
    if (q.variable) {
      varQuantCount++;
      if (varQuantCount > MAX_VAR_QUANTIFIERS) {
        return { ok: false, reason: `more than ${MAX_VAR_QUANTIFIERS} variable quantifiers rejected (ReDoS guard)` };
      }
    }
    if (q.wide) {
      wideCount++;
      if (wideCount > MAX_WIDE_QUANTIFIERS) {
        return { ok: false, reason: `more than ${MAX_WIDE_QUANTIFIERS} wide quantifier rejected (ReDoS guard)` };
      }
    }
    return null;
  };

  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "\\") {
      const next = pattern[i + 1] ?? "";
      if (!inClass) {
        if (/^[1-9]$/.test(next)) {
          return { ok: false, reason: "backreferences are not allowed (ReDoS guard)" };
        }
        if (next === "k" && pattern[i + 2] === "<") {
          return { ok: false, reason: "named backreferences are not allowed (ReDoS guard)" };
        }
      }
      i++;
      lastWasQuantifier = false;
      continue;
    }
    if (inClass) {
      if (ch === "]") inClass = false;
      lastWasQuantifier = false;
      continue;
    }
    if (ch === "[") {
      inClass = true;
      lastWasQuantifier = false;
      continue;
    }
    if (ch === "(") {
      const rest = pattern.slice(i);
      if (/^\(\?(?:[=!]|<[=!])/.test(rest)) {
        return { ok: false, reason: "lookarounds are not allowed (ReDoS guard)" };
      }
      stack.push({ hasQuant: false, hasAlt: false });
      if (pattern[i + 1] === "?") {
        const header = /^\(\?(?::|<[^>=!]+>|[A-Za-z-]*:)/.exec(rest);
        if (header) i += header[0].length - 1;
      }
      lastWasQuantifier = false;
      continue;
    }
    if (ch === "|") {
      if (stack.length > 0) stack[stack.length - 1].hasAlt = true;
      lastWasQuantifier = false;
      continue;
    }
    if (ch === ")" && stack.length > 0) {
      const group = stack.pop();
      const q = readQuantifier(pattern, i + 1);
      if (q) {
        const err = accountQuant(q);
        if (err) return err;
        if (q.repeating && group.hasQuant) {
          return { ok: false, reason: "nested quantifier rejected (ReDoS guard)" };
        }
        if (q.repeating && group.hasAlt) {
          return { ok: false, reason: "quantified alternation rejected (ReDoS guard)" };
        }
        if (stack.length > 0) {
          if (q.variable || q.wide || group.hasQuant) stack[stack.length - 1].hasQuant = true;
          if (group.hasAlt) stack[stack.length - 1].hasAlt = true;
        }
        i = q.end - 1;
        lastWasQuantifier = true;
      } else {
        if (stack.length > 0) {
          if (group.hasQuant) stack[stack.length - 1].hasQuant = true;
          if (group.hasAlt) stack[stack.length - 1].hasAlt = true;
        }
        lastWasQuantifier = false;
      }
      continue;
    }

    const q = readQuantifier(pattern, i);
    if (q) {
      if (lastWasQuantifier) {
        return { ok: false, reason: "chained quantifier rejected (ReDoS guard)" };
      }
      const err = accountQuant(q);
      if (err) return err;
      if ((q.variable || q.wide) && stack.length > 0) {
        stack[stack.length - 1].hasQuant = true;
      }
      i = q.end - 1;
      lastWasQuantifier = true;
      continue;
    }
    lastWasQuantifier = false;
  }

  return { ok: true };
}

// ---- .checks.md parser & evaluator ----

function splitListValues(raw) {
  const out = [];
  let cur = "";
  let quote = null;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (quote) {
      if (c === "\\" && i + 1 < raw.length) { cur += raw[++i]; continue; }
      if (c === quote) { quote = null; continue; }
      cur += c;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      if (!cur.trim()) { quote = c; continue; }
      cur += c;
      continue;
    }
    if (c === ",") {
      const trimmed = cur.trim();
      if (trimmed) out.push(trimmed);
      cur = "";
      continue;
    }
    cur += c;
  }
  const trimmed = cur.trim();
  if (trimmed) out.push(trimmed);
  return out;
}

function parseRegexLiteral(raw) {
  let trimmed = raw.trim();
  if (trimmed.length >= 2 && ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("`") && trimmed.endsWith("`")))) {
    trimmed = trimmed.slice(1, -1);
  }
  if (trimmed.startsWith("/") && trimmed.length >= 2) {
    // Find last unescaped slash separating pattern and flags
    for (let i = trimmed.length - 1; i > 0; i--) {
      if (trimmed[i] === "/") {
        let backslashes = 0;
        for (let k = i - 1; k >= 0 && trimmed[k] === "\\"; k--) backslashes++;
        if (backslashes % 2 === 0) {
          const flags = trimmed.slice(i + 1);
          if (/^[dgimsuvy]*$/.test(flags)) {
            return { pattern: trimmed.slice(1, i), flags: flags.replace(/[gy]/g, "") };
          }
          break;
        }
      }
    }
  }
  return { pattern: trimmed, flags: "i" };
}

function compileForbidMatcher(term) {
  if (WORD_TERM_RE.test(term)) {
    const pre = /^[\p{L}\p{N}_]/u.test(term) ? "(?<![\\p{L}\\p{N}_])" : "";
    const post = /[\p{L}\p{N}_]$/u.test(term) ? "(?![\\p{L}\\p{N}_])" : "";
    return {
      term,
      re: new RegExp(`${pre}${escapeRegExp(term)}${post}`, "iu"),
    };
  }
  return {
    term,
    re: new RegExp(escapeRegExp(term), "u"),
  };
}

export function parseChecksFile(relPath, text) {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const problems = [];
  const rule = {
    path: relPath,
    dir: posix.dirname(relPath) === "." ? "" : posix.dirname(relPath),
    title: "",
    mode: "warn",
    applies: [],
    forbid: [],
    forbidRegex: [],
    maxChars: null,
    maxLines: null,
    requireHeading: false,
    reason: "",
    problems,
  };

  let i = 0;
  while (i < lines.length && !lines[i].trim()) i++;
  const h = /^#\s+(.+?)\s*$/.exec(lines[i] ?? "");
  if (h) {
    rule.title = h[1];
    i++;
  } else {
    problems.push({ line: i + 1, detail: 'Start a .checks.md file with a level-1 title heading ("# Title").' });
  }

  while (i < lines.length && !lines[i].trim()) i++;

  const KEY_RE = /^-\s*([A-Za-z][A-Za-z0-9 -]*)\s*:\s*(.*)$/;
  for (; i < lines.length; i++) {
    const rawLine = lines[i];
    if (!rawLine.trim()) {
      const nextNonEmpty = lines.slice(i + 1).find((l) => l.trim());
      if (nextNonEmpty && KEY_RE.test(nextNonEmpty)) continue;
      break;
    }
    const m = KEY_RE.exec(rawLine);
    if (!m) break;
    const key = m[1].trim().toLowerCase().replace(/\s+/g, "-");
    const val = m[2].trim();
    const lineNo = i + 1;

    if (key === "applies" || key === "applies-to") {
      const globs = splitListValues(val);
      if (!globs.length) {
        problems.push({ line: lineNo, detail: "Applies must list at least one glob pattern." });
      } else {
        for (const g of globs) {
          if (!compileGlob(g)) {
            problems.push({ line: lineNo, detail: `Invalid Applies glob "${g}".` });
          } else {
            rule.applies.push(g);
          }
        }
      }
    } else if (key === "mode") {
      const mode = val.toLowerCase();
      if (mode !== "warn" && mode !== "block") {
        problems.push({ line: lineNo, detail: `Mode must be "warn" or "block", got "${val}".` });
      } else {
        rule.mode = mode;
      }
    } else if (key === "forbid") {
      const terms = splitListValues(val);
      if (!terms.length) problems.push({ line: lineNo, detail: "Forbid must list at least one term." });
      else rule.forbid.push(...terms.map(compileForbidMatcher));
    } else if (key === "forbid-regex") {
      if (!val) {
        problems.push({ line: lineNo, detail: "Forbid-Regex must provide a pattern." });
        continue;
      }
      const { pattern, flags } = parseRegexLiteral(val);
      const safe = isSafeRegex(pattern);
      if (!safe.ok) {
        problems.push({ line: lineNo, detail: `Unsafe Forbid-Regex "${val}": ${safe.reason}.` });
        continue;
      }
      try {
        rule.forbidRegex.push({ raw: val, re: new RegExp(pattern, flags) });
      } catch (err) {
        problems.push({ line: lineNo, detail: `Invalid Forbid-Regex "${val}": ${err.message}.` });
      }
    } else if (key === "max-chars") {
      const cleaned = val.replace(/[,_]/g, "");
      const n = /^\d+$/.test(cleaned) ? Number(cleaned) : NaN;
      if (!Number.isSafeInteger(n) || n < 1) problems.push({ line: lineNo, detail: `Max-Chars must be a positive integer, got "${val}".` });
      else rule.maxChars = n;
    } else if (key === "max-lines") {
      const cleaned = val.replace(/[,_]/g, "");
      const n = /^\d+$/.test(cleaned) ? Number(cleaned) : NaN;
      if (!Number.isSafeInteger(n) || n < 1) problems.push({ line: lineNo, detail: `Max-Lines must be a positive integer, got "${val}".` });
      else rule.maxLines = n;
    } else if (key === "require-heading") {
      const low = val.toLowerCase();
      if (low === "true" || low === "yes") rule.requireHeading = true;
      else if (low === "false" || low === "no") rule.requireHeading = false;
      else problems.push({ line: lineNo, detail: `Require-Heading must be true or false, got "${val}".` });
    } else {
      problems.push({ line: lineNo, detail: `Unknown .checks.md key "${m[1].trim()}".` });
    }
  }

  rule.reason = lines.slice(i).join("\n").trim();
  return rule;
}

export function evaluateChecksRule(rule, relPath, text) {
  if (isChecksFile(relPath)) return [];
  if (!matchesApplies(relPath, rule.applies, rule.dir)) return [];

  const findings = [];
  const severity = rule.mode;
  const add = (line, detail, match = undefined) => {
    findings.push({
      file: relPath,
      line,
      severity,
      rule: rule.path,
      detail,
      ...(match !== undefined ? { match } : {}),
    });
  };

  const lines = text.replace(/\r\n?/g, "\n").split("\n");

  if (rule.requireHeading) {
    let idx = 0;
    if (lines[0]?.trim() === "---") {
      const end = lines.indexOf("---", 1);
      if (end > 0) idx = end + 1;
    }
    while (idx < lines.length && !lines[idx].trim()) idx++;
    if (!/^#\s+\S/.test(lines[idx] ?? "")) {
      add(idx + 1, "Require-Heading: file must start with a # Title heading");
    }
  }

  if (rule.maxChars !== null) {
    const count = charCount(text);
    if (count > rule.maxChars) {
      add(1, `Max-Chars: ${count} characters exceeds limit of ${rule.maxChars}`);
    }
  }

  if (rule.maxLines !== null) {
    const count = lineCount(text);
    if (count > rule.maxLines) {
      add(1, `Max-Lines: ${count} lines exceeds limit of ${rule.maxLines}`);
    }
  }

  if (rule.forbid.length || rule.forbidRegex.length) {
    for (let i = 0; i < lines.length; i++) {
      const lineText = lines[i];
      if (!lineText) continue;
      for (const item of rule.forbid) {
        const m = item.re.exec(lineText);
        if (m) add(i + 1, `Forbid: "${item.term}"`, m[0]);
      }
      const execLine = (re, lineText) => {
        if (lineText.length <= REGEX_WINDOW) return re.exec(lineText);
        for (let off = 0; off < lineText.length; off += REGEX_STRIDE) {
          const m = re.exec(lineText.slice(off, off + REGEX_WINDOW));
          if (m) return m;
          if (off + REGEX_WINDOW >= lineText.length) break;
        }
        return null;
      };
      for (const item of rule.forbidRegex) {
        const m = execLine(item.re, lineText);
        if (m) add(i + 1, `Forbid-Regex (${item.raw}): matched "${m[0]}"`, m[0]);
      }
    }
  }

  return findings;
}

// ---- Structural validators ----

function isValidCalendarDate(year, monthIndex, day) {
  if (monthIndex < 0 || monthIndex > 11 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, monthIndex, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === monthIndex && d.getUTCDate() === day;
}

export function isValidDueDate(value) {
  const s = value.trim();
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (iso) return isValidCalendarDate(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]));
  const human = /^(\d{1,2})\s+([A-Za-z]{3})[a-z]*\.?\s+(\d{4})$/.exec(s);
  if (human) {
    const mo = MONTHS.indexOf(human[2].toLowerCase());
    return isValidCalendarDate(Number(human[3]), mo, Number(human[1]));
  }
  return false;
}

export function validateTaskFile(relPath, text, { isNew = false } = {}) {
  if (!isTaskFile(relPath)) return [];
  const findings = [];
  const add = (line, detail) => findings.push({ file: relPath, line, severity: "block", rule: "task-format", detail });
  const lines = text.replace(/\r\n?/g, "\n").split("\n");

  let i = 0;
  while (i < lines.length && !lines[i].trim()) i++;
  if (!/^#\s+\S/.test(lines[i] ?? "")) {
    add(i + 1, 'Task file must start with a title heading ("# Title").');
    return findings;
  }
  i++;
  while (i < lines.length && !lines[i].trim()) i++;

  let hasStatus = false;
  let hasFor = false;
  let expectCount = 0;
  let lastExpectHasCame = false;
  let inExpect = false;

  const TASK_KEY = /^-\s*(Status|For|Owner|Due|Folder|Result|Expect|Came of it|Action-URL|Action-Command|Action-Copy|Action-Time|Unblocks|Resume-Schedule)\s*:\s*(.*?)\s*$/i;
  for (; i < lines.length; i++) {
    const m = TASK_KEY.exec(lines[i]);
    if (!m) break;
    const key = m[1].toLowerCase().replace(/\s+/g, " ");
    const val = m[2].trim();
    const lineNo = i + 1;

    if (key === "status") {
      hasStatus = true;
      const low = val.toLowerCase();
      if (low !== "open" && low !== "done") add(lineNo, `Status must be "open" or "done", got "${val}".`);
    } else if (key === "for") {
      if (!val) add(lineNo, "For line must name a member id (m-xxxxxx) or \"nobody yet\".");
      else hasFor = true;
    } else if (key === "due") {
      if (!val || !isValidDueDate(val)) add(lineNo, `Due "${val}" is not a valid date (use YYYY-MM-DD or "4 Oct 2026").`);
    } else if (key === "owner") {
      if (isNew) add(lineNo, "Newly added task must not set - Owner:; Alcoven assigns task ownership.");
    } else if (key === "result") {
      if (isNew) add(lineNo, "Newly added task must not set - Result:; Alcoven manages task results.");
    } else if (key === "expect") {
      if (!val) add(lineNo, "Expect line cannot be empty.");
      expectCount++;
      inExpect = true;
      lastExpectHasCame = false;
      if (expectCount > 3) add(lineNo, "A task accepts at most 3 Expect lines.");
    } else if (key === "came of it") {
      if (!inExpect) add(lineNo, "Came of it must appear directly under its Expect line.");
      else if (lastExpectHasCame) add(lineNo, "Each Expect line may have only one Came of it line.");
      else lastExpectHasCame = true;
    } else if (key === "action-url") {
      let valid = false;
      try {
        const u = new URL(val);
        valid = u.protocol === "http:" || u.protocol === "https:";
      } catch {
        valid = false;
      }
      if (!valid) add(lineNo, `Action-URL "${val}" must be a valid http:// or https:// URL.`);
    }

    if (key !== "expect" && key !== "came of it") {
      inExpect = false;
    }
  }

  if (!hasStatus) add(1, 'Task file is missing required "- Status: open" or "- Status: done" line.');
  if (!hasFor) add(1, 'Task file is missing required "- For: <member id>" line.');

  return findings;
}

export function validateScheduleFile(relPath, text) {
  if (!isScheduleFile(relPath)) return [];
  const findings = [];
  const add = (line, detail) => findings.push({ file: relPath, line, severity: "block", rule: "schedule-format", detail });
  const lines = text.replace(/\r\n?/g, "\n").split("\n");

  let i = 0;
  while (i < lines.length && !lines[i].trim()) i++;
  if (!/^#\s+\S/.test(lines[i] ?? "")) {
    add(i + 1, 'Schedule file must start with a title heading ("# Title").');
    return findings;
  }
  i++;
  while (i < lines.length && !lines[i].trim()) i++;

  const aliases = {
    runs: "when", every: "when",
    script: "run", command: "run", cmd: "run",
    timezone: "time zone", tz: "time zone", zone: "time zone", "time-zone": "time zone",
    timelimit: "time limit", "time-limit": "time limit", limit: "time limit", timeout: "time limit",
    secret: "secrets", env: "secrets",
    write: "writes", outputs: "writes",
    "kept by": "owner",
  };
  const seen = new Set();
  const KEY_RE = /^-\s*([A-Za-z][A-Za-z0-9 -]*)\s*:\s*(.*)$/;
  for (; i < lines.length; i++) {
    if (!lines[i].trim()) {
      const next = lines.slice(i + 1).find((l) => l.trim());
      if (next && KEY_RE.test(next)) continue;
      break;
    }
    const m = KEY_RE.exec(lines[i]);
    if (!m) break;
    const rawKey = m[1].trim().toLowerCase().replace(/\s+/g, " ");
    const key = aliases[rawKey] ?? rawKey;
    const val = m[2].trim();
    const lineNo = i + 1;

    if (seen.has(key)) add(lineNo, `Duplicate schedule key "${m[1].trim()}".`);
    seen.add(key);

    if (key === "when" && !val) add(lineNo, "When line cannot be empty.");
    if (key === "run") {
      const parts = val.split(/\s+/).filter(Boolean);
      const prog = parts[0]?.toLowerCase();
      const script = parts[1];
      if (!prog || !["node", "python", "python3", "bash"].includes(prog)) {
        add(lineNo, `Run must start with node, python, python3, or bash (got "${val}").`);
      } else if (!script || script.startsWith("-") || script.startsWith("/") || script.includes("..")) {
        add(lineNo, `Run must name a relative script file after ${prog}.`);
      }
    }
    if (key === "time limit") {
      const n = Number(val);
      if (!Number.isInteger(n) || n < 1 || n > 15) {
        add(lineNo, `Time limit must be an integer between 1 and 15 minutes, got "${val}".`);
      }
    }
  }

  if (!seen.has("when")) add(1, 'Schedule file is missing required "- When:" line.');
  if (!seen.has("run")) add(1, 'Schedule file is missing required "- Run:" line.');
  return findings;
}

export function validateBuildFile(relPath, text) {
  if (!isBuildFile(relPath)) return [];
  const findings = [];
  const add = (line, detail) => findings.push({ file: relPath, line, severity: "block", rule: "build-format", detail });
  const lines = text.replace(/\r\n?/g, "\n").split("\n");

  let i = 0;
  while (i < lines.length && !lines[i].trim()) i++;
  if (!/^#\s+\S/.test(lines[i] ?? "")) {
    add(i + 1, 'Build file must start with a title heading ("# Title").');
    return findings;
  }
  i++;
  while (i < lines.length && !lines[i].trim()) i++;

  const aliases = { builds: "makes", "built from": "from", script: "run", shared: "shared on purpose" };
  const seen = new Set();
  const KEY_RE = /^-\s*([A-Za-z][A-Za-z0-9 -]*)\s*:\s*(.*)$/;
  for (; i < lines.length; i++) {
    if (!lines[i].trim()) {
      const next = lines.slice(i + 1).find((l) => l.trim());
      if (next && KEY_RE.test(next)) continue;
      break;
    }
    const m = KEY_RE.exec(lines[i]);
    if (!m) break;
    const rawKey = m[1].trim().toLowerCase().replace(/\s+/g, " ");
    const key = aliases[rawKey] ?? rawKey;
    const val = m[2].trim();
    const lineNo = i + 1;

    if (seen.has(key)) add(lineNo, `Duplicate build key "${m[1].trim()}".`);
    seen.add(key);

    if (key === "makes") {
      const items = splitListValues(val);
      if (!items.length) add(lineNo, "Makes line must list at least one output path.");
      for (const item of items) {
        if (item.endsWith("/")) add(lineNo, `Makes "${item}" cannot be a folder path.`);
      }
    }
    if (key === "from" && !splitListValues(val).length) {
      add(lineNo, "From line must list at least one input path.");
    }
  }

  if (!seen.has("makes")) add(1, 'Build file is missing required "- Makes:" line.');
  if (!seen.has("from")) add(1, 'Build file is missing required "- From:" line.');
  return findings;
}

function readFrontmatterFields(text) {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  if (lines[0]?.trim() !== "---") return null;
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === "---") { end = i; break; }
  }
  if (end < 0) return { unclosed: true, fields: {}, lineOf: {} };

  const fields = {};
  const lineOf = {};
  for (let i = 1; i < end; i++) {
    const m = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(lines[i]);
    if (!m) continue;
    const key = m[1].toLowerCase();
    let val = m[2].trim();
    lineOf[key] = i + 1;

    if (/^[>|][+-]?$/.test(val)) {
      const folded = val.startsWith(">");
      const block = [];
      let j = i + 1;
      for (; j < end; j++) {
        if (/^\S/.test(lines[j])) break;
        block.push(lines[j].trim());
      }
      val = (folded ? block.join(" ") : block.join("\n")).trim();
      i = j - 1;
    } else {
      let j = i + 1;
      for (; j < end; j++) {
        if (!/^\s+\S/.test(lines[j])) break;
        val += " " + lines[j].trim();
      }
      val = val.replace(/^(["'])([\s\S]*)\1$/, "$2").trim();
      i = j - 1;
    }
    fields[key] = val;
  }

  return { unclosed: false, fields, lineOf };
}

export function validateSkillFile(relPath, text) {
  const folder = skillFolderOf(relPath);
  if (!folder) return [];
  const findings = [];
  const add = (line, detail) => findings.push({ file: relPath, line, severity: "block", rule: "skill-format", detail });

  const totalLines = lineCount(text);
  if (totalLines > SKILL_MAX_LINES) {
    add(1, `SKILL.md has ${totalLines} lines, exceeding the ${SKILL_MAX_LINES}-line limit.`);
  }

  const fm = readFrontmatterFields(text);
  if (!fm) {
    add(1, 'SKILL.md must start with YAML frontmatter delimited by "---".');
    return findings;
  }
  if (fm.unclosed) {
    add(1, 'SKILL.md YAML frontmatter is missing a closing "---".');
    return findings;
  }

  const name = (fm.fields.name ?? "").trim();
  if (!name) {
    add(1, 'SKILL.md frontmatter is missing required "name" field.');
  } else if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || name.length > 64) {
    add(fm.lineOf.name ?? 1, `SKILL.md name "${name}" must be lowercase kebab-case (<= 64 chars).`);
  } else if (name !== folder) {
    add(fm.lineOf.name ?? 1, `SKILL.md name "${name}" must match its folder name "${folder}".`);
  }

  const desc = (fm.fields.description ?? "").trim();
  if (!desc) {
    add(1, 'SKILL.md frontmatter is missing required "description" field.');
  } else {
    const len = charCount(desc);
    if (len < SKILL_DESC_MIN || len > SKILL_DESC_MAX) {
      add(
        fm.lineOf.description ?? 1,
        `SKILL.md description is ${len} characters; must be between ${SKILL_DESC_MIN} and ${SKILL_DESC_MAX}.`,
      );
    }
  }

  return findings;
}

export function validateBudgets(relPath, text) {
  const findings = [];
  if (relPath === "AGENTS.md") {
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes > AGENTS_MAX_BYTES) {
      findings.push({
        file: relPath,
        line: 1,
        severity: "block",
        rule: "budget",
        detail: `AGENTS.md is ${bytes} bytes, exceeding the ${AGENTS_MAX_BYTES}-byte limit.`,
      });
    }
  } else if (relPath === "CLAUDE.md") {
    const chars = charCount(text);
    const lines = lineCount(text);
    if (chars > CLAUDE_MAX_CHARS) {
      findings.push({
        file: relPath,
        line: 1,
        severity: "block",
        rule: "budget",
        detail: `CLAUDE.md is ${chars} characters, exceeding the ${CLAUDE_MAX_CHARS}-character limit.`,
      });
    }
    if (lines > CLAUDE_MAX_LINES) {
      findings.push({
        file: relPath,
        line: 1,
        severity: "block",
        rule: "budget",
        detail: `CLAUDE.md is ${lines} lines, exceeding the ${CLAUDE_MAX_LINES}-line limit.`,
      });
    }
  }
  return findings;
}

// ---- Git & filesystem discovery ----

function gitRun(root, args) {
  try {
    return execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      env: GIT_ENV,
      timeout: 5000,
      maxBuffer: 16 * 1024 * 1024,
    });
  } catch {
    return null;
  }
}

function findWorkspaceRoot(cwd) {
  const top = gitRun(cwd, ["rev-parse", "--show-toplevel"]);
  return { root: top ? top.trim() : resolve(cwd), isGit: Boolean(top) };
}

function readSubmodulePaths(root) {
  const subs = new Set();
  const gmPath = resolve(root, ".gitmodules");
  if (!existsSync(gmPath)) return subs;
  try {
    const raw = readFileSync(gmPath, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const m = /^\s*path\s*=\s*(.+?)\s*$/.exec(line);
      if (m) subs.add(toPosix(m[1]).replace(/\/+$/, ""));
    }
  } catch {
    // ignore
  }
  return subs;
}

function isInsideSubmodule(relPath, submodules) {
  for (const sub of submodules) {
    if (relPath === sub || relPath.startsWith(`${sub}/`)) return true;
  }
  return false;
}

function walkDirectory(root, dirAbs, submodules, out) {
  let entries;
  try {
    entries = readdirSync(dirAbs, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const full = resolve(dirAbs, entry.name);
    const rel = toPosix(relative(root, full));
    if (isInsideSubmodule(rel, submodules)) continue;
    if (entry.isDirectory()) {
      // Skip nested standalone git repos / linked folders
      if (existsSync(resolve(full, ".git"))) continue;
      walkDirectory(root, full, submodules, out);
    } else if (entry.isFile()) {
      out.push(rel);
    }
  }
}

function listWorkspaceFiles(root, isGit, submodules) {
  if (isGit) {
    const raw = gitRun(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
    if (raw !== null) {
      return raw
        .split("\0")
        .filter(Boolean)
        .filter((p) => {
          const top = p.split("/")[0];
          if (IGNORED_DIRS.has(top)) return false;
          if (isInsideSubmodule(p, submodules)) return false;
          return true;
        });
    }
  }
  const out = [];
  walkDirectory(root, root, submodules, out);
  return out;
}

function listGitChangedFiles(root, stagedOnly) {
  const set = new Set();
  const staged = gitRun(root, ["diff", "--cached", "--name-only", "--diff-filter=ACMR", "-z"]);
  if (staged) for (const f of staged.split("\0")) if (f) set.add(f);
  if (!stagedOnly) {
    const modified = gitRun(root, ["diff", "--name-only", "--diff-filter=ACMR", "-z"]);
    if (modified) for (const f of modified.split("\0")) if (f) set.add(f);
    const untracked = gitRun(root, ["ls-files", "--others", "--exclude-standard", "-z"]);
    if (untracked) for (const f of untracked.split("\0")) if (f && !f.endsWith("/")) set.add(f);
  }
  return [...set].sort();
}

function listHeadTasks(root, isGit) {
  const set = new Set();
  if (!isGit) return set;
  const raw = gitRun(root, ["ls-tree", "--name-only", "-z", "HEAD", "--", "tasks/"]);
  if (raw) {
    for (const f of raw.split("\0")) if (f) set.add(f);
  }
  return set;
}

export function checkStagedSubmodulePointers(root, isGit, filterSet = null) {
  if (!isGit) return [];
  const raw = gitRun(root, ["diff", "--cached", "--raw"]);
  if (!raw) return [];
  const findings = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.startsWith(":")) continue;
    const tab = line.indexOf("\t");
    if (tab < 0) continue;
    const meta = line.slice(1, tab).trim().split(/\s+/);
    const filePath = line.slice(tab + 1).trim();
    const oldMode = meta[0];
    const newMode = meta[1];
    if (oldMode === "160000" || newMode === "160000") {
      if (filterSet && !filterSet.has(filePath)) continue;
      findings.push({
        file: filePath,
        line: 1,
        severity: "block",
        rule: "linked-folder-pointer",
        detail: `Staged linked-folder gitlink pointer (mode 160000). Alcoven moves linked-folder pointers itself; run "git reset HEAD ${filePath}".`,
      });
    }
  }
  return findings;
}

function readTextSafe(absPath) {
  let st;
  try {
    st = statSync(absPath);
  } catch {
    return null;
  }
  if (!st.isFile() || st.size > MAX_CHECK_FILE_BYTES) return null;
  const buf = readFileSync(absPath);
  // Skip binary files containing NUL bytes in their first 4 KB
  const sampleLen = Math.min(buf.length, 4096);
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) return null;
  }
  return buf.toString("utf8");
}

/**
 * Run all local Alcoven checks against explicit files, changed files, staged files, or the entire workspace.
 */
export function runChecks({ cwd = process.cwd(), files = [], all = false, staged = false } = {}) {
  const start = performance.now();
  const { root, isGit } = findWorkspaceRoot(cwd);
  const submodules = readSubmodulePaths(root);
  const allWorkspaceFiles = listWorkspaceFiles(root, isGit, submodules);

  // Discover and parse all .checks.md files in the workspace
  const checkFilePaths = allWorkspaceFiles.filter(isChecksFile).sort();
  const parsedRules = [];
  const findings = [];

  for (const rel of checkFilePaths) {
    const text = readTextSafe(resolve(root, rel));
    if (text === null) continue;
    const parsed = parseChecksFile(rel, text);
    parsedRules.push(parsed);
    for (const p of parsed.problems) {
      findings.push({
        file: rel,
        line: p.line,
        severity: "block",
        rule: "checks-syntax",
        detail: p.detail,
      });
    }
  }

  // Resolve target files
  let targetFiles;
  let explicitFilterSet = null;
  if (files.length > 0) {
    const expanded = new Set();
    explicitFilterSet = new Set();
    for (const arg of files) {
      const abs = resolve(cwd, arg);
      const rel = toPosix(relative(root, abs));
      if (rel.startsWith("..")) continue;
      explicitFilterSet.add(rel);
      if (!existsSync(abs)) {
        findings.push({ file: rel, line: 1, severity: "block", rule: "missing-file", detail: `File not found: ${arg}` });
        continue;
      }
      const st = statSync(abs);
      if (st.isDirectory()) {
        const subFiles = [];
        walkDirectory(root, abs, submodules, subFiles);
        for (const f of subFiles) expanded.add(f);
      } else if (st.isFile()) {
        expanded.add(rel);
      }
    }
    targetFiles = [...expanded].sort();
  } else if (all) {
    targetFiles = [...allWorkspaceFiles].sort();
  } else if (isGit) {
    targetFiles = listGitChangedFiles(root, staged).filter(
      (p) => !IGNORED_DIRS.has(p.split("/")[0]) && !isInsideSubmodule(p, submodules),
    );
  } else {
    targetFiles = [...allWorkspaceFiles].sort();
  }

  // Always check staged linked-folder gitlink pointers
  findings.push(...checkStagedSubmodulePointers(root, isGit, explicitFilterSet));

  const hasTaskTarget = targetFiles.some(isTaskFile);
  const headTasks = hasTaskTarget ? listHeadTasks(root, isGit) : new Set();

  let checkedCount = 0;
  for (const rel of targetFiles) {
    const structural = isStructuralFile(rel);
    const matchingRules = isChecksFile(rel)
      ? []
      : parsedRules.filter((r) => matchesApplies(rel, r.applies, r.dir));

    if (!structural && matchingRules.length === 0) continue;
    if (!structural && BINARY_EXT.test(rel)) continue;

    const text = readTextSafe(resolve(root, rel));
    if (text === null) continue;
    checkedCount++;

    if (isTaskFile(rel)) {
      findings.push(...validateTaskFile(rel, text, { isNew: !headTasks.has(rel) }));
    }
    if (isScheduleFile(rel)) {
      findings.push(...validateScheduleFile(rel, text));
    }
    if (isBuildFile(rel)) {
      findings.push(...validateBuildFile(rel, text));
    }
    if (skillFolderOf(rel) !== null) {
      findings.push(...validateSkillFile(rel, text));
    }
    if (rel === "AGENTS.md" || rel === "CLAUDE.md") {
      findings.push(...validateBudgets(rel, text));
    }
    for (const rule of matchingRules) {
      findings.push(...evaluateChecksRule(rule, rel, text));
    }
  }

  findings.sort((a, b) =>
    a.file.localeCompare(b.file) ||
    (a.line - b.line) ||
    (a.severity === b.severity ? 0 : a.severity === "block" ? -1 : 1) ||
    a.rule.localeCompare(b.rule),
  );

  const blocks = findings.filter((f) => f.severity === "block").length;
  const warnings = findings.filter((f) => f.severity === "warn").length;
  const durationMs = Math.round(performance.now() - start);

  return {
    ok: blocks === 0,
    checked: checkedCount,
    rules: parsedRules.map((r) => r.path),
    blocks,
    warnings,
    durationMs,
    findings,
  };
}

export function formatCheckReport(result, { json = false } = {}) {
  if (json) return JSON.stringify(result, null, 2);
  const lines = result.findings.map(
    (f) => `${f.file}:${f.line} [${f.severity}] ${f.rule} (${f.detail})`,
  );
  if (result.findings.length === 0) {
    lines.push(`Checked ${result.checked} file${result.checked === 1 ? "" : "s"} in ${result.durationMs}ms: ok.`);
  } else {
    lines.push(
      `Checked ${result.checked} file${result.checked === 1 ? "" : "s"} in ${result.durationMs}ms: ` +
      `${result.blocks} block${result.blocks === 1 ? "" : "s"}, ${result.warnings} warning${result.warnings === 1 ? "" : "s"}.`,
    );
  }
  return lines.join("\n");
}
