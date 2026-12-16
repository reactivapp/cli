---
'@reactivapp/cli': minor
---

Public environment variables: `reactiv app run` checks the `.env` at the project root and writes its `PUBLIC_` variables into a managed block in `app/.env`, where the app reads them through `react-native-config`. `reactiv app submit` checks the file again, stops when `src/` reads a variable that is not set, packs the variables as `src/public.env`, and prints them with a warning that every value is built into the app and readable by anyone who has it.
