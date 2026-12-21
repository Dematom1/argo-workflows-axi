// Quarterly live lab: argo-workflows-axi against real Argo Workflows quick-starts on kind.
// Not part of `pnpm test` (tests never touch a real cluster; see CONTRIBUTING).
//
//   pnpm run build
//   node test/live-lab.mjs [--versions 3.7,4.1] [--record] [--keep] [--kubeconfig <file>]
//
// Needs docker, kind, kubectl, network access to github.com, and optionally
// `dibs` (used to lease and expire the cluster). Each version gets its own
// fresh cluster: the newest patch of that minor line, its own `argo` CLI
// (downloaded and checked against the release checksums) and its own
// quick-start-minimal.yaml. Nothing real is touched; no credentials are used.
//
// --record rewrites test/fixtures/live/<minor>/ from what the real CLI says.
// Timestamps are rebased and ids, IPs and cluster names normalized, so an
// unchanged Argo leaves only timestamp-bucket noise in the diff; a changed
// shape shows up in shape.json. The cluster and scratch folder are removed on
// exit unless --keep; if deleting the cluster fails they are kept and the
// script exits 1. --kubeconfig reuses a cluster you created (never deleted).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name, fallback) =>
  args.includes(name) ? args[args.indexOf(name) + 1] : fallback;
const minors = option("--versions", "3.7,4.1").split(",");
const record = flag("--record");
const keep = flag("--keep");
const givenKubeconfig = option("--kubeconfig");
const fixtureRoot = join(root, "test", "fixtures", "live");
const work = mkdtempSync(join(tmpdir(), "argo-workflows-axi-live-lab-"));
const NS = "argo";
const BASE_TIME = Date.parse("2026-01-01T00:00:00Z");
const results = [];
let cleanupFailed = false;
let current; // { lease, clusterName, kubeconfig }

function run(cmd, cmdArgs, { env = {}, allowFail = false, input } = {}) {
  const out = spawnSync(cmd, cmdArgs, {
    encoding: "utf8",
    input,
    env: { ...process.env, ...env },
    maxBuffer: 256 * 1024 * 1024,
  });
  if (out.status !== 0 && !allowFail)
    throw new Error(
      `${cmd} ${cmdArgs.join(" ")} exited ${out.status}\n${out.stderr}`,
    );
  return { stdout: out.stdout, stderr: out.stderr, status: out.status };
}

function check(name, fn) {
  try {
    fn();
    results.push({ name, ok: true });
    console.log(`ok   ${name}`);
  } catch (error) {
    results.push({ name, ok: false });
    console.log(`FAIL ${name}\n     ${String(error.message).split("\n")[0]}`);
  }
}

function removeCluster() {
  if (!current || keep || givenKubeconfig) return;
  const { lease, clusterName } = current;
  const removal = lease
    ? run("dibs", ["release", lease, "--confirm"], { allowFail: true })
    : run("kind", ["delete", "cluster", "--name", clusterName], {
        allowFail: true,
      });
  if (removal.status !== 0) {
    // The kubeconfig is the way back into a cluster that would not delete.
    cleanupFailed = true;
    console.error(
      `cluster deletion failed; kept ${work} (KUBECONFIG=${current.kubeconfig})\n${removal.stderr}`,
    );
  }
  current = undefined;
}
function cleanup() {
  removeCluster();
  if (keep) return console.log(`kept: ${work}`);
  if (!cleanupFailed) rmSync(work, { recursive: true, force: true });
}
for (const [signal, code] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
])
  process.on(signal, () => (cleanup(), process.exit(code)));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- releases

