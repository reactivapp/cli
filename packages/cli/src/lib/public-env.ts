import * as fs from 'node:fs'
import * as path from 'node:path'
import ts from 'typescript'

import {errorCode, writeFileAtomic} from './auth/files.js'
import {SOURCE_EXTENSIONS} from './imports.js'
import {LIBRARY_SOURCE_DIR} from './layout.js'

/** The developer's file, at the project root. */
export const PUBLIC_ENV_FILE = '.env'
/** The file `app submit` writes inside the staged src/. */
export const SUBMITTED_PUBLIC_ENV_FILE = 'public.env'

export const MAX_PUBLIC_VARIABLES = 50
export const MAX_NAME_LENGTH = 64
export const MAX_VALUE_LENGTH = 1024

export const PUBLIC_ENV_WARNING =
  'These values are built into the app. Anyone who has the app can read them. Do not put a secret key here; keep secrets on a server.'

const NAME_PATTERN = /^PUBLIC_[A-Z0-9_]+$/
const PRINTABLE_ASCII = /^[\x20-\x7E]*$/
const FORBIDDEN_VALUE_CHARACTERS = /["'\\#$`]/

export interface PublicVariable {
  name: string
  value: string
  line: number
}

// Messages name the line and the rule. They never carry a value, and never a
// name that failed the naming rule: a line without a usable name may be a value.
export const parsePublicEnv = (text: string, file = PUBLIC_ENV_FILE): PublicVariable[] => {
  const errors: string[] = []
  const variables: PublicVariable[] = []
  const seen = new Map<string, number>()
  const lines = text.split('\n')
  if (lines.at(-1) === '') lines.pop()
  lines.forEach((rawLine, index) => {
    const line = index + 1
    const content = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    const fail = (rule: string): void => {
      errors.push(`  line ${line}: ${rule}`)
    }
    if (content.trim() === '' || content.startsWith('#')) return
    const separator = content.indexOf('=')
    if (separator === -1) {
      fail('not a NAME=value line (lines are NAME=value, blank, or start with #)')
      return
    }
    const name = content.slice(0, separator)
    const value = content.slice(separator + 1)
    if (!NAME_PATTERN.test(name)) {
      fail('the name must start with PUBLIC_ and use only A-Z, 0-9 and _ (pattern ^PUBLIC_[A-Z0-9_]+$)')
      return
    }
    if (name.length > MAX_NAME_LENGTH) {
      fail(`the name is longer than ${MAX_NAME_LENGTH} characters`)
      return
    }
    const earlier = seen.get(name)
    if (earlier !== undefined) {
      fail(`${name} is already set on line ${earlier}; set each name once`)
      return
    }
    seen.set(name, line)
    const before = errors.length
    if (value.length === 0) fail(`${name} has an empty value; a value is 1 to ${MAX_VALUE_LENGTH} characters`)
    else if (value.length > MAX_VALUE_LENGTH) fail(`the value of ${name} is longer than ${MAX_VALUE_LENGTH} characters`)
    if (!PRINTABLE_ASCII.test(value)) fail(`the value of ${name} contains a character that is not printable ASCII`)
    if (FORBIDDEN_VALUE_CHARACTERS.test(value)) fail(`the value of ${name} contains a character that is not allowed: " ' \\ # $ or backtick`)
    if (value.length > 0 && (value.startsWith(' ') || value.endsWith(' '))) fail(`the value of ${name} starts or ends with a space`)
    if (errors.length === before) variables.push({name, value, line})
  })
  if (seen.size > MAX_PUBLIC_VARIABLES) {
    errors.push(`  ${seen.size} variables are set; at most ${MAX_PUBLIC_VARIABLES} are allowed`)
  }
  if (errors.length > 0) {
    throw new Error([`${file} is not valid:`, ...errors].join('\n'))
  }
  return variables
}

/** Read and validate the project root's .env; a missing file means no variables. */
export const readPublicEnv = (projectRoot: string): PublicVariable[] => {
  const file = path.join(projectRoot, PUBLIC_ENV_FILE)
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return []
    throw new Error(`${PUBLIC_ENV_FILE} at the project root could not be read (${errorCode(error) ?? 'unknown error'})`)
  }
  return parsePublicEnv(text, `${PUBLIC_ENV_FILE} at the project root`)
}

const byName = (a: PublicVariable, b: PublicVariable): number => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)

/** One NAME=value line per variable, sorted by name, each ending in \n; empty for no variables. */
export const renderPublicEnv = (variables: readonly PublicVariable[]): string =>
  [...variables].sort(byName).map(({name, value}) => `${name}=${value}\n`).join('')

// ---- app/.env managed block (app run) ----

// ASCII only and no '=': react-native-config parses app/.env and skips lines starting with #.
export const APP_ENV_BLOCK_START = '# >>> reactiv public env (managed - do not edit; set PUBLIC_ variables in the .env at the project root) >>>'
export const APP_ENV_BLOCK_END = '# <<< reactiv public env <<<'

