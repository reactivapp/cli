import {chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {delimiter, join} from 'node:path'
import {afterEach, beforeEach, describe, expect, it} from 'vitest'

import {isolatedEnv, runCli} from './helpers/fixtures'
import {
  CLI_PACKAGE,
  detectGlobalInstall,
  fetchLatestVersion,
  formatCommand,
  globalNodeModules,
  installCommand,
  installedVersion,
  ownsInstall,
  type Runner,
  selfUpdateEnv,
} from '../src/lib/self-update'

const ok = (stdout: string) => ({status: 0, stdout, stderr: ''})
const fail = {status: 1, stdout: '', stderr: 'command not found'}

describe('self-update helpers', () => {
  let dir: string

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'self-update-')))
  })

  afterEach(() => rmSync(dir, {recursive: true, force: true}))

  const installAt = (nodeModules: string, version = '1.0.0'): string => {
    const packageDir = join(nodeModules, CLI_PACKAGE)
    mkdirSync(packageDir, {recursive: true})
    writeFileSync(join(packageDir, 'package.json'), JSON.stringify({name: CLI_PACKAGE, version}))
    return packageDir
  }

  it('maps each manager’s answer to its global node_modules', () => {
    expect(globalNodeModules('npm', '/usr/local/lib/node_modules\n')).toBe('/usr/local/lib/node_modules')
    expect(globalNodeModules('pnpm', '/home/u/.local/share/pnpm/global/5/node_modules')).toBe('/home/u/.local/share/pnpm/global/5/node_modules')
    expect(globalNodeModules('yarn', 'warning something\n/home/u/.config/yarn/global\n')).toBe('/home/u/.config/yarn/global/node_modules')
    expect(globalNodeModules('bun', '/home/u/.bun/install/global node_modules (3 installed)\n├── a@1.0.0\n')).toBe('/home/u/.bun/install/global/node_modules')
    expect(globalNodeModules('bun', '/opt/bun packages node_modules (1 installed)')).toBe('/opt/bun packages/node_modules')
    expect(globalNodeModules('npm', 'not a path')).toBeUndefined()
  })

  it('recognises an install inside the manager’s global node_modules', () => {
    const nodeModules = join(dir, 'lib', 'node_modules')
    const packageDir = installAt(nodeModules)
    expect(ownsInstall('npm', nodeModules, packageDir)).toBe(true)
    expect(ownsInstall('npm', join(dir, 'other', 'node_modules'), packageDir)).toBe(false)
  })

  it('recognises a pnpm global install that lives in pnpm’s store folder', () => {
    const global = join(dir, 'pnpm', 'global', '5')
    const stored = installAt(join(global, '.pnpm', '@reactivapp+cli@1.0.0', 'node_modules'))
    mkdirSync(join(global, 'node_modules', '@reactivapp'), {recursive: true})
    symlinkSync(stored, join(global, 'node_modules', CLI_PACKAGE))
    expect(ownsInstall('pnpm', join(global, 'node_modules'), stored)).toBe(true)
    expect(ownsInstall('npm', join(global, 'node_modules'), join(dir, 'elsewhere'))).toBe(false)
  })

  it('picks the manager whose global folder holds the running CLI and skips missing managers', () => {
    const yarnGlobal = join(dir, 'yarn', 'global')
    const packageDir = installAt(join(yarnGlobal, 'node_modules'))
    const calls: string[] = []
    const runner: Runner = command => {
      calls.push(command)
      if (command === 'npm') return ok(join(dir, 'npm', 'lib', 'node_modules'))
      if (command === 'yarn') return ok(yarnGlobal)
      return fail
    }

    expect(detectGlobalInstall(packageDir, runner)).toEqual({manager: 'yarn', nodeModules: join(yarnGlobal, 'node_modules')})
    expect(calls).toEqual(['npm', 'pnpm', 'yarn'])
    expect(detectGlobalInstall(join(dir, 'checkout'), runner)).toBeUndefined()
  })

  it('installs the exact version with each manager', () => {
    expect(installCommand('npm', '1.2.3')).toEqual(['npm', ['install', '--global', '@reactivapp/cli@1.2.3', '--loglevel', 'notice']])
    expect(formatCommand(installCommand('npm', '1.2.3'))).toBe('npm install --global @reactivapp/cli@1.2.3')
    expect(formatCommand(installCommand('pnpm', '1.2.3'))).toBe('pnpm add --global @reactivapp/cli@1.2.3')
    expect(formatCommand(installCommand('yarn', '1.2.3'))).toBe('yarn global add @reactivapp/cli@1.2.3')
    expect(formatCommand(installCommand('bun', '1.2.3'))).toBe('bun add --global @reactivapp/cli@1.2.3')
  })

  it('asks for the latest tag as plain text', () => {
    const calls: string[][] = []
    fetchLatestVersion((command, args) => {
      calls.push([command, ...args])
      return ok('0.12.0')
    })
    expect(calls[0]).toEqual(['npm', 'view', '@reactivapp/cli@latest', 'version', '--json=false', '--loglevel', 'notice'])
  })

  it('keeps the user’s npm configuration but not an inherited log level', () => {
    const env = selfUpdateEnv({NPM_CONFIG_USERCONFIG: '/home/u/.npmrc-custom', npm_config_loglevel: 'silly', PATH: '/bin'})
    expect(env).toEqual({NPM_CONFIG_USERCONFIG: '/home/u/.npmrc-custom', PATH: '/bin'})
  })

  it('reads the latest version and refuses anything that is not one', () => {
    expect(fetchLatestVersion(() => ok('0.12.0'))).toBe('0.12.0')
    expect(() => fetchLatestVersion(() => ok('<html>'))).toThrow(/latest @reactivapp\/cli version/)
    expect(() => fetchLatestVersion(() => ({status: 1, stdout: '', stderr: 'npm error code E404'}))).toThrow(/E404/)
  })

  it('reads the version now installed', () => {
    const nodeModules = join(dir, 'node_modules')
    installAt(nodeModules, '2.0.0')
    expect(installedVersion({manager: 'npm', nodeModules})).toBe('2.0.0')
    expect(installedVersion({manager: 'npm', nodeModules: join(dir, 'missing')})).toBeUndefined()
  })
})

