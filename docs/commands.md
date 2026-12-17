# Command reference

Every command accepts `--help`. `reactiv --help` lists the top-level commands and the `app` and `skills` topics; `reactiv app --help` lists the project commands and `reactiv skills --help` the agent skill commands.

The CLI runs on macOS and Linux with Node.js 24 or newer. `reactiv app run` needs macOS with Xcode and CocoaPods.

## Signing in

### `reactiv login`

Signs this machine in with the API key Reactiv issued to you.

```
reactiv login [--with-token] [--non-interactive]
```

| Flag | Effect |
| --- | --- |
| `--with-token` | Read the key from the first line of standard input instead of prompting (`reactiv login --with-token < key-file`). Refused on a terminal. |
| `--non-interactive` | Never prompt; fail if a prompt would be needed. |

What happens:

1. The key is checked against Reactiv's token service. The first time a key is used, the CLI prints the version, URL and checksum of the Reactiv Plus terms, asks you to read the document at that URL, and records your acceptance. This step needs a terminal.
2. The key is stored in `~/.config/reactiv/credentials.json` with mode `0600`. A previous login with a different key is replaced and its cached token discarded.
3. If you run it inside a project, the registry token in the project's `.npmrc` files is refreshed.

When `REACTIV_API_KEY` is set, `reactiv login` only validates it and prints which merchant it belongs to; nothing is written to disk. The CLI warns ahead of the key's expiry date.

### `reactiv logout`

Deletes the stored API key and the token cache. Inside a project it also removes the managed block from the project's `.npmrc` files. Tokens written into other projects are left alone; they expire on their own within 12 hours. If `REACTIV_API_KEY` is set in your shell, the command reminds you that it still authenticates `reactiv` commands.

### `reactiv whoami`

Prints the merchant and app UUID, the key label and holder, the key's expiry, the terms status, whether a cached registry token is valid and until when, and whether the login comes from the stored file or from `REACTIV_API_KEY`. The key itself is never printed. Inside a project it refreshes the registry token when needed.

## Keeping the CLI current

### `reactiv self-update`

Updates the CLI to the latest version published on npm.

```
reactiv self-update [--check]
```

| Flag | Effect |
| --- | --- |
| `--check` | Only report whether a newer version exists. Nothing is installed. |

What happens:

1. The latest version is read with `npm view @reactivapp/cli@latest version`. When the installed version is already the latest, the command says so and stops.
2. The CLI works out which package manager installed it by asking npm, pnpm, yarn and bun in turn for their global package folder and checking which one holds the running copy.
3. That package manager installs the exact latest version globally: `npm install --global`, `pnpm add --global`, `yarn global add` or `bun add --global`. Its output is shown as it runs.
4. The CLI reads the newly installed version and reports it.

Both npm calls and the install run outside your current folder, so a project's `.npmrc`, which routes `@reactivapp` to Reactiv's private registry, does not decide where the CLI comes from. Your own npm or package manager configuration still applies.

If the running CLI is not a global install of any of the four (for example a copy run with `npx`, or a local checkout), nothing is changed and the command prints the install command for each package manager. If the install fails, for example because npm's global folder needs other permissions, the output above the message says why and the installed version is unchanged.

## Project commands

### `reactiv app init`

Scaffolds a new project from the current `@reactivapp/app-template`.

```
reactiv app init [--path <dir>] [--bundle-id <id>] [--app-uuid <uuid>] [--skip-install] [--package-manager npm] [--[no-]skills] [--agent <id>]...
```

