// Minimal zero-dependency flag parser for the alcoven CLI.
// Keeps boolean vs value flags explicit so a boolean flag never swallows a positional argument,
// and unknown options fail fast with a clear message.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

export class CliError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.name = "CliError";
    this.exitCode = exitCode;
  }
}

const GLOBAL_BOOLEANS = new Set(["json", "help", "version"]);
const GLOBAL_VALUES = new Set(["url", "origin", "project", "token"]);
const GLOBAL_SHORTS = { h: "help", v: "version" };

/**
 * Parse argv given a schema of allowed boolean, value, and short flags.
 * Global flags (--url, --origin, --project, --token, --json, --help/-h, --version/-v) are always accepted.
 */
export function parseFlags(argv, spec = {}) {
  const booleans = new Set([...GLOBAL_BOOLEANS, ...(spec.booleans ?? [])]);
  const values = new Set([...GLOBAL_VALUES, ...(spec.values ?? [])]);
  for (const v of spec.values ?? []) booleans.delete(v);
  for (const b of spec.booleans ?? []) values.delete(b);
  const shorts = { ...GLOBAL_SHORTS, ...(spec.shorts ?? {}) };
  const flags = {};
  const positionals = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith("--") && arg.length > 2) {
      const eq = arg.indexOf("=");
      const name = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
      const inlineVal = eq >= 0 ? arg.slice(eq + 1) : undefined;
      if (booleans.has(name)) {
        if (inlineVal !== undefined) {
          if (inlineVal === "true" || inlineVal === "1") flags[name] = true;
          else if (inlineVal === "false" || inlineVal === "0") flags[name] = false;
          else throw new CliError(`Flag --${name} does not take "${inlineVal}".`);
        } else {
          flags[name] = true;
        }
        continue;
      }
      if (values.has(name)) {
        if (inlineVal !== undefined) {
          flags[name] = inlineVal;
        } else {
          if (i + 1 >= argv.length) throw new CliError(`Flag --${name} requires a value.`);
          flags[name] = argv[++i];
        }
        continue;
      }
      throw new CliError(`Unknown option: --${name}`);
    }
    if (arg.startsWith("-") && arg.length === 2 && arg !== "-") {
      const mapped = shorts[arg[1]];
      if (!mapped) throw new CliError(`Unknown option: ${arg}`);
      if (booleans.has(mapped)) {
        flags[mapped] = true;
        continue;
      }
      if (values.has(mapped)) {
        if (i + 1 >= argv.length) throw new CliError(`Flag ${arg} requires a value.`);
        flags[mapped] = argv[++i];
        continue;
      }
    }
    positionals.push(arg);
  }

  return { flags, positionals };
}

/**
 * Split global flags from leading argv so the top-level subcommand can be routed cleanly
 * whether global flags appear before or after the subcommand.
 */
export function extractCommand(argv) {
  const globalFlags = {};
  const rest = [];
  let command = null;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (command !== null) {
      rest.push(arg);
      continue;
    }
    if (arg === "--") {
      rest.push(...argv.slice(i));
      break;
    }
    if (arg === "-h" || arg === "--help") {
      globalFlags.help = true;
      continue;
    }
    if (arg === "-v" || arg === "--version") {
      globalFlags.version = true;
      continue;
    }
    if (arg === "--json") {
      globalFlags.json = true;
      continue;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const name = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
      if (GLOBAL_VALUES.has(name)) {
        if (eq >= 0) globalFlags[name] = arg.slice(eq + 1);
        else if (i + 1 < argv.length) globalFlags[name] = argv[++i];
        else throw new CliError(`Flag --${name} requires a value.`);
        continue;
      }
      throw new CliError(`Unknown option: ${arg}`);
    }
    if (arg.startsWith("-") && arg.length > 1) {
      throw new CliError(`Unknown option: ${arg}`);
    }
    command = arg;
  }

  return { command, globalFlags, rest };
}

export function splitCsv(value) {
  if (!value) return undefined;
  const items = value.split(",").map((s) => s.trim()).filter(Boolean);
  return items.length ? items : undefined;
}

export function readValueOrFile(raw, cwd) {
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

export function parseJsonArg(raw, label, cwd) {
  const source = readValueOrFile(raw, cwd);
  try {
    return JSON.parse(source);
  } catch (err) {
    throw new CliError(`Invalid JSON for ${label}: ${err.message}`);
  }
}

export function parseIntFlag(raw, flagName, { min = 1, max = Infinity } = {}) {
  const trimmed = String(raw ?? "").trim();
  const n = trimmed === "" ? NaN : Number(trimmed);
  if (!Number.isInteger(n) || n < min || n > max) {
    const bounds = Number.isFinite(max) ? `between ${min} and ${max}` : `>= ${min}`;
    throw new CliError(`Flag --${flagName} must be an integer ${bounds}, got "${raw}".`);
  }
  return n;
}
