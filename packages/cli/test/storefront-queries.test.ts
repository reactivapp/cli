import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname, join} from 'node:path'
import {buildSchema} from 'graphql/utilities/buildASTSchema.js'
import {introspectionFromSchema} from 'graphql/utilities/introspectionFromSchema.js'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'

import {
  checkStorefrontQueries,
  fetchStorefrontSchema,
  type SchemaFetch,
  scanStorefrontUsage,
  STOREFRONT_LIBRARY,
  STOREFRONT_SCHEMA_URL,
  validateQueries,
} from '../src/lib/storefront-queries'

// A small stand-in for the Storefront API schema: enough types to tell a valid
// query from an invalid one, and deprecations on a field, an argument and an
// enum value.
const FIXTURE_SCHEMA = buildSchema(`
  enum ProductSortKeys { TITLE PRICE BEST_SELLING @deprecated(reason: "Use \`RELEVANCE\` instead.") RELEVANCE }
  type Product {
    id: ID!
    title: String!
    handle: String! @deprecated(reason: "Use \`id\` instead.")
  }
  type ProductConnection { nodes: [Product!]! }
  type Shop { name: String! }
  type QueryRoot {
    products(first: Int, sortKey: ProductSortKeys, reverse: Boolean @deprecated(reason: "Sort with \`sortKey\`.")): ProductConnection!
    shop: Shop!
  }
  schema { query: QueryRoot }
`)

const IMPORT = `import {createStorefrontClient, gql} from '${STOREFRONT_LIBRARY}'`
const CLIENT = "export const client = createStorefrontClient({publicAccessToken: 'token', apiVersion: '2026-10'})"

const scan = (sources: Record<string, string>) => scanStorefrontUsage(Object.entries(sources).map(([file, source]) => ({file, source})))

const jsonResponse = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {status, headers: {'content-type': 'application/json'}})

const schemaFetch = (): SchemaFetch & ReturnType<typeof vi.fn> =>
  vi.fn(async () => jsonResponse(200, {data: introspectionFromSchema(FIXTURE_SCHEMA)})) as unknown as SchemaFetch & ReturnType<typeof vi.fn>

