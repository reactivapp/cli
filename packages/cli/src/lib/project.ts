import * as fs from 'node:fs'
import * as path from 'node:path'
import ts from 'typescript'

import {isSlug, toSlug} from './scaffold'

export const PROJECT_CONFIG = 'reactiv.conf.js'

export const findProjectRoot = (start: string): string | undefined => {
  let dir = path.resolve(start)
  for (;;) {
    if (fs.existsSync(path.join(dir, PROJECT_CONFIG))) return dir
    const parent = path.dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
}

export interface ProjectIdentity {
  appUuid: string
  appName: string
  slug: string
}

// The root package.json name is the merchant slug `app init` wrote; projects
// scaffolded before that carry it as the app name's slug.
const manifestSlug = (projectRoot: string): string | undefined => {
  let manifest: unknown
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8'))
  } catch {
    return undefined
  }
  const name = (manifest as {name?: unknown} | null)?.name
  return typeof name === 'string' && isSlug(name) ? name : undefined
}

const MUST_BE_STRINGS = `the CLI reads ${PROJECT_CONFIG} as data and never runs it, so appUuid and appName must be plain strings, as a fresh \`reactiv app init\` writes them: module.exports = {appUuid: '…', appName: '…'}`

const isModuleExports = (node: ts.Expression): boolean =>
  ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'module' && node.name.text === 'exports'

const isUseStrict = (statement: ts.Statement): boolean =>
  ts.isExpressionStatement(statement) && ts.isStringLiteral(statement.expression) && statement.expression.text === 'use strict'

// The file is data: its only statement (after an optional 'use strict') is
// `module.exports = {...}`. Read from the parse tree; nothing is executed.
const exportedObject = (sourceFile: ts.SourceFile): ts.ObjectLiteralExpression => {
  const statements = sourceFile.statements.filter((statement, index) => !(index === 0 && isUseStrict(statement)))
  const only = statements.length === 1 ? statements[0] : undefined
  const expression = only && ts.isExpressionStatement(only) ? only.expression : undefined
  if (!expression || !ts.isBinaryExpression(expression) || expression.operatorToken.kind !== ts.SyntaxKind.EqualsToken || !isModuleExports(expression.left)) {
    throw new Error(`${PROJECT_CONFIG} must contain only the module.exports = {...} assignment, with no other statements — ${MUST_BE_STRINGS}`)
  }
  let value = expression.right
  while (ts.isParenthesizedExpression(value)) value = value.expression
  if (!ts.isObjectLiteralExpression(value)) throw new Error(`module.exports is not an object literal — ${MUST_BE_STRINGS}`)
  return value
}

const stringProperty = (object: ts.ObjectLiteralExpression, key: string): string => {
  let found: string | undefined
  for (const property of object.properties) {
    if (ts.isSpreadAssignment(property) || (property.name !== undefined && ts.isComputedPropertyName(property.name))) {
      throw new Error(`module.exports uses a spread or computed key — ${MUST_BE_STRINGS}`)
    }
    const name = property.name
    if (!name || !(ts.isIdentifier(name) || ts.isStringLiteral(name)) || name.text !== key) continue
    if (!ts.isPropertyAssignment(property) || !ts.isStringLiteralLike(property.initializer)) {
      throw new Error(`${key} is not a plain string — ${MUST_BE_STRINGS}`)
    }
    found = property.initializer.text
  }
  if (found === undefined) throw new Error(`${key} is missing — ${MUST_BE_STRINGS}`)
  return found
}

// Same source `app submit` packs, so the binding check matches the artifact.
export const loadProjectIdentity = (projectRoot: string): ProjectIdentity => {
  const confPath = path.join(projectRoot, PROJECT_CONFIG)
  let appUuid: string
  let appName: string
  try {
    const sourceFile = ts.createSourceFile(confPath, fs.readFileSync(confPath, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
    const parseErrors = (sourceFile as unknown as {parseDiagnostics?: ts.Diagnostic[]}).parseDiagnostics
    if (!Array.isArray(parseErrors)) {
      throw new Error(`the installed TypeScript ${ts.version} does not report parse errors the way this CLI expects — reinstall the CLI`)
    }
    if (parseErrors.length > 0) throw new Error(`syntax error: ${ts.flattenDiagnosticMessageText(parseErrors[0].messageText, ' ')}`)
    const object = exportedObject(sourceFile)
    appUuid = stringProperty(object, 'appUuid')
    appName = stringProperty(object, 'appName')
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`failed to load ${PROJECT_CONFIG} — fix the file and re-run: ${message}`)
  }
  if (!appUuid || !appName) {
    throw new Error(`${PROJECT_CONFIG} must export appUuid and appName as non-empty strings`)
  }
  const slug = manifestSlug(projectRoot) ?? toSlug(appName)
  if (!slug) {
    throw new Error(`package.json has no usable name and appName in ${PROJECT_CONFIG} produced an empty slug — restore the name a fresh \`reactiv app init\` writes`)
  }
  return {appUuid, appName, slug}
}
