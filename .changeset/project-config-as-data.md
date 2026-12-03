---
'@reactivapp/cli': patch
---

The CLI now reads the project's app id and name from `reactiv.conf.js` without running the file. The file must contain only the settings object, `module.exports = {...}`, with `appUuid` and `appName` as plain strings, as `reactiv app init` writes it. Anything else, such as extra statements, computed values, variables or function calls, is refused with a message saying how to fix it.