describe('scanStorefrontUsage', () => {
  it('ignores a project that does not import the Storefront library', () => {
    const result = scan({'src/a.ts': 'const gql = (s: TemplateStringsArray) => s.join("")\nexport const q = gql`query { shop { name } }`\n'})
    expect(result).toEqual({usesLibrary: false, queries: [], clients: [], errors: []})
  })

  it('finds gql templates and the client apiVersion, under any local name', () => {
    const result = scan({
      'src/client.ts': `${IMPORT}\n${CLIENT}\n`,
      'src/products.tsx': [
        `import {gql as storefrontQuery} from '${STOREFRONT_LIBRARY}'`,
        'export const PRODUCTS = storefrontQuery`',
        '  query Products { products(first: 2) { nodes { id } } }',
        '`',
      ].join('\n'),
      'src/ns.ts': `import * as sf from '${STOREFRONT_LIBRARY}'\nexport const SHOP = sf.gql\`query Shop { shop { name } }\`\nexport const c = sf.createStorefrontClient({apiVersion: "2026-10"})\nexport const hook = sf.useStorefrontQuery\n`,
    })
    expect(result.errors).toEqual([])
    expect(result.usesLibrary).toBe(true)
    expect(result.queries).toEqual([
      {file: 'src/products.tsx', line: 2, text: '\n  query Products { products(first: 2) { nodes { id } } }\n'},
      {file: 'src/ns.ts', line: 2, text: 'query Shop { shop { name } }'},
    ])
    expect(result.clients).toEqual([
      {file: 'src/client.ts', line: 2, apiVersion: '2026-10'},
      {file: 'src/ns.ts', line: 3, apiVersion: '2026-10'},
    ])
  })

  it('does not mistake a local variable named gql for the library tag', () => {
    const result = scan({
      'src/a.ts': `${IMPORT}\nfunction other(gql: (s: TemplateStringsArray, ...v: unknown[]) => string) {\n  return gql\`not \${1} a query\`\n}\nexport {other}\n`,
    })
    expect(result.errors).toEqual([])
    expect(result.queries).toEqual([])
  })

  it('stops on a gql template with an inserted expression', () => {
    const result = scan({'src/a.ts': `${IMPORT}\nconst id = 'x'\nexport const Q = gql\`query { product(id: "\${id}") { id } }\`\n`})
    expect(result.errors).toEqual([expect.stringMatching(/^ {2}src\/a\.ts:3 — a gql template inserts \$\{…\}.*GraphQL variables$/)])
    expect(result.queries).toEqual([])
  })

  it('stops on gql used other than as a tagged template', () => {
    const result = scan({
      'src/a.ts': `${IMPORT}\nexport const q = gql(['query { shop { name } }'])\nexport const tag = gql\nexport default gql\n`,
    })
    expect(result.errors).toEqual([
      expect.stringContaining('src/a.ts:2 — gql is used other than as a tagged template'),
      expect.stringContaining('src/a.ts:3 — gql is used other than as a tagged template'),
      expect.stringContaining('src/a.ts:4 — gql is used other than as a tagged template'),
    ])
  })

  it('stops on gql re-exported, from the library or after importing it', () => {
    const result = scan({
      'src/a.ts': `export {gql} from '${STOREFRONT_LIBRARY}'\n`,
      'src/b.ts': `export * from '${STOREFRONT_LIBRARY}'\n`,
      'src/c.ts': `${IMPORT}\nexport {gql as query}\n`,
      'src/d.ts': `export {useStorefrontQuery} from '${STOREFRONT_LIBRARY}'\n`,
    })
    expect(result.errors).toEqual([
      expect.stringContaining('src/a.ts:1 — re-exports gql'),
      expect.stringContaining('src/b.ts:1 — re-exports gql'),
      expect.stringContaining("src/c.ts:2 — re-exports the Storefront library's gql"),
    ])
  })

  it('stops on the client factory re-exported from the library, but not on type-only or unrelated re-exports', () => {
    const result = scan({
      'src/a.ts': `export {createStorefrontClient as make} from '${STOREFRONT_LIBRARY}'\n`,
      'src/b.ts': `export {createStorefrontClient} from '${STOREFRONT_LIBRARY}'\n`,
      'src/c.ts': `export * as sf from '${STOREFRONT_LIBRARY}'\n`,
      'src/d.ts': `export type {createStorefrontClient} from '${STOREFRONT_LIBRARY}'\nexport {type createStorefrontClient as T, useStorefrontQuery} from '${STOREFRONT_LIBRARY}'\n`,
    })
    expect(result.errors).toEqual([
      expect.stringContaining('src/a.ts:1 — re-exports createStorefrontClient'),
      expect.stringContaining('src/b.ts:1 — re-exports createStorefrontClient'),
      expect.stringContaining('src/c.ts:1 — re-exports gql and createStorefrontClient'),
    ])
  })

  it('accepts typeof the library exports, but not a runtime alias of the client factory', () => {
    const typed = scan({
      'src/a.ts': `${IMPORT}\n${CLIENT}\nexport type Client = ReturnType<typeof createStorefrontClient>\nexport type Tag = typeof gql\nexport const P = gql\`query P { shop { name } }\`\n`,
    })
    expect(typed.errors).toEqual([])
    expect(typed.clients).toEqual([{file: 'src/a.ts', line: 2, apiVersion: '2026-10'}])
    expect(typed.queries).toHaveLength(1)
    const aliased = scan({'src/a.ts': `${IMPORT}\nexport const make = createStorefrontClient\n`})
    expect(aliased.errors).toEqual([expect.stringContaining('src/a.ts:2 — createStorefrontClient is used other than as a direct call')])
  })

  it('stops on gql, the client factory or the namespace placed in an object by shorthand', () => {
    const result = scan({
      'src/a.ts': `${IMPORT}\nconst helpers = {gql}\nexport const q = helpers.gql\`query { shop { name } }\`\n`,
      'src/b.ts': `${IMPORT}\nconst factories = {createStorefrontClient}\nexport const c = factories.createStorefrontClient({apiVersion: '2026-07'})\n`,
      'src/c.ts': `import * as sf from '${STOREFRONT_LIBRARY}'\nexport const all = {sf}\n`,
    })
    expect(result.errors).toEqual([
      expect.stringContaining('src/a.ts:2 — gql is used other than as a tagged template'),
      expect.stringContaining('src/b.ts:2 — createStorefrontClient is used other than as a direct call'),
      expect.stringContaining("src/c.ts:2 — the Storefront library's namespace is used other than as ns.name"),
    ])
    expect(result.queries).toEqual([])
    expect(result.clients).toEqual([])
  })

  it('stops on the library loaded at run time or its namespace passed around', () => {
    const result = scan({
      'src/a.ts': `const lib = require('${STOREFRONT_LIBRARY}')\nexport const later = () => import('${STOREFRONT_LIBRARY}')\n`,
      'src/b.ts': `import * as sf from '${STOREFRONT_LIBRARY}'\nexport const all = sf\n`,
    })
    expect(result.usesLibrary).toBe(true)
    expect(result.errors).toEqual([
      expect.stringContaining('src/a.ts:1 — loads the Storefront library at run time'),
      expect.stringContaining('src/a.ts:2 — loads the Storefront library at run time'),
      expect.stringContaining("src/b.ts:2 — the Storefront library's namespace is used other than as ns.name"),
    ])
  })

  it('stops on an apiVersion that is not a plain quarterly string literal', () => {
    const result = scan({
      'src/a.ts': [
        IMPORT,
        "const version = '2026-10'",
        'createStorefrontClient({apiVersion: version})',
        "createStorefrontClient({apiVersion: '2026-11'})",
        "createStorefrontClient({apiVersion: 'unstable'})",
        'createStorefrontClient({apiVersion: `2026-${"10"}`})',
        "createStorefrontClient({...{apiVersion: '2026-10'}})",
        "createStorefrontClient({['api' + 'Version']: '2026-01', apiVersion: '2026-10'})",
        "createStorefrontClient({[key]: 'x', apiVersion: '2026-10'})",
        'createStorefrontClient({publicAccessToken: "t"})',
        'createStorefrontClient(options)',
        'export const make = createStorefrontClient',
        'createStorefrontClient({apiVersion: `2026-07`})',
      ].join('\n'),
    })
    expect(result.errors).toEqual([
      expect.stringContaining('src/a.ts:3 — apiVersion is not a plain string'),
      expect.stringContaining('src/a.ts:4 — apiVersion "2026-11" is not a quarterly Storefront API version'),
      expect.stringContaining('src/a.ts:5 — apiVersion "unstable" is not a quarterly Storefront API version'),
      expect.stringContaining('src/a.ts:6 — apiVersion is not a plain string'),
      expect.stringContaining('src/a.ts:7 — createStorefrontClient options use a spread'),
      expect.stringContaining('src/a.ts:8 — createStorefrontClient options use a computed key'),
      expect.stringContaining('src/a.ts:9 — createStorefrontClient options use a computed key'),
      expect.stringContaining('src/a.ts:10 — createStorefrontClient has no apiVersion'),
      expect.stringContaining('src/a.ts:11 — createStorefrontClient is not given an object literal'),
      expect.stringContaining('src/a.ts:12 — createStorefrontClient is used other than as a direct call'),
    ])
    expect(result.errors.every(error => error.includes("apiVersion: '2026-10'"))).toBe(true)
    expect(result.clients).toEqual([{file: 'src/a.ts', line: 13, apiVersion: '2026-07'}])
  })
})

