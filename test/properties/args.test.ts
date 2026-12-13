import { describe, expect, test } from "bun:test";
import { parseArgs } from "../../src/cli/args.js";
import { COMMANDS, type CommandSpec } from "../../src/cli/commands.js";
import { CliError } from "../../src/workspace/errors.js";
import { forAll, type Gen } from "./support.js";

// Bug class: CLI argv parsing lets `--json` or `--` fill a flag's value slot (e0b50a3).
// docs/specs/bug-properties.md.

const WITH_VALUE_FLAGS = COMMANDS.filter((spec) => spec.flags.some((flag) => flag.value));

const POSITIONALS: Record<CommandSpec["positionals"], readonly [number, number]> = {
  none: [0, 0],
  id: [1, 1],
  text: [0, 1],
  "id-text": [1, 2],
  words: [1, 3],
  path: [0, 1],
};

/**
 * A well-formed argv for `spec` as groups: each group is one flag with its value, or one
 * positional. `--json` may go before any group, never inside one.
 */
function groups(rng: Gen, spec: CommandSpec): string[][] {
  const out: string[][] = [];
  for (const flag of rng.shuffle(spec.flags)) {
    if (!rng.bool()) continue;
    const times = flag.repeat ? rng.between(1, 3) : 1;
    for (let i = 0; i < times; i++) {
      if (!flag.value) out.push([flag.name]);
      else if (rng.bool()) out.push([`${flag.name}=${rng.word()}`]);
      else out.push([flag.name, rng.word()]);
    }
  }
  const [min, max] = POSITIONALS[spec.positionals];
  for (let i = rng.between(min, max); i > 0; i--) {
    out.splice(rng.int(out.length + 1), 0, [rng.word()]);
  }
  return out;
}

function parsed(argv: readonly string[]) {
  const result = parseArgs(argv);
  if (result.kind !== "command") throw new Error(`expected a command, got ${result.kind}`);
  return {
    command: result.parsed.command.name,
    positionals: result.parsed.positionals,
    flags: Object.fromEntries(result.parsed.flags),
  };
}

describe("cli args: --json and -- never fill a value slot (e0b50a3)", () => {
  test("--json between whole arguments changes nothing", async () => {
    await forAll("args-json-anywhere", 400, (rng) => {
      const spec = rng.pick(COMMANDS);
      const plain = groups(rng, spec);
      const withJson: string[] = [];
      for (const group of plain) {
        if (rng.int(3) === 0) withJson.push("--json");
        withJson.push(...group);
      }
      if (rng.bool()) withJson.push("--json");
      const lead = rng.bool() ? ["--json"] : [];
      expect(parsed([...lead, spec.name, ...withJson])).toEqual(
        parsed([spec.name, ...plain.flat()]),
      );
    });
  });

  test("a value flag followed by --json or -- is refused as missing its value", async () => {
    await forAll("args-missing-value", 400, (rng) => {
      const spec = rng.pick(WITH_VALUE_FLAGS);
      const flag = rng.pick(spec.flags.filter((f) => f.value));
      const before = groups(rng, spec)
        .filter((group) => group[0] !== flag.name)
        .flat();
      const after = Array.from({ length: rng.between(1, 3) }, () => rng.word());
      const argv = [spec.name, ...before, flag.name, rng.pick(["--json", "--"]), ...after];
      let error: unknown;
      try {
        parseArgs(argv);
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(CliError);
      expect({ code: (error as CliError).code, rule: (error as CliError).rule }).toEqual({
        code: "usage",
        rule: "missing-value",
      });
    });
  });
});
