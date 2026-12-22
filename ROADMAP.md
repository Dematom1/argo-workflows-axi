# Roadmap

v1 is read-first with a small, gated set of writes. This file tracks what comes after it.

## Adding writes

Every new write follows the same rules as the v1 writes, so the safety model stays one model:

- It is registered as a `write` operation in `src/registry.ts`, with an explicit flag list. Nothing else is reachable.
- It previews by default and runs only with `--apply`, an explicit target (`-n` plus `--context` or `--argo-server`), and a target a human listed in the local allowlist file.
- It reports idempotent no-ops in-band with exit 0, and exit 1 only when the intent cannot be met.
- It moves out of `REFUSALS` (which today answers with the reason and the human route).

Candidates, roughly in order:

1. **`wf delete`**: names only, at most 20 per call, no `--force`. Held back from v1 pending the maintainer's decision.
2. **Selector-based bulk writes** (`-l`, `--older`, `--status`) for stop, terminate, retry, resubmit and delete. Always previewed, and the previewed count must be echoed back to run (for example `--apply --count 37`), so a typo in a selector cannot touch more than what was previewed.
3. **Cron workflow writes**: `cron create`, `cron update`, `cron delete`. These change what runs unattended, so previews show the schedule, timezone and concurrency policy that would take effect.
4. **`cron backfill`**: can create up to 1000 workflows. It needs the echoed count from item 2 and a lower default cap.
5. **WorkflowTemplate and ClusterWorkflowTemplate writes**: `create`, `update`, `delete`, with `lint` as a mandatory preflight.
6. **Archive writes**: `archive retry`, `archive resubmit`, `archive delete` (Argo Server mode only).
7. **`cp`** (artifact download) with an explicit `--dir`, since it writes local files.

## Other work

- **Argo Server REST backend** behind the same seam, for server-side field projection (no huge `status.nodes` transfer for lists), server-side filters and log byte limits. This also enables `wf logs --stream stdout|stderr`, which the `argo` CLI cannot do.
- **Quarterly live lab.** `node test/live-lab.mjs` (after `pnpm run build`) leases a throwaway kind cluster for each of Argo Workflows v3.7 and v4.1 (newest patch of each line, with its own `argo` CLI checked against the release checksums), installs the quick-start, runs real workflows, crons and templates, and checks the CLI against them. `--record` rewrites `test/fixtures/live/<minor>/`; `shape.json` lists every key path of each recorded kind, so a diff there means Argo changed shape (timestamps move in 30 second buckets and are noise). Run it once a quarter, and whenever a new minor line ships; add the new line to `LIVE_VERSIONS` in `test/fixtures/live.ts` and to the lab's `--versions` default. It needs docker, kind, kubectl and network access, and deletes each cluster on exit.

## Real verification results

The first pass ran against v3.7.18 and v4.1.8 with the quick-start (its bundled MinIO is scaled to zero and log archiving turned off, because its image is not always pullable). What it confirmed and changed:

- **Confirmed unchanged:** the `-o json` shape of workflows is the same key set on both lines; `argo cron list`, `template list` and `cluster-template list` take only `-o name` or `-o wide` (never `json`), so reading names and then objects is the only route; `argo logs` prefixes every line with its pod.
- **Error translation confirmed on real stderr:** `NOT_FOUND`, `CONTEXT_NOT_FOUND`, `AUTH_REQUIRED`, `FORBIDDEN`, `SERVER_UNREACHABLE` (cluster and Argo Server), `ALREADY_EXISTS` (the wrapper reports an existing name in-band as a no-op), `INVALID_REQUEST`, `UNSUPPORTED_IN_MODE`. Not reproducible on a quick-start, so still covered by hand-built stderr only: `RATE_LIMITED`, `TIMEOUT`, `WRITE_OUTCOME_UNKNOWN`.
- **Fixed after the pass:** `argo` 4 logs errors through slog (`msg="An error occurred during execution" error=Unauthorized`), so messages lost their cause; an `InvalidArgument` reply worded "... not found" was reported as `NOT_FOUND`; `could not find a token` and the server-only archive message came back as `UNKNOWN`; and `wf get --full` printed the `kubectl.kubernetes.io/last-applied-configuration` annotation, which repeats parameter values under names the key rules cannot see (it is now withheld).
- **Nondeterministic on a real cluster:** an out-of-memory kill sometimes reads `main: Error (exit code 137)` and sometimes `main: OOMKilled (exit code 137)` in the same setup, so the OOM hint keys on exit code 137, never on the word. Re-recording also moves the 30 second timestamp buckets, which is noise.
- **Field changes to know:** on v4 a CronWorkflow's `spec.schedule` is gone and only `spec.schedules` exists; the CLI reads both.
- **Not covered:** the Argo Server REST backend (above), archive reads (they need an Argo Server with a database), and `wf wait` against a long run.

- **Retune defaults** (supported version range, list limits, triage window) once the target installs' versions, mode, archive and namespaces are known.
- **AXI community catalog** submission after v1.