async function getJson(url) {
  const res = await fetch(url, { headers: { "user-agent": "axi-live-lab" } });
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  return res.json();
}
async function getBuffer(url) {
  const res = await fetch(url, { headers: { "user-agent": "axi-live-lab" } });
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

/** The newest stable patch release of a minor line, such as 3.7 -> v3.7.18. */
async function newestTag(minor) {
  if (/^v\d+\.\d+\.\d+$/.test(minor)) return minor;
  const releases = await getJson(
    "https://api.github.com/repos/argoproj/argo-workflows/releases?per_page=100",
  );
  const tags = releases
    .filter((r) => !r.prerelease && !r.draft)
    .map((r) => r.tag_name)
    .filter((t) => t.startsWith(`v${minor}.`))
    .sort((a, b) => Number(b.split(".")[2]) - Number(a.split(".")[2]));
  if (tags.length === 0) throw new Error(`no stable release for ${minor}`);
  return tags[0];
}

async function downloadArgo(tag, dir) {
  const os = process.platform === "darwin" ? "darwin" : "linux";
  const cpu = process.arch === "arm64" ? "arm64" : "amd64";
  const asset = `argo-${os}-${cpu}.gz`;
  const base = `https://github.com/argoproj/argo-workflows/releases/download/${tag}`;
  const gz = await getBuffer(`${base}/${asset}`);
  const sums = (
    await getBuffer(`${base}/argo-workflows-cli-checksums.txt`)
  ).toString();
  const want = sums
    .split("\n")
    .find((l) => l.trim().endsWith(asset))
    ?.split(/\s+/)[0];
  const got = createHash("sha256").update(gz).digest("hex");
  assert.equal(got, want, `${asset} checksum mismatch`);
  mkdirSync(dir, { recursive: true });
  const bin = join(dir, "argo");
  writeFileSync(bin, gunzipSync(gz));
  chmodSync(bin, 0o755);
  return `${base}/quick-start-minimal.yaml`;
}

// ---------------------------------------------------------------- cluster

function leaseCluster(tag) {
  if (givenKubeconfig) {
    current = { kubeconfig: givenKubeconfig };
    return givenKubeconfig;
  }
  const dibs = run("dibs", ["--version"], { allowFail: true }).status === 0;
  if (dibs) {
    const made = JSON.parse(
      run("dibs", [
        "create",
        "--adapter",
        "kind",
        "--ttl",
        "3h",
        "--resources",
        `2 CPUs, argo-workflows-axi live lab ${tag}`,
        "--json",
      ]).stdout,
    );
    current = { lease: made.lease.id, kubeconfig: made.lease.kubeconfig };
  } else {
    const clusterName = `argo-workflows-axi-lab-${process.pid}`;
    const kubeconfig = join(work, `${clusterName}.kubeconfig`);
    run("kind", [
      "create",
      "cluster",
      "--name",
      clusterName,
      "--kubeconfig",
      kubeconfig,
    ]);
    current = { clusterName, kubeconfig };
  }
  return current.kubeconfig;
}

// ------------------------------------------------------------- fixtures

const wfManifest = (name, spec) =>
  `apiVersion: argoproj.io/v1alpha1\nkind: Workflow\nmetadata: {name: ${name}, namespace: ${NS}}\nspec:\n${spec}\n`;
const BUSYBOX = "busybox:1.37";
const WORKFLOWS = {
  "lab-ok": `  entrypoint: main
  arguments: {parameters: [{name: msg, value: hi}, {name: db-password, value: hunter2}]}
  templates:
  - name: main
    inputs: {parameters: [{name: msg}]}
    container: {image: ${BUSYBOX}, command: [sh, -c], args: ["echo {{inputs.parameters.msg}}"]}`,
  "lab-fail": `  entrypoint: main
  templates:
  - name: main
    dag:
      tasks:
      - {name: extract, template: ok}
      - {name: load, template: bad, dependencies: [extract]}
  - name: ok
    container: {image: ${BUSYBOX}, command: [sh, -c], args: ["echo extracted"]}
  - name: bad
    container: {image: ${BUSYBOX}, command: [sh, -c], args: ["echo 'ERROR connect failed password=abc123'; echo more >&2; exit 3"]}`,
  "lab-oom": `  entrypoint: main
  templates:
  - name: main
    container:
      image: ${BUSYBOX}
      command: [sh, -c]
      args: ["x=$(head -c 300000000 /dev/zero | tr '\\\\0' a); echo $x | wc -c"]
      resources: {limits: {memory: 32Mi}}`,
  "lab-run": `  entrypoint: main
  templates:
  - name: main
    steps:
    - - {name: a, template: sleepy}
  - name: sleepy
    container: {image: ${BUSYBOX}, command: [sleep, "900"]}`,
  "lab-pend": `  entrypoint: main
  templates:
  - name: main
    nodeSelector: {lab: nowhere}
    container: {image: ${BUSYBOX}, command: [echo, hi]}`,
  "lab-susp": `  entrypoint: main
  templates:
  - name: main
    steps:
    - - {name: wait, template: pause}
  - name: pause
    suspend: {}`,
};
const CRONS = `apiVersion: argoproj.io/v1alpha1
kind: CronWorkflow
metadata: {name: lab-cron-active, namespace: ${NS}}
spec:
  schedules: ["0 0 1 1 *"]
  timezone: Europe/Budapest
  concurrencyPolicy: Forbid
  workflowSpec:
    entrypoint: main
    arguments: {parameters: [{name: date, value: today}]}
    templates:
    - name: main
      container: {image: ${BUSYBOX}, command: [echo, cron]}
---
apiVersion: argoproj.io/v1alpha1
kind: CronWorkflow
metadata: {name: lab-cron-paused, namespace: ${NS}}
spec:
  schedules: ["0 2 * * *"]
  suspend: true
  concurrencyPolicy: Allow
  workflowSpec:
    entrypoint: main
    templates:
    - name: main
      container: {image: ${BUSYBOX}, command: [echo, cron]}
`;
const TEMPLATES = `apiVersion: argoproj.io/v1alpha1
kind: WorkflowTemplate
metadata: {name: lab-template, namespace: ${NS}}
spec:
  entrypoint: main
  arguments:
    parameters:
    - {name: date}
    - {name: region, value: eu, enum: [eu, us]}
    - {name: api-token, value: s3cr3t-default}
  templates:
  - name: main
    container: {image: ${BUSYBOX}, command: [echo, hi]}
---
apiVersion: argoproj.io/v1alpha1
kind: ClusterWorkflowTemplate
metadata: {name: lab-cluster-template}
spec:
  entrypoint: main
  templates:
  - name: main
    container: {image: ${BUSYBOX}, command: [echo, hi]}
`;
const BAD_SPEC = wfManifest(
  "lab-invalid",
  `  entrypoint: missing
  templates:
  - name: main
    container: {image: ${BUSYBOX}}`,
);

// -------------------------------------------------------- normalization

const TS = /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)/g;
const BUCKET_MS = 30_000;

