---
description: Run Meridian offline tests and golden evals with mocks.
---

Run the offline eval lifecycle from the repository root:

```bash
node .apm/skills/meridian-demo-provisioning/scripts/lifecycle.mjs evals --dry-run
node .apm/skills/meridian-demo-provisioning/scripts/lifecycle.mjs evals --execute --mock
```

Generated eval artifacts are local-only, ignored by git, and must not be committed.
