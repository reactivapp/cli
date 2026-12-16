// Agent skills for a Reactiv Plus project: copies the skills the installed
// platform package ships into the folders the developer's AI tools read.
// The tool table, detection and the copy itself come from the `skills`
// library (compiled into dist/skills.mjs and loaded on demand). The CLI keeps
// no state of its own: which tools are in use is read from where Reactiv
// skills already are.

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type {AgentInfo, SkillsConfig} from 'skills' with {'resolution-mode': 'import'}

import type {Prompter} from './auth/prompt'

export const PLATFORM_PACKAGE_DIR = path.join('node_modules', '@reactivapp', 'mobile')
export const SKILLS_SOURCE_DIR = path.join(PLATFORM_PACKAGE_DIR, 'skills')
export const REACTIV_SKILL = /^reactiv-[a-z0-9]+(-[a-z0-9]+)*$/

// Shown in the first-run question after the detected tools.
const COMMON_AGENTS = ['claude-code', 'codex', 'cursor', 'github-copilot', 'gemini-cli']
// `--yes` when no tool is detected: Claude Code, plus the shared folder most other tools read.
const FALLBACK_AGENTS = ['claude-code', 'universal']
const SHARED_AGENT = 'universal'

// Project scope, real copies, no lock file, no telemetry: the library then
// works on local folders only.
const CONFIG: SkillsConfig = {scope: 'project', mode: 'copy', lockfile: false, telemetry: false, duplicates: 'error', symlinks: 'reject'}

const library = () => import('skills')

export class SkillsError extends Error {}

export interface FolderReport {
  /** Skills folder, relative to the project root. */
  dir: string
  /** Reactiv skills in the folder afterwards. */
  total: number
  added: string[]
  updated: string[]
  removed: string[]
}

export interface AddResult {
  folders: FolderReport[]
  /** Tools the library skipped because the project has no folder of theirs. */
  skipped: {agent: string; dir: string}[]
}

export interface ToolChoice {
  id: string
  name: string
  dir: string
  detected: boolean
}

const sorted = (names: Iterable<string>): string[] => [...names].sort()

/** The shipped skills: `reactiv-*` folders (not links) with a SKILL.md file. Anything else is ignored. */
export const findShippedSkills = (projectRoot: string): {dir: string; names: string[]} => {
  if (!fs.existsSync(path.join(projectRoot, PLATFORM_PACKAGE_DIR, 'package.json'))) {
    throw new SkillsError(
      `the platform package is not installed (${PLATFORM_PACKAGE_DIR} not found) — run npm install at the project root, then run reactiv skills add again`,
    )
  }
  const dir = path.join(projectRoot, SKILLS_SOURCE_DIR)
  const names: string[] = []
  const entries = fs.statSync(dir, {throwIfNoEntry: false})?.isDirectory() ? fs.readdirSync(dir, {withFileTypes: true}) : []
  for (const entry of entries) {
    const usable =
      entry.isDirectory() && REACTIV_SKILL.test(entry.name) && fs.lstatSync(path.join(dir, entry.name, 'SKILL.md'), {throwIfNoEntry: false})?.isFile()
    if (usable) names.push(entry.name)
  }
  if (names.length === 0) throw noShippedSkills()
  return {dir, names: sorted(names)}
}

/** Whether the installed platform package ships Reactiv skills; never throws. */
export const shipsSkills = (projectRoot: string): boolean => {
  try {
    findShippedSkills(projectRoot)
    return true
  } catch {
    return false
  }
}

/** One line per folder: how many skills it holds and what changed. */
export const describeFolder = (folder: FolderReport): string =>
  `${folder.dir}: ${folder.total} skill${folder.total === 1 ? '' : 's'} (${folder.added.length} added, ${folder.updated.length} updated, ${folder.removed.length} removed)`

/** Why a tool was skipped, and what to do. */
export const skippedLine = (skip: {agent: string; dir: string}): string =>
  `${skip.agent}: the project has no ${skip.dir.split('/')[0]} folder — create it, then run reactiv skills add --agent ${skip.agent}`

const noShippedSkills = (): SkillsError =>
  new SkillsError(
    `the installed platform package ships no agent skills (no reactiv-* skill in ${SKILLS_SOURCE_DIR}) — move the project to a newer platform release with reactiv app upgrade, then run reactiv skills add again`,
  )

// Regular files and folders only: links are never followed, so nothing outside the source is read.
const copyRegularFiles = (from: string, to: string): void => {
  fs.mkdirSync(to, {recursive: true})
  for (const entry of fs.readdirSync(from, {withFileTypes: true})) {
    if (entry.isDirectory()) copyRegularFiles(path.join(from, entry.name), path.join(to, entry.name))
    else if (entry.isFile()) fs.copyFileSync(path.join(from, entry.name), path.join(to, entry.name))
  }
}

