<p align="center">
  <a href="./README.md">简体中文</a> | English
</p>

<p align="center">
  <img src="docs/artifacts/ains.svg" alt="AINS · AI Native Scaffold" width="100%">
</p>

<h1 align="center">AINS · AI-native modular application framework and runtime</h1>

<p align="center">
  Contract-first modules, hard boundaries, and automated verification gates.<br>
  One JSON Schema drives types, forms, lists, and API validation. Versioned workflows orchestrate background jobs.
</p>

<p align="center">
  <img alt="Version 0.1.0" src="https://img.shields.io/badge/version-0.1.0-0f766e">
  <a href="https://github.com/welsione/ains/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/welsione/ains/actions/workflows/ci.yml/badge.svg?branch=main"></a>
  <img alt="Node.js 24+" src="https://img.shields.io/badge/Node.js-24%2B-237754">
  <img alt="pnpm 10.30.3" src="https://img.shields.io/badge/pnpm-10.30.3-b45e08">
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-3178c6">
  <img alt="Single-node reference" src="https://img.shields.io/badge/runtime-single--node%20reference-334155">
</p>

<p align="center">
  <a href="#quick-start">Quick Start</a> ·
  <a href="#controlled-ab-benchmark">A/B benchmark</a> ·
  <a href="#core-capabilities">Capabilities</a> ·
  <a href="#ai-collaboration-loop">AI loop</a> ·
  <a href="#local-console">Console</a> ·
  <a href="#service-governance-and-workflows">Workflows</a> ·
  <a href="#repository-structure">Structure</a> ·
  <a href="#command-reference">Commands</a> ·
  <a href="#verification-notes">Verification</a> ·
  <a href="#current-boundaries-and-production-roadmap">Roadmap</a> ·
  <a href="#documentation">Docs</a>
</p>

---

**AINS (AI Native Scaffold)** is an **AI-native modular application framework and runtime** for internal tools, admin consoles, and multi-step data applications. The current release is **v0.1.0**: a single-node reference implementation on TypeScript, Fastify, React, Amis, and Node’s built-in SQLite (`node:sqlite`).

Coding assistants can produce implementations quickly. Without stable contracts, module boundaries, and repeatable checks, the change surface spreads and review cost returns to people. AINS keeps each business module’s contracts, pages, routes, worker handlers, and tests in one directory. The expected loop is: read the module context, make the change, then verify it with one command.

| Available now | Not available yet |
| --- | --- |
| Generated apps with their own repo, lockfile, CI, and a `vendor/ains` runtime snapshot | Production OIDC / SSO, PostgreSQL, and a migration framework |
| Contract generation, four TypeScript projects, and import-graph audits | Multi-instance shared databases, backups, and release pipelines |
| Synchronous record APIs, versioned capabilities, and a local workflow state machine | A production observability stack and remote console access |
| A loopback console, off by default, with optional controlled management | Automatic `vendor/ains` upgrades for already generated apps |

## Quick Start

### Requirements

- **Node.js >= 24**
- **pnpm 10.30.3** (pinned by `packageManager`)
- **Git**
- Browser UI checks need local Chrome / Chromium, or `pnpm exec playwright-core install chromium`. You can also set `PLAYWRIGHT_CHROMIUM_EXECUTABLE`.

### Create a standalone app

The commands below create a Customer Workbench outside this repository. The public checkout does not include the local order examples. `create:app` delivers a blank business directory when `examples/order-analysis/modules` is missing; `--no-examples` makes that explicit. No external database or model key is required.

```bash
git clone https://github.com/welsione/ains.git
cd ains
pnpm install --frozen-lockfile

# First run builds dist/local-kit and installs it into the new app as vendor/ains
pnpm create:app ../customer-app --title "Customer Workbench" --no-examples

cd ../customer-app
pnpm create:module customer --title "Customer Management"
pnpm verify:module customer
pnpm dev
```

