---
'@reactivapp/cli': minor
---

Add `reactiv skills add` and `reactiv skills remove`, which copy the AI agent skills the installed platform package ships into the folders your AI tools read (`.claude/skills`, `.agents/skills` and others), update them, or remove them. `reactiv-` is a reserved prefix: skill folders with that prefix are replaced and removed whoever made them, and skills with any other name are never touched.
