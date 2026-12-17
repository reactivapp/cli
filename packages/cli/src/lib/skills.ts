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
  /** Tool folders left alone because they lead outside the project. */
  outside: OutsideFolder[]
}

export interface RemoveResult {
  folders: FolderReport[]
  outside: OutsideFolder[]
}

export interface OutsideFolder {
  dir: string
  /** Where the folder really is. */
  realPath: string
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

// Skills are folders (or links to them); a plain file with a skill-like name is not one and is left alone.
const reactivSkillsIn = (dir: string): string[] => {
  const entries = fs.statSync(dir, {throwIfNoEntry: false})?.isDirectory() ? fs.readdirSync(dir, {withFileTypes: true}) : []
  return sorted(entries.filter(entry => (entry.isDirectory() || entry.isSymbolicLink()) && REACTIV_SKILL.test(entry.name)).map(entry => entry.name))
}

/**
 * Where a tool folder really is, following links in it and in its parents.
 * A folder that does not exist yet is placed by its nearest existing parent.
 */
const realPathOf = (projectRoot: string, dir: string): string => {
  let existing = path.join(projectRoot, dir)
  const rest: string[] = []
  while (!fs.existsSync(existing)) {
    rest.unshift(path.basename(existing))
    existing = path.dirname(existing)
  }
  return path.join(fs.realpathSync(existing), ...rest)
}

/** The CLI writes and deletes only inside the project: a tool folder that leads elsewhere through a link is left alone. */
const outsideProject = (projectRoot: string, dir: string): OutsideFolder | undefined => {
  const root = fs.realpathSync(projectRoot)
  const realPath = realPathOf(projectRoot, dir)
  return realPath.startsWith(root + path.sep) ? undefined : {dir, realPath}
}

/** Tool folders that already hold Reactiv skills, with the skills in each, and those of them that lead outside the project. */
export const findInstalledSkills = async (projectRoot: string): Promise<{inside: Map<string, string[]>; outside: OutsideFolder[]}> => {
  const inside = new Map<string, string[]>()
  const outside: OutsideFolder[] = []
  for (const dir of (await skillsFolders()).keys()) {
    const names = reactivSkillsIn(path.join(projectRoot, dir))
    if (names.length === 0) continue
    const away = outsideProject(projectRoot, dir)
    if (away) outside.push(away)
    else inside.set(dir, names)
  }
  return {inside, outside}
}

// Deletes the named skill folders (or links) in one tool folder. Only reactiv-* names reach this.
const deleteSkills = (projectRoot: string, dir: string, names: string[]): void => {
  for (const name of names) {
    if (!REACTIV_SKILL.test(name)) throw new Error(`refusing to delete ${name}: not a reactiv-* skill`)
    fs.rmSync(path.join(projectRoot, dir, name), {recursive: true, force: true})
  }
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
 * a `reactiv-*` skill that is no longer shipped is removed. `reactiv-` is a
 * reserved prefix; skills whose name does not start with it are never read,
 * changed or removed.
 */
export const addReactivSkills = async (projectRoot: string, agents: string[] = []): Promise<AddResult> => {
  const shipped = findShippedSkills(projectRoot)
  const {installSkills, resolveSource} = await library()
  const folders = await skillsFolders()
  const {inside: before, outside} = await findInstalledSkills(projectRoot)
  const targets = new Set(before.keys())
  for (const id of await validateAgents(agents)) {
    const dir = [...folders].find(([, list]) => list.some(agent => agent.id === id))?.[0] ?? id
    const away = outsideProject(projectRoot, dir)
    if (away) {
      if (!outside.some(folder => folder.dir === dir)) outside.push(away)
    } else targets.add(dir)
  }
  if (targets.size === 0) {
    if (outside.length > 0) throw new SkillsError(`no tool folder inside the project to write to: ${outside.map(describeOutside).join('; ')}`)
    throw new SkillsError('no AI tool to add the skills for — pass --agent <id>, for example --agent claude-code')
  }

  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'reactiv-skills-'))
  try {
    for (const name of shipped.names) copyRegularFiles(path.join(shipped.dir, name), path.join(staging, name))
    const source = await resolveSource(staging, {cwd: projectRoot, config: CONFIG})
    // A SKILL.md can name its skill differently from its folder; only skills whose name is their folder's are taken.
    const names = sorted(source.skills.filter(skill => skill.path === skill.name && shipped.names.includes(skill.name)).map(skill => skill.name))
    if (names.length === 0) throw noShippedSkills()

    // A file where a shipped skill's folder belongs is not ours to replace: stop before anything is written.
    const blocked = [...targets].flatMap(dir =>
      names.map(name => path.join(dir, name)).filter(entry => {
        const stats = fs.lstatSync(path.join(projectRoot, entry), {throwIfNoEntry: false})
        return stats !== undefined && !stats.isDirectory() && !stats.isSymbolicLink()
      }),
    )
    if (blocked.length > 0) {
      throw new SkillsError(`${blocked.join(', ')} ${blocked.length === 1 ? 'is a file' : 'are files'} where a Reactiv skill folder goes — move or rename ${blocked.length === 1 ? 'it' : 'them'}, then run reactiv skills add again`)
    }
    for (const [dir, had] of before) deleteSkills(projectRoot, dir, had.filter(name => !names.includes(name)))
    const agentIds = [...targets].map(dir => agentForFolder(dir, folders.get(dir) ?? []))
    const result = await installSkills(source, {cwd: projectRoot, config: CONFIG, ...CONFIG, agents: agentIds, skills: names})
    if (result.failed.length > 0) {
      throw new SkillsError(`could not write ${result.failed.map(failure => `${failure.skill} for ${failure.agent} (${failure.message})`).join(', ')}`)
    }

    const reports: FolderReport[] = []
    for (const dir of sorted(targets)) {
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
    return {folders: reports, outside}
  } finally {
    fs.rmSync(staging, {recursive: true, force: true})
  }
}

/**
 * Removes every `reactiv-*` skill from every tool folder in the project.
 * Other skills are left alone; a skills folder is removed only when nothing
 * else is left in it.
 */
export const removeReactivSkills = async (projectRoot: string): Promise<RemoveResult> => {
  const {inside: before, outside} = await findInstalledSkills(projectRoot)
  const reports: FolderReport[] = []
  for (const [dir, had] of before) {
    deleteSkills(projectRoot, dir, had)
    reports.push({dir, total: 0, added: [], updated: [], removed: had})
  }
  // An emptied skills folder goes too, unless it is a link or another tool folder is the same directory.
  const realPaths = [...before.keys()].map(dir => realPathOf(projectRoot, dir))
  for (const [index, dir] of [...before.keys()].entries()) {
    const folder = path.join(projectRoot, dir)
    const shared = realPaths.filter(realPath => realPath === realPaths[index]).length > 1
    if (!shared && fs.lstatSync(folder, {throwIfNoEntry: false})?.isDirectory() && fs.readdirSync(folder).length === 0) fs.rmdirSync(folder)
  }
  return {folders: reports, outside}
}

export const describeOutside = (folder: OutsideFolder): string =>
  `${folder.dir} leads to ${folder.realPath}, outside the project, and the CLI only writes inside the project`

/**
 * Asks which tools to add the skills for, as a numbered list with the
 * detected tools marked. Enter accepts the marked ones; typed numbers replace
 * the choice.
 */
export const askForAgents = async (prompter: Prompter, choices: ToolChoice[], print: (line: string) => void): Promise<string[]> => {
  const width = Math.max(...choices.map(choice => choice.name.length))
  let chosen = choices.filter(choice => choice.detected)
  // Only answers that cannot be used count toward the limit, so a valid choice can always be confirmed.
  for (let invalid = 0; invalid < 5; ) {
    print('Which AI tools should get the Reactiv skills?')
    choices.forEach((choice, index) =>
      print(`  ${String(index + 1).padStart(2)}. [${chosen.includes(choice) ? 'x' : ' '}] ${choice.name.padEnd(width)}  ${choice.dir}${choice.detected ? '  (detected)' : ''}`),
    )
    const answer = (await prompter.line(`Press Enter to accept the marked tools, or type their numbers (for example: 1 3): `)).trim()
    if (answer === '') {
      if (chosen.length > 0) return chosen.map(choice => choice.id)
      print('Nothing is marked yet: type the numbers of the tools to add the skills for.')
      invalid++
      continue
    }
    const picks = answer.split(/[\s,]+/).map(Number)
    if (picks.every(pick => Number.isInteger(pick) && pick >= 1 && pick <= choices.length)) chosen = [...new Set(picks)].map(pick => choices[pick - 1])
    else {
      print(`Type numbers from 1 to ${choices.length}, separated by spaces.`)
      invalid++
    }
  }
  throw new SkillsError('no AI tool was chosen — run reactiv skills add again, or pass --agent <id>')
}
