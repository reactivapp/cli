---
'@reactivapp/cli': minor
---

`reactiv app init` offers to add the AI agent skills the platform package ships (`--skills`, `--no-skills`, `--agent <id>`), and `reactiv app upgrade` updates the skills already in the project to the new platform version (`--no-skills` to skip). Both do nothing when the platform package ships no skills, and neither fails because of the skills. `reactiv skills add` now fails instead of reporting success when no folder was written.