/** Rebase every timestamp to BASE_TIME plus its offset from the earliest one, in 30 s buckets. */
function makeNormalizer(givenNames) {
  // Node names drop kind's own prefix, so mask both spellings, longest first.
  const clusterNames = [
    ...new Set(givenNames.flatMap((n) => [n, n.replace(/^kind-/, "")])),
  ].sort((a, b) => b.length - a.length);
  const ids = new Map();
  const ips = new Map();
  let epoch;
  const text = (s) => {
    let out = s;
    for (const name of clusterNames) out = out.split(name).join("lab-cluster");
    out = out.replace(TS, (m) => {
      const t = Date.parse(m);
      epoch ??= t;
      const offset = Math.round((t - epoch) / BUCKET_MS) * BUCKET_MS;
      return new Date(BASE_TIME + offset).toISOString().replace(/\.\d+Z$/, "Z");
    });
    out = out.replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, (ip) => {
      if (!ips.has(ip)) ips.set(ip, `10.0.0.${ips.size + 1}`);
      return ips.get(ip);
    });
    return out;
  };
  const walk = (value, key) => {
    if (Array.isArray(value)) return value.map((v) => walk(v));
    if (value && typeof value === "object") {
      const out = {};
      for (const [k, v] of Object.entries(value)) {
        if (k === "managedFields") continue;
        // Counters that move with controller timing, not with Argo's shape.
        if (k === "generation") out[k] = 1;
        else if (k === "resourcesDuration")
          out[k] = Object.fromEntries(Object.keys(v).map((r) => [r, 1]));
        else out[k] = walk(v, k);
      }
      return out;
    }
    if (typeof value === "string") {
      if (key === "uid") {
        if (!ids.has(value)) ids.set(value, `uid-${ids.size + 1}`);
        return ids.get(value);
      }
      if (key === "resourceVersion") return "1";
      return text(value);
    }
    return value;
  };
  return { text, json: (v) => walk(v) };
}

