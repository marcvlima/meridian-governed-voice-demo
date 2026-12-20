---
description: Install Meridian demo dependencies using the guarded lifecycle.
---

Run the Meridian lifecycle install step from the repository root. First show the dry-run, then execute only if dependency installation is appropriate:

```bash
node .apm/skills/meridian-demo-provisioning/scripts/lifecycle.mjs install --dry-run
node .apm/skills/meridian-demo-provisioning/scripts/lifecycle.mjs install --execute
```

Do not install paid services or create `.env`.
