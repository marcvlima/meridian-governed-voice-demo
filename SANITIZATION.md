# Sanitization register

This file records exclusion and substitution decisions by category only. It intentionally omits the sensitive values and excluded content.

## Source boundary

- The original repository was used read-only for audit/export comparison.
- This repository has a new Git history and does not copy the original `.git` directory, remotes, branches, issues, logs, or repository metadata.
- The original repository was not modified.

## Excluded categories

- Local agent/tooling state and instructions, including `.claude/`, `.devin/`, and `aidlc/`.
- Raw evaluation outputs, traces, run reports, generated logs, and artifacts.
- Strategic, visionary, executive, market, design-system, and patent-adjacent narrative documents.
- Original repository automation metadata whose assumptions depended on excluded raw artifacts.
- Real cloud account identifiers, concrete private resource identifiers, private endpoints, and bucket/resource names tied to a real environment.
- Operational notes that identified internal scoring or production systems.
- Real credential material: none is required or included.

## Substitutions

- Cloud identifiers that were operationally significant were replaced with obvious placeholders or zero-valued test identifiers.
- Real cloud provisioning/teardown execution is replaced by a deterministic mock lifecycle. Provider-facing adapters and interfaces remain present with injectable transports.
- ElevenLabs support is implemented as a clean client/mock seam against the public REST text-to-speech contract because no safely exportable implementation was available from the audited source.
- Environment configuration is represented only by `.env.example` angle-bracket placeholders.

## Validation rule

Any future contribution must repeat secret/material scanning before push. Findings should be reported by category and location only, never by reproducing sensitive values.