| Flag | Effect |
| --- | --- |
| `--app-uuid` | Optional. The app UUID; defaults to the app your login is provisioned for (`reactiv whoami` shows it) and is refused when it differs. |
| `--path` | Parent directory to scaffold into. Default: the current directory. |
| `--bundle-id` | iOS bundle identifier. Default: `com.reactiv.<slug without dashes>`. |
| `--skip-install` | Skip the `npm install` at the project root. |
| `--package-manager` | Only `npm` is supported today. |
| `--skills`, `--no-skills` | Add, or do not add, the [agent skills](#agent-skills) the platform package ships, without asking. Without either, the CLI asks on a terminal and adds nothing otherwise. |
| `--agent <id>` | Add the agent skills for this AI tool (repeatable), as `reactiv skills add --agent` does; implies `--skills`. An unknown id is refused before anything is created. |

What happens:

1. Your login decides the project identity, and nothing is asked: the merchant slug Reactiv provisioned for your key (lowercase letters, digits and dashes) becomes the folder name, the root package name, the app name in `reactiv.conf.js` and the shell, and the default bundle identifier; the app UUID comes from the same login.
2. The current platform version and its pinned `react` and `react-native` versions are read from the registry, and the template is downloaded with npm so the transcript shows where it came from.
3. The template is expanded into `<path>/<slug>`, which must not exist or must be empty. A `git init` follows, and the CLI refuses to continue if the scaffold's `.gitignore` does not ignore `.npmrc`.
4. Dependencies are installed once at the project root (`app/` is an npm workspace of it) with install scripts turned off, development dependencies included whatever `NODE_ENV` says, and without npm's automatic peer installation (`--legacy-peer-deps`), so a peer a transitive package asks for never enters the project uninvited. The CLI tells you which packages declared an install script so you can run `npm rebuild` at the project root if the native build needs it.
5. If the installed platform package ships [agent skills](#agent-skills), they are offered: on a terminal the CLI asks "Add Reactiv agent skills for your AI coding tool? (Y/n)" and then which tools, as `reactiv skills add` does on a first run. `--skills` without `--agent` and without a terminal uses the detected tools, as `reactiv skills add --yes` does. When the skills are not added, one line says how to add them later (`reactiv skills add`). This step never stops the scaffold: if it fails, a warning says so and the scaffold goes on without skills. When the platform package ships no skills, the step does nothing and prints nothing.
6. An initial commit is created, including the skills folders. If anything fails, what this run created is removed so you can fix the cause and run again.

### `reactiv app run ios`

Builds and runs the app on the iOS simulator. Run it from the project root.

```
reactiv app run ios [--skip-pods] [--simulator <name>]
```

| Flag | Effect |
| --- | --- |
| `--skip-pods` | Skip `pod install`. |
| `--simulator` | Simulator name to target, for example `"iPhone 16"`. Default: the booted iOS simulator when one is found; otherwise React Native's own choice. |

Before building, the CLI checks that `app/package.json` declares only the platform, checks the `.env` at the project root and copies its variables into `app/.env` (see [Public environment variables](#public-environment-variables-env)), runs `pod install` in `app/ios`, checks that port 8081 is free, starts Metro in the background (log: `.reactiv-metro.log` in the project root) and runs `react-native run-ios` from `app/`. If the build fails, the Metro it started is stopped. This command does not refresh the registry token.

### Public environment variables (`.env`)

Your customization can read settings from a `.env` file at the project root, such as an API base URL or a feature switch. The project template git-ignores it. Every value is public: it is compiled into the app.

> These values are built into the app. Anyone who has the app can read them. Do not put a secret key here; keep secrets on a server.

The file holds only your variables:

```
# Lines starting with # and blank lines are allowed.
PUBLIC_API_URL=https://api.example.com/v1
PUBLIC_FEATURE_REVIEWS=on
```

- Each line is `NAME=value`.
- `NAME` matches `^PUBLIC_[A-Z0-9_]+$`, is at most 64 characters long, and is set once. Any other name is an error.
- The value is the rest of the line after the first `=`: 1 to 1,024 characters of printable ASCII, without `"`, `'`, `\`, `#`, `$` or a backtick, and without a space at the start or end. Quotes are not removed; they are refused.
- At most 50 variables.

An error names the line number and the rule that line breaks. It never prints the value.

In your code, read a variable with `react-native-config`, which the platform supplies:

```ts
import Config from 'react-native-config'

const apiUrl = Config.PUBLIC_API_URL
```

`reactiv app run ios` checks the file and writes its variables, sorted by name, into a block at the end of `app/.env` between the lines `# >>> reactiv public env (managed - do not edit; set PUBLIC_ variables in the .env at the project root) >>>` and `# <<< reactiv public env <<<`. Lines outside the block are kept as they are. Without a `.env`, or without variables, the block is removed. An invalid file stops the command before anything is built. Because the values are compiled into the app, saving `.env` does not refresh a running app. Metro keeps running in the background after `reactiv app run ios`, and the command will not start while it holds port 8081: stop this project's Metro first (see [`port 8081 is already in use`](troubleshooting.md#port-8081-is-already-in-use)), then run `reactiv app run ios` again. When the variables differ from the last run, the CLI prints that this run rebuilds the app.

`reactiv app submit`, and its dry run, check the file again and:

- stop when `src/` reads a variable that `.env` does not set, naming the variables and the files that read them; a variable that is set and never read is only noted. A read is `Config.PUBLIC_NAME`, `Config['PUBLIC_NAME']` or `const {PUBLIC_NAME} = Config` (a rename is fine) on `react-native-config`, imported as its default export or as its named export `Config` (`import {Config} from 'react-native-config'`), whatever you name it. Comments and strings are not reads. A read whose name is not written out, such as `Config[name]`, cannot be checked: the CLI notes its file and line and carries on;
- refuse a `src/public.env` of your own, because that name is reserved;
- write `src/public.env` into the staged copy that is packed (never into your project): one `NAME=value` line per variable, sorted by name, with no comments or blank lines. Without variables the file is not written;
- scan that file for credentials with the rest of the submission;
- print each name with its value, and the warning above, before publishing.

The same rules are checked again when Reactiv reviews the submission, and the values are built into the app when an approved version is built.

### `reactiv app upgrade`

Moves the project to another `@reactivapp/mobile` platform version.

```
reactiv app upgrade [--to <version>] [--no-skills]
```

| Flag | Effect |
| --- | --- |
| `--to` | An exact version to move to. Required to move to an older version. Default: the version `reactiv app init` installs today. |
| `--no-skills` | Leave the agent skills in the project as they are. |

What happens:

1. The target version and its pinned `react` and `react-native` are resolved from the registry. Without `--to`, a target older than the project's current version is refused.
2. `package.json` (`peerDependencies`) and `app/package.json` (`dependencies`) are updated to the new trio and the project is reinstalled once at the root with install scripts off and `--legacy-peer-deps`.
3. The current template's toolchain files (`app/metro.config.js`, `app/babel.config.js`, `app/react-native.config.js`, `tsconfig.json`, `app/ios/Podfile`) are compared with yours. Differences are printed for you to apply by hand; the CLI does not overwrite them.
4. If the project has [agent skills](#agent-skills) that `reactiv skills add` or `reactiv app init` installed, they are updated to the ones the new platform version ships, as `reactiv skills add` does on a later run, and the summary lists each folder with what was added, updated and removed. Only skills the CLI installed and nobody changed are replaced or removed; any other `reactiv-*` folder, and an installed skill edited by hand, is left exactly as it is and named in a warning. A tool folder that leads outside the project is left alone with a warning. Without skills in the project, one line points to `reactiv skills add`. When the new platform package ships no skills, this step does nothing and prints nothing, and the skills in the project stay as they are. Nothing is asked, and a failure here is a warning, not a failed upgrade.
5. `npm run typecheck` runs at the project root.

The CLI never runs `pod install` for you; it prints the step. If the typecheck fails or the dependencies are out of sync afterwards, the change stays in place and the output lists the skill updates already made and ends with the rollback command (`reactiv app upgrade --to <previous version>`, with `--no-skills` when you passed it).

### `reactiv app submit`

Validates and packs the library at the project root and publishes it as a draft for Reactiv's review.

```
reactiv app submit [--dry-run] [--max-size-mb <n>]
reactiv app submit --record <version>
```

| Flag | Effect |
| --- | --- |
| `--dry-run` | Run every check and pack the library, but publish nothing. The token service and the registry are still contacted, and the project's `.npmrc` token may be refreshed. |
| `--max-size-mb` | Maximum unpacked size in MB. Default 5. |
| `--record <version>` | Record a version that is already published as a submission, and do nothing else: no checks, no pack, no publish. Use the version and command a failed submit printed; a value that is not a draft version (`<x.y.z>-draft.<N>`) is refused before anything is sent. Cannot be combined with `--dry-run`; `--max-size-mb` has no effect with it. |

The checks are listed in [Project layout](project-layout.md#what-reactiv-app-submit-checks). The `.env` at the project root is checked and packed as `src/public.env`, as described in [Public environment variables](#public-environment-variables-env). The local checks run first, together with the Storefront query check, which fetches the Storefront API schema from shopify.dev only when `src/` has Storefront queries; the CLI then contacts Reactiv's token service for a registry token and the submissions registry for the next draft version, scans the staged copy for credentials, packs `src/` and a generated `package.json` into a tarball, verifies the tarball's contents, and publishes it as `@reactiv-submissions/<slug>@<x.y.z>-draft.<N>` with the dist-tag `draft`. The receipt shows the version, the review-cycle base version, the app UUID, the declared dependencies, the registry and the tarball's sha256.

After the publish the CLI records the version with Reactiv as a submission, sending only the version; Reactiv works out the store from your API key. The receipt then ends with two more lines: `submission <id>` and `dashboard <link>`, the submission's page in the Reactiv Dashboard. The link is printed once more on a line of its own below the receipt, so it can be opened or copied in one piece. A network error or a server error is tried three times in all, one and then two seconds apart; a refusal, including "too many submissions", is not retried. If recording still fails, the published version is kept and the CLI does not publish it again: it prints why, the version, and `reactiv app submit --record <version>` on a line of its own, and exits with an error. Run that command once the cause is fixed. Recording the same version twice is harmless, because Reactiv records each version of a store only once. When `--record` itself fails, it offers to run the same command again only if the failure can pass (Reactiv unreachable, too many submissions, or Reactiv not finding or not answering the record request); a refusal such as a revoked key needs its cause fixed first.

## Agent skills

Agent skills are folders with a `SKILL.md` file that AI coding tools such as Claude Code, Codex, Cursor, GitHub Copilot and Gemini CLI read from the project. The platform package `@reactivapp/mobile` ships Reactiv's skills; these commands copy them from the installed package into the folders your tools read. The CLI itself contains no skills, so the skills always match the platform version the project is on. Both commands run from the project root, need no login and no network, and write only inside the project.

### `reactiv skills add`

Adds the skills, or updates the ones already in the project. `reactiv skills install` is the same command.

```
reactiv skills add [--agent <id>]... [--yes]
```

| Flag | Effect |
| --- | --- |
| `-a`, `--agent <id>` | Add the skills for this AI tool, for example `claude-code`, `codex`, `cursor`, `github-copilot` or `gemini-cli`. Repeat it for several tools. An unknown id is refused with the list of valid ones. Skips the question on the first run; on later runs it adds a tool to the ones already in use. |
| `-y`, `--yes` | Never ask. On the first run, use the AI tools detected on this machine; when none is detected, Claude Code and the shared `.agents/skills` folder. Also accepted as `--non-interactive`. |

What happens:

1. The skills are read from `node_modules/@reactivapp/mobile/skills`. Only folders named `reactiv-<words>` (lowercase letters, digits and dashes) that hold a `SKILL.md` are taken; anything else there is ignored. Links are never followed, and only regular files are copied; a `skills` folder that is itself a link is refused.
2. On the first run (no skill installed by `reactiv skills add` anywhere in the project), the CLI asks which AI tools to add the skills for: a numbered list with the tools detected on this machine marked, followed by common ones. Press Enter to accept the marked tools, or type the numbers you want. Without a terminal, pass `--agent` or `--yes`.
3. On later runs nothing is asked: every tool folder that holds a skill `reactiv skills add` installed is updated. There is no separate state file; the installed skill folders themselves record which tools are in use.
4. Every skill folder the CLI installs gets a small marker file, `.reactiv-skill.json`, with the folder's name and a hash of its other files. In each tool folder, a shipped skill that is missing is added. One that the CLI installed and nobody has changed since is replaced as a whole folder, and one of those that the platform no longer ships is removed.
5. Any other `reactiv-*` folder is left exactly as it is, with a warning that names it: one the CLI did not install (no marker, or a link), one that changed since it was installed, and a copy or rename of an installed skill under another name. To get the shipped version of a skill you changed, delete its folder and run `reactiv skills add` again. If that was the only Reactiv skill in that tool folder, the folder no longer counts as in use, so name the tool: `reactiv skills add --agent <id>`. Skills whose name does not start with `reactiv-` are never read, changed or removed.
6. The output lists each folder with how many unchanged skills the CLI installed it holds afterwards (folders left as they are are not counted), and how many were added, updated, removed and left as they are.

Claude Code reads `.claude/skills`; most other tools read the shared `.agents/skills`. Both commands write and delete only inside the project: a tool folder that is a link to a folder outside the project is skipped with a warning that names it (a link to another folder inside the project works). The skills are real copies, not links, so commit these folders and everyone working on the project gets the same skills. `reactiv app init` offers to add them, and `reactiv app upgrade` brings the ones the CLI installed in line with the new platform version, leaving changed or hand-made `reactiv-*` folders as they are.

### `reactiv skills remove`

Removes the skills `reactiv skills add` installed and nobody has changed since, from every AI tool folder in the project, and prints what it removed. Any other `reactiv-*` folder (one the CLI did not install, or one that changed) is left as it is with a warning, and skills with other names are never touched. A skills folder is removed only when nothing else is left in it. Nothing is asked, and running it when there is nothing to remove succeeds.

## Environment variables

| Variable | Effect |
| --- | --- |
| `REACTIV_API_KEY` | Use this key instead of the stored login. The key is never written to disk; registry tokens still go to the token cache and the project's `.npmrc`. Set it with `read -rs REACTIV_API_KEY && export REACTIV_API_KEY` so it stays out of your shell history, and in CI inject it from the pipeline's secret store. |
| `REACTIV_VENDING_API_URL` | Point the CLI at another token service, for tests and mocks. Must be an https URL without credentials, query or fragment; plain http is accepted only for `127.0.0.1` and `[::1]`. The CLI prints `using vending API <url>` whenever it is set. |
| `XDG_CONFIG_HOME`, `XDG_CACHE_HOME` | Honoured for the locations below when set to absolute paths. |

## Files the CLI writes

| Path | Contents |
| --- | --- |
| `~/.config/reactiv/credentials.json` | Your API key and the merchant it belongs to. Mode `0600`. Removed by `reactiv logout`. |
| `~/.cache/reactiv/token-cache.json` | The current registry token and its expiry. Mode `0600`. |
| `<project>/.npmrc` and `<project>/app/.npmrc` | A managed block between `# >>> reactiv` and `# <<< reactiv` markers holding the registry URLs, the token and `legacy-peer-deps=true`, so plain `npm install` works for the token's lifetime and resolves the same tree the CLI does. The CLI refuses to write it into a file git does not ignore (where git can tell), into a symlink, or into a file readable by others (it makes the file `0600` first). Your own lines outside the block are kept, except `@reactivapp` and `@reactiv-submissions` registry lines and token lines for the registry host shape, which the block replaces. |
| `<project>/app/.env` | `reactiv app run` keeps your `PUBLIC_` variables from `<project>/.env` in a managed block between `# >>> reactiv public env` and `# <<< reactiv public env <<<` markers at the end of the file. Lines outside the block are kept. |
| `<project>/.reactiv-metro.log` | Metro's output from `reactiv app run`. |
| `<project>/.claude/skills/reactiv-*`, `<project>/.agents/skills/reactiv-*` and the other AI tool folders you chose | Copies of the agent skills the platform package ships, written by `reactiv skills add` and removed by `reactiv skills remove`. Each holds a `.reactiv-skill.json` marker with a hash of its files. Meant to be committed, marker included. |

Registry tokens are short-lived (up to 12 hours). `reactiv login` and `reactiv whoami` run inside a project, and `app init`, `app upgrade` and `app submit`, refresh the token when it is missing or about to expire; `app run` and a login that only validates `REACTIV_API_KEY` do not. The CLI only accepts registry URLs from Reactiv's token service that are https and match the expected registry host shape; anything else is refused and nothing is written.
