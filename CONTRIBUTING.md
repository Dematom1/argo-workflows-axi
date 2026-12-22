# Contributing

Thanks for helping. A few rules keep this tool safe for agents:

- **Never touch a real system from tests.** Tests drive the built CLI against the fake `argo` and `kubectl` in `test/fixtures/fake-cli.mjs`, with a hermetic `PATH`, `HOME` and `KUBECONFIG` (see `test/helpers.ts`). Do not add tests that need a cluster, an Argo Server or credentials. Real output comes only from the maintainer script `test/live-lab.mjs`, which records into `test/fixtures/live/`; tests read those recordings.
- **Every dependency call goes through `src/seam.ts`** and must be registered in `src/registry.ts`. New writes follow [ROADMAP.md](ROADMAP.md#adding-writes).
- **Follow the [AXI principles](https://github.com/kunchenguid/axi):** TOON on stdout, minimal default schemas, truncation with sizes, definitive empty states, structured errors with exit codes 0/1/2, unknown flags rejected before any call, and a few contextual `help` lines.
- **Use argo's own flag names.** Do not invent a parallel vocabulary.

Every pull request must use a [conventional commit title](.github/workflows/pr-title.yml) and be raised through no-mistakes and pass its required PR-body check. Reviewers classify the change against the existing contract:

- **restore**: restores documented or established behavior; may merge after review and green checks.
- **opt-in**: adds behavior users explicitly enable without changing existing defaults; may merge after review and green checks.
- **new-default**: changes behavior users get without opting in; requires maintainer approval before it may merge.
- **cannot-tell**: available evidence does not establish the contract effect; it cannot receive merge approval until clarified.

Before opening a pull request:

```sh
pnpm run format:check && pnpm run lint && pnpm run build && pnpm run check:skill && pnpm test
```

If you change `src/skill.ts` or the CLI description, run `pnpm run build:skill` and commit the regenerated `skills/argo-workflows-axi/SKILL.md`.

## Dependency updates

Dependabot opens weekly npm and GitHub Actions updates, grouped into minor and patch updates. Once every required check passes, a minor or patch update merges itself (`dependabot-auto-merge.yml`) without a maintainer's approval, as the maintainer decided; a major update waits for a maintainer. Major updates of `@toon-format/toon` are ignored, because the tools keep its 2.x output encoding. Runtime dependency updates use the `fix:` prefix so they release as patch versions, since their exact pins mean users only get the fix through a release; development dependency updates use `chore:` and release nothing.

## Releases

Use conventional commit messages (`feat:`, `fix:`, `docs:`, ...). See [README.md#releases](README.md#releases) for the release and recovery process.

- Releases follow a monthly cadence. release-please keeps the release pull request current each Monday, and `monthly-release.yml` merges it on the first Monday of the month. For an urgent fix, run `monthly-release.yml` by hand from main with dry-run turned off.
- Do not hand-edit `CHANGELOG.md` or `.release-please-manifest.json`, and do not bump `package.json`'s `version` by hand. release-please owns them. `guard-generated-files.yml` fails a PR that edits the first two.
