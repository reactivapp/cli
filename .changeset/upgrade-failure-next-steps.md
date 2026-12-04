---
"@reactivapp/cli": patch
---

`reactiv app upgrade`: when the upgrade is applied but the project's type check fails, the message now says the upgrade worked, gives the next steps (fix the errors in `src/`, run `npm run typecheck`, then the native step and `reactiv app run ios`), and lists the rollback last as the alternative.