export interface PlannedAppEnv {
  /** The new file content, or undefined when the file should stay absent. */
  content: string | undefined
  /** Whether the block's variables differ from what the file held. */
  changed: boolean
}

const blockBounds = (lines: string[], file: string): Array<[number, number]> => {
  const blocks: Array<[number, number]> = []
  let open: number | undefined
  const stray = (index: number): never => {
    throw new Error(`${file} line ${index + 1} has a reactiv public env marker without its partner; delete that stray marker line and run the command again — nothing was changed`)
  }
  lines.forEach((rawLine, index) => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (line === APP_ENV_BLOCK_START) {
      if (open !== undefined) stray(open)
      open = index
    } else if (line === APP_ENV_BLOCK_END) {
      if (open === undefined) stray(index)
      blocks.push([open as number, index])
      open = undefined
    }
  })
  if (open !== undefined) stray(open)
  return blocks
}

/** Place the variables in one block at the end of app/.env, keeping every line outside the block. */
export const planAppEnv = (existing: string | undefined, variables: readonly PublicVariable[], file: string): PlannedAppEnv => {
  const lines = existing === undefined || existing === '' ? [] : existing.split('\n')
  const blocks = blockBounds(lines, file)
  const inside = (index: number): boolean => blocks.some(([start, end]) => index >= start && index <= end)
  const previous = lines
    .filter((_, index) => inside(index) && !blocks.some(([start, end]) => index === start || index === end))
    .map(line => (line.endsWith('\r') ? line.slice(0, -1) : line))
    .join('\n')
  const body = renderPublicEnv(variables)
  const changed = previous !== body.replace(/\n$/, '')
  if (blocks.length === 0 && body === '') return {content: existing, changed: false}
  let text = lines.filter((_, index) => !inside(index)).join('\n')
  if (body === '') return {content: text, changed}
  if (text !== '' && !text.endsWith('\n')) text += '\n'
  return {content: `${text}${APP_ENV_BLOCK_START}\n${body}${APP_ENV_BLOCK_END}\n`, changed}
}

/** Write the block into app/.env. Returns whether the variables changed. */
export const syncAppEnv = (appDir: string, variables: readonly PublicVariable[]): boolean => {
  const file = path.join(appDir, PUBLIC_ENV_FILE)
  let stat: fs.Stats | undefined
  try {
    stat = fs.lstatSync(file)
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error
  }
  if (stat && !stat.isFile()) {
    throw new Error(`${file} is not a regular file; replace it with a regular file so the CLI can write the PUBLIC_ variables into it`)
  }
  const existing = stat ? fs.readFileSync(file, 'utf8') : undefined
  const planned = planAppEnv(existing, variables, file)
  if (planned.content !== undefined && planned.content !== existing) writeFileAtomic(file, planned.content)
  return planned.changed
}

// ---- reads in src/ (app submit) ----

const CONFIG_MODULE = 'react-native-config'
const PUBLIC_NAME = /^PUBLIC_[A-Z0-9_]+$/

const listSourceFiles = (dir: string): string[] =>
  fs
    .readdirSync(dir, {withFileTypes: true})
    .filter(entry => !entry.name.startsWith('.') && entry.name !== 'node_modules')
    .flatMap(entry => {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) return listSourceFiles(full)
      return entry.isFile() && SOURCE_EXTENSIONS.some(extension => entry.name.endsWith(extension)) ? [full] : []
    })

const scriptKindFor = (fileName: string): ts.ScriptKind => {
  if (fileName.endsWith('.tsx')) return ts.ScriptKind.TSX
  if (fileName.endsWith('.jsx')) return ts.ScriptKind.JSX
  if (/\.[cm]?ts$/.test(fileName)) return ts.ScriptKind.TS
  return ts.ScriptKind.JS
}

export interface UncheckedRead {
  file: string
  line: number
}

export interface PublicReads {
  /** Each PUBLIC_ name read, with the files that read it. */
  reads: Map<string, string[]>
  /** Reads whose name is not a literal, so they cannot be checked. */
  unchecked: UncheckedRead[]
}

const literalName = (node: ts.Node | undefined): string | undefined =>
  node !== undefined && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) ? node.text : undefined

