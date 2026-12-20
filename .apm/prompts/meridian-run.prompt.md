---
description: Run the Meridian governed voice demo locally in mock mode.
---

Run a local smoke validation from the repository root:

```bash
node .apm/skills/meridian-demo-provisioning/scripts/lifecycle.mjs run --dry-run
node .apm/skills/meridian-demo-provisioning/scripts/lifecycle.mjs run --execute --mock --once
```

For an interactive session, omit `--once`. Missing Azure voice credentials are expected and leave the demo in text/mock mode.
