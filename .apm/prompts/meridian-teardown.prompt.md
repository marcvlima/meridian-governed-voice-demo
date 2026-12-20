---
description: Tear down Meridian mock lifecycle state with explicit confirmation.
---

First show the dry-run:

```bash
node .apm/skills/meridian-demo-provisioning/scripts/lifecycle.mjs teardown --dry-run
```

Only after the user explicitly approves destructive local mock-state removal, run:

```bash
node .apm/skills/meridian-demo-provisioning/scripts/lifecycle.mjs teardown --execute --mock --confirm=DELETE_MERIDIAN_GOVERNED_VOICE_DEMO
```

Never delete cloud resources or unrelated local files. Missing mock state is already converged.
