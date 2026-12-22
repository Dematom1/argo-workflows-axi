/**
 * Recordings from real Argo Workflows quick-starts, made by `node test/live-lab.mjs --record`.
 * They are the authority for what `argo -o json`, `argo logs` and argo's
 * stderr look like on each supported minor line.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Workflow } from "../../src/workflow.js";

export const LIVE_VERSIONS = ["v3.7", "v4.1"] as const;
export type LiveVersion = (typeof LIVE_VERSIONS)[number];

// The lab rebases every timestamp to this instant plus the recorded offset.
const RECORDED_EPOCH = Date.parse("2026-01-01T00:00:00Z");
const ISO = /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ/g;

/** Move the recording so its first event happened `ageMs` ago; ages stay as recorded. */
function rebase(text: string, ageMs: number): string {
  const delta = Date.now() - ageMs - RECORDED_EPOCH;
  return text.replace(ISO, (m) =>
    new Date(Date.parse(m) + delta).toISOString().replace(/\.\d+Z$/, "Z"),
  );
}

function read(version: LiveVersion, path: string): string {
  return readFileSync(
    join(import.meta.dirname, "live", version, path),
    "utf-8",
  );
}

export function liveText(version: LiveVersion, path: string): string {
  return rebase(read(version, path), 3600_000);
}

export function liveJson<T = Record<string, unknown>>(
  version: LiveVersion,
  name: string,
): T {
  return JSON.parse(liveText(version, `json/${name}.json`)) as T;
}

export const LAB_WORKFLOWS = [
  "lab-ok",
  "lab-fail",
  "lab-oom",
  "lab-run",
  "lab-pend",
  "lab-susp",
] as const;

export function liveWorkflow(version: LiveVersion, name: string): Workflow {
  return liveJson<Workflow>(version, `workflow-${name}`);
}

export interface RecordedFailure {
  scenario: string;
  argv: string[];
  exit: number;
  stderr: string;
  /** The code the lab confirmed the real failure should translate to. */
  expect: string;
}

export function liveFailures(version: LiveVersion): RecordedFailure[] {
  return JSON.parse(read(version, "stderr.json")) as RecordedFailure[];
}

export interface RecordedLint {
  exit: number;
  stdout: string;
  stderr: string;
}

export function liveLint(
  version: LiveVersion,
): Record<"valid" | "invalid", RecordedLint> {
  return JSON.parse(read(version, "lint.json"));
}

const ANSI = new RegExp(String.raw`\u001b\[[0-9;]*m`, "g");

/** `argo logs` colours each pod's lines and prefixes them with the pod; keep one pod's lines as printed. */
export function podLogLines(allLogs: string, pod: string): string {
  return allLogs
    .split("\n")
    .filter((line) => line.replace(ANSI, "").startsWith(`${pod}: `))
    .map((line) => `${line}\n`)
    .join("");
}
