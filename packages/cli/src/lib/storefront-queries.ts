import * as fs from 'node:fs'
import * as path from 'node:path'
// Imported module by module: the package root is CommonJS, so importing it
// would compile all of graphql-js into the bundle.
import type {GraphQLError} from 'graphql/error/GraphQLError.js'
import {parse} from 'graphql/language/parser.js'
import type {GraphQLSchema} from 'graphql/type/schema.js'
import {validateSchema} from 'graphql/type/validate.js'
import {buildClientSchema} from 'graphql/utilities/buildClientSchema.js'
import {getIntrospectionQuery, type IntrospectionQuery} from 'graphql/utilities/getIntrospectionQuery.js'
import {NoDeprecatedCustomRule} from 'graphql/validation/rules/custom/NoDeprecatedCustomRule.js'
import {validate} from 'graphql/validation/validate.js'
import ts from 'typescript'

import {listSourceFiles, scriptKindFor} from './imports.js'
import {LIBRARY_SOURCE_DIR} from './layout.js'

// The platform's Storefront library. Its `gql` tag is the only way a
// customization sends a Storefront API query, so every query is a `gql`
// template somewhere in src/.
export const STOREFRONT_LIBRARY = '@reactiv-mobile-core-framework/storefront'

// The endpoint Shopify's own code generation tooling reads a version's
// Storefront API schema from. It answers an introspection query for a
// published version and 400 {"error":"Invalid API version"} for any other.
export const STOREFRONT_SCHEMA_URL = 'https://shopify.dev/storefront-graphql-direct-proxy/'

const QUARTERLY_VERSION = /^\d{4}-(?:01|04|07|10)$/
const SCHEMA_TIMEOUT_MS = 15_000

export interface StorefrontQuery {
  file: string
  line: number
  text: string
}

export interface StorefrontClient {
  file: string
  line: number
  apiVersion: string
}

export interface StorefrontScan {
  usesLibrary: boolean
  queries: StorefrontQuery[]
  clients: StorefrontClient[]
  errors: string[]
}

const literalText = (node: ts.Node | undefined): string | undefined =>
  node !== undefined && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) ? node.text : undefined

const VERSION_FIX = "pass the version as a plain string, such as apiVersion: '2026-10' (a quarterly version: YYYY-01, -04, -07 or -10)"
const IMPORT_FIX = `import {gql, createStorefrontClient} from '${STOREFRONT_LIBRARY}'`

const apiVersionOf = (call: ts.CallExpression): {version?: string; problem?: string} => {
  const [options] = call.arguments
  if (options === undefined || !ts.isObjectLiteralExpression(options)) {
    return {problem: `createStorefrontClient is not given an object literal, so its apiVersion cannot be read — ${VERSION_FIX}`}
  }
  if (options.properties.some(property => ts.isSpreadAssignment(property))) {
    return {problem: `createStorefrontClient options use a spread, so the apiVersion cannot be read — ${VERSION_FIX}`}
  }
  if (options.properties.some(property => property.name !== undefined && ts.isComputedPropertyName(property.name))) {
    return {problem: `createStorefrontClient options use a computed key, so the apiVersion cannot be read — ${VERSION_FIX}`}
  }
  const property = options.properties.find(
    p => !ts.isSpreadAssignment(p) && p.name !== undefined && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && p.name.text === 'apiVersion',
  )
  if (property === undefined) return {problem: `createStorefrontClient has no apiVersion — ${VERSION_FIX}`}
  const version = ts.isPropertyAssignment(property) ? literalText(property.initializer) : undefined
  if (version === undefined) return {problem: `apiVersion is not a plain string — ${VERSION_FIX}`}
  if (!QUARTERLY_VERSION.test(version)) return {problem: `apiVersion "${version}" is not a quarterly Storefront API version — ${VERSION_FIX}`}
  return {version}
}

