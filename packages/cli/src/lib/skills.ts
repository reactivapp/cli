// Agent skills for a Reactiv Plus project: copies the skills the installed
// platform package ships into the folders the developer's AI tools read.
// The tool table, detection and the copy itself come from the `skills`
// library (compiled into dist/skills.mjs and loaded on demand). Every skill
// folder the CLI installs gets a marker file with a hash of its contents, so
// the CLI only ever replaces or removes folders it installed and nobody has
// changed since. Which tools are in use is read from where those folders are.

import {createHash} from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type {AgentInfo, SkillsConfig} from 'skills' with {'resolution-mode': 'import'}

import type {Prompter} from './auth/prompt'

export const PLATFORM_PACKAGE_DIR = path.join('node_modules', '@reactivapp', 'mobile')
export const SKILLS_SOURCE_DIR = path.join(PLATFORM_PACKAGE_DIR, 'skills')
export const REACTIV_SKILL = /^reactiv-[a-z0-9]+(-[a-z0-9]+)*$/
/** Written into every skill folder the CLI installs. */
export const SKILL_MARKER = '.reactiv-skill.json'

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
  /** Skills the CLI installed that are in the folder afterwards and unchanged since (kept ones are not counted); 0 after a remove. */
  total: number
  added: string[]
  updated: string[]
  removed: string[]
  /** `reactiv-*` entries left exactly as they were. */
  kept: KeptSkill[]
}

/**
 * Why a `reactiv-*` entry was left alone: the CLI did not install it, it
 * changed since it was installed, or it is a copy or rename of a folder the
 * CLI installed under another name.
 */
export type KeptReason = 'not-installed' | 'changed' | 'moved'

export interface KeptSkill {
  name: string
  reason: KeptReason
  /** Whether the installed platform package ships a skill with this name. */
  shipped: boolean
}

type SkillState = 'unchanged' | KeptReason

