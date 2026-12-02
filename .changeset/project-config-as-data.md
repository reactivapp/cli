---
'@reactivapp/cli': patch
---

The CLI now reads the project's app id and name from `reactiv.conf.js` without running the file. `appUuid` and `appName` must be plain strings, as `reactiv app init` writes them; a computed value, variable or function call is refused with a message saying how to fix it.
