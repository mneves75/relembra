import { usage } from "../workspace/errors.js";
import { COMMANDS, type CommandSpec } from "./commands.js";

export interface Parsed {
  readonly command: CommandSpec;
  readonly positionals: readonly string[];
  /** Each given flag's values; a boolean flag has one empty value. */
  readonly flags: ReadonlyMap<string, readonly string[]>;
}

export type ParseResult =
  /** One command's help, or the global help when `command` is absent. */
  | { readonly kind: "help"; readonly command?: CommandSpec | undefined }
  | { readonly kind: "version" }
  | { readonly kind: "command"; readonly parsed: Parsed };

const POSITIONAL_BOUNDS = {
  none: [0, 0],
  id: [1, 1],
  text: [0, 1],
  "id-text": [1, 2],
  words: [1, Number.POSITIVE_INFINITY],
  path: [0, 1],
} as const satisfies Record<CommandSpec["positionals"], readonly [number, number]>;

const beforeSep = (args: readonly string[]) => {
  const end = args.indexOf("--");
  return end < 0 ? args : args.slice(0, end);
};

/** Whether `--json` appears before any `--`, so even a usage error can answer in JSON. */
export const wantsJson = (argv: readonly string[]): boolean => beforeSep(argv).includes("--json");

function requireCommand(name: string): CommandSpec {
  const command = COMMANDS.find((spec) => spec.name === name);
  if (command === undefined) {
    throw usage("unknown-command", `unknown command: ${name.slice(0, 40)}`);
  }
  return command;
}

function withoutJson(args: readonly string[]): string[] {
  const end = args.indexOf("--");
  return args.filter((arg, index) => !(arg === "--json" && (end < 0 || index < end)));
}

function readFlag(command: CommandSpec, arg: string, next: string | undefined) {
  const equals = arg.indexOf("=");
  const flagName = equals < 0 ? arg : arg.slice(0, equals);
  const spec = command.flags.find((flag) => flag.name === flagName);
  if (spec === undefined) {
    throw usage("unknown-flag", `${command.name} takes no flag ${flagName.slice(0, 40)}`);
  }
  if (!spec.value) {
    if (equals >= 0) throw usage("unexpected-value", `${flagName} takes no value`);
    return { spec, value: "", advance: 0 };
  }
  if (equals >= 0) return { spec, value: arg.slice(equals + 1), advance: 0 };
  if (next === undefined || next === "--" || next === "--json") {
    throw usage("missing-value", `${flagName} needs a value`);
  }
  return { spec, value: next, advance: 1 };
}

function parseHelpTopic(rest: readonly string[]): ParseResult {
  const [topic, extra] = withoutJson(rest);
  if (extra !== undefined) throw usage("extra-argument", "help takes at most 1 argument");
  return topic === undefined ? { kind: "help" } : { kind: "help", command: requireCommand(topic) };
}

function parseCommandArgs(command: CommandSpec, rest: readonly string[]): Parsed {
  const positionals: string[] = [];
  const flags = new Map<string, string[]>();
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index] as string;
    if (arg === "--") {
      positionals.push(...rest.slice(index + 1));
      break;
    }
    if (arg === "--json") continue;
    if (!arg.startsWith("-") || arg === "-") {
      positionals.push(arg);
      continue;
    }
    const { spec, value, advance } = readFlag(command, arg, rest[index + 1]);
    index += advance;
    const values = flags.get(spec.name) ?? [];
    if (values.length > 0 && !spec.repeat) {
      throw usage("repeated-flag", `${spec.name} may be given once`);
    }
    flags.set(spec.name, [...values, value]);
  }
  checkPositionals(command, positionals);
  return { command, positionals, flags };
}

/**
 * Parses `argv` against the command table. Every token that starts with `-` before `--` must be
 * a flag the command declares (or a global flag): an unknown flag is a usage error, never
 * ignored, so no spelling of an undeclared option can change what a command does.
 */
export function parseArgs(argv: readonly string[]): ParseResult {
  const head = beforeSep(argv);
  // --help or -h before any `--` wins over the rest of the line; a command as the first non---json
  // word narrows it to that command's help.
  if (head.includes("--help") || head.includes("-h")) {
    const first = head.find((arg) => arg !== "--json");
    return { kind: "help", command: COMMANDS.find((spec) => spec.name === first) };
  }
  // Strip leading `--json` only before the command name so value-taking flags never lose a value
  // slot to `--json` and `--` cannot be consumed as a flag value.
  const start = argv.findIndex((arg) => arg !== "--json");
  if (start < 0) throw usage("missing-command", "no command given; see relembra --help");
  const name = argv[start] as string;
  const rest = argv.slice(start + 1);
  if (name === "help") return parseHelpTopic(rest);
  if (name === "--version") {
    if (withoutJson(rest).length > 0) throw usage("extra-argument", "--version takes no argument");
    return { kind: "version" };
  }
  return { kind: "command", parsed: parseCommandArgs(requireCommand(name), rest) };
}

function checkPositionals(command: CommandSpec, positionals: readonly string[]): void {
  const count = positionals.length;
  const [min, max] = POSITIONAL_BOUNDS[command.positionals];
  if (count > max) {
    throw usage(
      "extra-argument",
      command.positionals === "text" || command.positionals === "id-text"
        ? `${command.name} takes the text as one argument; quote it`
        : `${command.name} takes at most ${max} argument${max === 1 ? "" : "s"}`,
    );
  }
  if (count < min) throw usage("missing-argument", `usage: ${command.usage}`);
}

export const flagValue = (parsed: Parsed, name: string): string | undefined =>
  parsed.flags.get(name)?.[0];

export const hasFlag = (parsed: Parsed, name: string): boolean => parsed.flags.has(name);

/** A positive integer in `1..max`, throwing a usage error with `label` otherwise. */
export function parsePositiveInt(value: string, label: string, max: number): number {
  const number = /^[0-9]{1,15}$/.test(value) ? Number(value) : 0;
  if (number < 1 || number > max) {
    throw usage("bad-value", `${label} takes a whole number from 1 to ${max}`);
  }
  return number;
}

/** A positive integer flag value, at most `max`; undefined when the flag is absent. */
export function intFlag(parsed: Parsed, name: string, max: number): number | undefined {
  const value = flagValue(parsed, name);
  return value === undefined ? undefined : parsePositiveInt(value, name, max);
}