interface SkillEntry {
  name: string
  state: SkillState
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
  // lstat: a skills folder that is itself a link is refused, like links inside it.
  const entries = fs.lstatSync(dir, {throwIfNoEntry: false})?.isDirectory() ? fs.readdirSync(dir, {withFileTypes: true}) : []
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
  `${folder.dir}: ${folder.total} skill${folder.total === 1 ? '' : 's'} (${folder.added.length} added, ${folder.updated.length} updated, ${folder.removed.length} removed${folder.kept.length > 0 ? `, ${folder.kept.length} left as ${folder.kept.length === 1 ? 'it is' : 'they are'}` : ''})`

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

/**
 * SHA-256 over a skill folder: every regular file but the marker, by sorted
 * relative path, each path and its bytes prefixed with their lengths.
 * Anything that is neither a folder nor a regular file (a link) gives no hash.
 */
const hashSkillFolder = (folder: string): string | undefined => {
  const files: string[] = []
  const walk = (relative: string): boolean => {
    for (const entry of fs.readdirSync(path.join(folder, relative), {withFileTypes: true})) {
      const file = relative ? `${relative}/${entry.name}` : entry.name
      if (file === SKILL_MARKER) continue
      if (entry.isDirectory()) {
        if (!walk(file)) return false
      } else if (entry.isFile()) files.push(file)
      else return false
    }
    return true
  }
  if (!walk('')) return undefined
  const hash = createHash('sha256')
  for (const file of files.sort()) {
    const name = Buffer.from(file, 'utf8')
    const content = fs.readFileSync(path.join(folder, file))
    hash.update(`${name.length}\n`).update(name).update(`${content.length}\n`).update(content)
  }
  return hash.digest('hex')
}

const writeMarker = (folder: string): void => {
  const sha256 = hashSkillFolder(folder)
  if (!sha256) throw new SkillsError(`${folder} holds a link after the install — run reactiv skills add again`)
  const note = 'Written by reactiv skills add. While the folder is unchanged, the CLI replaces it with the shipped version and removes it when that is no longer shipped.'
  fs.writeFileSync(path.join(folder, SKILL_MARKER), `${JSON.stringify({name: path.basename(folder), sha256, note}, null, 2)}\n`)
}

/** Unchanged: a real folder with a SKILL.md and a marker whose hash still matches. Anything else is not the CLI's to touch. */
const skillState = (folder: string): SkillState => {
  if (!fs.lstatSync(folder).isDirectory()) return 'not-installed'
  const marker = fs.lstatSync(path.join(folder, SKILL_MARKER), {throwIfNoEntry: false})
  if (!marker?.isFile()) return 'not-installed'
  let parsed: unknown
  try {
    parsed = JSON.parse(fs.readFileSync(path.join(folder, SKILL_MARKER), 'utf8'))
  } catch {
    return 'changed'
  }
  // A marker that is not a JSON object (for example `null`) reads like one that does not parse.
  if (typeof parsed !== 'object' || parsed === null) return 'changed'
  const recorded = parsed as {name?: unknown; sha256?: unknown}
  // The marker names the folder the CLI installed: a copy or a rename under another name is not the CLI's.
  if (typeof recorded.name === 'string' && recorded.name !== path.basename(folder)) return 'moved'
  if (typeof recorded.name !== 'string') return 'changed'
  const hasSkillMd = fs.lstatSync(path.join(folder, 'SKILL.md'), {throwIfNoEntry: false})?.isFile()
  // Both digests must exist: a marker without one never matches a folder that cannot be hashed.
  const current = hashSkillFolder(folder)
  return hasSkillMd && typeof recorded.sha256 === 'string' && current !== undefined && recorded.sha256 === current ? 'unchanged' : 'changed'
}

// Every reactiv-* entry in a tool folder, with its state. A plain file is not a skill and is left out.
const reactivEntriesIn = (dir: string): SkillEntry[] => {
  const entries = fs.statSync(dir, {throwIfNoEntry: false})?.isDirectory() ? fs.readdirSync(dir, {withFileTypes: true}) : []
  return entries
    .filter(entry => (entry.isDirectory() || entry.isSymbolicLink()) && REACTIV_SKILL.test(entry.name))
    .map(entry => ({name: entry.name, state: skillState(path.join(dir, entry.name))}))
    .sort((a, b) => a.name.localeCompare(b.name))
}

/** Folders the CLI installed (changed or not) mark a tool folder as in use. */
const installedByCli = (entries: SkillEntry[]): boolean => entries.some(entry => entry.state !== 'not-installed')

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

/** Tool folders that hold `reactiv-*` entries, with the entries in each, and those of them that lead outside the project. */
const findReactivEntries = async (projectRoot: string): Promise<{inside: Map<string, SkillEntry[]>; outside: OutsideFolder[]}> => {
  const inside = new Map<string, SkillEntry[]>()
  const outside: OutsideFolder[] = []
  for (const dir of (await skillsFolders()).keys()) {
    const folder = path.join(projectRoot, dir)
    if (!fs.statSync(folder, {throwIfNoEntry: false})?.isDirectory() || !fs.readdirSync(folder).some(name => REACTIV_SKILL.test(name))) continue
    const away = outsideProject(projectRoot, dir)
    if (away) {
      outside.push(away)
      continue
    }
    const names = reactivEntriesIn(folder)
    if (names.length === 0) continue
    inside.set(dir, names)
  }
  return {inside, outside}
}

/** Whether any tool folder in the project holds a skill the CLI installed. */
export const hasInstalledSkills = async (projectRoot: string): Promise<boolean> =>
  [...(await findReactivEntries(projectRoot)).inside.values()].some(installedByCli)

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
 * Adds or updates the Reactiv skills. Every tool folder that holds a skill
 * the CLI installed is updated; `agents` adds tools. Per folder, a shipped
 * skill that is missing is added, and one the CLI installed and nobody has
 * changed is replaced as a whole; one the CLI installed that is no longer
 * shipped is removed. Any other `reactiv-*` entry is left exactly as it is and
 * reported, and skills with other names are never read.
 */
export const addReactivSkills = async (projectRoot: string, agents: string[] = []): Promise<AddResult> => {
  const shipped = findShippedSkills(projectRoot)
  const {installSkills, resolveSource} = await library()
  const folders = await skillsFolders()
  const {inside: found, outside} = await findReactivEntries(projectRoot)
  const targets = new Set([...found].filter(([, entries]) => installedByCli(entries)).map(([dir]) => dir))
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

    const reports: FolderReport[] = []
    for (const dir of sorted(targets)) {
      const before = new Map(reactivEntriesIn(path.join(projectRoot, dir)).map(entry => [entry.name, entry.state]))
      // A plain file with a shipped skill's name is not ours to replace either.
      const plainFiles = names.filter(name => !before.has(name) && fs.lstatSync(path.join(projectRoot, dir, name), {throwIfNoEntry: false}))
      const kept: KeptSkill[] = [
        ...[...before].filter(([, state]) => state !== 'unchanged').map(([name, state]) => ({name, reason: state as KeptReason, shipped: names.includes(name)})),
        ...plainFiles.map(name => ({name, reason: 'not-installed' as const, shipped: true})),
      ].sort((a, b) => a.name.localeCompare(b.name))
      const removed = [...before].filter(([name, state]) => state === 'unchanged' && !names.includes(name)).map(([name]) => name)
      const writable = names.filter(name => !plainFiles.includes(name) && (!before.has(name) || before.get(name) === 'unchanged'))

      deleteSkills(projectRoot, dir, removed)
      if (writable.length > 0) {
        const agent = agentForFolder(dir, folders.get(dir) ?? [])
        const result = await installSkills(source, {cwd: projectRoot, config: CONFIG, ...CONFIG, agents: [agent], skills: writable})
        if (result.failed.length > 0) {
          throw new SkillsError(`could not write ${result.failed.map(failure => `${failure.skill} for ${failure.agent} (${failure.message})`).join(', ')}`)
        }
        for (const name of writable) {
          const folder = path.join(projectRoot, dir, name)
          // The library must have written every skill asked for, as a real folder.
          if (!fs.lstatSync(folder, {throwIfNoEntry: false})?.isDirectory()) throw new SkillsError(`${dir}/${name} was not written — run reactiv skills add again`)
          writeMarker(folder)
        }
      }
      reports.push({
        dir,
        total: reactivEntriesIn(path.join(projectRoot, dir)).filter(entry => entry.state === 'unchanged').length,
        added: writable.filter(name => !before.has(name)),
        updated: writable.filter(name => before.has(name)),
        removed,
        kept,
      })
    }
    return {folders: reports, outside}
  } finally {
    fs.rmSync(staging, {recursive: true, force: true})
  }
}