// Finds the Storefront library's `gql` templates and `createStorefrontClient`
// calls. Names are resolved with the TypeScript binder, so a local variable
// that happens to be called `gql` is not mistaken for the library's tag.
export const scanStorefrontUsage = (files: ReadonlyArray<{file: string; source: string}>): StorefrontScan => {
  const scan: StorefrontScan = {usesLibrary: false, queries: [], clients: [], errors: []}
  const candidates = files.filter(({source}) => source.includes(STOREFRONT_LIBRARY))
  if (candidates.length === 0) return scan

  const sourceFiles = new Map(
    candidates.map(({file, source}) => [file, ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKindFor(file))]),
  )
  const options: ts.CompilerOptions = {noLib: true, noResolve: true, allowJs: true, types: []}
  const host = ts.createCompilerHost(options)
  host.getSourceFile = fileName => sourceFiles.get(fileName)
  host.fileExists = fileName => sourceFiles.has(fileName)
  host.readFile = () => undefined
  const checker = ts.createProgram({rootNames: [...sourceFiles.keys()], options, host}).getTypeChecker()

  for (const [file, sourceFile] of sourceFiles) {
    const lineOf = (node: ts.Node): number => sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1
    const fail = (node: ts.Node, message: string): void => {
      scan.errors.push(`  ${file}:${lineOf(node)} — ${message}`)
    }
    const gqlSymbols = new Set<ts.Symbol>()
    const clientSymbols = new Set<ts.Symbol>()
    const namespaceSymbols = new Set<ts.Symbol>()
    const importNames = new Set<ts.Node>()

    for (const statement of sourceFile.statements) {
      if (ts.isImportDeclaration(statement) && literalText(statement.moduleSpecifier) === STOREFRONT_LIBRARY) {
        scan.usesLibrary = true
        const clause = statement.importClause
        if (clause === undefined || clause.isTypeOnly) continue
        const bindings = clause.namedBindings
        if (bindings !== undefined && ts.isNamespaceImport(bindings)) {
          const symbol = checker.getSymbolAtLocation(bindings.name)
          if (symbol !== undefined) namespaceSymbols.add(symbol)
          importNames.add(bindings.name)
        } else if (bindings !== undefined) {
          for (const element of bindings.elements) {
            if (element.isTypeOnly) continue
            const imported = (element.propertyName ?? element.name).text
            const target = imported === 'gql' ? gqlSymbols : imported === 'createStorefrontClient' ? clientSymbols : undefined
            const symbol = checker.getSymbolAtLocation(element.name)
            if (target !== undefined && symbol !== undefined) target.add(symbol)
            importNames.add(element.name)
          }
        }
      } else if (ts.isExportDeclaration(statement) && literalText(statement.moduleSpecifier) === STOREFRONT_LIBRARY) {
        scan.usesLibrary = true
        const clause = statement.exportClause
        const tracked = ['gql', 'createStorefrontClient']
        const reExported =
          clause === undefined || ts.isNamespaceExport(clause)
            ? tracked
            : tracked.filter(name => clause.elements.some(element => !element.isTypeOnly && (element.propertyName ?? element.name).text === name))
        if (reExported.length > 0 && !statement.isTypeOnly) {
          fail(statement, `re-exports ${reExported.join(' and ')}, so the queries and API version used through it cannot be found — ${IMPORT_FIX} in each file that uses them`)
        }
      }
    }

    // In `{gql}` the name's own symbol is the property; the value it holds
    // is the import.
    const symbolOf = (node: ts.Identifier): ts.Symbol | undefined =>
      node.parent !== undefined && ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node
        ? checker.getShorthandAssignmentValueSymbol(node.parent)
        : checker.getSymbolAtLocation(node)

    // `gql` and `createStorefrontClient`, named directly or as `ns.gql`.
    const referenceTo = (node: ts.Node): 'gql' | 'client' | undefined => {
      if (ts.isIdentifier(node)) {
        const symbol = symbolOf(node)
        if (symbol === undefined) return undefined
        if (gqlSymbols.has(symbol)) return 'gql'
        if (clientSymbols.has(symbol)) return 'client'
        return undefined
      }
      if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
        const symbol = checker.getSymbolAtLocation(node.expression)
        if (symbol === undefined || !namespaceSymbols.has(symbol)) return undefined
        if (node.name.text === 'gql') return 'gql'
        if (node.name.text === 'createStorefrontClient') return 'client'
      }
      return undefined
    }

    const visit = (node: ts.Node): void => {
      // `typeof gql` and the like are erased at compile time: nothing runs.
      if (importNames.has(node) || ts.isTypeQueryNode(node)) return
      if (ts.isCallExpression(node) && literalText(node.arguments[0]) === STOREFRONT_LIBRARY) {
        if (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require')) {
          scan.usesLibrary = true
          fail(node, `loads the Storefront library at run time, so its queries cannot be found — ${IMPORT_FIX}`)
        }
      }
      const {parent} = node
      const qualified =
        parent !== undefined &&
        ((ts.isPropertyAccessExpression(parent) && parent.expression === node) || (ts.isQualifiedName(parent) && parent.left === node))
      if (ts.isIdentifier(node) && parent !== undefined && !qualified) {
        const symbol = symbolOf(node)
        if (symbol !== undefined && namespaceSymbols.has(symbol)) {
          fail(node, `the Storefront library's namespace is used other than as ns.name, so its queries cannot be found — ${IMPORT_FIX}`)
          return
        }
      }
      if (ts.isExportSpecifier(node) && node.parent.parent.moduleSpecifier === undefined) {
        const local = checker.getExportSpecifierLocalTargetSymbol(node)
        if (local !== undefined && (gqlSymbols.has(local) || clientSymbols.has(local) || namespaceSymbols.has(local))) {
          fail(node, `re-exports the Storefront library's ${(node.propertyName ?? node.name).text}, so the queries written with it cannot be found — ${IMPORT_FIX} in each file that uses it`)
        }
        return
      }
      const kind = referenceTo(node)
      if (kind !== undefined) {
        if (kind === 'gql') {
          if (ts.isTaggedTemplateExpression(parent) && parent.tag === node) {
            if (ts.isNoSubstitutionTemplateLiteral(parent.template)) {
              scan.queries.push({file, line: lineOf(parent.template), text: parent.template.text})
            } else {
              fail(parent, 'a gql template inserts ${…}, so the query sent cannot be read — write the whole query in one gql`…` and pass changing values as GraphQL variables')
            }
            return
          }
          fail(node, 'gql is used other than as a tagged template, so the query sent cannot be read — write each query in place as gql`query Name { … }`')
          return
        }
        if (ts.isCallExpression(parent) && parent.expression === node) {
          const {version, problem} = apiVersionOf(parent)
          if (version !== undefined) scan.clients.push({file, line: lineOf(parent), apiVersion: version})
          else fail(parent, problem ?? VERSION_FIX)
          parent.arguments.forEach(visit)
          return
        }
        fail(node, `createStorefrontClient is used other than as a direct call, so its apiVersion cannot be read — call createStorefrontClient({…, apiVersion: '2026-10'}) where the client is created`)
        return
      }
      ts.forEachChild(node, visit)
    }
    visit(sourceFile)
  }
  return scan
}

