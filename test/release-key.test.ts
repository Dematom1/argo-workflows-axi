// Intent: the release App key is read only by a main-only job bound to the
// trusted-main-automation Environment, a dry run never reaches it, and builds and
// tag recovery stay outside it (the release key move's key-use rule).
import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";

const workflowsDir = fileURLToPath(
  new URL("../.github/workflows", import.meta.url),
);

type Step = {
  id?: string;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
  env?: Record<string, unknown>;
  "continue-on-error"?: unknown;
};
type Job = {
  if?: string;
  uses?: string;
  needs?: string;
  outputs?: Record<string, string>;
  environment?: string;
  steps?: Step[];
};
type Workflow = { on: Record<string, unknown>; jobs: Record<string, Job> };

const load = (name: string): Workflow =>
  parse(readFileSync(join(workflowsDir, name), "utf8")) as Workflow;

type Value = string | boolean | null;

// The subset of GitHub's expression language these job conditions use. Anything
// else throws, so a new construct cannot pass unevaluated.
function evaluate(expression: string, context: Record<string, Value>): boolean {
  const tokens =
    expression.match(/'[^']*'|==|!=|&&|\|\||[()!]|[\w.-]+|\S/g) ?? [];
  let at = 0;
  const take = (token: string): boolean =>
    tokens[at] === token ? (at++, true) : false;
  const expect_ = (token: string): void => {
    if (!take(token)) throw new Error(`expected ${token} in ${expression}`);
  };
  const or = (): Value => {
    let value = and();
    while (take("||")) {
      const right = and();
      value = Boolean(value) || Boolean(right);
    }
    return value;
  };
  const and = (): Value => {
    let value = equality();
    while (take("&&")) {
      const right = equality();
      value = Boolean(value) && Boolean(right);
    }
    return value;
  };
  const equality = (): Value => {
    const left = unary();
    const negated = take("!=");
    if (!negated && !take("==")) return left;
    const right = unary();
    // GitHub ignores case between strings and coerces mixed types to numbers.
    const same =
      typeof left === "string" && typeof right === "string"
        ? left.toLowerCase() === right.toLowerCase()
        : Number(left) === Number(right);
    return same !== negated;
  };
  const unary = (): Value => {
    if (take("!")) return !unary();
    if (take("(")) {
      const value = or();
      expect_(")");
      return value;
    }
    const token = tokens[at++] ?? "";
    if (token.startsWith("'")) return token.slice(1, -1);
    if (token === "toJSON") {
      expect_("(");
      const value = or();
      expect_(")");
      return JSON.stringify(value);
    }
    if (token === "always") {
      expect_("(");
      expect_(")");
      return true;
    }
    if (token in context) return context[token];
    throw new Error(`unknown term ${token} in ${expression}`);
  };
  const result = or();
  if (at !== tokens.length) throw new Error(`unread tail in ${expression}`);
  return Boolean(result);
}

const refs = [
  "refs/heads/main",
  "refs/heads/Main",
  "refs/heads/topic",
  "refs/tags/argo-workflows-axi-v0.1.1",
];

let bin: string;
beforeAll(() => {
  bin = mkdtempSync(join(tmpdir(), "release-gate-"));
  writeFileSync(join(bin, "date"), '#!/bin/sh\necho "$FAKE_DAY"\n');
  chmodSync(join(bin, "date"), 0o755);
});
afterAll(() => rmSync(bin, { recursive: true, force: true }));

function runGate(event: string, ref: string, day: string): string {
  const script = load("monthly-release.yml").jobs.gate.steps?.[0].run;
  const output = join(bin, "output");
  writeFileSync(output, "");
  // Node's stdin pipe is a socket, which makes bash read the user's bashrc and
  // put the real date ahead of the stand-in, so stdin is closed.
  const result = spawnSync("/bin/bash", ["-c", script ?? "exit 1"], {
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: bin,
      EVENT: event,
      GITHUB_REF: ref,
      GITHUB_OUTPUT: output,
      FAKE_DAY: day,
    },
  });
  expect(result.status).toBe(0);
  return readFileSync(output, "utf8").trim();
}

