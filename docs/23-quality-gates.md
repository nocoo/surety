# 23 · Quality Gates and Verification Baseline

Detailed quality slot boundaries, local hook mechanics, rejection probes, and measured baselines offloaded from [AGENTS.md](../AGENTS.md).
CI machine source of truth: [.github/workflows/quality-slots.yml](../.github/workflows/quality-slots.yml) (`quality / Z1: Gate`).
Local runtime isolation details: [Local Environments](22-local-environments.md).

## Quality Slot Baseline

Status vocabulary: `enforced`, `planned`, `manual`, `N/A`. Historical test runs are not evidence of a current passing run; partial checks do not certify unrun slots.

| Slot              | Status     | Implementation and current boundary / gap                                                                                                                                                                                                                                                  |
| ----------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `S1 Types`        | `enforced` | `bun run typecheck` (`bun check --no-script`) across root, `apps/web`, `apps/cli`, and `apps/worker` after `cf:typegen` (CI `bun-check` + pre-commit).                                                                                                                                   |
| `S2 Lint`         | `enforced` | `bun fmt --check --no-script` and `bun lint --no-script --max-warnings=0`, check-only, 0 errors / 0 warnings, no autofix (CI `bun-lint-fmt` + pre-commit). No `css/*`, `html/*`, or `noDelete` rules; secrets covered by `G1` `gitleaks`.                                                    |
| `S3 Workflow`     | `enforced` | CI verifies every external GitHub Action in `.github/workflows/*.yml` is pinned to a 40-char SHA.                                                                                                                                                                                          |
| `G1 Secrets`      | `enforced` | `gitleaks detect` in CI; `gitleaks git --staged --no-banner --redact` in pre-commit and pre-push (missing scanner fails the gate).                                                                                                                                                         |
| `G2 Dependencies` | `enforced` | `osv-scanner --config osv-scanner.toml --lockfile=bun.lock` in CI and pre-push; local pre-push reads worktree lockfile instead of per-ref OIDs (`planned` gap).                                                                                                                            |
| `B1 Build`        | `enforced` | `bun run build` writes SPA to `apps/worker/static` in CI; adding `B1` to local pre-push is `planned`.                                                                                                                                                                                      |
| `L1 Unit`         | `enforced` | `bun run test:coverage` + `lcov_gate.ts` enforce aggregate >=90% lines and functions (no `BRF/BRH` branch field or `/* v8 ignore */` in Bun 1.5 LCOV) with 0 skipped/focused tests via `bun lint`. `apps/desktop/__tests__` are integration-style runtime tests excluded from the root `bun test` run (`bunfig.toml`) and run in the Desktop workflow with `--path-ignore-patterns __none__`. |
| `L2 Runtime`      | `N/A`      | Cloudflare Worker runtime bindings are exercised via `L3`/`L4`. In-process Hono route tests (`bun test apps/worker/__tests__/e2e --path-ignore-patterns __none__`) run in pre-push as unit-level evidence only, not HTTP proof.                                                            |
| `L3 Integration`  | `enforced` | `bun run test:l2:http` runs real HTTP against local `cf dev --mode test` with fresh native D1/R2 on dynamic ports (CI + pre-push). Expanding to 100% endpoint/auth/error permutations and real CLI command workflows remains `planned`.                                                    |
| `L4 E2E`          | `enforced` | `bun run test:e2e:browser` runs 6 parallelized core Desktop Chromium smoke specs against the `B1` built SPA + native local Worker on dynamic ports in CI. Full all-page/CLI system proof remains `planned`; interactive Access login/token revocation and real D1 restore remain `manual`. |
| `P1 Package`      | `enforced` | `cf deploy --prebuilt --dry-run` in `apps/worker` using the `B1` Build Output v1 artifact in CI; `@nocoo/future` CLI npm tarball install and import check remains `planned`.                                                                                                               |
| `Z1 Gate`         | `enforced` | `quality / Z1: Gate` requires `S1`, `S2`, `S3`, `G1`, `G2`, `B1`, `L1`, `L3`, `L4`, and `P1` on `main` (verifying `tested-sha` match with `L2` skipped).                                                                                                                                   |

### L1 Coverage Scope (`bunfig.toml` & `quality-slots.yml`)

`bun test --coverage` emits `coverage/lcov.info` and `lcov_gate.ts` enforces aggregate >=90% lines and functions (with `source-globs` covering `apps/web/src/**`, `apps/worker/src/**`, and `apps/cli/src/**`). By design, `bunfig.toml` and `quality-slots.yml` exclude:

