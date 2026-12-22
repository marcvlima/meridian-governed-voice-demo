# AGENTS.md

Instructions for AI code assistants working in this repository.

## What this is

Meridian Governed Voice Demo: a voice concierge for a **fictional** private bank, where "The intelligence converses; policy decides." A deterministic policy check sits between the conversation and every operation.

- Fictional business case and proof of concept. Not production software.
- Sanitized public distribution: personas, institutions and amounts are synthetic.
- Mock-only: cloud providers are represented by adapters, test doubles and local implementations. `--mock` runs ignore provider settings from the shell and `.env`; a new provider variable in `src/` must be added to `PROVIDER_VARS` in the lifecycle runner.

## Set up

Node.js 20 or newer (20.19+ for the UI build), then from the repository root:

```bash
npm run setup
```

It needs no credentials. For the guided procedure and troubleshooting, follow the skill at `.agents/skills/meridian-setup/SKILL.md`.

## Commands

| Command | What it does |
|---|---|
| `npm run doctor` | read-only environment check with a fix per problem |
| `npm run setup` | install, mock provision, offline evals and smoke check |
| `npm run start:mock` | build the UI if needed and serve the demo with mocks on `127.0.0.1` (`-- --port=N` to change port) |
| `npm test` | all test suites |
| `npm run test:adversarial` | adversarial suite only |
| `npm run typecheck` | TypeScript check, no output |
| `npm run lint` | oxlint over `src`, `tests`, `scripts`; warnings fail |
| `npm run build` | compile to `dist/` |
| `npm run build:ui` | build the React UI |
| `npm run eval` | offline golden-dataset evals; writes to `evals/` |
| `npm run provision` | dry-run of provisioning |
| `npm run demo` | start the server directly: loads `.env` and can reach real services; do not use it unless the user asks |

## Repository map

| Path | Content |
|---|---|
| `src/orchestrator/` | demo server, tool-call pipeline, audit log, human handoff |
| `src/policy/` | policy types, local engine, gateway adapter, policy extraction |
| `src/semantic/` | semantic layer interface, local and AWS adapters |
| `src/voice/` | Azure voice client, persona voice agent, ElevenLabs client seam |
| `src/institutions/`, `src/provision/`, `src/ops/` | institution data, provisioning pipeline, mock operations |
| `src/evals/`, `scripts/` | datasets, evaluators, eval entry points, utilities |
| `demo-ui-v2/` | React/Vite operator console (its own `package.json`) |
| `demo-ui/` | dependency-free fallback panel |
| `data/` | fictional personas, institutions, policies, ontology |
| `tests/` | Vitest suites |
| `.apm/` | Agent Package Manager primitives and the lifecycle runner |

## Code conventions

- TypeScript, ES modules. Relative imports end in `.js`; Node built-ins use the `node:` prefix.
- `strict`, `noUncheckedIndexedAccess` and `exactOptionalPropertyTypes` are on: add optional properties with conditional spreads, not `undefined`.
- Two-space indent, double quotes, semicolons.
- Providers sit behind interfaces with injectable transports or factories, so tests never reach a network service.
- Modules open with a block comment; requirement tags such as `[FR5.4]` are kept.
- Domain terms stay as they are, some in Portuguese (`registo`, `alçada`, `transbordo`); see the glossary in `docs/evidence/ablation-report.md`.

## Testing

- Tests live in `tests/*.test.ts` and must run offline without credentials.
- Add or update a test for every behaviour change. Servers in tests use an ephemeral port.
- Before reporting work as done, run `npm test`, `npm run typecheck` and `npm run lint`.
- The two copies of the `meridian-setup` skill (`.agents/` and `.claude/`) must stay byte-identical.

## Guardrails

1. Mock-only. Never enable real cloud provisioning, paid services or auto-reload.
2. Never create, read aloud or commit `.env`, credentials, tokens, real account identifiers or private endpoints.
3. Teardown is destructive: run it only after the user explicitly approves, with the exact confirmation value.
4. Do not weaken fail-closed behaviour (errors in the governed hop end in human handoff) or default-deny to make a test pass.
5. Do not stop or kill processes you did not start. If a port is busy, use another one.
6. If a step is blocked, stop and report the exact message. Do not work around it.
