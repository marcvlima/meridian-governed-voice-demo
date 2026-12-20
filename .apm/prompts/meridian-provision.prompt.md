---
description: Provision the Meridian demo locally with deterministic mocks.
---

Run the Meridian lifecycle provision validation from the repository root:

```bash
node .apm/skills/meridian-demo-provisioning/scripts/lifecycle.mjs provision --dry-run
node .apm/skills/meridian-demo-provisioning/scripts/lifecycle.mjs provision --execute --mock
```

Do not provision real cloud resources. If real cloud provisioning is requested, stop and report that this sanitized distribution intentionally refuses it.