describe('validateQueries', () => {
  const query = (text: string, line = 10) => ({file: 'src/q.ts', line, text})

  it('accepts a valid query', () => {
    expect(validateQueries([query('query P($n: Int) { products(first: $n) { nodes { id title } } }')], FIXTURE_SCHEMA)).toEqual({errors: [], warnings: []})
  })

  it('reports an invalid query at its line in the file', () => {
    const {errors} = validateQueries([query('\n  query P {\n    products(first: 1) { nodes { id price } }\n  }\n')], FIXTURE_SCHEMA)
    expect(errors).toEqual(['  src/q.ts:12 — Cannot query field "price" on type "Product".'])
  })

  it('reports a query that does not parse', () => {
    const {errors} = validateQueries([query('query {\n shop { name }\n')], FIXTURE_SCHEMA)
    expect(errors).toEqual([expect.stringMatching(/^ {2}src\/q\.ts:12 — Syntax Error: Expected Name, found <EOF>\.$/)])
  })

  it('reports undeclared variables and unused fragments', () => {
    const {errors} = validateQueries([query('query { products(first: $n) { nodes { id } } }'), query('fragment F on Shop { name }', 20)], FIXTURE_SCHEMA)
    expect(errors).toEqual([
      '  src/q.ts:10 — Variable "$n" is not defined.',
      '  src/q.ts:20 — Fragment "F" is never used.',
    ])
  })

  it('warns on deprecated fields, arguments and enum values with the reason', () => {
    const {errors, warnings} = validateQueries(
      [query('query {\n products(first: 1, reverse: true, sortKey: BEST_SELLING) {\n nodes { handle }\n }\n}')],
      FIXTURE_SCHEMA,
    )
    expect(errors).toEqual([])
    expect(warnings).toEqual([
      'src/q.ts:11 — Field "QueryRoot.products" argument "reverse" is deprecated. Sort with `sortKey`.',
      'src/q.ts:11 — The enum value "ProductSortKeys.BEST_SELLING" is deprecated. Use `RELEVANCE` instead.',
      'src/q.ts:12 — The field Product.handle is deprecated. Use `id` instead.',
    ])
  })
})

