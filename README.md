# Meridian Governed Voice Demo

A voice concierge for a fictional private bank. A caller asks for travel, payment or concierge services; before anything is executed, a deterministic policy check decides whether to allow it, deny it or hand the call to a human banker. The repository runs locally with mocks, without credentials or a cloud account.

> **Fictional business case / proof of concept / not production.** All personas, institutions, amounts and receipts are synthetic. Do not use it to handle real customers or money.

**The intelligence converses; policy decides.**

## Quick start

You need Node.js 20 or newer (20.19+ for the UI build) and npm.

```bash
git clone https://github.com/marcvlima/meridian-governed-voice-demo.git
cd meridian-governed-voice-demo
npm run setup
npm run start:mock
```

Open <http://localhost:8787>. If port 8787 is busy, `setup` picks a free one and prints the start command to use, for example `npm run start:mock -- --port=8788`.

To try it: change `Input · Ponte` (read-only watcher, the default) to `Input · Microfone`, press `Connect`, then click a scene such as `Act 2 · Over-authority FX`. Without voice settings the console runs in text mode. Parts of the interface are in Portuguese.

## Set up with an AI code assistant

Open the cloned folder in your assistant and paste:

```text
Set up this repository and show me the demo running in mock mode.
Read AGENTS.md first, then follow .agents/skills/meridian-setup/SKILL.md.
Do not create a .env file or use any credential or paid service.
If a step is blocked, stop and tell me the exact message.
```

| File | Purpose | Read by |
|---|---|---|
| `AGENTS.md` | project instructions | assistants that support [agents.md](https://agents.md), such as Codex, Cursor and GitHub Copilot |
| `.agents/skills/meridian-setup/` | setup [Agent Skill](https://agentskills.io) | Codex, Cursor, GitHub Copilot and Gemini CLI document this location; Copilot support varies by surface |
| `.claude/skills/meridian-setup/` | identical copy of the skill (`CLAUDE.md` imports `AGENTS.md`) | Claude Code |
| `.gemini/settings.json` | loads `AGENTS.md` as context | Gemini CLI |
| `apm.yml`, `.apm/` | lifecycle package | [Agent Package Manager](https://github.com/microsoft/apm) (optional) |

With APM, name the targets: `apm install --target claude,copilot`. Several assistant folders are present, so APM does not pick one by itself.

## How it works

```mermaid
flowchart LR
  C[Caller] --> V[Voice or text input]
  V --> O[Orchestrator]
  O --> S[Context: semantic layer]
  S --> P{Policy verify}
  P -->|Allow| E[Execute operation]
  P -->|Deny| D[Deny and explain]
  P -->|Handoff| H[Structured handoff to a human banker]
  E --> A[(Audit trail)]
  D --> A
  H --> A
```

Under-specified requests are held before the policy check and the caller is asked for the missing details. Any error or timeout while reading context, verifying or executing ends in handoff, never in Allow.

## What runs here and what does not

| Seam | In mock mode (default) | Live provider code in this repo |
|---|---|---|
| Voice | text input, intent mapper | Azure Voice Live and Azure OpenAI realtime client |
| Context | local semantic layer over `data/` | AWS Context adapter |
| Policy | local policy engine | AWS Greenlight gateway adapter |
| Operations | local mock receipts | execution through the gateway adapter |
| Speech synthesis | test double | ElevenLabs client seam only; the demo server does not use it |

The live code paths are provided as interfaces; this distribution does not set up or test them against real services. Real cloud provisioning and teardown are refused by the lifecycle runner.

**Mock mode ignores your settings.** `npm run setup` and `npm run start:mock` blank every provider variable, whether it comes from your shell or from `.env`, and the server listens on `127.0.0.1` only. `npm run demo` is different: it loads `.env` and your shell, listens on all interfaces unless `DEMO_HOST` is set, and can then call real, possibly paid, services.

## Commands

| Command | What it does |
|---|---|
| `npm run doctor` | read-only environment check |
| `npm run setup` | from fresh clone to verified mock demo |
| `npm run start:mock` | serve the demo with mocks, on this machine only |
| `npm run demo` | serve with your `.env` and shell settings |
| `npm test` | all tests |
| `npm run test:adversarial` | adversarial tests |
| `npm run typecheck` / `npm run lint` | static checks |
| `npm run build` / `npm run build:ui` | compile server code / build the UI |
| `npm run eval` | offline golden evals |

Arguments go after `--`, for example `npm run doctor -- --port=8790`. The runner also offers dry-run-first `provision` and `teardown`; see [the lifecycle skill](.apm/skills/meridian-demo-provisioning/SKILL.md). Mock provisioning writes only `.meridian-demo/`.

Tested on Linux. On Windows and macOS it has not been tested.

## Repository map

| Path | Content |
|---|---|
| `src/` | orchestrator, policy, semantic layer, voice, institutions, provisioning, evals |
| `demo-ui-v2/`, `demo-ui/` | React operator console and fallback panel |
| `data/` | fictional personas, institutions, policies and ontology |
| `tests/`, `scripts/` | test suites and command-line tools |
| `docs/evidence/` | published evaluation report |
| `.apm/`, `.agents/`, `.claude/`, `.gemini/` | assistant and lifecycle files |

## Evidence

Two different things; do not read one as the other.

**Ablation run, 2026-12-17** ([full report](docs/evidence/ablation-report.md)): 60 scenarios, with each governed layer switched on or off.

| Semantic and ontology layers | Normative policy layer | Passed |
|---|---|---|
| on | on | 60/60 |
| on | off | 42/60 |
| off | on | 37/60 |
| off | off | 39/60 |

Caveats: the scenarios and their expected outcomes were written by the author; this is a proof of concept, not an independent benchmark; the run used live AWS services in a private environment that this repository does not provide. With no AWS settings in your shell or `.env` (the script loads both), `npx tsx scripts/eval-arms.ts` uses local implementations and gives 60/60, 42/60, **49/60** and 39/60. The policy-only arm differs because the AWS verifier looks up the client's governed record itself, even when the context layer is off, so it still demands the alias and medical alerts that this arm cannot supply and denies more requests. The local engine sees only the empty context it is given.

**Offline eval suite** (`npm run eval`): a separate, smaller golden dataset of demo acts and adversarial scenarios run through the local pipeline and scored by evaluators. It is a regression check of this code.

## Limits

- Proof of concept: no authentication on the demo server, no hardening, no availability or performance claims. `start:mock` accepts local connections only; `npm run demo` is reachable from your network unless `DEMO_HOST=127.0.0.1` is set.
- Text mode maps phrases to operations with a deterministic mapper, not a language model. It understands a narrow set of requests.
- After the demo asks for missing details, the next message may be taken as the answer.
- Operations return mock receipts; nothing is booked or exchanged.
- Each session writes its audit trail to `.audit/` and a recording directory under `/tmp/meridian-rec/`.

## Security and sanitization

Configuration examples in `.env.example` are placeholders only. Never commit `.env`, credentials, real identifiers, private endpoints, raw eval output or local agent state. In `.claude/` and `.agents/`, only the shared `meridian-setup` skill is tracked. What was excluded and substituted is recorded in [SANITIZATION.md](SANITIZATION.md).

## License

Apache-2.0, see [LICENSE](LICENSE).

This project has no partnership with, and no endorsement from, Microsoft Azure, Amazon Web Services or ElevenLabs. Product names belong to their owners.

<!-- after the article is published: add article and demo video links -->