/**
 * Removes every skill the CLI installed and nobody has changed, from every
 * tool folder in the project. Any other `reactiv-*` entry is left as it is and
 * reported; a skills folder is removed only when nothing else is left in it.
 */
export const removeReactivSkills = async (projectRoot: string): Promise<RemoveResult> => {
  const {inside: before, outside} = await findReactivEntries(projectRoot)
  const reports: FolderReport[] = []
  for (const [dir, entries] of before) {
    const removed = entries.filter(entry => entry.state === 'unchanged').map(entry => entry.name)
    deleteSkills(projectRoot, dir, removed)
    const kept = entries.filter(entry => entry.state !== 'unchanged').map(entry => ({name: entry.name, reason: entry.state as KeptReason, shipped: false}))
    reports.push({dir, total: 0, added: [], updated: [], removed, kept})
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

/** One line per kept entry: which folder, why it was left, and what to do. */
export const describeKept = (dir: string, skill: KeptSkill, command: 'add' | 'remove'): string => {
  const why = {
    changed: 'it changed since reactiv skills add installed it',
    moved: 'it is a copy or a renamed folder of a skill reactiv skills add installed under another name',
    'not-installed': 'reactiv skills add did not install it',
  }[skill.reason]
  const what =
    command === 'add' && skill.shipped
      ? 'to get the shipped version, delete the folder and run reactiv skills add again (with --agent <id> if it was the only Reactiv skill there)'
      : 'delete it by hand if you no longer need it'
  return `${dir}/${skill.name} was left as it is: ${why} — ${what}`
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