/** Every skills folder a supported tool reads, relative to the project root. */
const skillsFolders = async (): Promise<Map<string, AgentInfo[]>> => {
  const {getSupportedAgents} = await library()
  const folders = new Map<string, AgentInfo[]>()
  for (const agent of getSupportedAgents()) folders.set(agent.projectSkillsDir, [...(folders.get(agent.projectSkillsDir) ?? []), agent])
  return folders
}

const reactivSkillsIn = (dir: string): string[] => {
  const entries = fs.statSync(dir, {throwIfNoEntry: false})?.isDirectory() ? fs.readdirSync(dir) : []
  return sorted(entries.filter(name => REACTIV_SKILL.test(name)))
}

/** Tool folders that already hold Reactiv skills, with the skills in each. */
export const findInstalledSkills = async (projectRoot: string): Promise<Map<string, string[]>> => {
  const found = new Map<string, string[]>()
  for (const dir of (await skillsFolders()).keys()) {
    const names = reactivSkillsIn(path.join(projectRoot, dir))
    if (names.length > 0) found.set(dir, names)
  }
  return found
}

/** The tool to install for so that a folder is written: the shared folder's own id, else the first tool that reads it. */
const agentForFolder = (dir: string, agents: AgentInfo[]): string =>
  agents.some(agent => agent.id === SHARED_AGENT) ? SHARED_AGENT : (agents.find(agent => !agent.universal) ?? agents[0]).id

/** Checks tool ids against the library's table; an unknown id names the valid ones. */
export const validateAgents = async (ids: string[]): Promise<string[]> => {
  const {getSupportedAgents} = await library()
  const known = getSupportedAgents().map(agent => agent.id)
  const unknown = ids.filter(id => !known.includes(id))
  if (unknown.length > 0) {
    throw new SkillsError(`unknown AI tool ${unknown.map(id => `"${id}"`).join(', ')} — pass one of: ${sorted(known).join(', ')}`)
  }
  return [...new Set(ids)]
}

/** Tools found on this machine or in the project; Claude Code and the shared folder when none is. */
export const detectedOrDefaultAgents = async (projectRoot: string): Promise<string[]> => {
  const {detectAgents} = await library()
  const {agents} = await detectAgents({cwd: projectRoot, config: CONFIG})
  return agents.length > 0 ? agents.map(agent => agent.id) : FALLBACK_AGENTS
}

/** The first-run choices: the detected tools (marked), then the common ones. */
export const toolChoices = async (projectRoot: string): Promise<ToolChoice[]> => {
  const {detectAgents, getSupportedAgents} = await library()
  const detected = (await detectAgents({cwd: projectRoot, config: CONFIG})).agents
  const common = getSupportedAgents().filter(agent => COMMON_AGENTS.includes(agent.id) && !detected.some(found => found.id === agent.id))
  common.sort((a, b) => COMMON_AGENTS.indexOf(a.id) - COMMON_AGENTS.indexOf(b.id))
  return [
    ...detected.map(agent => ({id: agent.id, name: agent.name, dir: agent.projectSkillsDir, detected: true})),
    ...common.map(agent => ({id: agent.id, name: agent.name, dir: agent.projectSkillsDir, detected: false})),
  ]
}

/**
 * Adds or updates the Reactiv skills. Every tool folder that already holds
 * Reactiv skills is updated; `agents` adds tools. Per folder, a shipped skill
 * that is missing is added, one that is present is replaced as a whole, and
 * a `reactiv-*` skill that is no longer shipped is removed. Skills whose name
 * does not start with `reactiv-` are never read, changed or removed.
 */