describe('reactiv self-update', () => {
  let dir: string
  let env: NodeJS.ProcessEnv

  // A fake npm that answers `view @reactivapp/cli version` with FAKE_LATEST
  // and gives no global root, so the checkout is never taken for an install.
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'self-update-cli-')))
    const bin = join(dir, 'bin')
    mkdirSync(bin)
    for (const manager of ['npm', 'pnpm', 'yarn', 'bun']) {
      const script =
        manager === 'npm'
          ? '#!/bin/sh\nif [ "$1" = "view" ]; then echo "$FAKE_LATEST"; exit 0; fi\nexit 1\n'
          : '#!/bin/sh\nexit 1\n'
      writeFileSync(join(bin, manager), script)
      chmodSync(join(bin, manager), 0o755)
    }

    env = isolatedEnv(join(dir, 'home'), {PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`})
  })

  afterEach(() => rmSync(dir, {recursive: true, force: true}))

  it('says so when the installed version is the latest', async () => {
    const result = await runCli(['self-update'], {cwd: dir, env: {...env, FAKE_LATEST: '0.0.1'}})
    expect(result.code).toBe(0)
    expect(result.stdout).toMatch(/is the latest version/)
  })

  it('--check reports a newer version without installing', async () => {
    const result = await runCli(['self-update', '--check'], {cwd: dir, env: {...env, FAKE_LATEST: '999.0.0'}})
    expect(result.code).toBe(0)
    expect(result.stdout).toContain('reactiv 999.0.0 is available')
  })

  it('refuses to update a CLI that is not a global install and prints the commands', async () => {
    const result = await runCli(['self-update'], {cwd: dir, env: {...env, FAKE_LATEST: '999.0.0'}})
    expect(result.code).not.toBe(0)
    expect(result.errorText).toContain('cannot update itself')
    expect(result.errorText).toContain('pnpm add --global @reactivapp/cli@999.0.0')
  })

  it('fails clearly when the registry cannot be read', async () => {
    const result = await runCli(['self-update'], {cwd: dir, env: {...env, FAKE_LATEST: 'nonsense'}})
    expect(result.code).not.toBe(0)
    expect(result.errorText).toContain('could not read the latest @reactivapp/cli version')
  })
})
