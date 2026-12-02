#!/usr/bin/env node
// Writes packages/cli/npm-shrinkwrap.json so `npm i -g @reactivapp/cli` installs
// the dependency versions pnpm-lock.yaml resolved (the ones CI tested) instead
// of the newest versions the caret ranges allow.
//
// pnpm lays out the CLI's production tree from the frozen lockfile in a flat,
// npm-shaped node_modules; npm then records that tree as a lockfile without
// resolving anything from the registry. Run by scripts/pack-inspect.mjs before
// it packs the CLI.

import {execFileSync} from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {fileURLToPath} from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const cliDir = path.join(repoRoot, 'packages/cli')
const run = (command, args, cwd) => execFileSync(command, args, {cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit']})

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-shrinkwrap-'))
try {
  const tree = path.join(work, 'tree')
  run('pnpm', ['--filter', '@reactivapp/cli', 'deploy', '--prod', '--frozen-lockfile', '--ignore-scripts',
    '--config.inject-workspace-packages=true', '--config.node-linker=hoisted', tree], repoRoot)

  // The manifest npm locks against: the CLI's runtime dependencies, with the
  // workspace package at the exact version published alongside it.
  const cli = JSON.parse(fs.readFileSync(path.join(cliDir, 'package.json'), 'utf8'))
  const readVersion = dir => JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version
  const dependencies = Object.fromEntries(Object.entries(cli.dependencies).map(([name, range]) =>
    [name, range.startsWith('workspace:') ? readVersion(path.join(tree, 'node_modules', name)) : range]))
  fs.writeFileSync(path.join(tree, 'package.json'), JSON.stringify({name: cli.name, version: cli.version, dependencies}))
  // Lay npm over the tree alone: no lockfile pnpm or an earlier run left.
  for (const lock of ['pnpm-lock.yaml', 'npm-shrinkwrap.json', 'package-lock.json']) fs.rmSync(path.join(tree, lock), {force: true})

  run('npm', ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund',
    '--omit-lockfile-registry-resolved'], tree)
  const lock = JSON.parse(fs.readFileSync(path.join(tree, 'package-lock.json'), 'utf8'))

  // Every locked version must be the one pnpm installed; npm must not have
  // resolved anything on its own.
  const problems = []
  for (const [location, entry] of Object.entries(lock.packages)) {
    if (location === '') continue
    const installed = fs.existsSync(path.join(tree, location, 'package.json')) ? readVersion(path.join(tree, location)) : 'missing'
    if (entry.version !== installed) problems.push(`${location}: lock ${entry.version}, tested ${installed}`)
  }
  if (problems.length > 0) throw new Error(`npm-shrinkwrap.json does not match pnpm-lock.yaml:\n  ${problems.join('\n  ')}`)

  fs.writeFileSync(path.join(cliDir, 'npm-shrinkwrap.json'), `${JSON.stringify(lock, null, 2)}\n`)
  console.log(`packages/cli/npm-shrinkwrap.json: ${Object.keys(lock.packages).length - 1} packages at the pnpm-lock.yaml versions`)
} finally {
  fs.rmSync(work, {recursive: true, force: true})
}
