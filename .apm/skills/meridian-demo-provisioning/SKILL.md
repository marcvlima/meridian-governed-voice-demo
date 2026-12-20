---
name: meridian-demo-provisioning
description: Install, configure, provision, run, evaluate, and tear down the sanitized Meridian governed voice demo. Use when asked to operate this demo lifecycle locally, in dry-run mode, or with mocks.
---

# Meridian demo provisioning lifecycle

Operate the sanitized demo without real cloud credentials. The lifecycle runner is:

```bash
node .apm/skills/meridian-demo-provisioning/scripts/lifecycle.mjs <command> [flags]
```

Run commands from the repository root. The runner is safe by default: `provision` and `teardown` are dry-run unless `--execute` is explicit, executable validation uses mocks, and real cloud mutation is refused by this distribution.

## Prerequisites

- Node.js 20 or newer and npm.
- No paid service, credential, or cloud account is required for mock validation.
- Do not create or commit `.env`. Configuration examples live only in `.env.example` with angle-bracket placeholders.
- Optional integrations are represented by environment placeholders for AWS Context/Greenlight, Azure Voice Live, and ElevenLabs.

## Commands

### install

```bash
node .apm/skills/meridian-demo-provisioning/scripts/lifecycle.mjs install --dry-run
node .apm/skills/meridian-demo-provisioning/scripts/lifecycle.mjs install --execute
```

Input: none beyond Node/npm. Output: root and `demo-ui-v2` dependencies installed with `npm ci`. The command is idempotent.

### configure

```bash
node .apm/skills/meridian-demo-provisioning/scripts/lifecycle.mjs configure
```

Input: `.env.example`. Output: validation that required placeholders exist and whether a local `.env` is present. The command never reads or writes `.env` and never prints secret values.

### provision

```bash
node .apm/skills/meridian-demo-provisioning/scripts/lifecycle.mjs provision --dry-run
node .apm/skills/meridian-demo-provisioning/scripts/lifecycle.mjs provision --execute --mock
```

Input: local source, tests, and mocked provider seams. Output: `tests/provision.test.ts` passes and `.meridian-demo/mock-provision-manifest.json` records deterministic mock resources. Re-running converges to the same manifest. No cloud resource is created.

### run

```bash
node .apm/skills/meridian-demo-provisioning/scripts/lifecycle.mjs run --dry-run
node .apm/skills/meridian-demo-provisioning/scripts/lifecycle.mjs run --execute --mock --once
```

Input: local demo server and UI; optional `--port=<1024-65535>` (default `8787`). Output for `--once`: the server starts locally, `/audit-trails` answers, and the process is stopped. Without `--once`, the server remains running until interrupted. Missing Azure voice configuration intentionally leaves the UI in text/mock mode.

### evals

```bash
node .apm/skills/meridian-demo-provisioning/scripts/lifecycle.mjs evals --dry-run
node .apm/skills/meridian-demo-provisioning/scripts/lifecycle.mjs evals --execute --mock
```

Input: unit, integration, adversarial, and golden offline eval suites. Output: test results plus generated local eval artifacts under `evals/`; those artifacts are local-only and gitignored.

### teardown

```bash
node .apm/skills/meridian-demo-provisioning/scripts/lifecycle.mjs teardown --dry-run
node .apm/skills/meridian-demo-provisioning/scripts/lifecycle.mjs teardown --execute --mock --confirm=DELETE_MERIDIAN_GOVERNED_VOICE_DEMO
```

Input: `.meridian-demo/mock-provision-manifest.json`. Output: only the `.meridian-demo` state created by this lifecycle is removed. Missing state is already converged and exits successfully. The confirmation string is required because teardown is destructive. No cloud resource is touched.

## Guardrails for any code assistant

1. Never enable paid services, auto-reload, or real cloud provisioning for this package.
2. Never commit `.env`, credentials, tokens, real account IDs, private endpoints, raw eval outputs, or local agent state.
3. Treat missing credentials as mock mode, not as a failure.
4. Refuse destructive actions unless the exact confirmation string is present.
5. Affect only files/resources explicitly created by this lifecycle: `.meridian-demo` for mock provisioning and ignored runtime artifacts.
6. If a user asks for real cloud behavior, stop and report that this sanitized distribution intentionally provides interfaces, test doubles, and dry-run plans instead.
