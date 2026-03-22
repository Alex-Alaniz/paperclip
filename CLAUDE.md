# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What is Paperclip

Paperclip is an open-source Node.js server + React UI that orchestrates teams of AI agents to run a business. It's a control plane with org charts, budgets, governance, goal alignment, and agent coordination. Think task manager for AI companies.

## Commands

```sh
pnpm install               # Install all workspace dependencies
pnpm dev                   # Full dev: API + UI with file watching (localhost:3100)
pnpm dev:once              # Full dev without file watching
pnpm dev:server            # Server only
pnpm build                 # Build all packages
pnpm typecheck             # Typecheck all packages
pnpm test:run              # Run all tests (vitest)
pnpm test -- --run <path>  # Run a single test file
pnpm db:generate           # Generate DB migration after schema changes
pnpm db:migrate            # Apply pending migrations
pnpm test:e2e              # Run Playwright E2E tests
```

**Verification before claiming done:**
```sh
pnpm -r typecheck && pnpm test:run && pnpm build
```

## Architecture

pnpm monorepo with workspace packages. TypeScript ESM throughout (`"type": "module"`, target ES2023, NodeNext module resolution).

### Core Packages

| Package | Path | Purpose |
|---------|------|---------|
| `@paperclipai/server` | `server/` | Express 5 REST API, heartbeat orchestration, plugin host, WebSocket realtime |
| `@paperclipai/ui` | `ui/` | React 19 + Vite + Tailwind 4 + React Router board UI |
| `@paperclipai/db` | `packages/db/` | Drizzle ORM schema, migrations, DB client (PostgreSQL) |
| `@paperclipai/shared` | `packages/shared/` | Shared types, constants, validators (Zod), API path constants |
| `@paperclipai/adapter-utils` | `packages/adapter-utils/` | Shared utilities for agent adapters |
| `@paperclipai/plugin-sdk` | `packages/plugins/sdk/` | Plugin authoring SDK |

### Agent Adapters

`packages/adapters/` — each adapter connects a specific agent runtime to Paperclip:
- `claude-local`, `codex-local`, `cursor-local`, `gemini-local`, `opencode-local`, `pi-local` — local process adapters
- `openclaw-gateway` — gateway adapter for OpenClaw agents

### Server Structure

- `server/src/routes/` — Express route handlers (companies, agents, issues, goals, approvals, costs, etc.)
- `server/src/services/` — Business logic and orchestration (heartbeat, plugins, secrets, workspaces)
- `server/src/middleware/` — Auth, logging, hostname guard, board mutation guard
- `server/src/realtime/` — WebSocket live events
- `server/src/storage/` — File storage abstraction (local disk, S3)
- `server/src/auth/` — BetterAuth integration for authenticated deployment mode

### UI Structure

- `ui/src/pages/` — Route pages (Dashboard, Issues, Agents, Goals, Projects, Approvals, Costs, etc.)
- `ui/src/components/` — Shared React components
- `ui/src/api/` — API client layer
- `ui/src/hooks/` — React hooks
- `ui/src/context/` — React context providers

### How It Fits Together

1. In dev, the API server serves the Vite UI as middleware (same origin at `:3100`)
2. All API routes are under `/api` — the UI calls these directly
3. Every domain entity is scoped to a company (multi-tenant, company-isolated)
4. Agent auth uses bearer API keys (`agent_api_keys` table, hashed at rest)
5. Board (human) access is full-control operator context; authenticated mode uses BetterAuth sessions

## Database

- **ORM:** Drizzle with PostgreSQL
- **Schema:** `packages/db/src/schema/*.ts` — export new tables from `packages/db/src/schema/index.ts`
- **Dev mode:** Leave `DATABASE_URL` unset to use embedded PGlite (auto, zero-config)
- **Data dir:** `~/.paperclip/instances/default/db/`
- **Reset dev DB:** `rm -rf ~/.paperclip/instances/default/db/ && pnpm dev`
- **Migration workflow:** Edit schema → `pnpm db:generate` (compiles first, then generates) → `pnpm db:migrate`
- **Config note:** `packages/db/drizzle.config.ts` reads compiled schema from `dist/schema/*.js`

## Key Engineering Rules

1. **Company-scoped everything.** Every entity is scoped to a company. Enforce company boundaries in routes/services.
2. **Keep contracts synchronized.** Schema/API changes must update all layers: `packages/db` → `packages/shared` → `server` → `ui`.
3. **Control-plane invariants:** Single-assignee task model, atomic issue checkout, approval gates, budget hard-stop auto-pause, activity logging for mutations.
4. **Consistent HTTP errors:** 400/401/403/404/409/422/500.
5. **Activity logging:** Write activity log entries for all mutating API actions.

## Spec & Docs

- `doc/SPEC-implementation.md` — V1 build contract (the concrete implementation target)
- `doc/SPEC.md` — Long-horizon product context
- `doc/GOAL.md` — Product goals
- `doc/PRODUCT.md` — Product definition
- `doc/DEVELOPING.md` — Full development guide
- `doc/DATABASE.md` — Database setup and modes
- `doc/plans/` — Plan documents (use `YYYY-MM-DD-slug.md` naming)

## Lockfile Policy

Do not commit `pnpm-lock.yaml` in PRs. GitHub Actions manages it on master.
