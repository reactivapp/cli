---
'@reactivapp/cli': patch
---

The published CLI now carries its third-party code, compiled in at build time from the versions it was tested with, so installing it resolves nothing from the registry except `typescript`, pinned to an exact version. npm, pnpm, yarn and bun all install the same code. The licences of the compiled-in packages ship in `dist/THIRD_PARTY_NOTICES.txt`. `@reactivapp/cli-ui` is no longer installed alongside the CLI. Commands and output are unchanged.
