import {execFileSync, spawn, spawnSync} from 'node:child_process'
import {existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {delimiter, join} from 'node:path'
import {afterEach, beforeEach, describe, expect, it} from 'vitest'

import {API_KEY, binPath, isolatedEnv, MERCHANT, meResponse, runCli, startMockVending, tokenResponse} from './helpers/fixtures'
import {buildTemplateTarball, installNpmShim} from './helpers/npm-shim'

const A = '2608.13.1'
const B = '2610.9.3'
const SKILLS_HINT = 'Add agent skills at any time: reactiv skills add'

const skillMd = (name: string, body = 'Use this skill when working on the project.'): string =>
  `---\nname: ${name}\ndescription: Fixture skill ${name}\n---\n\n${body}\n`

describe('the agent skills step in app init and app upgrade', () => {
  let workDir: string
  let mock: Awaited<ReturnType<typeof startMockVending>>
  let env: NodeJS.ProcessEnv
  let project: string

  const flat = (text: string): string => text.replace(/[│╭╮╰╯─]/g, ' ').replace(/\s*›\s*/g, ' ').replace(/\s+/g, ' ')
  const git = (args: string[]): string => execFileSync('git', args, {cwd: project, encoding: 'utf8', env}).trim()
  const list = (dir: string): string[] => (existsSync(join(project, dir)) ? readdirSync(join(project, dir)).sort() : [])

  /** A folder of skills for the fake platform package to ship; `names` maps a folder to the name in its SKILL.md. */
  const skillSet = (label: string, names: Record<string, string>, body?: string): string => {
    const dir = join(workDir, `skills-${label}`)
    for (const [folder, name] of Object.entries(names)) {
      mkdirSync(join(dir, folder), {recursive: true})
      writeFileSync(join(dir, folder, 'SKILL.md'), skillMd(name, body))
    }
    return dir
  }
  const ship = (dir: string | undefined): void => {
    env = {...env, FAKE_MOBILE_SKILLS: dir ?? ''}
  }

  const init = (args: string[] = []) => runCli(['app', 'init', '--app-uuid', MERCHANT.appUuid, '--path', workDir, ...args], {cwd: workDir, env})
  const upgrade = (args: string[] = []) => runCli(['app', 'upgrade', ...args], {cwd: project, env})

  beforeEach(async () => {
    workDir = realpathSync(mkdtempSync(join(tmpdir(), 'init-upgrade-')))
    mock = await startMockVending({
      'GET /v1/me': () => ({status: 200, body: meResponse()}),
      'POST /v1/tokens': () => ({status: 200, body: tokenResponse()}),
    })
    const templateDir = join(workDir, 'tpl')
    mkdirSync(templateDir)
    const shim = installNpmShim(workDir, buildTemplateTarball(templateDir))
    const home = join(workDir, 'home')
    mkdirSync(home)
    env = isolatedEnv(home, {
      ...shim.env,
      PATH: `${shim.binDir}${delimiter}${process.env.PATH ?? ''}`,
      REACTIV_VENDING_API_URL: mock.url,
      REACTIV_API_KEY: API_KEY,
      FAKE_MOBILE_LATEST: A,
      FAKE_MOBILE_VERSIONS: JSON.stringify([A, B]),
    })
    // AI tools are detected from the fixture home only.
    for (const key of Object.keys(env)) if (/^(CLAUDE_CONFIG_DIR|[A-Z]+_HOME)$/.test(key)) delete env[key]
    project = join(workDir, 'acme')
  })

  afterEach(async () => {
    await mock.close()
    rmSync(workDir, {recursive: true, force: true})
  })

  describe('app init', () => {
    it('with a platform package that ships no skills, asks and prints nothing about skills, even with --skills', async () => {
      for (const args of [[], ['--skills']]) {
        rmSync(project, {recursive: true, force: true})
        const result = await init(args)
        expect(result.code).toBe(0)
        expect(`${result.stdout}${result.stderr}`.toLowerCase()).not.toContain('skill')
        expect(git(['ls-files']).split('\n').filter(file => file.startsWith('.claude') || file.startsWith('.agents'))).toEqual([])
      }
    }, 120_000)

    it('without a terminal and without a flag, adds nothing and prints the hint', async () => {
      ship(skillSet('v1', {'reactiv-components': 'reactiv-components'}))
      const result = await init()
      expect(result.code).toBe(0)
      expect(result.stdout).toContain(SKILLS_HINT)
      expect(existsSync(join(project, '.claude'))).toBe(false)
      expect(existsSync(join(project, '.agents'))).toBe(false)
    }, 60_000)

    it('--no-skills adds nothing and prints the hint', async () => {
      ship(skillSet('v1', {'reactiv-components': 'reactiv-components'}))
      const result = await init(['--no-skills'])
      expect(result.code).toBe(0)
      expect(result.stdout).toContain(SKILLS_HINT)
      expect(existsSync(join(project, '.claude'))).toBe(false)
    }, 60_000)

    it('--agent adds the skills before the initial commit', async () => {
      ship(skillSet('v1', {'reactiv-components': 'reactiv-components', 'reactiv-screens': 'reactiv-screens'}))
      const result = await init(['--agent', 'claude-code'])
      expect(result.code).toBe(0)
      expect(git(['ls-files', '.claude'])).toBe(['.claude/skills/reactiv-components/.reactiv-skill.json', '.claude/skills/reactiv-components/SKILL.md', '.claude/skills/reactiv-screens/.reactiv-skill.json', '.claude/skills/reactiv-screens/SKILL.md'].join('\n'))
      expect(git(['status', '--porcelain'])).toBe('')
      expect(git(['rev-list', '--count', 'HEAD'])).toBe('1')
      expect(existsSync(join(project, '.agents'))).toBe(false)
      expect(flat(result.stdout)).toContain('agent skills: .claude/skills')
      expect(result.stdout).not.toContain(SKILLS_HINT)
    }, 60_000)

    it('--skills without a terminal adds the skills for the detected tools', async () => {
      ship(skillSet('v1', {'reactiv-components': 'reactiv-components'}))
      mkdirSync(join(workDir, 'home', '.cursor'))
      const result = await init(['--skills'])
      expect(result.code).toBe(0)
      expect(list('.agents/skills')).toEqual(['reactiv-components'])
      expect(existsSync(join(project, '.claude'))).toBe(false)
      expect(git(['ls-files', '.agents'])).toBe('.agents/skills/reactiv-components/.reactiv-skill.json\n.agents/skills/reactiv-components/SKILL.md')
    }, 60_000)

    it('refuses an unknown --agent, and --agent with --no-skills, before anything is created', async () => {
      ship(skillSet('v1', {'reactiv-components': 'reactiv-components'}))
      const unknown = await init(['--agent', 'not-a-tool'])
      expect(unknown.code).not.toBe(0)
      expect(flat(unknown.errorText)).toContain('unknown AI tool "not-a-tool" — pass one of:')
      const conflict = await init(['--no-skills', '--agent', 'claude-code'])
      expect(conflict.code).not.toBe(0)
      expect(flat(conflict.errorText)).toContain('--agent cannot be combined with --no-skills')
      expect(existsSync(project)).toBe(false)
      expect(mock.requests).toEqual([])
    }, 60_000)

    it('still scaffolds and commits when the skills step fails, with a warning, the hint and no skill folders', async () => {
      // The SKILL.md names a different skill than its folder, so the copy finds nothing to install.
      ship(skillSet('broken', {'reactiv-components': 'reactiv-other'}))
      const result = await init(['--agent', 'claude-code'])
      expect(result.code).toBe(0)
      expect(flat(result.stderr)).toContain('the agent skills were not added (the installed platform package ships no agent skills')
      expect(flat(result.stderr)).toContain(SKILLS_HINT)
      expect(existsSync(join(project, '.claude'))).toBe(false)
      expect(git(['status', '--porcelain'])).toBe('')
      expect(git(['rev-list', '--count', 'HEAD'])).toBe('1')
    }, 60_000)

    // `script` gives the CLI a terminal; the answers arrive on it one by one. Asynchronous, so the mock API keeps answering.
    // An answer of the form {run} is a shell command run at that point instead, like an editor touching the new project.
    const onTerminal = (answers: Array<string | {run: string}>): Promise<string> =>
      new Promise((resolve, reject) => {
        const command = `node ${binPath} app init --app-uuid ${MERCHANT.appUuid} --path ${workDir}`
        const feed = answers.map(answer => (typeof answer === 'string' ? `sleep 5; printf '${answer}\\n'` : answer.run)).join('; ')
        const child = spawn('sh', ['-c', `(${feed}; sleep 5) | script -qec "${command}" /dev/null`], {cwd: workDir, env})
        let out = ''
        child.stdout.on('data', chunk => (out += chunk))
        child.on('error', reject)
        child.on('close', () => resolve(out.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '')))
      })
    const hasScript = process.platform === 'linux' && spawnSync('script', ['--version']).status === 0

    it.skipIf(!hasScript)('on a terminal, asks first; Enter goes on to the tool question', async () => {
      ship(skillSet('v1', {'reactiv-components': 'reactiv-components'}))
      mkdirSync(join(workDir, 'home', '.claude'))
      const out = await onTerminal(['', ''])
      expect(out).toContain('Add Reactiv agent skills for your AI coding tool? (Y/n)')
      expect(out).toContain('Which AI tools should get the Reactiv skills?')
      expect(out).toMatch(/1\. \[x\] Claude Code\s+\.claude\/skills\s+\(detected\)/)
      expect(git(['ls-files', '.claude'])).toBe('.claude/skills/reactiv-components/.reactiv-skill.json\n.claude/skills/reactiv-components/SKILL.md')
    }, 60_000)

    it.skipIf(!hasScript)('on a terminal, n skips the skills and prints the hint', async () => {
      ship(skillSet('v1', {'reactiv-components': 'reactiv-components'}))
      const out = await onTerminal(['n'])
      expect(out).toContain('Add Reactiv agent skills for your AI coding tool? (Y/n)')
      expect(out).toContain(SKILLS_HINT)
      expect(out).not.toContain('Which AI tools')
      expect(existsSync(join(project, '.claude'))).toBe(false)
      expect(existsSync(join(project, '.agents'))).toBe(false)
    }, 60_000)

    it.skipIf(!hasScript)('on a terminal, a failed tool question removes nothing from the project', async () => {
      ship(skillSet('v1', {'reactiv-components': 'reactiv-components'}))
      const sentinel = join(project, '.editor-state')
      const bad = Array.from({length: 5}, () => `sleep 1; printf 'x\\n'`).join('; ')
      const out = await onTerminal(['', {run: `sleep 5; touch ${sentinel}; ${bad}`}])
      expect(out).toContain('Which AI tools should get the Reactiv skills?')
      expect(out).toContain('the agent skills were not added (no AI tool was chosen')
      expect(existsSync(sentinel)).toBe(true)
      expect(existsSync(join(project, '.claude'))).toBe(false)
    }, 60_000)

    it.skipIf(!hasScript)('on a terminal, a failed install removes only what the install wrote', async () => {
      ship(skillSet('v1', {'reactiv-components': 'reactiv-components'}))
      mkdirSync(join(workDir, 'home', '.claude'))
      const sentinel = join(project, '.editor-state')
      // While the question is up: an editor file, and a .agents/skills that is a file, so writing the shared folder fails.
      const prepare = `sleep 5; touch ${sentinel}; mkdir ${join(project, '.agents')}; printf 'mine\\n' > ${join(project, '.agents', 'skills')}`
      const out = await onTerminal(['', {run: prepare}, '1 2', ''])
      expect(out).toContain('the agent skills were not added')
      expect(existsSync(sentinel)).toBe(true)
      expect(readFileSync(join(project, '.agents', 'skills'), 'utf8')).toBe('mine\n')
      expect(existsSync(join(project, '.claude'))).toBe(false)
      expect(git(['ls-files', '.claude', '.agents'])).toBe('.agents/skills')
    }, 60_000)
  })

  describe('app upgrade', () => {
    const scaffoldWith = async (args: string[]): Promise<void> => {
      expect((await init(args)).code).toBe(0)
      env = {...env, FAKE_MOBILE_LATEST: B}
    }

    it('updates the skills already in the project and reports each folder in the summary', async () => {
      ship(skillSet('v1', {'reactiv-components': 'reactiv-components', 'reactiv-screens': 'reactiv-screens'}))
      await scaffoldWith(['--agent', 'claude-code', '--agent', 'universal'])
      ship(skillSet('v2', {'reactiv-components': 'reactiv-components', 'reactiv-navigation': 'reactiv-navigation'}, 'Version two.'))
      const result = await upgrade()
      expect(result.code).toBe(0)
      for (const dir of ['.claude/skills', '.agents/skills']) {
        expect(list(dir)).toEqual(['reactiv-components', 'reactiv-navigation'])
        expect(readFileSync(join(project, dir, 'reactiv-components', 'SKILL.md'), 'utf8')).toContain('Version two.')
      }
      const out = flat(result.stdout)
      expect(out).toContain('agent skills .claude/skills: 2 skills (1 added, 1 updated, 1 removed)')
      expect(out).toContain('agent skills .agents/skills: 2 skills (1 added, 1 updated, 1 removed)')
      expect(out.indexOf('agent skills .claude/skills')).toBeGreaterThan(out.indexOf('Running the project typecheck'))
    }, 120_000)

    it('leaves a developer’s own reactiv-* folder and a hand-edited installed skill as they are, and names both', async () => {
      ship(skillSet('v1', {'reactiv-components': 'reactiv-components', 'reactiv-screens': 'reactiv-screens'}))
      await scaffoldWith(['--agent', 'claude-code', '--agent', 'universal'])
      const custom = join(project, '.agents', 'skills', 'reactiv-custom')
      mkdirSync(custom)
      writeFileSync(join(custom, 'notes.md'), 'my own notes\n')
      const edited = join(project, '.claude', 'skills', 'reactiv-screens', 'SKILL.md')
      writeFileSync(edited, 'edited by hand\n')
      ship(skillSet('v2', {'reactiv-components': 'reactiv-components', 'reactiv-screens': 'reactiv-screens'}, 'Version two.'))

      const result = await upgrade()
      expect(result.code).toBe(0)
      expect(readFileSync(join(custom, 'notes.md'), 'utf8')).toBe('my own notes\n')
      expect(readdirSync(custom)).toEqual(['notes.md'])
      expect(readFileSync(edited, 'utf8')).toBe('edited by hand\n')
      for (const dir of ['.claude/skills', '.agents/skills']) {
        expect(readFileSync(join(project, dir, 'reactiv-components', 'SKILL.md'), 'utf8')).toContain('Version two.')
      }
      expect(readFileSync(join(project, '.agents', 'skills', 'reactiv-screens', 'SKILL.md'), 'utf8')).toContain('Version two.')
      const warnings = flat(result.stderr)
      expect(warnings).toContain('.agents/skills/reactiv-custom was left as it is: reactiv skills add did not install it')
      expect(warnings).toContain('.claude/skills/reactiv-screens was left as it is: it changed since reactiv skills add installed it')
      const out = flat(result.stdout)
      expect(out).toContain('agent skills .agents/skills: 2 skills (0 added, 2 updated, 0 removed, 1 left as it is)')
      expect(out).toContain('agent skills .claude/skills: 1 skill (0 added, 1 updated, 0 removed, 1 left as it is)')
    }, 120_000)

    it('leaves a copy of an installed skill, marker included, byte for byte and names it as a copy', async () => {
      ship(skillSet('v1', {'reactiv-components': 'reactiv-components', 'reactiv-screens': 'reactiv-screens'}))
      await scaffoldWith(['--agent', 'claude-code'])
      const skillsDir = join(project, '.claude', 'skills')
      execFileSync('cp', ['-r', join(skillsDir, 'reactiv-components'), join(skillsDir, 'reactiv-backup')])
      const backup = join(skillsDir, 'reactiv-backup')
      const snapshot = (): Record<string, string> =>
        Object.fromEntries(
          readdirSync(backup, {recursive: true})
            .map(String)
            .sort()
            .map(file => [file, statSync(join(backup, file)).isFile() ? readFileSync(join(backup, file), 'base64') : 'folder']),
        )
      const before = snapshot()
      expect(Object.keys(before)).toEqual(['.reactiv-skill.json', 'SKILL.md'])
      ship(skillSet('v2', {'reactiv-components': 'reactiv-components', 'reactiv-screens': 'reactiv-screens'}, 'Version two.'))

      const result = await upgrade()
      expect(result.code).toBe(0)
      expect(snapshot()).toEqual(before)
      for (const name of ['reactiv-components', 'reactiv-screens']) expect(readFileSync(join(skillsDir, name, 'SKILL.md'), 'utf8')).toContain('Version two.')
      expect(flat(result.stderr)).toContain(
        '.claude/skills/reactiv-backup was left as it is: it is a copy or a renamed folder of a skill reactiv skills add installed under another name',
      )
      expect(flat(result.stdout)).toContain('agent skills .claude/skills: 2 skills (0 added, 2 updated, 0 removed, 1 left as it is)')
    }, 120_000)

    it('--no-skills leaves the skills as they are', async () => {
      ship(skillSet('v1', {'reactiv-components': 'reactiv-components', 'reactiv-screens': 'reactiv-screens'}))
      await scaffoldWith(['--agent', 'claude-code'])
      ship(skillSet('v2', {'reactiv-navigation': 'reactiv-navigation'}))
      const result = await upgrade(['--no-skills'])
      expect(result.code).toBe(0)
      expect(list('.claude/skills')).toEqual(['reactiv-components', 'reactiv-screens'])
      expect(result.stdout).not.toContain('agent skills')
    }, 120_000)

    it('after a failed typecheck, lists the skill updates and a rollback that keeps --no-skills', async () => {
      ship(skillSet('v1', {'reactiv-components': 'reactiv-components'}))
      await scaffoldWith(['--agent', 'claude-code'])
      ship(skillSet('v2', {'reactiv-components': 'reactiv-components'}, 'Version two.'))
      env = {...env, FAKE_TYPECHECK_FAIL_ON: B}
      const refreshed = await upgrade()
      expect(refreshed.code).not.toBe(0)
      const error = flat(refreshed.errorText)
      expect(error).toContain('agent skills .claude/skills: 1 skill (0 added, 1 updated, 0 removed)')
      expect(error.indexOf('agent skills .claude/skills')).toBeLessThan(error.indexOf(`To undo the upgrade instead: reactiv app upgrade --to ${A}`))
      expect(error).not.toContain('--no-skills')

      // Back to A, keeping the skills as they are, then up again with --no-skills.
      env = {...env, FAKE_TYPECHECK_FAIL_ON: ''}
      expect((await upgrade(['--to', A, '--no-skills'])).code).toBe(0)
      env = {...env, FAKE_TYPECHECK_FAIL_ON: B}
      const kept = await upgrade(['--no-skills'])
      expect(kept.code).not.toBe(0)
      const keptError = flat(kept.errorText)
      expect(keptError).toContain(`To undo the upgrade instead: reactiv app upgrade --to ${A} --no-skills`)
      expect(keptError).not.toContain('agent skills')
    }, 120_000)

    it('with skills in the project and a package that ships none, changes and prints nothing about skills', async () => {
      ship(skillSet('v1', {'reactiv-components': 'reactiv-components'}))
      await scaffoldWith(['--agent', 'claude-code'])
      ship(undefined)
      const result = await upgrade()
      expect(result.code).toBe(0)
      expect(`${result.stdout}${result.stderr}`.toLowerCase()).not.toContain('skill')
      expect(list('.claude/skills')).toEqual(['reactiv-components'])
      expect(git(['status', '--porcelain', '.claude'])).toBe('')
    }, 120_000)

    it('without skills in the project, prints one hint when the new package ships skills and nothing when it ships none', async () => {
      await scaffoldWith([])
      ship(skillSet('v2', {'reactiv-components': 'reactiv-components'}))
      const hinted = await upgrade()
      expect(hinted.code).toBe(0)
      expect(hinted.stdout.split('\n').filter(line => line.includes('skill'))).toEqual(['Add agent skills: reactiv skills add'])
      expect(existsSync(join(project, '.claude'))).toBe(false)

      ship(undefined)
      const quiet = await upgrade()
      expect(quiet.code).toBe(0)
      expect(`${quiet.stdout}${quiet.stderr}`.toLowerCase()).not.toContain('skill')
    }, 120_000)

    it('updates the folders inside the project and warns about a tool folder that leads outside it', async () => {
      ship(skillSet('v1', {'reactiv-components': 'reactiv-components'}))
      await scaffoldWith(['--agent', 'claude-code'])
      const away = join(workDir, 'elsewhere')
      mkdirSync(join(away, 'reactiv-components'), {recursive: true})
      writeFileSync(join(away, 'reactiv-components', 'SKILL.md'), skillMd('reactiv-components', 'Outside.'))
      mkdirSync(join(project, '.agents'))
      symlinkSync(away, join(project, '.agents', 'skills'))
      ship(skillSet('v2', {'reactiv-components': 'reactiv-components'}, 'Version two.'))
      const result = await upgrade()
      expect(result.code).toBe(0)
      expect(flat(result.stderr)).toContain(`skipped .agents/skills leads to ${away}, outside the project`)
      expect(readFileSync(join(project, '.claude', 'skills', 'reactiv-components', 'SKILL.md'), 'utf8')).toContain('Version two.')
      expect(readFileSync(join(away, 'reactiv-components', 'SKILL.md'), 'utf8')).toContain('Outside.')
      expect(flat(result.stdout)).toContain('agent skills .claude/skills: 1 skill (0 added, 1 updated, 0 removed)')
    }, 120_000)

    it('still upgrades when the skills step fails, with one warning', async () => {
      ship(skillSet('v1', {'reactiv-components': 'reactiv-components'}))
      await scaffoldWith(['--agent', 'claude-code'])
      ship(skillSet('broken', {'reactiv-components': 'reactiv-other'}))
      const result = await upgrade()
      expect(result.code).toBe(0)
      expect(flat(result.stderr)).toContain('the agent skills were not updated (the installed platform package ships no agent skills')
      expect(flat(result.stdout)).toContain(`Upgraded to @reactivapp/mobile@${B}`)
      expect(list('.claude/skills')).toEqual(['reactiv-components'])
    }, 120_000)
  })
})
