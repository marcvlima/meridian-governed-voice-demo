# Meridian Governed Voice Demo

Sanitized, private demo source for a governed voice concierge architecture. The repository is intended for local execution and validation with mocks. It does not require or provision real cloud resources.

## What is included

- AWS Context semantic-layer adapter and AWS Greenlight policy-gateway adapter, with local/test implementations for offline use.
- Azure Voice Live realtime client, including the Azure OpenAI realtime fallback seam.
- ElevenLabs text-to-speech client with injected transport and deterministic mock.
- Demo orchestrator, policy extraction/engine, provisioning pipeline, offline evals, and React/Vite operator UI.
- Microsoft Agent Package Manager (APM) manifest and lifecycle skill.

All configuration values are placeholders. Persona and CRM records are synthetic fictional fixtures marked with `data_classification: synthetic_fictional_demo`. No real credential, endpoint, account ID, personal record, raw eval output, or local agent state belongs in this repository.

## Requirements

- Node.js 20 or newer
- npm
- Optional: APM CLI 1.x (`pip install apm-cli` or see the Microsoft APM installation docs)

## Install

```bash
npm ci
npm --prefix demo-ui-v2 ci
```

Or inspect/execute through the guarded lifecycle:

```bash
node .apm/skills/meridian-demo-provisioning/scripts/lifecycle.mjs install --dry-run
node .apm/skills/meridian-demo-provisioning/scripts/lifecycle.mjs install --execute
```

## Configure

`.env.example` documents the supported environment variables with obvious angle-bracket placeholders. Do not commit a real `.env`.

Validate the template without reading or writing `.env`:

```bash
node .apm/skills/meridian-demo-provisioning/scripts/lifecycle.mjs configure
```

When no real Azure/AWS/ElevenLabs configuration is present, validation and execution use local mocks/test doubles.

## Run locally in mock mode

Build the UI and start the demo server:

```bash
npm run build:ui
npm run demo
```

The server defaults to port `8787`. Without Azure voice environment variables it runs in text/mock mode.

For a smoke check that starts, verifies, and stops the server:

```bash
node .apm/skills/meridian-demo-provisioning/scripts/lifecycle.mjs run --execute --mock --once
```

## Test, typecheck, and build

```bash
npm test
npm run test:adversarial
npm run typecheck
npm run build
npm run build:ui
```

Offline golden evals:

```bash
npx tsx scripts/eval.ts
```

Eval artifacts are generated under `evals/`, are local-only, and are ignored by git.

## APM lifecycle

`apm.yml` follows the Microsoft APM 1.x manifest format. Local primitives live under `.apm/`:

- `.apm/skills/meridian-demo-provisioning/SKILL.md`
- `.apm/skills/meridian-demo-provisioning/scripts/lifecycle.mjs`
- `.apm/prompts/meridian-*.prompt.md`

List lifecycle scripts:

```bash
apm run --list
```

Safe dry-run entry points:

```bash
apm run install
apm run configure
apm run provision
apm run run
apm run evals
apm run teardown
```

Executable mock validation:

```bash
apm run install-execute
apm run provision-mock
apm run run-mock-once
apm run evals-mock
```

Mock teardown is destructive to local lifecycle state and requires the exact confirmation value in an environment variable:

```bash
MERIDIAN_TEARDOWN_CONFIRM=DELETE_MERIDIAN_GOVERNED_VOICE_DEMO apm run teardown-mock
```

The sanitized distribution intentionally refuses real cloud provisioning and teardown. Mock provisioning writes only `.meridian-demo/mock-provision-manifest.json`; mock teardown removes only `.meridian-demo` and is idempotent.

## Security expectations

Before pushing changes, scan the working tree and history for credentials, real cloud identifiers, private endpoints, personal data, strategic documents, and local agent files. Never commit `.env`, `.claude/`, `.agents/`, raw eval artifacts, `node_modules/`, or build output.

## License

Apache-2.0 — see [LICENSE](LICENSE).
