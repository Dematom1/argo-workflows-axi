// Source: the roadmap's real verification pass. Every fixture here was recorded
// from argo v3.7 and v4.1 on real quick-start clusters (test/live-lab.mjs), so
// these tests check the CLI against what Argo really prints, not what we guessed.
import { describe, expect, it } from "vitest";
import { errorCode, mapArgoFailure } from "../src/errors.js";
import { podNameOf, phaseOf, phaseTally } from "../src/workflow.js";
import {
  LAB_WORKFLOWS,
  LIVE_VERSIONS,
  liveFailures,
  liveJson,
  liveLint,
  liveText,
  liveWorkflow,
  podLogLines,
  type LiveVersion,
} from "./fixtures/live.js";
import { KUBE_DEFAULTS, json, run, type FakeResponse } from "./helpers.js";

function reads(version: LiveVersion): FakeResponse[] {
  return [
    ...KUBE_DEFAULTS,
    {
      match: ["list", "--output=json"],
      stdout: json(liveJson<unknown[]>(version, "workflow-list")),
    },
    ...LAB_WORKFLOWS.map((name) => ({
      match: ["get", name, "--output=json"],
      stdout: json(liveWorkflow(version, name)),
    })),
  ];
}

describe.each(LIVE_VERSIONS)("recorded argo %s", (version) => {
  const all = LAB_WORKFLOWS.map((name) => liveWorkflow(version, name));
  const failPod = (() => {
    const wf = liveWorkflow(version, "lab-fail");
    const node = Object.values(wf.status?.nodes ?? {}).find(
      (n) => n.phase === "Failed" && n.type === "Pod",
    )!;
    return { wf, node, pod: podNameOf(wf, node) };
  })();

  it("wf list counts the recorded workflows and puts failures first", () => {
    const result = run(["wf", "list"], { responses: reads(version) });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(
      `count: ${all.length} of ${all.length} total in namespace argo`,
    );
    expect(result.stdout).toContain(`phases: "${phaseTally(all)}"`);
    const rows = result.stdout
      .split("\n")
      .filter((l) => /^ {2}lab-/.test(l))
      .map((l) => l.trim().split(",")[0]);
    const failed = all
      .filter((w) => ["Failed", "Error"].includes(phaseOf(w)))
      .map((w) => w.metadata.name);
    expect(rows.slice(0, failed.length).sort()).toEqual(failed.sort());
    expect(rows.at(-1)).toBe("lab-ok");
  });

  it("wf get shows the failed step with the exit code argo recorded", () => {
    const result = run(["wf", "get", "lab-fail"], {
      responses: reads(version),
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("phase: Failed");
    expect(result.stdout).toContain(
      "nodes: 1 of 3 nodes shown (failed and errored only)",
    );
    expect(result.stdout).toContain(failPod.node.message!);
    expect(failPod.node.outputs?.exitCode).toBe("3");
    expect(result.stdout).toMatch(/load,[^\n]*\b3\b/);
  });

  it("wf get --full withholds the kubectl last-applied annotation that repeats parameter values", () => {
    const result = run(["wf", "get", "lab-ok", "--full"], {
      responses: reads(version),
    });
    const wf = liveWorkflow(version, "lab-ok");
    expect(
      wf.metadata.annotations?.[
        "kubectl.kubernetes.io/last-applied-configuration"
      ],
    ).toContain("hunter2");
    expect(result.stdout).not.toContain("hunter2");
    expect(result.stdout).toContain('db-password,"[redacted]"');
  });

  it("wf logs reads the failing pod's recorded lines and masks the secret in them", () => {
    const logs = liveText(version, "text/logs-lab-fail.txt");
    const result = run(["wf", "logs", "lab-fail"], {
      responses: [
        ...reads(version),
        {
          match: ["logs", "lab-fail", failPod.pod],
          stdout: podLogLines(logs, failPod.pod),
        },
      ],
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(`pod: ${failPod.pod}`);
    expect(result.stdout).toContain("ERROR connect failed password=[redacted]");
    expect(result.stdout).not.toContain("abc123");
    expect(result.stdout).not.toMatch(/u001b|\[34m/);
  });

  it("triage reports the recorded failure, OOM kill, unschedulable pod and paused cron", () => {
    const oom = liveWorkflow(version, "lab-oom");
    const oomPod = podNameOf(
      oom,
      Object.values(oom.status?.nodes ?? {}).find((n) => n.type === "Pod")!,
    );
    const result = run(["triage"], {
      responses: [
        ...reads(version),
        {
          match: ["cron", "list", "--output=name"],
          stdout: liveText(version, "text/cron-list-name.txt"),
        },
        {
          match: ["cron", "get", "lab-cron-active", "lab-cron-paused"],
          stdout: liveText(version, "text/cron-get-many.txt"),
        },
        {
          match: ["logs", "lab-fail"],
          stdout: podLogLines(
            liveText(version, "text/logs-lab-fail.txt"),
            failPod.pod,
          ),
        },
        { match: ["logs", "lab-oom", oomPod], stdout: "" },
      ],
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(
      'summary: "2 failed, 1 stuck, 1 suspended crons"',
    );
    expect(result.stdout).toContain("OOMKilled or SIGKILL (exit 137)");
    expect(result.stdout).toContain("main container exited with code 3");
    expect(result.stdout).toContain("lab-cron-paused");
    expect(result.stdout).toContain("lab-pend,Running");
    expect(result.stdout).toContain("Unschedulable");
  });

  it("cron list reads recorded names, objects and the schedule field this version uses", () => {
    const result = run(["cron", "list"], {
      responses: [
        ...KUBE_DEFAULTS,
        {
          match: ["cron", "list", "--output=name"],
          stdout: liveText(version, "text/cron-list-name.txt"),
        },
        {
          match: ["cron", "get", "lab-cron-active", "lab-cron-paused"],
          stdout: liveText(version, "text/cron-get-many.txt"),
        },
      ],
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(
      "count: 2 cron workflows in namespace argo (1 suspended)",
    );
    expect(result.stdout).toMatch(/lab-cron-paused,0 2 \* \* \*,yes,never/);
    expect(result.stdout).toMatch(/lab-cron-active,0 0 1 1 \*,no,never/);
  });

  it("template get shows recorded parameters and masks the secret-named default", () => {
    const result = run(["template", "get", "lab-template"], {
      responses: [
        ...KUBE_DEFAULTS,
        {
          match: ["template", "get", "lab-template"],
          stdout: json(liveJson(version, "template-lab-template")),
        },
      ],
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("region,eu,eu|us");
    expect(result.stdout).toContain('api-token,"[redacted]"');
    expect(result.stdout).not.toContain("s3cr3t-default");
  });

  it("clustertemplate list reads recorded names then objects", () => {
    const result = run(["clustertemplate", "list"], {
      responses: [
        ...KUBE_DEFAULTS,
        {
          match: ["cluster-template", "list", "--output=name"],
          stdout: liveText(version, "text/cluster-template-list-name.txt"),
        },
        {
          match: ["cluster-template", "get", "lab-cluster-template"],
          stdout: json(
            liveJson(version, "cluster-template-lab-cluster-template"),
          ),
        },
      ],
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("lab-cluster-template");
  });

  it("wf lint tells a valid recorded file from one with a problem", () => {
    const lint = liveLint(version);
    const respond = (r: { exit: number; stdout: string; stderr: string }) => [
      ...KUBE_DEFAULTS,
      { match: ["lint"], stdout: r.stdout, stderr: r.stderr, exit: r.exit },
    ];
    const spec = { stdin: "kind: Workflow\n" };
    expect(
      run(["wf", "lint", "-"], { ...spec, responses: respond(lint.valid) })
        .stdout,
    ).toContain("lint: ok - 1 file valid");
    const bad = run(["wf", "lint", "-"], {
      ...spec,
      responses: respond(lint.invalid),
    });
    expect(bad.stdout).toContain("lint: 1 problem found");
    expect(bad.stdout).toContain("template name 'missing' undefined");
  });

  describe("error translation", () => {
    it.each(liveFailures(version))(
      "$scenario becomes $expect",
      ({ stderr, expect: code }) => {
        expect(errorCode(mapArgoFailure(stderr))).toBe(code);
      },
    );

    it("keeps the cause when argo 4 logs it as an error attribute", () => {
      const rejected = liveFailures(version).find(
        (f) => f.scenario === "token-rejected",
      )!;
      expect(mapArgoFailure(rejected.stderr).message).toContain("Unauthorized");
      const dead = liveFailures(version).find(
        (f) => f.scenario === "cluster-unreachable",
      )!;
      expect(mapArgoFailure(dead.stderr).message).toContain(
        "connection refused",
      );
    });
  });
});
