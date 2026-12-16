import {spawnSync} from 'node:child_process'
import {existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach, beforeEach, describe, expect, it} from 'vitest'

import {binPath, isolatedEnv, runCli, type CliResult} from './helpers/fixtures'

const SOURCE = join('node_modules', '@reactivapp', 'mobile', 'skills')
const NO_NETWORK = join(__dirname, 'helpers', 'no-network.mjs')

const skillMd = (name: string, body = 'Use this skill when working on the project.'): string =>
  `---\nname: ${name}\ndescription: Fixture skill ${name}\n---\n\n${body}\n`

describe('skills add and skills remove', () => {
  let workDir: string
  let home: string
  let project: string
  let env: NodeJS.ProcessEnv

  const flat = (text: string): string => text.replace(/[│╭╮╰╯─]/g, ' ').replace(/\s+/g, ' ')
  const skills = (args: string[], options: {cwd?: string; env?: NodeJS.ProcessEnv} = {}): Promise<CliResult> =>
    runCli(['skills', ...args], {cwd: options.cwd ?? project, env: options.env ?? env})

  const ship = (name: string, files: Record<string, string> = {}): void => {
    const dir = join(project, SOURCE, name)
    mkdirSync(dir, {recursive: true})
    writeFileSync(join(dir, 'SKILL.md'), skillMd(name))
    for (const [file, content] of Object.entries(files)) {
      mkdirSync(join(dir, file, '..'), {recursive: true})
      writeFileSync(join(dir, file), content)
    }
  }
  const unship = (name: string): void => rmSync(join(project, SOURCE, name), {recursive: true, force: true})
  const list = (dir: string): string[] => (existsSync(join(project, dir)) ? readdirSync(join(project, dir)).sort() : [])
  const read = (file: string): string => readFileSync(join(project, file), 'utf8')
  const tree = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir, {recursive: true}).map(String).sort() : [])

  beforeEach(() => {
    workDir = realpathSync(mkdtempSync(join(tmpdir(), 'skills-')))
    home = join(workDir, 'home')
    mkdirSync(home)
    env = isolatedEnv(home)
    // Tool locations come from the fixture home only.
    for (const key of Object.keys(env)) if (/^(CLAUDE_CONFIG_DIR|[A-Z]+_HOME)$/.test(key)) delete env[key]
    project = join(workDir, 'acme')
    mkdirSync(join(project, 'node_modules', '@reactivapp', 'mobile'), {recursive: true})
    writeFileSync(join(project, 'reactiv.conf.js'), "module.exports = {appUuid: '3f1c9a2e-5b7d-4e8f-9a0b-1c2d3e4f5a6b', appName: 'acme'}\n")
    writeFileSync(join(project, 'node_modules', '@reactivapp', 'mobile', 'package.json'), '{"name": "@reactivapp/mobile", "version": "2612.4.1"}\n')
    ship('reactiv-components', {'references/props.md': 'props v1\n', 'old-notes.md': 'remove me later\n'})
    ship('reactiv-screens')
  })

  afterEach(() => rmSync(workDir, {recursive: true, force: true}))

  it('adds the skills for the tools named with --agent, as real copies, without touching the home folder or the network', async () => {
    const result = await skills(['add', '--agent', 'claude-code', '-a', 'codex'], {env: {...env, NODE_OPTIONS: `--import ${NO_NETWORK}`}})
    expect(result.stderr).not.toContain('NETWORK-OR-PROCESS-TRAP')
    expect(result.code).toBe(0)
    for (const dir of ['.claude/skills', '.agents/skills']) {
      expect(list(dir)).toEqual(['reactiv-components', 'reactiv-screens'])
      expect(read(`${dir}/reactiv-components/references/props.md`)).toBe('props v1\n')
      expect(read(`${dir}/reactiv-screens/SKILL.md`)).toBe(skillMd('reactiv-screens'))
    }
    expect(tree(home)).toEqual([])
    expect(existsSync(join(project, 'skills-lock.json'))).toBe(false)
    const out = flat(result.stdout)
    expect(out).toContain('.claude/skills: 2 skills (2 added, 0 updated, 0 removed)')
    expect(out).toContain('.agents/skills: 2 skills (2 added, 0 updated, 0 removed)')
    expect(out).toContain('Commit .agents/skills and .claude/skills')
    expect(out).toContain('reactiv app upgrade keeps them up to date')
  })

  it('with --yes, adds the skills for the tools detected on this machine', async () => {
    mkdirSync(join(home, '.cursor'))
    const result = await skills(['add', '--yes'])
    expect(result.code).toBe(0)
    expect(list('.agents/skills')).toEqual(['reactiv-components', 'reactiv-screens'])
    expect(existsSync(join(project, '.claude'))).toBe(false)
  })

  it('with --yes and no tool detected, adds the skills for Claude Code and the shared .agents/skills folder', async () => {
    const result = await skills(['add', '--non-interactive'])
    expect(result.code).toBe(0)
    expect(list('.claude/skills')).toEqual(['reactiv-components', 'reactiv-screens'])
    expect(list('.agents/skills')).toEqual(['reactiv-components', 'reactiv-screens'])
  })

  it('without a terminal and without --agent or --yes, fails on the first run and names both flags', async () => {
    const result = await skills(['add'])
    expect(result.code).not.toBe(0)
    expect(result.errorText).toContain('no terminal to ask which AI tools to add the skills for — pass --agent <id>')
    expect(result.errorText).toContain('--yes')
    expect(tree(join(project, '.claude'))).toEqual([])
    expect(existsSync(join(project, '.agents'))).toBe(false)
  })

  it('refuses an unknown tool id and names the valid ones', async () => {
    const result = await skills(['add', '--agent', 'not-a-tool'])
    expect(result.code).not.toBe(0)
    expect(result.errorText).toContain('unknown AI tool "not-a-tool" — pass one of:')
    expect(result.errorText).toContain('claude-code')
    expect(result.errorText).toContain('github-copilot')
  })

  it.skipIf(process.platform !== 'linux' || spawnSync('script', ['--version']).status !== 0)(
    'on a terminal, asks with the detected tools marked; numbers change the choice and Enter accepts',
    () => {
      mkdirSync(join(home, '.gemini'))
      // `script` gives the CLI a terminal; the answers arrive on it one by one.
      const command = `node ${binPath} skills add`
      const answers = `sleep 3; printf '2 3\\n'; sleep 2; printf '\\n'; sleep 3`
      const result = spawnSync('sh', ['-c', `(${answers}) | script -qec "${command}" /dev/null`], {cwd: project, env, encoding: 'utf8', timeout: 30_000})
      const out = result.stdout.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '')
      expect(out).toContain('Which AI tools should get the Reactiv skills?')
      expect(out).toMatch(/1\. \[x\] Gemini CLI\s+\.agents\/skills\s+\(detected\)/)
      expect(out).toMatch(/2\. \[ \] Claude Code\s+\.claude\/skills/)
      expect(out).toMatch(/2\. \[x\] Claude Code/)
      expect(out).toMatch(/1\. \[ \] Gemini CLI/)
      expect(out).toContain('Reactiv skills are up to date')
      expect(list('.claude/skills')).toEqual(['reactiv-components', 'reactiv-screens'])
      expect(list('.agents/skills')).toEqual(['reactiv-components', 'reactiv-screens'])
    },
  )

  it('on a later run asks nothing, updates every folder that holds Reactiv skills and leaves other skills byte for byte', async () => {
    expect((await skills(['add', '--agent', 'claude-code', '--agent', 'universal'])).code).toBe(0)
    const own = join(project, '.claude', 'skills', 'my-deploy-notes')
    mkdirSync(own)
    const ownSkill = Buffer.from('---\nname: my-deploy-notes\n---\nreactiv-components is mentioned here\n\u0000\u00ff')
    writeFileSync(join(own, 'SKILL.md'), ownSkill)
    writeFileSync(join(project, '.claude', 'skills', 'reactiv-components', 'local-edit.md'), 'edited by hand\n')

    unship('reactiv-screens')
    rmSync(join(project, SOURCE, 'reactiv-components', 'old-notes.md'))
    writeFileSync(join(project, SOURCE, 'reactiv-components', 'references', 'props.md'), 'props v2\n')
    ship('reactiv-navigation')

    const result = await skills(['add'])
    expect(result.code).toBe(0)
    for (const dir of ['.claude/skills', '.agents/skills']) {
      expect(list(dir).filter(name => name.startsWith('reactiv-'))).toEqual(['reactiv-components', 'reactiv-navigation'])
      expect(tree(join(project, dir, 'reactiv-components'))).toEqual(['SKILL.md', 'references', 'references/props.md'])
      expect(read(`${dir}/reactiv-components/references/props.md`)).toBe('props v2\n')
    }
    expect(readFileSync(join(own, 'SKILL.md')).equals(ownSkill)).toBe(true)
    expect(tree(own)).toEqual(['SKILL.md'])
    const out = flat(result.stdout)
    expect(out).toContain('.claude/skills: 2 skills (1 added, 1 updated, 1 removed)')
    expect(out).toContain('.agents/skills: 2 skills (1 added, 1 updated, 1 removed)')
    expect(out).not.toContain('Which AI tools')
  })

  it('--agent on a later run adds a tool next to the folders already in use', async () => {
    expect((await skills(['add', '--agent', 'claude-code'])).code).toBe(0)
    const result = await skills(['add', '--agent', 'cursor'])
    expect(result.code).toBe(0)
    expect(list('.claude/skills')).toEqual(['reactiv-components', 'reactiv-screens'])
    expect(list('.agents/skills')).toEqual(['reactiv-components', 'reactiv-screens'])
    expect(flat(result.stdout)).toContain('.claude/skills: 2 skills (0 added, 2 updated, 0 removed)')
  })

  it('takes only reactiv-* folders with a SKILL.md, never links, and copies regular files only', async () => {
    const outside = join(workDir, 'outside')
    mkdirSync(outside)
    writeFileSync(join(outside, 'SKILL.md'), skillMd('reactiv-linked'))
    writeFileSync(join(outside, 'secret.txt'), 'outside the source\n')
    symlinkSync(outside, join(project, SOURCE, 'reactiv-linked'))
    symlinkSync(join(outside, 'secret.txt'), join(project, SOURCE, 'reactiv-components', 'linked.txt'))
    ship('not-reactiv')
    ship('Reactiv-Upper')
    mkdirSync(join(project, SOURCE, 'reactiv-no-skill-md'))
    writeFileSync(join(project, SOURCE, 'reactiv-no-skill-md', 'README.md'), 'no SKILL.md here\n')
    writeFileSync(join(project, SOURCE, 'README.md'), 'not a skill\n')

    const result = await skills(['add', '--agent', 'claude-code'])
    expect(result.code).toBe(0)
    expect(list('.claude/skills')).toEqual(['reactiv-components', 'reactiv-screens'])
    expect(tree(join(project, '.claude', 'skills', 'reactiv-components'))).toEqual(['SKILL.md', 'old-notes.md', 'references', 'references/props.md'])
  })

  it('says to run npm install when the platform package is not installed', async () => {
    rmSync(join(project, 'node_modules'), {recursive: true, force: true})
    const result = await skills(['add', '--yes'])
    expect(result.code).not.toBe(0)
    expect(result.errorText).toContain('the platform package is not installed (node_modules/@reactivapp/mobile not found) — run npm install at the project root')
  })

  it('says to upgrade the platform when the installed package ships no skills', async () => {
    rmSync(join(project, SOURCE), {recursive: true, force: true})
    const missing = await skills(['add', '--yes'])
    expect(missing.code).not.toBe(0)
    expect(missing.errorText).toContain('the installed platform package ships no agent skills (no reactiv-* skill in node_modules/@reactivapp/mobile/skills) — move the project to a newer platform release with reactiv app upgrade')

    mkdirSync(join(project, SOURCE, 'something-else'), {recursive: true})
    const empty = await skills(['add', '--yes'])
    expect(empty.code).not.toBe(0)
    expect(empty.errorText).toContain('ships no agent skills')
  })

  it('remove deletes every reactiv-* skill, keeps the developer’s own skills, and succeeds when there is nothing left', async () => {
    expect((await skills(['add', '--agent', 'claude-code', '--agent', 'universal'])).code).toBe(0)
    mkdirSync(join(project, '.claude', 'skills', 'my-own'))
    writeFileSync(join(project, '.claude', 'skills', 'my-own', 'SKILL.md'), skillMd('my-own'))

    const result = await skills(['remove'], {env: {...env, NODE_OPTIONS: `--import ${NO_NETWORK}`}})
    expect(result.stderr).not.toContain('NETWORK-OR-PROCESS-TRAP')
    expect(result.code).toBe(0)
    expect(list('.claude/skills')).toEqual(['my-own'])
    expect(read('.claude/skills/my-own/SKILL.md')).toBe(skillMd('my-own'))
    expect(existsSync(join(project, '.agents', 'skills'))).toBe(false)
    const out = flat(result.stdout)
    expect(out).toContain('.claude/skills: removed reactiv-components, reactiv-screens')
    expect(out).toContain('.agents/skills: removed reactiv-components, reactiv-screens')

    const again = await skills(['remove'])
    expect(again.code).toBe(0)
    expect(flat(again.stdout)).toContain('No Reactiv skills to remove')
  })

  it('install is another name for add', async () => {
    const result = await skills(['install', '--agent', 'claude-code'])
    expect(result.code).toBe(0)
    expect(list('.claude/skills')).toEqual(['reactiv-components', 'reactiv-screens'])
  })

  it('both commands fail outside a project', async () => {
    for (const command of ['add', 'remove']) {
      const result = await skills([command], {cwd: workDir})
      expect(result.code).not.toBe(0)
      expect(result.errorText).toContain('not a Reactiv Plus project (reactiv.conf.js not found)')
    }
  })

  it('skills alone shows the topic help', async () => {
    const result = await skills([])
    expect(result.code).toBe(0)
    expect(result.stdout).toContain('skills add')
    expect(result.stdout).toContain('skills remove')
  })
})