describe('fetchStorefrontSchema', () => {
  it('posts an introspection query to the version’s schema endpoint', async () => {
    const fetchImpl = schemaFetch()
    const result = await fetchStorefrontSchema('2026-10', fetchImpl)
    expect('schema' in result).toBe(true)
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit]
    expect(url).toBe(`${STOREFRONT_SCHEMA_URL}2026-10`)
    expect(init.method).toBe('POST')
    expect(JSON.parse(String(init.body)).query).toContain('__schema')
    expect(init.signal).toBeInstanceOf(AbortSignal)
  })

  it('tells a version Shopify does not publish from a fetch failure', async () => {
    expect(await fetchStorefrontSchema('2019-07', async () => jsonResponse(400, {error: 'Invalid API version'}))).toEqual({unpublished: true})
    expect(await fetchStorefrontSchema('2026-10', async () => jsonResponse(400, {error: 'Bad request'}))).toEqual({unavailable: 'shopify.dev answered HTTP 400'})
    expect(await fetchStorefrontSchema('2026-10', async () => jsonResponse(503, {}))).toEqual({unavailable: 'shopify.dev answered HTTP 503'})
    expect(await fetchStorefrontSchema('2026-10', async () => new Response('<html>', {status: 200}))).toEqual({unavailable: 'shopify.dev did not answer with a schema'})
    expect(await fetchStorefrontSchema('2026-10', async () => jsonResponse(200, {data: {__schema: {types: []}}}))).toEqual({
      unavailable: expect.stringContaining('could not be read'),
    })
    expect(
      await fetchStorefrontSchema('2026-10', async () => {
        throw new TypeError('fetch failed')
      }),
    ).toEqual({unavailable: 'fetch failed'})
    expect(
      await fetchStorefrontSchema('2026-10', async () => {
        throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
      }),
    ).toEqual({unavailable: 'no answer within 15 seconds'})
  })
})

