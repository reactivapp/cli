# Project layout

`reactiv app init` creates one folder with two parts.

```
<your-app>/
├── reactiv.conf.js        app identity: appName and appUuid
├── package.json           the library: what you submit; lists app/ as an npm workspace
├── package-lock.json      one lockfile for the library and the shell
├── node_modules/          one shared install
├── src/
│   └── index.ts           must export CustomCompositions and registerCustomComponents
├── tsconfig.json
├── .npmrc                 generated, git-ignored, never committed
└── app/                   the runnable shell, never submitted
    ├── package.json       pins the platform; declares nothing else
    ├── ios/
    ├── metro.config.js
    ├── babel.config.js
    ├── react-native.config.js
    └── .npmrc             generated, git-ignored
```

## The library (root)

The root `package.json` and `src/` are the submission. Its `name` is the merchant slug `reactiv app init` wrote and identifies the project to Reactiv; do not rename it. The manifest declares:

- `main` or `react-native`: the entry point, `src/index.ts`, `src/index.tsx` or `src/index.js`. When both fields are set they must name the same file.
- `files`: `["src"]`.
- `dependencies`: packages your code imports, each with an exact version.
- `peerDependencies`: `@reactivapp/mobile`, `react` and `react-native` at the exact versions the app shell runs, plus any package the platform supplies that your code imports.
- `workspaces`: `["app"]`, so one `npm install` at the root installs the library's dependencies and the shell's platform into one `node_modules`. The CLI installs with `--legacy-peer-deps` and writes `legacy-peer-deps=true` into the project's managed `.npmrc` block, so npm never adds peers on its own, from the CLI or from your own `npm install`: a package your code needs is declared, never inherited.

`src/index.ts` must export `CustomCompositions` and `registerCustomComponents` as named values. Type-only and default exports do not count. Everything your code imports by relative path must live under `src/`.

## The app shell (`app/`)

`app/` wraps the library in a real React Native app so you can run it. It is an npm workspace of the root: its `package.json` depends on `@reactivapp/mobile`, the Reactiv platform package, at a pinned version, and on nothing else; the root install hoists the platform and your library's dependencies into one `node_modules`, and the shell delegates its Metro, Babel and React Native configuration to the platform's toolchain. It is never submitted.

After the first install, the toolchain files are yours. `reactiv app upgrade` tells you when the current template's versions differ.

## What `reactiv app submit` checks

The checks run in this order. Steps 1 to 10 finish before the CLI contacts Reactiv; it then obtains a registry token (at which point the signed-in key must belong to this app's UUID and slug) and the next draft version, and steps 11 and 12 run on the staged copy before the publish.

1. **Project identity.** `reactiv.conf.js` exports `appUuid` and `appName`, and the name produces a usable slug.
2. **Layout.** The root manifest lists `app` in `workspaces` and has a `files: ["src"]` entry and an entry point inside `src/`; `app/package.json` exists.
3. **Dependencies in sync.** `app/package.json` declares only the platform trio, never a library dependency; packages the platform provides are not in the library's `dependencies`; the platform trio is pinned identically in both; `node_modules` holds what the manifests declare, without duplicate copies.
4. **Submittable dependencies.** Every dependency is an exact registry version (no ranges, tags, URLs, git links or local paths); nothing in the `@reactivapp` or `@reactiv-submissions` scopes; no `overrides` in either manifest; `package-lock.json` exists and records the installed platform version.
5. **Native integration.** No dependency needs changes to the native project: a short list of known libraries with app-level setup is refused, and the CocoaPods podspecs of your direct dependencies are checked for build hooks. Gradle changes, Info.plist usage descriptions and entitlements are not detected here and are rejected at Reactiv's review instead.
6. **Forbidden content.** No `node_modules`, `build`, `dist`, `Pods`, `.git` or `DerivedData` under `src/`, and `src/` is not a symlink.
7. **Imports.** Every bare import in `src/` names a declared dependency or one of a platform package's public entries, and every relative import stays inside `src/`. Libraries the platform marks as internal to itself, Node built-ins, package.json `imports` aliases, absolute paths and computed import specifiers are refused. Whether a relative import's target exists is not checked here; a missing file fails your typecheck and Reactiv's build.
8. **`.npmrc` ignored.** The project's `.npmrc` files are git-ignored.
9. **Public variables.** The `.env` at the project root follows the [rules for public variables](commands.md#public-environment-variables-env), every `Config.PUBLIC_<NAME>` that `src/` reads is set there, and `src/` holds no `public.env` of its own. The CLI then writes the variables to `src/public.env` in the staged copy.
10. **Storefront API queries.** Only when `src/` imports `@reactiv-mobile-core-framework/storefront`. Every query must be a `gql` template from that import with nothing inserted (no `${…}`; pass changing values as GraphQL variables), and `gql` may only be used as a tag: calling it, passing it around or re-exporting it is refused. Every `createStorefrontClient` call must pass `apiVersion` as a plain quarterly string such as `'2026-10'`, and when `src/` has queries, all clients must name the same version. The CLI then fetches that version's Storefront API schema from shopify.dev (the source Shopify's own code generation uses) and validates each query against it: an invalid query, or a version Shopify does not publish, stops the submit; a deprecated field, argument or enum value is a warning that quotes Shopify's reason. If the schema cannot be fetched (offline, a timeout, an error from shopify.dev) the CLI prints one note that the queries were found but not validated, and continues. A project without queries fetches nothing.
11. **Credential scan.** The staged submission, `src/public.env` included, holds no AWS keys, GitHub or npm tokens, PEM private keys or Reactiv API keys.
12. **The tarball itself.** The entry point and the files it re-exports the two required names from are in the packed tarball, and the unpacked size is within the cap.

Each failure names the file and the exact edit. `--dry-run` runs all of them.

These checks are a preflight. Reactiv's intake re-runs the same validation on the published draft before anything reaches review, so a draft published around the CLI is rejected there.

## Versions

Drafts are published as `@reactiv-submissions/<slug>@<x.y.z>-draft.<N>`. `<x.y.z>` is the review cycle: the next patch after the highest version Reactiv has approved for your app, or `0.1.0` for the first one. `<N>` counts your submits within that cycle. Published versions are immutable; a resubmit always gets a new number.
