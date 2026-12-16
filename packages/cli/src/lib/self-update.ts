import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import {captureAll, NPM_LOGLEVEL, npmEnv, type CaptureAllResult} from './npm'

export const CLI_PACKAGE = '@reactivapp/cli'

export type PackageManager = 'bun' | 'npm' | 'pnpm' | 'yarn'

export const PACKAGE_MANAGERS: readonly PackageManager[] = ['npm', 'pnpm', 'yarn', 'bun']

/** The command that prints where a package manager keeps its global packages. */
const GLOBAL_ROOT_QUERY: Record<PackageManager, [string, string[]]> = {
  npm: ['npm', ['root', '-g', '--loglevel', NPM_LOGLEVEL]],
  pnpm: ['pnpm', ['root', '-g']],
  yarn: ['yarn', ['global', 'dir']],
  bun: ['bun', ['pm', 'bin', '-g']],
}

/**
 * Turn the query's output into the global node_modules directory. yarn prints
 * its global folder and bun its global bin folder; both keep the packages in a
 * node_modules folder next to it.
 */
export const globalNodeModules = (manager: PackageManager, output: string): string | undefined => {
  const line = output
    .split('\n')
    .map(entry => entry.trim())
    .filter(entry => path.isAbsolute(entry))
    .at(-1)
  if (!line) return undefined
  if (manager === 'yarn') return path.join(line, 'node_modules')
  if (manager === 'bun') return path.join(path.dirname(line), 'install', 'global', 'node_modules')
  return line
}

const realpathOr = (target: string): string => {
  try {
    return fs.realpathSync(target)
  } catch {
    return path.resolve(target)
  }
}

const isInside = (child: string, parent: string): boolean => {
  const relative = path.relative(parent, child)
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative)
}

/**
 * Whether the CLI running from packageDir is the global install of this
 * manager. pnpm links the global node_modules entry to a store folder beside
 * it, so its packages live anywhere under the global folder's parent.
 */
export const ownsInstall = (manager: PackageManager, nodeModules: string, packageDir: string): boolean => {
  const real = realpathOr(packageDir)
  if (realpathOr(path.join(nodeModules, CLI_PACKAGE)) === real) return true
  return manager === 'pnpm' && isInside(real, realpathOr(path.dirname(nodeModules)))
}

export interface GlobalInstall {
  manager: PackageManager
  nodeModules: string
}

export type Runner = (command: string, args: string[]) => CaptureAllResult

const neutralRun: Runner = (command, args) => captureAll(command, args, {cwd: os.tmpdir(), env: npmEnv()})

/** Find which package manager installed the running CLI globally, if any. */
export const detectGlobalInstall = (packageDir: string, runner: Runner = neutralRun): GlobalInstall | undefined => {
  for (const manager of PACKAGE_MANAGERS) {
    const [command, args] = GLOBAL_ROOT_QUERY[manager]
    const result = runner(command, args)
    if (result.status !== 0) continue
    const nodeModules = globalNodeModules(manager, result.stdout)
    if (nodeModules && ownsInstall(manager, nodeModules, packageDir)) return {manager, nodeModules}
  }

  return undefined
}

export const installCommand = (manager: PackageManager, version: string): [string, string[]] => {
  const spec = `${CLI_PACKAGE}@${version}`
  switch (manager) {
    case 'npm':
      return ['npm', ['install', '--global', spec, '--loglevel', NPM_LOGLEVEL]]
    case 'pnpm':
      return ['pnpm', ['add', '--global', spec]]
    case 'yarn':
      return ['yarn', ['global', 'add', spec]]
    case 'bun':
      return ['bun', ['add', '--global', spec]]
  }
}

/** The command as a person would type it: npm's log-level guard left out. */
export const formatCommand = ([command, args]: [string, string[]]): string =>
  [command, ...args.filter((arg, index) => arg !== '--loglevel' && args[index - 1] !== '--loglevel')].join(' ')

const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/

/**
 * The version the registry tags latest. Run outside any project so a
 * project's .npmrc, which routes @reactivapp to Reactiv's private registry,
 * does not decide where the CLI comes from.
 */
export const fetchLatestVersion = (runner: Runner = neutralRun): string => {
  const result = runner('npm', ['view', CLI_PACKAGE, 'version', '--loglevel', NPM_LOGLEVEL])
  const version = result.stdout.split('\n').at(-1)?.trim() ?? ''
  if (result.status !== 0 || !EXACT_VERSION.test(version)) {
    const reason = result.stderr.split('\n').find(line => line.trim() !== '') ?? 'no version in the response'
    throw new Error(`could not read the latest ${CLI_PACKAGE} version from the npm registry (${reason.trim()})`)
  }

  return version
}

/** The version now installed at the manager's global location, if readable. */
export const installedVersion = (install: GlobalInstall): string | undefined => {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(install.nodeModules, CLI_PACKAGE, 'package.json'), 'utf8')) as {
      version?: unknown
    }
    return typeof manifest.version === 'string' ? manifest.version : undefined
  } catch {
    return undefined
  }
}