describe('checkStorefrontQueries', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'storefront-queries-'))
  })

  afterEach(() => {
    rmSync(root, {recursive: true, force: true})
  })

  const write = (files: Record<string, string>): void => {
    for (const [file, source] of Object.entries(files)) {
      mkdirSync(dirname(join(root, file)), {recursive: true})
      writeFileSync(join(root, file), source)
    }
  }

  const PRODUCTS = `${IMPORT}\n${CLIENT}\nexport const PRODUCTS = gql\`query P { products(first: 2) { nodes { id title } } }\`\n`

  it('does nothing for a project that does not import the library', async () => {
    write({'src/index.ts': "import {format} from 'date-fns'\nexport const f = format\n"})
    const fetchImpl = schemaFetch()
    expect(await checkStorefrontQueries(root, fetchImpl)).toEqual([])
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('fetches nothing when the project has no queries', async () => {
    write({'src/client.ts': `${IMPORT}\n${CLIENT}\n`})
    const fetchImpl = schemaFetch()
    expect(await checkStorefrontQueries(root, fetchImpl)).toEqual([])
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('still stops on an unreadable apiVersion when there are no queries', async () => {
    write({'src/client.ts': `${IMPORT}\nexport const c = createStorefrontClient({apiVersion: process.env.V})\n`})
    const fetchImpl = schemaFetch()
    await expect(checkStorefrontQueries(root, fetchImpl)).rejects.toThrow(/src\/client\.ts:2 — apiVersion is not a plain string/)
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('passes valid queries, fetching the schema of the project’s version once', async () => {
    write({'src/a.ts': PRODUCTS, 'src/b.ts': `${IMPORT}\nexport const SHOP = gql\`query S { shop { name } }\`\n`})
    const fetchImpl = schemaFetch()
    expect(await checkStorefrontQueries(root, fetchImpl)).toEqual([])
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(fetchImpl.mock.calls[0][0]).toBe(`${STOREFRONT_SCHEMA_URL}2026-10`)
  })

  it('stops on an invalid query and says why', async () => {
    write({'src/a.ts': `${IMPORT}\n${CLIENT}\nexport const P = gql\`\n  query P { products(first: 2) { nodes { price } } }\n\`\n`})
    await expect(checkStorefrontQueries(root, schemaFetch())).rejects.toThrow(
      'Storefront queries in src/ are not valid for Storefront API 2026-10:\n  src/a.ts:4 — Cannot query field "price" on type "Product".',
    )
  })

  it('returns deprecations as warnings naming the field and the replacement', async () => {
    write({'src/a.ts': `${IMPORT}\n${CLIENT}\nexport const P = gql\`query P { products(first: 2) { nodes { handle } } }\`\n`})
    expect(await checkStorefrontQueries(root, schemaFetch())).toEqual([
      'src/a.ts:3 — The field Product.handle is deprecated. Use `id` instead. (Storefront API 2026-10)',
    ])
  })

  it('stops on a version Shopify does not publish', async () => {
    write({'src/a.ts': PRODUCTS.replace('2026-10', '2019-07')})
    await expect(checkStorefrontQueries(root, async () => jsonResponse(400, {error: 'Invalid API version'}))).rejects.toThrow(
      'Shopify does not publish Storefront API version 2019-07 (apiVersion in src/a.ts:2)',
    )
  })

  it('continues with one note when the schema cannot be fetched', async () => {
    write({'src/a.ts': PRODUCTS})
    const notes = await checkStorefrontQueries(root, async () => {
      throw new TypeError('fetch failed')
    })
    expect(notes).toEqual([
      '1 Storefront query found but not validated: the Storefront API 2026-10 schema could not be fetched from shopify.dev (fetch failed). The submit continues; run it again when online to have the queries checked.',
    ])
  })

  it('still stops on a query it cannot read when the schema cannot be fetched', async () => {
    write({'src/a.ts': `${PRODUCTS}const id = 1\nexport const Q = gql\`query { product(id: \${id}) { id } }\`\n`})
    const fetchImpl = vi.fn(async () => {
      throw new TypeError('fetch failed')
    })
    await expect(checkStorefrontQueries(root, fetchImpl)).rejects.toThrow(/src\/a\.ts:5 — a gql template inserts/)
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('stops on a re-exported client factory before fetching, even beside a direct client', async () => {
    write({
      'src/factory.ts': `export {createStorefrontClient as make} from '${STOREFRONT_LIBRARY}'\n`,
      'src/a.ts': `${IMPORT}\nexport const client = createStorefrontClient({apiVersion: '2026-07'})\nexport const P = gql\`query P { shop { name } }\`\n`,
    })
    const fetchImpl = schemaFetch()
    await expect(checkStorefrontQueries(root, fetchImpl)).rejects.toThrow(/src\/factory\.ts:1 — re-exports createStorefrontClient/)
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('stops on different apiVersion values and asks for one', async () => {
    write({'src/a.ts': PRODUCTS, 'src/b.ts': `${IMPORT}\nexport const other = createStorefrontClient({apiVersion: '2026-07'})\n`})
    const fetchImpl = schemaFetch()
    const failure = checkStorefrontQueries(root, fetchImpl)
    await expect(failure).rejects.toThrow(/cannot tell which client sends each query — use one apiVersion across the project/)
    await expect(failure).rejects.toThrow(/src\/a\.ts:2 — apiVersion '2026-10'\n {2}src\/b\.ts:2 — apiVersion '2026-07'/)
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('accepts several clients that name the same version', async () => {
    write({'src/a.ts': PRODUCTS, 'src/b.ts': `${IMPORT}\n${CLIENT}\n`})
    expect(await checkStorefrontQueries(root, schemaFetch())).toEqual([])
  })

  it('notes queries it cannot validate when no client names a version', async () => {
    write({'src/a.ts': `${IMPORT}\nexport const P = gql\`query P { shop { name } }\`\n`})
    const fetchImpl = schemaFetch()
    expect(await checkStorefrontQueries(root, fetchImpl)).toEqual([expect.stringMatching(/^1 Storefront query found in src\/ but not validated: no createStorefrontClient/)])
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})