export const addReactivSkills = async (projectRoot: string, agents: string[] = []): Promise<AddResult> => {
  const shipped = findShippedSkills(projectRoot)
  const {installSkills, removeSkills, resolveSource} = await library()
  const folders = await skillsFolders()
  const before = await findInstalledSkills(projectRoot)
  const targets = new Set([...[...before.keys()].map(dir => agentForFolder(dir, folders.get(dir) ?? [])), ...(await validateAgents(agents))])
  if (targets.size === 0) throw new SkillsError('no AI tool to add the skills for — pass --agent <id>, for example --agent claude-code')

  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'reactiv-skills-'))
  try {
    for (const name of shipped.names) copyRegularFiles(path.join(shipped.dir, name), path.join(staging, name))
    const source = await resolveSource(staging, {cwd: projectRoot, config: CONFIG})
    // A SKILL.md can name its skill differently from its folder; only skills whose name is their folder's are taken.
    const names = sorted(source.skills.filter(skill => skill.path === skill.name && shipped.names.includes(skill.name)).map(skill => skill.name))
    if (names.length === 0) throw noShippedSkills()

    const stale = sorted(new Set([...before.values()].flat().filter(name => !names.includes(name))))
    if (stale.length > 0) {
      const removal = await removeSkills(stale, {cwd: projectRoot, config: CONFIG, lockfile: false, telemetry: false})
      if (removal.failed.length > 0) throw new SkillsError(`could not remove ${removal.failed.map(failure => `${failure.skill} (${failure.message})`).join(', ')}`)
    }
    const result = await installSkills(source, {cwd: projectRoot, config: CONFIG, ...CONFIG, agents: [...targets], skills: names})
    if (result.failed.length > 0) {
      throw new SkillsError(`could not write ${result.failed.map(failure => `${failure.skill} for ${failure.agent} (${failure.message})`).join(', ')}`)
    }

    const agentDir = (id: string): string => [...folders].find(([, list]) => list.some(agent => agent.id === id))?.[0] ?? id
    const written = new Set(result.installed.map(target => path.relative(projectRoot, path.dirname(target.path)).split(path.sep).join('/')))
    const reports: FolderReport[] = []
    for (const dir of sorted(new Set([...before.keys(), ...written]))) {
      const now = reactivSkillsIn(path.join(projectRoot, dir))
      // The folder must hold exactly the shipped skills now; anything else means the library did not do what was asked.
      if (now.join() !== names.join()) throw new SkillsError(`${dir} does not hold the shipped skills after the update (found: ${now.join(', ') || 'none'}) — run reactiv skills add again`)
      const had = before.get(dir) ?? []
      reports.push({
        dir,
        total: now.length,
        added: names.filter(name => !had.includes(name)),
        updated: names.filter(name => had.includes(name)),
        removed: had.filter(name => !names.includes(name)),
      })
    }
    const skipped = [...new Set(result.skipped.map(skip => skip.agent))].map(agent => ({agent, dir: agentDir(agent)}))
    if (reports.length === 0) throw new SkillsError(`no skills were added — ${skipped.map(skippedLine).join('; ')}`)
    return {folders: reports, skipped}
  } finally {
    fs.rmSync(staging, {recursive: true, force: true})
  }
}

/**
 * Removes every `reactiv-*` skill from every tool folder in the project.
 * Other skills are left alone; a skills folder is removed only when nothing
 * else is left in it.
 */
export const removeReactivSkills = async (projectRoot: string): Promise<FolderReport[]> => {
  const before = await findInstalledSkills(projectRoot)
  if (before.size === 0) return []
  const {removeSkills} = await library()
  const names = sorted(new Set([...before.values()].flat()))
  const removal = await removeSkills(names, {cwd: projectRoot, config: CONFIG, lockfile: false, telemetry: false})
  if (removal.failed.length > 0) throw new SkillsError(`could not remove ${removal.failed.map(failure => `${failure.skill} (${failure.message})`).join(', ')}`)
  const reports: FolderReport[] = []
  for (const [dir, had] of before) {
    const folder = path.join(projectRoot, dir)
    const left = reactivSkillsIn(folder)
    if (left.length > 0) throw new SkillsError(`could not remove ${left.join(', ')} from ${dir} — remove those folders by hand`)
    if (fs.readdirSync(folder).length === 0) fs.rmdirSync(folder)
    reports.push({dir, total: 0, added: [], updated: [], removed: had})
  }
  return reports
}

/**
 * Asks which tools to add the skills for, as a numbered list with the
 * detected tools marked. Enter accepts the marked ones; typed numbers replace
 * the choice.
 */
export const askForAgents = async (prompter: Prompter, choices: ToolChoice[], print: (line: string) => void): Promise<string[]> => {
  const width = Math.max(...choices.map(choice => choice.name.length))
  let chosen = choices.filter(choice => choice.detected)
  for (let attempt = 0; attempt < 5; attempt++) {
    print('Which AI tools should get the Reactiv skills?')
    choices.forEach((choice, index) =>
      print(`  ${String(index + 1).padStart(2)}. [${chosen.includes(choice) ? 'x' : ' '}] ${choice.name.padEnd(width)}  ${choice.dir}${choice.detected ? '  (detected)' : ''}`),
    )
    const answer = (await prompter.line(`Press Enter to accept the marked tools, or type their numbers (for example: 1 3): `)).trim()
    if (answer === '') {
      if (chosen.length > 0) return chosen.map(choice => choice.id)
      print('Nothing is marked yet: type the numbers of the tools to add the skills for.')
      continue
    }
    const picks = answer.split(/[\s,]+/).map(Number)
    if (picks.every(pick => Number.isInteger(pick) && pick >= 1 && pick <= choices.length)) chosen = [...new Set(picks)].map(pick => choices[pick - 1])
    else print(`Type numbers from 1 to ${choices.length}, separated by spaces.`)
  }
  throw new SkillsError('no AI tool was chosen — run reactiv skills add again, or pass --agent <id>')
}
