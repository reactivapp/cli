---
'@reactivapp/cli': minor
---

`reactiv app init` offers to add the AI agent skills the platform package ships (`--skills`, `--no-skills`, `--agent <id>`), and `reactiv app upgrade` updates the skills the CLI installed to the new platform version, leaving any `reactiv-*` folder it did not install or that was changed as it is (`--no-skills` to skip). Both do nothing when the platform package ships no skills, and neither fails because of the skills.
