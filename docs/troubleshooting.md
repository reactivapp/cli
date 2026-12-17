# Troubleshooting

The messages you are most likely to meet, and what to do.

## `not a Reactiv Plus project (reactiv.conf.js not found)`

Run the command from the project root, the folder that holds `reactiv.conf.js`.

## `Logged in as <merchant>, but this project belongs to <other merchant>`

The key you are using belongs to a different app. Log in with the key for this app, or switch projects.

## `Terms version … must be accepted interactively once`

Run `reactiv login` on a terminal. The CLI shows the terms and records your acceptance; `REACTIV_API_KEY` and `--non-interactive` cannot do that step.

## `Your Reactiv API key expired` or `was revoked`

Ask Reactiv for a new key, then run `reactiv login`.

## `Not logged in`

Run `reactiv login` with the API key Reactiv issued to your team.

## `the registry rejected the token during npm install`

Run `reactiv whoami` to check your login, then `reactiv login` if needed, and re-run the command.

## `.npmrc is not ignored by git`

Add `.npmrc` (no leading slash) to `.gitignore` so both the root and `app/` copies are ignored. If a copy is already tracked, untrack it with `git rm --cached .npmrc` or `git rm --cached app/.npmrc`, whichever the message names. The CLI will not write a registry token into a file git could commit.

## `package.json dependencies must be exact versions`

Reinstall the package with `--save-exact` at the project root.

## `src/ imports packages that package.json does not declare`

Install the named package at the project root. The message shows the exact command.

## `package.json dependencies include packages the platform provides`

Remove the named package from `dependencies`; it is supplied by the platform. The message tells you where it belongs.

## `app/package.json declares packages that belong to the library's package.json`

Declare your packages in the root `package.json` only (`npm install --save-exact <name>@<version>` at the project root) and remove them from `app/package.json`; the shell pins nothing but the platform. The message names each one.

## `node_modules does not hold the declared versions`

Run `npm install` at the project root.

## `entry point must export CustomCompositions and registerCustomComponents`

Keep both named exports in `src/index.ts`. The scaffold's samples show the shape.

## `package.json dependencies include libraries that require native project changes`

That library needs changes to the native iOS project, which a customization cannot carry. Pick a pure JavaScript alternative or ask Reactiv.

## `possible credentials found in the submission`

Treat each finding as compromised: rotate it with its provider, remove it from the source, and submit again. Removing it alone is not enough if it was ever committed or shared.

## `port 8081 is already in use`

Another Metro is running on this machine. Stop it, then run `reactiv app run ios` again.

## `Reactiv's token service is unreachable`

Try again in a few minutes. When the service answered, the message includes a request id; include it when you report the problem.

## `Version … is published but not recorded`

`reactiv app submit` published your version, but Reactiv did not record it as a submission, so it does not appear in the Dashboard yet. The first line says why: Reactiv could not be reached (try again in a few minutes), too many submissions (try again later), or a refusal such as a revoked or expired key (fix that first, for example with `reactiv login`). Then run the command the CLI printed on a line of its own, `reactiv app submit --record <version>`. It sends only the record call; it does not pack or publish again, so the version Reactiv reviews is the one already published. Do not run a plain `reactiv app submit` instead: that publishes a new draft version.

## `the platform package is not installed`

`reactiv skills add` copies the skills from the installed platform package, and `node_modules/@reactivapp/mobile` is missing. Run `npm install` at the project root, then `reactiv skills add` again.

## `the installed platform package ships no agent skills`

The platform version the project is on does not include agent skills. Move the project to a newer platform release with `reactiv app upgrade`, then run `reactiv skills add` again.

## `… was left as it is`

`reactiv skills add` and `reactiv skills remove` only replace or remove skill folders that `reactiv skills add` installed and nobody has changed since. The warning names a `reactiv-*` folder that is not one of those, and says why:

- `reactiv skills add did not install it`: it has no `.reactiv-skill.json` marker, or it is a link. If it is yours, give it a name that does not start with `reactiv-`; otherwise delete it by hand.
- `it is a copy or a renamed folder of a skill reactiv skills add installed under another name`: the marker names another folder. The CLI leaves the copy alone; delete it by hand if you no longer need it.
- `it changed since reactiv skills add installed it`: a file in it was edited, added or removed. To get the shipped version, delete the folder and run `reactiv skills add` again. If that was the only Reactiv skill in that tool folder, the folder no longer counts as in use, so name the tool: `reactiv skills add --agent <id>`.

## `Reactiv's token service no longer serves this CLI's API version`

Update the CLI: `reactiv self-update`. On a version older than the command, reinstall it with the package manager you installed it with, for example `npm install -g @reactivapp/cli@latest` or `pnpm add -g @reactivapp/cli@latest`.

## The upgrade applied but the typecheck fails

The upgrade is applied and stays in place; the output says what to do next:

```
Upgraded @reactivapp/mobile 2612.1.2 → 2612.4.1 (react 19.3.0, react-native 0.88.0), but the project needs a fix before it runs:
  npm run typecheck exited with 1. Fix the errors printed above in src/, then run: npm run typecheck
  When npm run typecheck passes: reactiv app run ios
  To undo the upgrade instead: reactiv app upgrade --to 2612.1.2
```

Fix the type errors in `src/` and run `npm run typecheck` until it passes, then run the app (`reactiv app run ios` runs `pod install` itself). To go back to the previous version instead, follow the last line of the output.
