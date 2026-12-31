# Future

Private family insurance, assets, and medical records on Cloudflare Workers (`apps/worker`: Hono API + `apps/web` Vite/React/Basalt SPA), `packages/{api,db}` (Drizzle/D1), and Bun-only CLI (`apps/cli`, `@nocoo/future`).
Docs: [README](README.md) · [Design](docs/01-design-overview.md) · [Dev](docs/20-development.md) · [Ops](docs/21-agent-operations.md) · [Local Env](docs/22-local-environments.md) · [Quality](docs/23-quality-gates.md) · [CLI](apps/cli/README.md) · [Retrospective](Retrospective.md)

## Commands & Pitfalls

- Local launcher: `bun run dev --mode demo` (default Demo) or `--mode e2e`; workspace dev/preview delegate here (boots `apps/worker` via `cf dev --mode test` with `cloudflare.config.ts`). Env names in `.env.example`.
- Cloudflare CLI (`cf@1.0.0`): Worker config lives in `apps/worker/cloudflare.config.ts` (Build Output v1 in `apps/worker/.cloudflare/output`). Run `bun run build` (`apps/web` → `apps/worker/static`, then `cf build`), `cd apps/worker && bun run cf:typegen` (`cf workers types` → `.cloudflare/types/index.d.ts`), and `cd apps/worker && bun run deploy:check` (`cf deploy --prebuilt --dry-run`).
- Reset Demo: stop launcher before `bun run demo:reset` (owned Demo only).
- Route units: `bun test apps/worker/__tests__/e2e --path-ignore-patterns __none__` runs in-process Hono route units (not HTTP proof).
- Test lanes: `bun run test:l2:http` (`L3`), `bun run test:e2e:browser` (`L4`, `FUTURE_SKIP_BUILD=true` after `bun run build`), `bun run test:environments`.
- Remote migrations: `bun run db:migrate` runs `cf d1 migrations apply 9e57f832-0c6f-4456-8706-612f2965a66c --dir ./migrations` against remote `surety-db` (UUID required)—never a startup/test step; inspect remote schema/history with authorization first.

## Invariants

- **Shared family dataset**: Single shared dataset (no per-email tenants); Web/CLI use HTTP only, Worker owns D1/R2 via request-scoped repo factories.
- **Domain & writes**: Rules in `packages/api`, routing in `apps/worker`; keep policy transitions, attachment caps (PDF/JPEG/PNG <=50 MiB, <=20), same-origin.
- **Three-domain auth**: Keep dev (`surety.dev.hexly.ai`), Access (`surety.hexly.ai`), and Bearer (`surety-api.hexly.ai`) separate; `FUTURE_LOGIN_URL` != dev.
- **Local creds**: Dev defaults to synthetic Demo; only explicit interactive Prod uses `FUTURE_DEV_API_TOKEN`. Automated launchers force E2E without Prod creds.
- **Backup & restore**: JSON backup skips R2 files/API tokens and exposes sensitive settings; D1 restore is incomplete. Never present JSON as full restore.
- **Runtime & authority**: No Bun-only APIs in Worker/browser. Root `APP_VERSION`, `packages/db/src/schema.ts`, `apps/worker/migrations/` own truth; sync CLI.
- **DB & drivers**: Name columns explicitly in cross-DB imports (never trust `.dump`). Verify Drizzle contracts (D1 vs `bun-sqlite`; `sqlite-proxy` `get`=row).
- **CLI auth quirks**: `logout` output does not prove token revocation; `FUTURE_CLI_DEV` switches only the config file (`config.dev.json`), not the API URL.
- **Infra & build safety**: Add safety test guards before removing old infra; finish preview consumers before another lane rebuilds `apps/worker/static`.
- **Releases & deploy**: `main` CI deploys Worker via `cf@1.0.0` (`D1`–`D5`, [pipeline.yml](.github/workflows/pipeline.yml), reusing `cf-output` at `apps/worker/.cloudflare/output`; dispatch `deploy=true`). Deploy runs only in the canonical `nocoo/surety` repository; forks (e.g. the desktop release fork) run quality gates only. For `/api/live` and monitoring setup, use `system1-live`.
- **Manual ops**: `bun run release`, manual deploys, `@nocoo/future` publish need authorization; ensure schema is ready ([Ops](docs/21-agent-operations.md)).

## Quality Exceptions

Follows `system1-quality` ([quality-slots.yml](.github/workflows/quality-slots.yml)); `quality / Z1: Gate` required on `main` ([Quality](docs/23-quality-gates.md)).

- `L2 Runtime`: `N/A` (Worker covered by `L3`/`L4`; in-process route tests are unit-only). `bun run test:l1:gate` runs pre-commit rejection probes.
- `L1 Unit`: `bun test --coverage` + `lcov_gate.ts` enforce aggregate >=90% lines/functions (0 skipped/focused via `bun lint`), excluding Worker routes, Views/TSX/hooks, CLI CRUD wrappers, `auth.ts`, `skill.ts`, `access.ts`, and `types/policy.ts`. `apps/desktop/__tests__` are integration-style runtime tests ignored by the root `bun test` run (`bunfig.toml`) and executed in the Desktop workflow with `--path-ignore-patterns __none__`. Branch coverage (`BRF/BRH`) and `/* v8 ignore */` are not emitted/honored by Bun 1.5 LCOV.
- `S2 Lint` gaps vs Biome: no `css/*`, `html/*`, or `performance/noDelete` rules; secret scanning runs via `gitleaks` (`G1` + `.githooks/pre-commit`).
- `planned`: CLI tarball (`P1`), full endpoint/CLI proof (`L3`/`L4`), pre-push ref/build checks. `manual`: Access login/revocation, real D1 restore.

## Resources & Isolation

| Lane        | Endpoint / State                                            | Boundary                                                       |
| ----------- | ----------------------------------------------------------- | -------------------------------------------------------------- |
| Dev (Demo)  | `surety.dev.hexly.ai` (`:7012`), `.future-local/demo`       | Persistent Demo; dynamic Worker port; preserve store           |
| Tests (E2E) | Dynamic ports, `.future-local/runs/<uuid>`, `NODE_ENV=test` | Fresh D1/R2, fixture JWTs, allowlisted env; `SIGKILL` `manual` |
| Prod        | `surety.hexly.ai`, `surety-api.hexly.ai`, Worker `future`   | Read-only; D1 `surety-db`, R2 `future`, `ASSETS`; no seed      |

Only `--automated` locks mode switching; test/capture runs use separate Demo storage and never reset daily Demo ([Local Env](docs/22-local-environments.md)).