export type SchemaFetch = (url: string, init: RequestInit) => Promise<Response>

export type SchemaResult = {schema: GraphQLSchema} | {unpublished: true} | {unavailable: string}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

export const fetchStorefrontSchema = async (version: string, fetchImpl: SchemaFetch = fetch): Promise<SchemaResult> => {
  let status: number
  let body: unknown
  try {
    const response = await fetchImpl(`${STOREFRONT_SCHEMA_URL}${version}`, {
      method: 'POST',
      headers: {'content-type': 'application/json', accept: 'application/json'},
      body: JSON.stringify({query: getIntrospectionQuery({descriptions: false, inputValueDeprecation: true})}),
      signal: AbortSignal.timeout(SCHEMA_TIMEOUT_MS),
    })
    status = response.status
    body = await response.json().catch(() => undefined)
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')
    return {unavailable: timedOut ? `no answer within ${SCHEMA_TIMEOUT_MS / 1000} seconds` : messageOf(error)}
  }
  const record = (typeof body === 'object' && body !== null ? body : {}) as {error?: unknown; data?: {__schema?: unknown}}
  if (status === 400 && typeof record.error === 'string' && /invalid api version/i.test(record.error)) return {unpublished: true}
  if (status < 200 || status > 299) return {unavailable: `shopify.dev answered HTTP ${status}`}
  if (typeof record.data?.__schema !== 'object' || record.data.__schema === null) return {unavailable: 'shopify.dev did not answer with a schema'}
  let schema: GraphQLSchema
  try {
    schema = buildClientSchema(record.data as unknown as IntrospectionQuery)
  } catch (error) {
    return {unavailable: `the schema shopify.dev sent could not be read (${messageOf(error)})`}
  }
  const [invalid] = validateSchema(schema)
  return invalid === undefined ? {schema} : {unavailable: `the schema shopify.dev sent could not be read (${invalid.message})`}
}

