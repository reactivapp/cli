---
'@reactivapp/cli': minor
---

Add `reactiv skills add` and `reactiv skills remove`, which copy the AI agent skills the installed platform package ships into the folders your AI tools read (`.claude/skills`, `.agents/skills` and others), update them, or remove them. The CLI marks every skill folder it installs and only replaces or removes those it installed and nobody has changed since; anything else is left as it is, with a warning.