Open the Vite URL printed in the terminal. The default web address is [http://127.0.0.1:5173](http://127.0.0.1:5173/); the API listens on `http://127.0.0.1:8787`. Create a record under Customer Management, then refresh and try search, edit, and delete.

![Generated customer module with search, create, edit, delete, and pagination](docs/artifacts/customer-module.png)

A generated app owns its source and `vendor/ains` snapshot. Later platform updates do not rewrite existing apps. To start the built API and Worker together, run `pnpm demo` in the app directory (default `http://127.0.0.1:8787`).

## Controlled A/B benchmark

On 2026-12-25 the project ran a **v2 controlled A/B blind test**. The control arm was Plain React + Fastify + SQLite; the treatment arm was AINS. Model: `deepseek-v4.1-flash`. Agent: `pi`. Concurrency: 4. Three tasks × three rounds = 9 runs per arm, 18 runs total, 0 manual interventions. The raw summary file is not in this public branch; the figures below are the verified results from that run.

Tasks: T1 customer field extension with 422 / browser validation; T2 create-record rules, an enum, and two business rules; T3 duplicate-name filter / delete review plus a new `contacts` module.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/artifacts/ab-bench-scorecard.en-dark.svg">
    <img src="docs/artifacts/ab-bench-scorecard.en.svg" alt="v2 scorecard comparing Plain and AINS on pass rate, first-pass verify, wall clock, and change size" width="100%">
  </picture>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/artifacts/ab-bench-cost.en-dark.svg">
    <img src="docs/artifacts/ab-bench-cost.en.svg" alt="Average total diff and production-code diff for Plain versus AINS" width="100%">
  </picture>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/artifacts/ab-bench-elapsed.en-dark.svg">
    <img src="docs/artifacts/ab-bench-elapsed.en.svg" alt="Average and median wall-clock time for Plain versus AINS, plus AINS v1 to v2" width="100%">
  </picture>
</p>

| Per-task averages (v2) | Plain time / total diff / prod | AINS time / total diff / prod |
| --- | --- | --- |
| T1 field extension | 174.0 s / 341.7 / 102.7 | 215.0 s / 204.7 / 13.0 |
| T2 create-record rules | 156.3 s / 362.3 / 76.7 | 258.3 s / 402.0 / 36.0 |
| T3 duplicate review + `contacts` | 360.7 s (median 348 s) / 1371.3 / 759.7 | 279.7 s (median 229 s) / 550.0 / 61.0 |

AINS strict first-pass verify was 8/9: `ains-t1-r3` timed out in `record-check.mjs:1011` (16/17); an independent re-check with no code changes passed 17/17. Both arms passed the black-box functional checks 9/9, with 0 out-of-scope files.

## Core capabilities

| Area | Design and implementation |
| --- | --- |
| **Contract-first** | JSON Schema is the source of truth. Generators emit TypeScript types, form/list metadata, server validation, and static registries. `pnpm check:contracts` rejects missing, stale, or hand-edited artifacts |
| **Hard module boundaries** | Modules are sliced by business capability. Hosts assemble Web / API / Worker from static registries. Import-graph audits and four `tsconfig` projects block cross-layer misuse and private cross-module imports |
| **Workflow and service governance** | The platform owns the only workflow state machine. Capabilities bind as `key@version`, with contract digests fixed at start. Leases, retries, policy-change previews, and audit are included |
| **Standalone delivery** | `pnpm create:app` emits independent source, a lockfile, CI, and a `vendor/ains` runtime pack that can evolve outside this repository |
| **Single-module verify loop** | `pnpm context <module>` prints the boundary. `pnpm verify:module <module>` regenerates contracts, checks drift, typechecks, and runs that module’s tests |

## AI collaboration loop

The fixed single-module sequence is:

```text
pnpm context <module>  →  edit the authoritative contract / module code  →  pnpm generate:contracts  →  pnpm verify:module <module>
```

In the new `customer-app`, you can hand this task to a coding assistant or run it yourself:

> Run `pnpm context customer` first and change only `modules/customer`. Add an optional City field, max 64 characters. Add API tests for an omitted field, a 64-character value, and an over-length value. Run `pnpm generate:contracts` and `pnpm verify:module customer`, then report the results. Do not edit `.ains/`, `vendor/`, or existing user data.

The core edit is one new property in `modules/customer/contracts/schemas/customer-input.v1.schema.json`, keeping the existing fields:

```json
{
  "city": { "type": "string", "title": "City", "maxLength": 64 }
}
```

After regenerating contracts and restarting the dev servers, the list and form show City, and the API rejects values longer than 64 characters. Public-repo `pnpm verify:public` replays this field-extension path in a disposable app.

Required-field additions, type changes, and field deletions need a separate data migration. The generator does not migrate existing records. See the [rapid development guide](docs/RAPID-DEVELOPMENT.md).

## Local console

The console is isolated from the business UI, off by default, and bound to `127.0.0.1`. Stop the dev servers in `customer-app`, then:

```bash
AINS_CONSOLE_ENABLED=true pnpm dev
```

Open [http://127.0.0.1:9090/_ains/](http://127.0.0.1:9090/_ains/) and read the login token from the temporary credential file named in the terminal. The Modules view shows `customer` routes, model fields, and assembly state.

The current delivery covers **C0–C8**: read-only by default, plus a controlled management mode. That includes overview, bidirectional service / capability / workflow topology, stable task cursor pagination and filters, instance history graphs, time-window metrics, isolated read-only collection, and controlled management with adapters. The screenshot below comes from a local environment with the order examples loaded; synchronous CRUD modules do not create background workflow tasks.

![AINS Console overview showing assembled modules, online services, workers, and recent workflow runs](docs/artifacts/console-overview.png)

Management mode requires both `AINS_CONSOLE_MODE=management` and `AINS_CONSOLE_IDENTITIES_FILE`. Startup fails if the identity file or command service is missing; the original viewer token stays read-only. Deploy / observe adapters are injected by the host. Dev commands are off by default, and production forbids source writes. Console identity is a local JSON file plus a Bearer token, not a production IdP. Scope and limits are in the [console implementation notes](docs/ai/CONSOLE.md).

## Service governance and workflows

Record maintenance can use the synchronous API. Multi-step serial or async work, retries, timeouts, and result tracking should be split into versioned capabilities that workers claim and report against.

In the order-analysis example, fetch receives a source URL, analyze receives a content reference, and the last step stores the analysis with the order id. At start, the workflow pins each step’s capability version and contract digest. After failure or timeout, the console Tasks view shows attempt count, lease state, and events. The public repository does not include the order example modules; the full example exists only in local `examples/order-analysis`.

| Question | Owner |
| --- | --- |
| Which service provides this capability version, and which instances are online? | [Governance](modules/governance/) keeps the capability catalog, service view, and task stats |
| Which instance may take work, and how do timeout, cancel, and retry move? | [Orchestration](modules/orchestration/) owns sessions, leases, scheduling policy, the state machine, and audit |
| How does a worker heartbeat, claim a task, and report idempotently? | [Worker runtime](foundation/runtime/worker/) handles session heartbeat, polling, and reports |

A01–A20 evidence is in the [V1.2 results](docs/ai/V1.2-RESULTS.md). Fetch and analyze in the local example are simulated.

## Repository structure

```text
ains/
├── apps/                        # Hosts: server (Fastify), web (React + Amis), worker
├── foundation/
│   ├── runtime/                 # Core primitives, contract checks, server / web / worker runtime
│   ├── console/                 # Isolated local console (collectors, contracts, static UI)
│   ├── development/             # Contract generators, module CLI, scaffold, architecture checks
│   └── config/                  # Separate TypeScript configs for web / server / worker / test
├── modules/
│   ├── governance/              # Service governance, capability catalog, operations pages
│   └── orchestration/           # Workflow state machine, session scheduling, policy, read-only views
├── templates/application/       # App skeleton and allowlist used by create:app
├── packages/create-ains-app/    # Compatibility entry that forwards to foundation/development/scaffold
├── tests/                       # Architecture, codegen, integration, E2E, and load suites
├── scripts/                     # demo.sh, verify-public.sh
├── tools/flash/                 # Probes and stage-check helpers
├── docs/                        # Architecture, contracts, UI/UX, and stage records
├── .ains/                       # Generated types, registries, manifests; rebuildable
└── dist/                        # Build output (web / server / worker / local-kit)
```

`examples/` stays local and is not published. Full `pnpm verify` depends on that optional example tree.

## Command reference

### Generated app directory (for example `customer-app`)

| Command | Purpose |
| --- | --- |
| `pnpm create:module <id> --title <title>` | Scaffold a business module (contracts, front/back entries, tests) and register it |
| `pnpm context <module>` | Print single-module context for a person or coding assistant |
| `pnpm generate:contracts` | Generate `.ains/` types, manifests, and registries from authoritative contracts |
| `pnpm check:contracts` | Read-only check for missing, stale, or hand-edited artifacts |
| `pnpm verify:module <module>` | Regenerate contracts, check drift, typecheck, and run that module’s tests |
| `pnpm dev` | Start Web, API, and Worker, and watch contract / manifest changes |
| `pnpm demo` | Build Web and start API + Worker (default `http://127.0.0.1:8787`) |
| `pnpm verify` | Typecheck, API tests, web build, and browser E2E |

### Platform repo: contracts, types, and build

| Command | Purpose |
| --- | --- |
| `pnpm generate:contracts` | Generate `.ains/` types, manifests, and host registries |
| `pnpm check:contracts` | Read-only drift check |
| `pnpm typecheck` | Web / Server / Worker / Test typechecks |
| `pnpm test:architecture` | Module manifests, import boundaries, and resource conflicts |
| `pnpm build` | Build `dist/{web,server,worker,local-kit}` |
| `pnpm create:app <dir>` | Create a standalone app; supports `--title`, `--name`, `--no-examples`, `--no-install` |

### Platform repo: run and verify

| Command | Purpose |
| --- | --- |
| `pnpm dev` | Start platform Web, API, and Worker, and watch contracts |
| `pnpm demo` | Build Web and start API + Worker |
| `pnpm test` | Architecture, codegen, module, and integration tests |
| `pnpm test:console` | Console read-only integration tests |
| `pnpm test:console:ui` | Console Chromium checks, including management mode |
| `pnpm test:console:load` | Console collection cost under 100,000 synthetic tasks |
| `pnpm verify:public` | Reproduce [public CI](.github/workflows/ci.yml): types, build, blank-app creation, console checks (needs Bash) |
| `pnpm verify` | Full regression suite; also needs local `examples/order-analysis` |

## Verification notes

These claims can be checked from commands, CI, or stage records in this repository:

- Public CI on Ubuntu and Node.js 24 runs `pnpm install --frozen-lockfile`, installs Chromium, then `pnpm verify:public`. Full `pnpm verify` runs only when `examples/order-analysis/modules/**/module.json` is present.
- `pnpm verify:public` creates a blank app, adds `customer` / `contacts`, extends fields, runs app checks, and verifies the blank console entry.
- `pnpm check:contracts` catches contract drift. `pnpm test:architecture` and the fail fixtures cover module boundaries.
- Console C0–C8 scope, local identity limits, and load-test method are in [docs/ai/CONSOLE.md](docs/ai/CONSOLE.md). V1.2 A01–A20 are in [docs/ai/V1.2-RESULTS.md](docs/ai/V1.2-RESULTS.md). RD2 rapid-development results are in [docs/ai/RD2-RESULTS.md](docs/ai/RD2-RESULTS.md).
- The A/B benchmark above is a separate comparison. It does not replace `verify:public` / `verify`.

## Current boundaries and production roadmap

v0.1.0 is a single-node reference implementation for contracts, module boundaries, the local workflow state machine, and the console. It is not a production platform.

| Current state | Needed before production |
| --- | --- |
| Node built-in synchronous SQLite (`node:sqlite`) and local files; console shares the business process | PostgreSQL, migrations, backup/restore drills; console queries split from the business process |
| Demo tenant/app come from `x-tenant-id` / `x-app-id` headers; console is loopback-only; management uses a local identity file | Real OIDC / SSO, fine-grained authorization, key rotation, and durable audit |
| Source starts default to project `data/`; built API / Worker require absolute paths outside the deploy directory | Deployment topology, process supervision, config management, and backups of `DEMO_DB` / `DEMO_WORKER_DB` / `DEMO_DATA_DIR` |
| Local logs, console snapshots, and synthetic load tests | Metrics, traces, alerts, and remote observation; the console must not be exposed publicly |
| Generated apps pin the `vendor/ains` snapshot from delivery time | A documented runtime-pack upgrade path, compatibility checks, and regression, instead of manual overwrite |

Before reusing existing data, back up the platform database, worker receipt database, and object directory, and confirm `DEMO_DB`, `DEMO_WORKER_DB`, and `DEMO_DATA_DIR`. Standard record modules currently do not provide cross-record uniqueness, master-detail tables, automatic migration, soft delete, or production authentication.

## Documentation

| Topic | Docs | Source |
| --- | --- | --- |
| Create projects and modules | [Scaffold guide](docs/SCAFFOLD.md) · [Rapid development](docs/RAPID-DEVELOPMENT.md) | [App template](templates/application/) · [Generators](foundation/development/generators/) |
| Pages, fields, contracts | [JSON guide](docs/JSON-GUIDE.md) · [Contract spec](docs/CODE-universal.md) | [Contract runtime](foundation/runtime/contracts/) |
| Architecture and runtime | [Engineering architecture](docs/ENGINEERING-ARCHITECTURE.md) · [Service and capability design](docs/SERVICE-CAPABILITY-DESIGN.md) | [Hosts](apps/) · [Runtime](foundation/runtime/) · [Governance and orchestration](modules/) |
| Console and UI | [Console design](docs/CONSOLE-DESIGN.md) · [UI/UX specs](docs/design/) | [Console](foundation/console/) |
| Verification and contributing | [Verification notes](docs/VERIFICATION.md) · [AI collaboration](docs/ai/README.md) · [Platform blueprint](docs/PLATFORM-BLUEPRINT.md) | [Tests](tests/) · [Flash tools](tools/flash/) |