/** Sorted key paths of a value, arrays collapsed to [] and node maps to {}. */
function shapeOf(value) {
  const paths = new Set();
  const visit = (v, path) => {
    if (Array.isArray(v)) {
      paths.add(`${path}[]`);
      for (const item of v) visit(item, `${path}[]`);
    } else if (v && typeof v === "object") {
      const mapLike = /\.(nodes|storedTemplates|labels|annotations)$/.test(
        path,
      );
      for (const [k, item] of Object.entries(v))
        visit(item, `${path}.${mapLike ? "{}" : k}`);
    } else paths.add(`${path}:${v === null ? "null" : typeof v}`);
  };
  visit(value, "$");
  return [...paths];
}

// ------------------------------------------------------------------ main

async function labFor(minor) {
  const tag = await newestTag(minor);
  const short = tag.replace(/^(v\d+\.\d+).*/, "$1");
  console.log(`\n=== ${tag} ===`);
  const bin = join(work, short, "bin");
  const quickStart = await downloadArgo(tag, bin);
  const home = join(work, short, "home");
  mkdirSync(join(home, ".config", "argo-workflows-axi"), { recursive: true });
  const kubeconfig = leaseCluster(tag);
  const kubectlPath = run("sh", ["-c", "command -v kubectl"]).stdout.trim();
  symlinkSync(kubectlPath, join(bin, "kubectl"));
  const kenv = { KUBECONFIG: kubeconfig };
  const kubectl = (a, o) => run("kubectl", a, { env: kenv, ...o });
  const baseEnv = {
    PATH: `${bin}:${process.env.PATH}`,
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    KUBECONFIG: kubeconfig,
    ARGO_NAMESPACE: NS,
    ARGO_SERVER: "",
  };
  const rawArgo = (a, o = {}) =>
    run("argo", [...a, "--loglevel=error"], {
      allowFail: true,
      ...o,
      env: { ...baseEnv, ...o.env },
    });
  const axi = (a, o = {}) =>
    run(
      process.execPath,
      [join(root, "dist", "bin", "argo-workflows-axi.js"), ...a],
      {
        allowFail: true,
        ...o,
        env: { ...baseEnv, ...o.env },
      },
    );
  const context = kubectl(["config", "current-context"]).stdout.trim();
  const clusterNames = [
    kubectl([
      "config",
      "view",
      "--minify",
      "-o",
      "jsonpath={.contexts[0].context.cluster}",
    ]).stdout.trim(),
    context,
  ].filter(Boolean);

  console.log(`cluster ready, installing Argo Workflows ${tag}`);
  kubectl(["create", "namespace", NS], { allowFail: true });
  kubectl([
    "apply",
    "-n",
    NS,
    "--server-side",
    "--force-conflicts",
    "-f",
    quickStart,
  ]);
  // The quick-start archives logs to its bundled MinIO, whose image is not
  // always pullable; the CLI reads pod logs directly, so archiving is off.
  kubectl(["-n", NS, "scale", "deploy/minio", "--replicas=0"]);
  const noArchive = JSON.stringify({
    data: {
      "default-v1": "archiveLogs: false\n",
      "my-key": "archiveLogs: false\n",
    },
  });
  kubectl([
    "-n",
    NS,
    "patch",
    "cm",
    "artifact-repositories",
    "--type",
    "merge",
    "-p",
    noArchive,
  ]);
  kubectl([
    "-n",
    NS,
    "patch",
    "cm",
    "workflow-controller-configmap",
    "--type",
    "merge",
    "-p",
    JSON.stringify({ data: { artifactRepository: "archiveLogs: false\n" } }),
  ]);
  kubectl(["-n", NS, "rollout", "restart", "deploy/workflow-controller"]);
  for (const d of ["workflow-controller", "argo-server"])
    kubectl(["-n", NS, "rollout", "status", `deploy/${d}`, "--timeout=400s"]);

  for (const [name, spec] of Object.entries(WORKFLOWS))
    kubectl(["apply", "-f", "-"], { input: wfManifest(name, spec) });
  for (const manifest of [CRONS, TEMPLATES])
    kubectl(["apply", "-f", "-"], { input: manifest });

  const argoJson = (a) => JSON.parse(rawArgo([...a, "-o", "json"]).stdout);
  const wfState = () =>
    Object.fromEntries(argoJson(["list"]).map((w) => [w.metadata.name, w]));
  const nodeState = (w, phase) =>
    Object.values(w?.status?.nodes ?? {}).some(
      (n) => n.type === "Pod" && n.phase === phase,
    );
  const want = {
    "lab-ok": (w) => w.status?.phase === "Succeeded",
    "lab-fail": (w) => w.status?.phase === "Failed",
    "lab-oom": (w) => ["Failed", "Error"].includes(w.status?.phase),
    "lab-run": (w) => nodeState(w, "Running"),
    "lab-pend": (w) => nodeState(w, "Pending"),
    "lab-susp": (w) =>
      Object.values(w.status?.nodes ?? {}).some(
        (n) => n.type === "Suspend" && n.phase === "Running",
      ),
  };
  const deadline = Date.now() + 8 * 60_000;
  for (;;) {
    const state = wfState();
    const waiting = Object.entries(want)
      .filter(([n, ok]) => !state[n] || !ok(state[n]))
      .map(([n]) => n);
    if (waiting.length === 0) break;
    if (Date.now() > deadline)
      throw new Error(`not settled: ${waiting.join(", ")}`);
    await sleep(5000);
  }
  // Pod logs and exit codes need a moment to land after the phase flips.
  await sleep(5000);

  const normal = makeNormalizer(clusterNames);
  const outDir = join(fixtureRoot, short);
  const files = {};
  const put = (name, content) => (files[name] = content);

  // ---- recorded argo -o json and text
  const version = rawArgo(["version", "--short"]).stdout.trim();
  const kver = JSON.parse(kubectl(["version", "-o", "json"]).stdout)
    .serverVersion?.gitVersion;
  const jsonOf = (name, a) =>
    put(`json/${name}.json`, normal.json(argoJson(a)));
  jsonOf("workflow-list", ["list"]);
  for (const name of Object.keys(WORKFLOWS))
    jsonOf(`workflow-${name}`, ["get", name]);

  for (const name of ["lab-cron-active", "lab-cron-paused"])
    jsonOf(`cron-${name}`, ["cron", "get", name]);

  jsonOf("template-lab-template", ["template", "get", "lab-template"]);

  jsonOf("cluster-template-lab-cluster-template", [
    "cluster-template",
    "get",
    "lab-cluster-template",
  ]);
  // `cron list`, `template list` and `cluster-template list` take no -o json:
  // the CLI lists names (or the -A table) and then gets the objects.
  const textOf = (name, a) => {
    const out = rawArgo(a);
    put(`text/${name}.txt`, normal.text(out.stdout));
  };
  textOf("cron-list-name", ["cron", "list", "-o", "name"]);
  textOf("cron-list-all", ["cron", "list", "-A"]);
  textOf("template-list-name", ["template", "list", "-o", "name"]);
  textOf("template-list-all", ["template", "list", "-A"]);
  textOf("cluster-template-list-name", [
    "cluster-template",
    "list",
    "-o",
    "name",
  ]);
  put(
    "text/cron-get-many.txt",
    normal.text(
      rawArgo([
        "cron",
        "get",
        "lab-cron-active",
        "lab-cron-paused",
        "-o",
        "json",
      ]).stdout,
    ),
  );
  for (const name of ["lab-fail", "lab-ok", "lab-oom"]) {
    const logs = rawArgo(["logs", name, "-n", NS]);
    put(
      `text/logs-${name}.txt`,
      normal.text(logs.stdout) +
        (logs.status
          ? `\n[exit ${logs.status}]\n${normal.text(logs.stderr)}`
          : ""),
    );
  }
  // The wrapper lints with --output=simple and reads stdout and stderr, so the
  // recording keeps both streams apart, with the scratch path masked.
  const okFile = join(work, "ok.yaml");
  writeFileSync(okFile, wfManifest("lab-ok", WORKFLOWS["lab-ok"]));
  const badFile = join(work, "bad.yaml");
  writeFileSync(badFile, BAD_SPEC);
  const lintRun = (file) => {
    const out = rawArgo(["lint", file, "--output=simple", "-n", NS]);
    const mask = (t) => normal.text(t.split(file).join("<file>"));
    return {
      exit: out.status,
      stdout: mask(out.stdout),
      stderr: mask(out.stderr),
    };
  };
  put("lint.json", { valid: lintRun(okFile), invalid: lintRun(badFile) });

  // ---- stderr corpus: each failing call, raw, then through the wrapper
  const mk = (name, mutate) => {
    const file = join(work, `${name}.kubeconfig`);
    writeFileSync(file, readFileSync(kubeconfig));
    mutate((a) => kubectl(["config", ...a], { env: { KUBECONFIG: file } }));
    return file;
  };
  const clusterName = clusterNames[0];
  const badToken = mk("bad-token", (cfg) => {
    cfg(["set-credentials", "lab-bad", "--token=not-a-real-token"]);
    cfg([
      "set-context",
      "lab-bad-token",
      `--cluster=${clusterName}`,
      "--user=lab-bad",
      `--namespace=${NS}`,
    ]);
  });
  kubectl(["-n", NS, "create", "serviceaccount", "lab-nobody"], {
    allowFail: true,
  });
  const nobodyToken = kubectl([
    "-n",
    NS,
    "create",
    "token",
    "lab-nobody",
  ]).stdout.trim();
  const noRbac = mk("no-rbac", (cfg) => {
    cfg(["set-credentials", "lab-nobody", `--token=${nobodyToken}`]);
    cfg([
      "set-context",
      "lab-no-rbac",
      `--cluster=${clusterName}`,
      "--user=lab-nobody",
      `--namespace=${NS}`,
    ]);
  });
  const dead = mk("dead", (cfg) => {
    cfg([
      "set-cluster",
      "lab-dead",
      "--server=https://127.0.0.1:9",
      "--insecure-skip-tls-verify=true",
    ]);
    cfg([
      "set-context",
      "lab-dead",
      "--cluster=lab-dead",
      "--user=lab-bad",
      `--namespace=${NS}`,
    ]);
  });
  // One merged kubeconfig so --context can pick each identity.
  const merged = join(work, "merged.kubeconfig");
  writeFileSync(
    merged,
    run("kubectl", ["config", "view", "--raw", "--flatten"], {
      env: { KUBECONFIG: [kubeconfig, badToken, noRbac, dead].join(":") },
    }).stdout,
  );
  const lab = { ...baseEnv, KUBECONFIG: merged };
  writeFileSync(
    join(home, ".config", "argo-workflows-axi", "config.json"),
    JSON.stringify({ writableTargets: [{ context, namespace: NS }] }),
  );
  const submitRaw = [
    "submit",
    "--from",
    "workflowtemplate/lab-template",
    "-p",
    "date=x",
    "-n",
    NS,
  ];
  const submitAxi = [
    "wf",
    "submit",
    "--from",
    "workflowtemplate/lab-template",
    "--parameter",
    "date=x",
    "--context",
    context,
    "-n",
    NS,
    "--apply",
  ];
  const scenarios = [
    {
      scenario: "workflow-missing",
      expect: "NOT_FOUND",
      raw: ["get", "no-such-workflow", "-n", NS],
      axi: ["wf", "get", "no-such-workflow"],
    },
    {
      scenario: "template-missing",
      expect: "NOT_FOUND",
      raw: ["template", "get", "no-such-template", "-n", NS],
      axi: ["template", "get", "no-such-template"],
    },
    {
      scenario: "context-missing",
      expect: "CONTEXT_NOT_FOUND",
      raw: ["list", "--context", "no-such-context", "-n", NS],
      axi: ["wf", "list", "--context", "no-such-context"],
    },
    {
      scenario: "token-rejected",
      expect: "AUTH_REQUIRED",
      raw: ["list", "--context", "lab-bad-token", "-n", NS],
      axi: ["wf", "list", "--context", "lab-bad-token"],
    },
    {
      scenario: "rbac-denied",
      expect: "FORBIDDEN",
      raw: ["list", "--context", "lab-no-rbac", "-n", NS],
      axi: ["wf", "list", "--context", "lab-no-rbac"],
    },
    {
      scenario: "cluster-unreachable",
      expect: "SERVER_UNREACHABLE",
      raw: ["list", "--context", "lab-dead", "-n", NS],
      axi: ["wf", "list", "--context", "lab-dead"],
    },
    {
      scenario: "argo-server-no-token",
      expect: "AUTH_REQUIRED",
      raw: ["list", "--argo-server", "localhost:9", "-n", NS],
      axi: ["wf", "list", "--argo-server", "localhost:9"],
    },
    {
      scenario: "argo-server-unreachable",
      expect: "SERVER_UNREACHABLE",
      env: { ARGO_TOKEN: "Bearer lab-not-a-real-token" },
      raw: ["list", "--argo-server", "localhost:9", "-n", NS],
      axi: ["wf", "list", "--argo-server", "localhost:9"],
    },
    {
      scenario: "archive-without-server",
      expect: "UNSUPPORTED_IN_MODE",
      raw: ["archive", "list"],
      axi: ["archive", "list"],
    },
    {
      scenario: "submit-existing-name",
      expect: "ALREADY_EXISTS",
      // The wrapper reports an existing name in-band as a no-op, not an error.
      axiExpect: "result:already_exists",
      raw: [...submitRaw, "--name", "lab-ok"],
      axi: [...submitAxi, "--name", "lab-ok"],
    },
    {
      scenario: "submit-unknown-entrypoint",
      expect: "INVALID_REQUEST",
      raw: [...submitRaw, "--entrypoint", "no-such-template"],
      axi: [...submitAxi, "--entrypoint", "no-such-template"],
    },
  ];
  const corpus = [];
  for (const s of scenarios) {
    const raw = rawArgo(s.raw, { env: { ...lab, ...s.env } });
    const entry = {
      scenario: s.scenario,
      argv: s.raw.map((a) => (a.startsWith("/") ? "<file>" : a)),
      exit: raw.status,
      stderr: normal.text(raw.stderr),
      stdout: raw.stdout ? normal.text(raw.stdout).slice(0, 2000) : "",
      expect: s.expect,
    };
    if (s.axi) {
      const out = axi(s.axi, { env: { ...lab, ...s.env } });
      entry.axiCode =
        /^code: (\w+)/m.exec(out.stdout)?.[1] ??
        (/^result: (\w+)/m.exec(out.stdout)
          ? `result:${/^result: (\w+)/m.exec(out.stdout)[1]}`
          : null);
      entry.axiExpect = s.axiExpect ?? s.expect;
    }
    corpus.push(entry);
  }
  // Remove the unreachable-context identities from later steps.
  put("stderr.json", corpus);

  // ---- CLI behaviour against the real cluster
  const ctx = context;
  const target = ["--context", ctx, "-n", NS];
  check(`${short}: wf list tallies the real workflows`, () => {
    const out = axi(["wf", "list"]).stdout;
    assert.match(out, /count: 6 of 6 total in namespace argo/);
    assert.match(out, /lab-fail,Failed/);
    assert.match(out, /lab-ok,Succeeded/);
  });
  check(`${short}: wf get shows the failed step with its exit code`, () => {
    const out = axi(["wf", "get", "lab-fail"]).stdout;
    assert.match(out, /load/);
    assert.match(out, /exit/i);
  });
  check(
    `${short}: wf logs returns the failing step's lines with the secret masked`,
    () => {
      const out = axi(["wf", "logs", "lab-fail"]).stdout;
      assert.match(out, /ERROR connect failed password=\[redacted\]/);
      assert.doesNotMatch(out, /abc123/);
    },
  );
  check(`${short}: triage hints the OOM kill`, () => {
    const out = axi(["triage"]).stdout;
    assert.match(out, /lab-oom/);
    assert.match(out, /137/);
  });
  check(
    `${short}: parameter values with secret-like names are redacted`,
    () => {
      const out = axi(["wf", "get", "lab-ok", "--full"]).stdout;
      assert.doesNotMatch(out, /hunter2/);
      const tpl = axi(["template", "get", "lab-template"]).stdout;
      assert.doesNotMatch(tpl, /s3cr3t-default/);
    },
  );
  check(`${short}: cron list marks the suspended cron`, () => {
    const out = axi(["cron", "list"]).stdout;
    assert.match(out, /lab-cron-paused/);
    assert.match(out, /lab-cron-active/);
    assert.match(out, /0 0 1 1 \*/);
    assert.match(out, /lab-cron-paused,[^,]*,yes/);
  });
  check(`${short}: error translation matches every recorded scenario`, () => {
    const wrong = corpus.filter(
      (c) => c.axiCode !== undefined && c.axiCode !== c.axiExpect,
    );
    assert.deepEqual(
      wrong.map((c) => `${c.scenario}: ${c.axiCode} (expected ${c.axiExpect})`),
      [],
    );
  });
  check(
    `${short}: a gated write previews, then applies on an allowlisted target`,
    () => {
      const preview = axi(["wf", "stop", "lab-run", ...target]).stdout;
      assert.match(preview, /preview|--apply/i);
      const applied = axi(["wf", "stop", "lab-run", ...target, "--apply"], {
        env: { KUBECONFIG: kubeconfig },
      });
      assert.equal(applied.status, 0, applied.stdout + applied.stderr);
      const phase = argoJson(["get", "lab-run", "-n", NS]).spec.shutdown;
      assert.equal(phase, "Stop");
    },
  );
  check(`${short}: wf lint accepts a valid file and counts a bad one`, () => {
    assert.match(axi(["wf", "lint", okFile]).stdout, /lint: ok - 1 file valid/);
    assert.match(axi(["wf", "lint", badFile]).stdout, /lint: 1 problem found/);
  });
  check(`${short}: archive reads are refused in Kubernetes mode`, () => {
    const out = axi(["archive", "list"]).stdout;
    assert.match(out, /code: UNSUPPORTED_IN_MODE/);
  });

  files["meta.json"] = {
    argoVersion: version,
    release: tag,
    kubernetes: kver,
    recordedWith: "node test/live-lab.mjs --record",
    notes:
      "Timestamps are rebased to 2026-01-01 in 30 second buckets; ids, IPs and cluster names are normalized.",
  };
  const shape = {};
  for (const [name, content] of Object.entries(files)) {
    if (!name.startsWith("json/")) continue;
    const kind = name.replace(/^json\/|\.json$/g, "").replace(/-lab-.*$/, "");
    shape[kind] = [
      ...new Set([...(shape[kind] ?? []), ...shapeOf(content)]),
    ].sort();
  }
  files["shape.json"] = shape;

  if (record) {
    rmSync(outDir, { recursive: true, force: true });
    for (const [name, content] of Object.entries(files)) {
      const path = join(outDir, name);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(
        path,
        typeof content === "string"
          ? content
          : `${JSON.stringify(content, null, 2)}\n`,
      );
    }
    console.log(`recorded ${Object.keys(files).length} files in ${outDir}`);
  }
  removeCluster();
}

try {
  for (const minor of minors) await labFor(minor);
} catch (error) {
  console.error(error);
  results.push({ name: "lab run", ok: false });
} finally {
  cleanup();
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed > 0 || cleanupFailed ? 1 : 0);
