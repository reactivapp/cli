import {spawnSync} from 'node:child_process'
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Linter} from 'eslint'
import {afterAll, describe, expect, it} from 'vitest'

const binPath = join(__dirname, '..', 'bin', 'run')
const requiredMajor = Number.parseInt(
  (JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8')) as {engines: {node: string}}).engines.node.replace(/^\D+/, ''),
  10,
)

// Preloaded with --require: makes bin/run see an older (or given) Node version.
const workDir = mkdtempSync(join(tmpdir(), 'node-version-'))
const fakeVersion = (version: string): string => {
  const preload = join(workDir, `node-${version}.cjs`)
  writeFileSync(preload, `Object.defineProperty(process, 'versions', {value: {...process.versions, node: ${JSON.stringify(version)}}})\n`)
  return preload
}

const run = (version: string, args: string[]) =>
  spawnSync('node', ['--require', fakeVersion(version), binPath, ...args], {encoding: 'utf8'})

afterAll(() => rmSync(workDir, {recursive: true, force: true}))

describe('bin/run Node version check', () => {
  it('reads the required major from engines.node', () => {
    expect(Number.isInteger(requiredMajor)).toBe(true)
  })

  it('refuses an older Node with one line naming both versions', () => {
    const result = run('18.20.4', ['--version'])
    expect(result.status).toBe(1)
    expect(result.stdout).toBe('')
    expect(result.stderr).toBe(`The Reactiv CLI needs Node.js ${requiredMajor} or newer; this is Node.js 18.20.4.\n`)
  })

  it('refuses the major just below the requirement', () => {
    const result = run(`${requiredMajor - 1}.99.0`, ['--version'])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain(`needs Node.js ${requiredMajor} or newer`)
  })

  it('runs on the required major', () => {
    const result = run(`${requiredMajor}.0.0`, ['--version'])
    expect(result.status).toBe(0)
    expect(result.stderr).not.toContain('needs Node.js')
  })

  it('is written in ES5, so an old Node can parse it', () => {
    const messages = new Linter().verify(readFileSync(binPath, 'utf8'), {
      languageOptions: {ecmaVersion: 5, sourceType: 'script'},
    })
    expect(messages.filter(message => message.fatal)).toEqual([])
  })
})
