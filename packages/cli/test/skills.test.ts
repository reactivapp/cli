import {spawnSync} from 'node:child_process'
import {cpSync, existsSync, mkdirSync, renameSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach, beforeEach, describe, expect, it} from 'vitest'

import type {Prompter} from '../src/lib/auth/prompt'
import {askForAgents} from '../src/lib/skills'
import {binPath, isolatedEnv, runCli, type CliResult} from './helpers/fixtures'

const SOURCE = join('node_modules', '@reactivapp', 'mobile', 'skills')
const NO_NETWORK = join(__dirname, 'helpers', 'no-network.mjs')

// Single-quoted for sh, so a path with spaces or quotes stays one argument.
const shellQuote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`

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
      const command = `node ${shellQuote(binPath)} skills add`
      const answers = `sleep 3; printf '2 3\\n'; sleep 2; printf '\\n'; sleep 3`
      const result = spawnSync('sh', ['-c', `(${answers}) | script -qec ${shellQuote(command)} /dev/null`], {cwd: project, env, encoding: 'utf8', timeout: 30_000})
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

    unship('reactiv-screens')
    rmSync(join(project, SOURCE, 'reactiv-components', 'old-notes.md'))
    writeFileSync(join(project, SOURCE, 'reactiv-components', 'references', 'props.md'), 'props v2\n')
    ship('reactiv-navigation')

    const result = await skills(['add'])
    expect(result.code).toBe(0)
    for (const dir of ['.claude/skills', '.agents/skills']) {
      expect(list(dir).filter(name => name.startsWith('reactiv-'))).toEqual(['reactiv-components', 'reactiv-navigation'])
      expect(tree(join(project, dir, 'reactiv-components'))).toEqual(['.reactiv-skill.json', 'SKILL.md', 'references', 'references/props.md'])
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
    expect(tree(join(project, '.claude', 'skills', 'reactiv-components'))).toEqual(['.reactiv-skill.json', 'SKILL.md', 'old-notes.md', 'references', 'references/props.md'])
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

  it('adds, updates and removes in a tool folder that is not a dot folder (OpenClaw reads skills/)', async () => {
    expect((await skills(['add', '--agent', 'openclaw'])).code).toBe(0)
    expect(list('skills')).toEqual(['reactiv-components', 'reactiv-screens'])
    mkdirSync(join(project, 'skills', 'team-notes'))
    writeFileSync(join(project, 'skills', 'team-notes', 'SKILL.md'), skillMd('team-notes'))

    unship('reactiv-screens')
    const update = await skills(['add'])
    expect(update.code).toBe(0)
    expect(list('skills')).toEqual(['reactiv-components', 'team-notes'])
    expect(flat(update.stdout)).toContain('skills: 1 skill (0 added, 1 updated, 1 removed)')

    const removal = await skills(['remove'])
    expect(removal.code).toBe(0)
    expect(list('skills')).toEqual(['team-notes'])
    expect(read('skills/team-notes/SKILL.md')).toBe(skillMd('team-notes'))
  })

  it('never writes or deletes through a tool folder that links outside the project, and says so', async () => {
    const shared = join(workDir, 'shared-skills')
    mkdirSync(join(shared, 'reactiv-old'), {recursive: true})
    writeFileSync(join(shared, 'reactiv-old', 'SKILL.md'), skillMd('reactiv-old'))
    mkdirSync(join(project, '.claude'))
    symlinkSync(shared, join(project, '.claude', 'skills'))
    const untouched = tree(shared)

    const add = await skills(['add', '--agent', 'claude-code', '--agent', 'codex'])
    expect(add.code).toBe(0)
    expect(list('.agents/skills')).toEqual(['reactiv-components', 'reactiv-screens'])
    expect(tree(shared)).toEqual(untouched)
    expect(flat(add.stderr)).toContain(`.claude/skills leads to ${shared}, outside the project, and the CLI only writes inside the project`)

    const onlyOutside = await skills(['add', '--agent', 'claude-code'], {cwd: project})
    expect(onlyOutside.code).toBe(0)
    rmSync(join(project, '.agents'), {recursive: true, force: true})
    const nothingInside = await skills(['add', '--agent', 'claude-code'])
    expect(nothingInside.code).not.toBe(0)
    expect(nothingInside.errorText).toContain('no tool folder inside the project to write to: .claude/skills leads to')

    expect((await skills(['add', '--agent', 'codex'])).code).toBe(0)
    const removal = await skills(['remove'])
    expect(removal.code).toBe(0)
    expect(existsSync(join(project, '.agents', 'skills'))).toBe(false)
    expect(tree(shared)).toEqual(untouched)
    expect(flat(removal.stderr)).toContain('.claude/skills leads to')
  })

  it('works through a tool folder that links to another folder inside the project', async () => {
    mkdirSync(join(project, '.agents', 'skills'), {recursive: true})
    mkdirSync(join(project, '.claude'))
    symlinkSync(join('..', '.agents', 'skills'), join(project, '.claude', 'skills'))

    expect((await skills(['add', '--agent', 'claude-code', '--agent', 'codex'])).code).toBe(0)
    expect(list('.agents/skills')).toEqual(['reactiv-components', 'reactiv-screens'])
    unship('reactiv-screens')
    const update = await skills(['add'])
    expect(update.code).toBe(0)
    expect(list('.claude/skills')).toEqual(['reactiv-components'])

    const removal = await skills(['remove'])
    expect(removal.code).toBe(0)
    expect(list('.agents/skills')).toEqual([])
    expect(list('.claude/skills')).toEqual([])
  })

  it('leaves a plain file with a skill-like name alone, in add and in remove', async () => {
    expect((await skills(['add', '--agent', 'codex'])).code).toBe(0)
    writeFileSync(join(project, '.agents', 'skills', 'reactiv-notes'), 'my own notes\n')
    unship('reactiv-screens')

    const update = await skills(['add'])
    expect(update.code).toBe(0)
    expect(list('.agents/skills')).toEqual(['reactiv-components', 'reactiv-notes'])
    expect(flat(update.stdout)).toContain('.agents/skills: 1 skill (0 added, 1 updated, 1 removed)')

    const removal = await skills(['remove'])
    expect(removal.code).toBe(0)
    expect(flat(removal.stdout)).toContain('.agents/skills: removed reactiv-components')
    expect(list('.agents/skills')).toEqual(['reactiv-notes'])
    expect(read('.agents/skills/reactiv-notes')).toBe('my own notes\n')
  })

  it('leaves a plain file where a shipped skill folder goes as it is, and says so', async () => {
    mkdirSync(join(project, '.agents', 'skills'), {recursive: true})
    writeFileSync(join(project, '.agents', 'skills', 'reactiv-components'), 'not a folder\n')

    const result = await skills(['add', '--agent', 'codex'])
    expect(result.code).toBe(0)
    expect(read('.agents/skills/reactiv-components')).toBe('not a folder\n')
    expect(list('.agents/skills')).toEqual(['reactiv-components', 'reactiv-screens'])
    expect(flat(result.stderr)).toContain('.agents/skills/reactiv-components was left as it is: reactiv skills add did not install it')
  })

  it('marks every skill it installs with a hash of the folder, and a second add replaces them all again', async () => {
    expect((await skills(['add', '--agent', 'claude-code'])).code).toBe(0)
    const marker = JSON.parse(read('.claude/skills/reactiv-components/.reactiv-skill.json'))
    expect(marker.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(marker.name).toBe('reactiv-components')

    const again = await skills(['add'])
    expect(again.code).toBe(0)
    expect(flat(again.stdout)).toContain('.claude/skills: 2 skills (0 added, 2 updated, 0 removed)')
    expect(again.stderr).not.toContain('left as it is')
    expect(JSON.parse(read('.claude/skills/reactiv-components/.reactiv-skill.json')).sha256).toBe(marker.sha256)
  })

  it('leaves a reactiv-* folder it did not install exactly as it is, in add and in remove, and reports it', async () => {
    const custom = join(project, '.agents', 'skills', 'reactiv-custom')
    mkdirSync(custom, {recursive: true})
    writeFileSync(join(custom, 'notes.md'), 'my notes\n')

    const add = await skills(['add', '--agent', 'codex'])
    expect(add.code).toBe(0)
    expect(tree(custom)).toEqual(['notes.md'])
    expect(readFileSync(join(custom, 'notes.md'), 'utf8')).toBe('my notes\n')
    const out = flat(add.stdout)
    expect(out).toContain('.agents/skills: 2 skills (2 added, 0 updated, 0 removed, 1 left as it is)')
    expect(flat(add.stderr)).toContain('.agents/skills/reactiv-custom was left as it is: reactiv skills add did not install it — delete it by hand if you no longer need it')

    const removal = await skills(['remove'])
    expect(removal.code).toBe(0)
    expect(list('.agents/skills')).toEqual(['reactiv-custom'])
    expect(tree(custom)).toEqual(['notes.md'])
    expect(flat(removal.stderr)).toContain('.agents/skills/reactiv-custom was left as it is')
  })

  it('a folder of its own that the CLI did not install does not count as a tool folder in use', async () => {
    mkdirSync(join(project, '.agents', 'skills', 'reactiv-custom'), {recursive: true})
    writeFileSync(join(project, '.agents', 'skills', 'reactiv-custom', 'notes.md'), 'my notes\n')
    const result = await skills(['add'])
    expect(result.code).not.toBe(0)
    expect(result.errorText).toContain('no terminal to ask which AI tools to add the skills for')
  })

  it('keeps an installed skill that was edited locally, on add and on remove, and removes the rest', async () => {
    expect((await skills(['add', '--agent', 'claude-code'])).code).toBe(0)
    writeFileSync(join(project, '.claude', 'skills', 'reactiv-components', 'SKILL.md'), skillMd('reactiv-components', 'Edited by the team.'))
    writeFileSync(join(project, SOURCE, 'reactiv-components', 'references', 'props.md'), 'props v2\n')

    const add = await skills(['add'])
    expect(add.code).toBe(0)
    expect(read('.claude/skills/reactiv-components/SKILL.md')).toBe(skillMd('reactiv-components', 'Edited by the team.'))
    expect(read('.claude/skills/reactiv-components/references/props.md')).toBe('props v1\n')
    expect(flat(add.stdout)).toContain('.claude/skills: 1 skill (0 added, 1 updated, 0 removed, 1 left as it is)')
    expect(flat(add.stderr)).toContain(
      '.claude/skills/reactiv-components was left as it is: it changed since reactiv skills add installed it — to get the shipped version, delete the folder and run reactiv skills add again',
    )

    // An unchanged installed skill that is no longer shipped still goes; the edited one stays even when it is no longer shipped.
    unship('reactiv-screens')
    unship('reactiv-components')
    ship('reactiv-navigation')
    const update = await skills(['add'])
    expect(update.code).toBe(0)
    expect(list('.claude/skills')).toEqual(['reactiv-components', 'reactiv-navigation'])

    const removal = await skills(['remove'])
    expect(removal.code).toBe(0)
    expect(list('.claude/skills')).toEqual(['reactiv-components'])
    expect(read('.claude/skills/reactiv-components/SKILL.md')).toBe(skillMd('reactiv-components', 'Edited by the team.'))
    expect(flat(removal.stdout)).toContain('.claude/skills: removed reactiv-navigation')
    expect(flat(removal.stderr)).toContain('.claude/skills/reactiv-components was left as it is: it changed since reactiv skills add installed it')
  })

  it('never counts a marker without a digest as a match, even when the folder cannot be hashed', async () => {
    const folder = join(project, '.claude', 'skills', 'reactiv-components')
    mkdirSync(folder, {recursive: true})
    writeFileSync(join(folder, 'SKILL.md'), skillMd('reactiv-components', 'Kept by the team.'))
    writeFileSync(join(folder, '.reactiv-skill.json'), '{}\n')
    symlinkSync(join('..', '..', '..', 'reactiv.conf.js'), join(folder, 'linked.js'))
    const untouched = tree(folder)

    const add = await skills(['add', '--agent', 'claude-code'])
    expect(add.code).toBe(0)
    expect(tree(folder)).toEqual(untouched)
    expect(read('.claude/skills/reactiv-components/SKILL.md')).toBe(skillMd('reactiv-components', 'Kept by the team.'))
    expect(flat(add.stderr)).toContain('.claude/skills/reactiv-components was left as it is: it changed since reactiv skills add installed it')
    expect(flat(add.stderr)).toContain('(with --agent <id> if it was the only Reactiv skill there)')

    const removal = await skills(['remove'])
    expect(removal.code).toBe(0)
    expect(tree(folder)).toEqual(untouched)
    expect(list('.claude/skills')).toEqual(['reactiv-components'])
  })

  it('leaves a copy of an installed skill under another name alone, in add and in remove', async () => {
    expect((await skills(['add', '--agent', 'claude-code'])).code).toBe(0)
    const backup = join(project, '.claude', 'skills', 'reactiv-backup')
    cpSync(join(project, '.claude', 'skills', 'reactiv-screens'), backup, {recursive: true})
    const untouched = tree(backup)
    writeFileSync(join(project, SOURCE, 'reactiv-components', 'references', 'props.md'), 'props v2\n')

    const add = await skills(['add'])
    expect(add.code).toBe(0)
    expect(tree(backup)).toEqual(untouched)
    expect(read('.claude/skills/reactiv-components/references/props.md')).toBe('props v2\n')
    expect(flat(add.stdout)).toContain('.claude/skills: 2 skills (0 added, 2 updated, 0 removed, 1 left as it is)')
    expect(flat(add.stderr)).toContain(
      '.claude/skills/reactiv-backup was left as it is: it is a copy or a renamed folder of a skill reactiv skills add installed under another name — delete it by hand if you no longer need it',
    )

    const removal = await skills(['remove'])
    expect(removal.code).toBe(0)
    expect(list('.claude/skills')).toEqual(['reactiv-backup'])
    expect(tree(backup)).toEqual(untouched)
    expect(flat(removal.stdout)).toContain('.claude/skills: removed reactiv-components, reactiv-screens')
  })

  it('leaves an installed skill that was renamed to another reactiv-* name alone', async () => {
    expect((await skills(['add', '--agent', 'claude-code'])).code).toBe(0)
    const renamed = join(project, '.claude', 'skills', 'reactiv-screens-old')
    renameSync(join(project, '.claude', 'skills', 'reactiv-screens'), renamed)
    const untouched = tree(renamed)
    unship('reactiv-screens')

    const add = await skills(['add'])
    expect(add.code).toBe(0)
    expect(list('.claude/skills')).toEqual(['reactiv-components', 'reactiv-screens-old'])
    expect(tree(renamed)).toEqual(untouched)
    expect(flat(add.stderr)).toContain('.claude/skills/reactiv-screens-old was left as it is: it is a copy or a renamed folder')

    expect((await skills(['remove'])).code).toBe(0)
    expect(list('.claude/skills')).toEqual(['reactiv-screens-old'])
  })

  it('keeps a folder whose marker is not a JSON object as changed, without crashing', async () => {
    expect((await skills(['add', '--agent', 'claude-code'])).code).toBe(0)
    const folder = join(project, '.claude', 'skills', 'reactiv-screens')
    writeFileSync(join(folder, '.reactiv-skill.json'), 'null\n')
    const untouched = tree(folder)

    const add = await skills(['add'])
    expect(add.code).toBe(0)
    expect(tree(folder)).toEqual(untouched)
    expect(read('.claude/skills/reactiv-screens/.reactiv-skill.json')).toBe('null\n')
    expect(flat(add.stderr)).toContain('.claude/skills/reactiv-screens was left as it is: it changed since reactiv skills add installed it')

    const removal = await skills(['remove'])
    expect(removal.code).toBe(0)
    expect(list('.claude/skills')).toEqual(['reactiv-screens'])
    expect(tree(folder)).toEqual(untouched)
    expect(flat(removal.stdout)).toContain('.claude/skills: removed reactiv-components')
  })

  it('refuses a skills folder in the platform package that is a link', async () => {
    const elsewhere = join(workDir, 'elsewhere')
    mkdirSync(join(elsewhere, 'reactiv-linked'), {recursive: true})
    writeFileSync(join(elsewhere, 'reactiv-linked', 'SKILL.md'), skillMd('reactiv-linked'))
    rmSync(join(project, SOURCE), {recursive: true, force: true})
    symlinkSync(elsewhere, join(project, SOURCE))
    const result = await skills(['add', '--agent', 'claude-code'])
    expect(result.code).not.toBe(0)
    expect(result.errorText).toContain('ships no agent skills')
    expect(existsSync(join(project, '.claude'))).toBe(false)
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

describe('the first-run question', () => {
  const choices = [
    {id: 'claude-code', name: 'Claude Code', dir: '.claude/skills', detected: false},
    {id: 'codex', name: 'Codex', dir: '.agents/skills', detected: false},
  ]
  const answering = (answers: string[]): Prompter => ({interactive: true, line: async () => answers.shift() ?? '', hidden: async () => ''})

  it('lets a valid choice be confirmed after several answers it could not use', async () => {
    const prompter = answering(['x', '9', '', 'one', '2', ''])
    expect(await askForAgents(prompter, choices, () => undefined)).toEqual(['codex'])
  })

  it('gives up after five answers it could not use', async () => {
    await expect(askForAgents(answering(['x', 'x', 'x', 'x', 'x', '1', '']), choices, () => undefined)).rejects.toThrow('no AI tool was chosen')
  })
})