export const validateQueries = (queries: readonly StorefrontQuery[], schema: GraphQLSchema): {errors: string[]; warnings: string[]} => {
  const errors: string[] = []
  const warnings: string[] = []
  const at = (query: StorefrontQuery, error: GraphQLError): string => `${query.file}:${query.line + (error.locations?.[0]?.line ?? 1) - 1}`
  for (const query of queries) {
    let document
    try {
      document = parse(query.text)
    } catch (error) {
      const location = (error as GraphQLError).locations !== undefined ? at(query, error as GraphQLError) : `${query.file}:${query.line}`
      errors.push(`  ${location} — ${messageOf(error)}`)
      continue
    }
    for (const error of validate(schema, document)) errors.push(`  ${at(query, error)} — ${error.message}`)
    for (const warning of validate(schema, document, [NoDeprecatedCustomRule])) warnings.push(`${at(query, warning)} — ${warning.message}`)
  }
  return {errors, warnings}
}

const countQueries = (count: number): string => (count === 1 ? '1 Storefront query' : `${count} Storefront queries`)

// Checks the Storefront API queries in src/ before a submission leaves the
// machine. Throws when a query cannot be found or is not valid for the
// project's apiVersion; returns warnings (deprecated fields, or a note that
// the schema could not be fetched and nothing was validated).
export const checkStorefrontQueries = async (root: string, fetchImpl: SchemaFetch = fetch): Promise<string[]> => {
  const sourceDir = path.join(root, LIBRARY_SOURCE_DIR)
  const files = listSourceFiles(sourceDir)
    .sort()
    .map(full => ({file: path.relative(root, full).split(path.sep).join('/'), source: fs.readFileSync(full, 'utf8')}))
  const scan = scanStorefrontUsage(files)
  if (!scan.usesLibrary) return []

  const errors: string[] = []
  if (scan.errors.length > 0) {
    errors.push(`${LIBRARY_SOURCE_DIR}/ uses the Storefront library in ways the submit check cannot read — queries must be gql\`…\` templates and apiVersion a plain string:`, ...scan.errors)
  }
  const versions = [...new Set(scan.clients.map(client => client.apiVersion))]
  if (scan.queries.length > 0 && versions.length > 1) {
    errors.push(
      `${LIBRARY_SOURCE_DIR}/ creates Storefront clients with different apiVersion values, and the submit check cannot tell which client sends each query — use one apiVersion across the project:`,
      ...scan.clients.map(client => `  ${client.file}:${client.line} — apiVersion '${client.apiVersion}'`),
    )
  }
  if (errors.length > 0) throw new Error(errors.join('\n'))
  if (scan.queries.length === 0) return []

  const found = countQueries(scan.queries.length)
  if (versions.length === 0) {
    return [`${found} found in ${LIBRARY_SOURCE_DIR}/ but not validated: no createStorefrontClient({apiVersion: '…'}) call in ${LIBRARY_SOURCE_DIR}/ names the API version they are sent to`]
  }
  const [version] = versions
  const result = await fetchStorefrontSchema(version, fetchImpl)
  if ('unpublished' in result) {
    const where = scan.clients.map(client => `${client.file}:${client.line}`).join(', ')
    throw new Error(`Shopify does not publish Storefront API version ${version} (apiVersion in ${where}) — it is retired or not released yet; use a version Shopify currently supports`)
  }
  if ('unavailable' in result) {
    return [`${found} found but not validated: the Storefront API ${version} schema could not be fetched from shopify.dev (${result.unavailable}). The submit continues; run it again when online to have the queries checked.`]
  }
  const {errors: invalid, warnings} = validateQueries(scan.queries, result.schema)
  if (invalid.length > 0) throw new Error([`Storefront queries in ${LIBRARY_SOURCE_DIR}/ are not valid for Storefront API ${version}:`, ...invalid].join('\n'))
  return warnings.map(warning => `${warning} (Storefront API ${version})`)
}