/** The names a parsed source file reads from react-native-config's default export or its named export Config. */
export const collectPublicReads = (source: string, fileName: string): {names: string[]; unchecked: number[]} => {
  const sourceFile = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, scriptKindFor(fileName))
  const locals = new Set<string>()
  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement) || literalName(statement.moduleSpecifier) !== CONFIG_MODULE) continue
    const clause = statement.importClause
    if (clause === undefined || clause.isTypeOnly) continue
    // import Config from '…'
    if (clause.name !== undefined) locals.add(clause.name.text)
    // import {Config}, {Config as Env} or {default as Env} from '…'
    if (clause.namedBindings !== undefined && ts.isNamedImports(clause.namedBindings)) {
      for (const specifier of clause.namedBindings.elements) {
        const imported = (specifier.propertyName ?? specifier.name).text
        if (!specifier.isTypeOnly && (imported === 'Config' || imported === 'default')) locals.add(specifier.name.text)
      }
    }
  }
  const names: string[] = []
  const unchecked: number[] = []
  if (locals.size === 0) return {names, unchecked}
  const lineOf = (node: ts.Node): number => sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1
  const isConfig = (node: ts.Expression): boolean => {
    let inner = node
    while (ts.isParenthesizedExpression(inner) || ts.isNonNullExpression(inner)) inner = inner.expression
    return ts.isIdentifier(inner) && locals.has(inner.text)
  }
  const add = (name: string): void => {
    if (PUBLIC_NAME.test(name)) names.push(name)
  }
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAccessExpression(node) && isConfig(node.expression)) {
      add(node.name.text)
    } else if (ts.isElementAccessExpression(node) && isConfig(node.expression)) {
      const name = literalName(node.argumentExpression)
      if (name === undefined) unchecked.push(lineOf(node))
      else add(name)
    } else if (ts.isVariableDeclaration(node) && node.initializer !== undefined && isConfig(node.initializer) && ts.isObjectBindingPattern(node.name)) {
      for (const element of node.name.elements) {
        const key = element.propertyName ?? element.name
        if (element.dotDotDotToken !== undefined) unchecked.push(lineOf(element))
        else if (ts.isIdentifier(key) || ts.isStringLiteral(key)) add(key.text)
        else if (ts.isComputedPropertyName(key) && literalName(key.expression) !== undefined) add(literalName(key.expression) as string)
        else unchecked.push(lineOf(element))
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return {names, unchecked}
}

/**
 * Every PUBLIC_ name the source files under root/src read from
 * react-native-config (its default export or its named export Config): Config.NAME, Config['NAME'] and
 * const {NAME} = Config. Comments and strings are not reads.
 */
export const findPublicReads = (root: string): PublicReads => {
  const reads = new Map<string, string[]>()
  const unchecked: UncheckedRead[] = []
  for (const full of listSourceFiles(path.join(root, LIBRARY_SOURCE_DIR)).sort()) {
    const file = path.relative(root, full).split(path.sep).join('/')
    const found = collectPublicReads(fs.readFileSync(full, 'utf8'), file)
    for (const name of found.names) {
      const files = reads.get(name) ?? []
      if (!files.includes(file)) files.push(file)
      reads.set(name, files)
    }
    for (const line of found.unchecked) unchecked.push({file, line})
  }
  return {reads, unchecked}
}

export interface PublicReadCheck {
  /** Set but never read: a note, not an error. */
  unread: string[]
}

/** Stop when src/ reads a name the .env does not set. */
export const assertPublicReadsSet = (reads: ReadonlyMap<string, readonly string[]>, variables: readonly PublicVariable[]): PublicReadCheck => {
  const set = new Set(variables.map(variable => variable.name))
  const missing = [...reads.keys()].filter(name => !set.has(name)).sort()
  if (missing.length > 0) {
    throw new Error(
      [
        `${LIBRARY_SOURCE_DIR}/ reads variables that ${PUBLIC_ENV_FILE} at the project root does not set:`,
        ...missing.map(name => `  ${name}: ${(reads.get(name) ?? []).join(', ')}`),
        `Add each one to ${PUBLIC_ENV_FILE} as NAME=value, or remove the read.`,
      ].join('\n'),
    )
  }
  return {unread: [...set].filter(name => !reads.has(name)).sort()}
}

/** The developer's src/ may not hold a file of the submitted name (compared without case, for case-insensitive file systems). */
export const assertNoOwnPublicEnv = (sourceDir: string): void => {
  const clash = fs.readdirSync(sourceDir).find(name => name.toLowerCase() === SUBMITTED_PUBLIC_ENV_FILE)
  if (clash !== undefined) {
    throw new Error(
      `${LIBRARY_SOURCE_DIR}/${clash} is reserved: the CLI writes ${LIBRARY_SOURCE_DIR}/${SUBMITTED_PUBLIC_ENV_FILE} from the ${PUBLIC_ENV_FILE} at the project root — move your variables there and delete ${LIBRARY_SOURCE_DIR}/${clash}`,
    )
  }
}

/** Write src/public.env into the staged copy; nothing is written when there are no variables. */
export const writeSubmittedPublicEnv = (stagingDir: string, variables: readonly PublicVariable[]): void => {
  if (variables.length === 0) return
  // 'wx': never overwrite a file of that name that reached the staged copy.
  fs.writeFileSync(path.join(stagingDir, LIBRARY_SOURCE_DIR, SUBMITTED_PUBLIC_ENV_FILE), renderPublicEnv(variables), {flag: 'wx'})
}

/** The lines `app submit` prints before sending. */
export const describePublicEnv = (variables: readonly PublicVariable[]): string[] => [
  `PUBLIC_ variables written to ${LIBRARY_SOURCE_DIR}/${SUBMITTED_PUBLIC_ENV_FILE}:`,
  ...[...variables].sort(byName).map(({name, value}) => `  ${name}=${value}`),
  PUBLIC_ENV_WARNING,
]