describe("release key use", () => {
  it("merges with the key only from main, on the first Monday or a manual run with dry run off", () => {
    const doc = load("monthly-release.yml");
    expect(Object.keys(doc.on)).toEqual(["schedule", "workflow_dispatch"]);
    expect(doc.on.schedule).toEqual([{ cron: "0 8 * * 1" }]);
    expect(doc.on.workflow_dispatch).toMatchObject({
      inputs: { "dry-run": { type: "boolean", default: true } },
    });
    const { gate, preview, release } = doc.jobs;
    expect(gate.outputs).toEqual({ run: "${{ steps.gate.outputs.run }}" });
    expect(gate.steps?.[0]).toMatchObject({
      id: "gate",
      env: { EVENT: "${{ github.event_name }}" },
    });
    expect([preview.needs, release.needs]).toEqual(["gate", "gate"]);
    const events: [string, Value][] = [
      ["schedule", null],
      ["workflow_dispatch", true],
      ["workflow_dispatch", false],
    ];
    for (const ref of refs) {
      for (let date = 1; date <= 31; date++) {
        const day = String(date).padStart(2, "0");
        for (const [event, dryRun] of events) {
          const gate = runGate(event, ref, day);
          const context = {
            "needs.gate.outputs.run": gate.replace("run=", ""),
            "github.ref": ref,
            "github.event_name": event,
            "inputs.dry-run": dryRun,
          };
          const onMain = ref === "refs/heads/main";
          const where = `${event} dry=${dryRun} ${ref} day ${day}`;
          expect(evaluate(doc.jobs.release.if!, context), where).toBe(
            onMain && ((event === "schedule" && date <= 7) || dryRun === false),
          );
          expect(evaluate(doc.jobs.preview.if!, context), where).toBe(
            onMain && dryRun === true,
          );
        }
      }
    }
  });

  it("runs release-please with the key only for main without a recovery tag, and publishes recovery without it", () => {
    const doc = load("release-please.yml");
    expect(Object.keys(doc.on)).toEqual([
      "push",
      "schedule",
      "workflow_dispatch",
    ]);
    const cases: [string, string | null][] = [
      ["push", null],
      ["schedule", null],
      ["workflow_dispatch", ""],
      ["workflow_dispatch", "argo-workflows-axi-v0.1.1"],
    ];
    for (const ref of refs) {
      for (const [event, tag] of cases) {
        for (const created of [true, false]) {
          const context: Record<string, Value> = {
            "github.ref": ref,
            "github.event_name": event,
            "inputs.tag": tag,
          };
          const where = `${event} tag=${tag} ${ref} created=${created}`;
          // "Main" passes the condition because GitHub ignores case; the
          // Environment's main-only rule is what refuses it.
          const ran = !tag && ref.toLowerCase() === "refs/heads/main";
          expect(
            evaluate(doc.jobs["release-please"].if!.slice(3, -2), context),
            where,
          ).toBe(ran);
          context["needs.release-please.outputs.release_created"] =
            ran && created ? "true" : "";
          // Without a status function Actions skips a job whose need was
          // skipped, whatever its condition says.
          const publish = doc.jobs.publish.if!.slice(3, -2);
          const overrides = /\b(always|cancelled|failure)\(\)/.test(publish);
          expect((overrides || ran) && evaluate(publish, context), where).toBe(
            Boolean(tag) || (ran && created),
          );
        }
      }
    }
  });

  it("hands the key only to the pinned token action inside the Environment", () => {
    const holders: string[] = [];
    for (const file of readdirSync(workflowsDir)) {
      const doc = load(file);
      let checked = 0;
      for (const [name, job] of Object.entries(doc.jobs)) {
        // The parsed value, so quoting cannot hide it.
        expect(job.secrets, `${file} ${name}`).not.toBe("inherit");
        for (const step of job.steps ?? []) {
          if (!step.uses?.startsWith("actions/create-github-app-token@")) {
            continue;
          }
          holders.push(`${file} ${name}`);
          checked++;
          expect(job.environment).toBe("trusted-main-automation");
          expect(step.uses).toMatch(/@[0-9a-f]{40}$/);
          expect(step["continue-on-error"]).toBeUndefined();
          expect(step.with?.["app-id"]).toBe("${{ secrets.RELEASE_APP_ID }}");
          expect(step.with?.["private-key"]).toBe(
            "${{ secrets.RELEASE_APP_PRIVATE_KEY }}",
          );
        }
      }
      // Each checked step accounts for two reads; any other, at any scope or
      // through a YAML alias, raises the count.
      const reads = JSON.stringify(doc).match(/RELEASE_APP_(ID|PRIVATE_KEY)/gi);
      expect(reads?.length ?? 0, file).toBe(2 * checked);
      expect(readFileSync(join(workflowsDir, file), "utf8")).not.toMatch(
        /toJSON\(\s*secrets|secrets\[|secrets\.\*/i,
      );
    }
    expect(holders.sort()).toEqual([
      "monthly-release.yml release",
      "release-please.yml release-please",
    ]);
  });

  it("gives the merge action a short-lived token only for a real merge, at one full commit", () => {
    const { preview, release } = load("monthly-release.yml").jobs;
    const merge = (job: Job): Step =>
      job.steps!.find((step) => step.uses?.includes("/merge-release@"))!;
    expect(merge(release).uses).toMatch(
      /^Dematom1\/argocd-axi\/\.github\/actions\/merge-release@[0-9a-f]{40}$/,
    );
    expect(merge(preview).uses).toBe(merge(release).uses);
    expect(merge(preview).with).toEqual({
      "dry-run": "true",
      "release-author": "${{ vars.RELEASE_APP_BOT_LOGIN }}",
    });
    expect(merge(release).with).toEqual({
      "dry-run": "false",
      "release-author": "${{ steps.app.outputs.app-slug }}[bot]",
      "release-token": "${{ steps.app.outputs.token }}",
    });
  });
});
