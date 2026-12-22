---
name: meridian-setup
description: Takes a fresh clone of the Meridian Governed Voice Demo to a verified, running mock demo. Use when asked to set up, install, run, try or troubleshoot this repository. Needs Node.js and npm; needs no credentials or cloud account.
---

# Meridian demo setup

Run every command from the repository root. The demo is a fictional business case that runs with mocks. The npm scripts call the lifecycle runner at `.apm/skills/meridian-demo-provisioning/scripts/lifecycle.mjs`; do not reimplement its steps.

## 1. Doctor

```bash
npm run doctor
```

It changes nothing and does not need installed dependencies. Resolve every `[blocked]` line with the fix it prints. `[warn]` lines about missing dependencies are expected on a fresh clone. If `[warn] .env present` appears, tell the user: setup and `start:mock` ignore its provider settings, but `npm run demo` loads it and can reach real services. Do not open the file.

## 2. Setup

```bash
npm run setup
```

It runs doctor, dependency install, configuration check, mock provision, offline evals and a smoke check, and stops at the first failure naming the step. It can take a few minutes and needs access to the npm registry. Success ends with `[ok] setup complete` and a `[next]` line with the exact start command. If the default port 8787 is busy it picks another and says so: use that port from here on.

## 3. Run the UI

```bash
npm run start:mock
```

It ignores provider settings from the shell and `.env` and listens on `127.0.0.1` only; do not use `npm run demo` here. Add `-- --port=N` if setup chose another port. The command keeps running: start it in the background or in a separate terminal, confirm that `http://localhost:8787` (or your port) answers, and leave stopping it to the user (Ctrl+C) unless they ask you to.

## 4. Optional exploration

Tell the user how to try it (the console opens as a read-only watcher by default):

1. Change the input selector from `Input · Ponte` to `Input · Microfone`, then press `Connect`. Without Azure voice settings it stays in text mode.
2. `Act 2 · Over-authority FX`: policy blocks it and hands off to a human banker.
3. `Act 3 · Money-can't-buy`: allowed, with the rules that authorized it.
4. `Act 1 · Flagship hybrid request`: several operations in one turn. It also asks for flight details; answer them before trying another scene.

## Troubleshooting

| Message | What to do |
|---|---|
| `port N is already in use by another process; retry with --port=M` | Rerun with `-- --port=M`. Do not stop the other process. |
| `[warn] root dependencies not installed (...)` or `demo-ui-v2 dependencies ...` | Run `npm run setup`. |
| `npm not found` | Install Node.js 20 or newer, which includes npm. |
| `setup stopped at step 'install': npm ci exited 1` | Read the npm output above it: network, registry or proxy. Retry after fixing it. |
| `npm --prefix demo-ui-v2 run build exited 127` | UI dependencies are missing. Run `npm run setup`. |
| `demo server exited before the smoke check passed on port N: ...` | Read the error that follows; `ERR_MODULE_NOT_FOUND` means dependencies are missing. |
| `setup stopped at step 'evals'` | A test or eval failed. Report the failing test; do not edit it to pass. |
| `.env.example missing keys: ...` | The template was edited. Ask before running `git restore .env.example`. |
| `... execution requires --mock in this sanitized distribution` | Add `--mock`. Real execution is not available. |
| `teardown is destructive; repeat with --confirm=...` | Ask the user first. |
| Scene buttons are greyed out | Select `Input · Microfone` and press `Connect`. |

## What to report to the user

- Whether setup completed, or the failing step and its exact message.
- Test and eval results as printed.
- The URL and port, and whether the server is still running and how to stop it.
- Every `[warn]`, and anything you skipped.

## Guardrails

- Mock-only: no real cloud provisioning, no paid service, no credentials.
- Never create, open or commit `.env`.
- Never kill a process you did not start.
- Do not change tests, policies or fail-closed behaviour to get past a failure.
- If a step is blocked, stop and report it.