- Worker HTTP routes (`apps/worker/src/routes/**`) and D1 Hono middleware (`apps/worker/src/middleware/db.ts`) — covered by `L3`.
- Build-time `bun:sqlite` stub (`apps/worker/src/lib/bun-sqlite-stub.ts`).
- Declarative CLI CRUD wrappers (`apps/cli/src/commands/{assets,doctors,hospitals,insurers,medical-visits,members}.ts`), interactive browser login (`apps/cli/src/commands/auth.ts`), and subprocess-tested `skill.ts`.
- TSX components/views (`**/*.tsx`), CSS (`**/*.css`), browser-API hooks/helpers (`apps/web/src/hooks/**`, `upload-with-progress.ts`, `utils.ts`), pure config/constants (`chart-config.ts`, `constants/**`, `access.ts`), and type-only modules (`types.ts`, `types/policy.ts`).

## Pre-commit Index-Snapshot Gate

`.githooks/pre-commit` executes `scripts/pre-commit.py` straight from the Git index (`git show :scripts/pre-commit.py`). Execution model:

1. Exports the staged index (`git checkout-index --all --force`) into an isolated temporary directory.
2. Symlinks workspace `node_modules` into the snapshot, rewriting local workspace symlinks so imports resolve inside the snapshot rather than the working tree.
3. Creates fresh isolated `TMPDIR`, `XDG_CACHE_HOME`, and `BUN_INSTALL_CACHE_DIR` per run; never short-circuits via a result cache and never runs autofix.
4. Runs under a 170s total deadline in strict order: `scripts/pre-commit.py --self-test` -> `gitleaks git --staged --no-banner --redact` -> `bun fmt --check --no-script` -> `bun lint --no-script --max-warnings=0` -> `bun run typecheck` -> `bun test --coverage`.
5. Validates `lcov.info` (non-empty file records, aggregate lines >= 90% and functions >= 90%).

### Measured Pre-commit Baseline (2026-11-09)

Recorded reference run of `python3 -B scripts/pre-commit.py` on an index snapshot (for latency tracking only, not current pass proof):

- **Latency**: cold ~8.9s, warm ~8.3-8.7s (<30s target).
- **Steps**: `gitleaks` -> `lint` -> `typecheck` -> `test:coverage` all exited 0.
- **Coverage**: 98.85% statements / 97.84% branches / 97.76% functions / 99.41% lines.
- **Tests**: 412/412 passed, 0 skipped, 0 focused.

### Rejection Probes (`bun run test:l1:gate`)

`scripts/l1-gate-self-test.py` (local probe runner) verifies that the pre-commit gate rejects failures in disposable Git worktrees:

- Unit test failure
- Each LCOV coverage metric falling below 90% (functions, lines)
- Format error, lint error, and lint warning
- TypeScript type error
- Focused (`.only`) and skipped (`.skip`) tests
- Index-vs-worktree mismatch (unstaged fix cannot mask staged breakage)
- Missing `gitleaks` binary
- Timeout enforcement and `SIGINT` handling

Malformed LCOV report validation is additionally checked by `python3 -B scripts/pre-commit.py --self-test`.

## Pre-push Hook and Target Contract

`.githooks/pre-push` runs `scripts/pre-push.ts`, executing five read-only checks in parallel:

1. `osv-scanner --lockfile=bun.lock`
2. `gitleaks git --staged --no-banner --redact`
3. `bun test`
4. `bun test apps/worker/__tests__/e2e --path-ignore-patterns __none__` (in-process route units)
5. `bun --no-env-file scripts/run-local-tests.ts http` (`test:l2:http`)

### Known Gaps vs Target Hooks

- **Target pre-commit**: check `S1`, `S2`, `G1`, and `L1` against the staged index snapshot in <30s (`enforced`).
- **Target pre-push**: check `G2`, `B1`, `L3`, and `P1` in parallel against every stdin push ref / local OID in <3min (`planned` gaps: current `scripts/pre-push.ts` does not iterate stdin refs, scans only staged index with `gitleaks` missing already-committed push contents, and omits `B1 Build` and `P1 Package`).
- **Isolation & recovery**: managed `L3`/`L4` runners enforce unique native stores, `NODE_ENV=test`, allowlisted child env, signed fixture identities, canonical-path/UID/marker checks, and owned cleanup. `bun run test:environments` verifies manual switching, lock enforcement, and foreign cleanup refusal. Abrupt `SIGKILL` recovery remains `manual`.
- **Gate discipline**: never bypass commit/push hooks, force-push, or run autofix inside verification checks. Documentation changes do not authorize deploying or altering quality gates.
