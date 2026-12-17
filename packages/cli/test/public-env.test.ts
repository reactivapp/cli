import {mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach, beforeEach, describe, expect, it} from 'vitest'

import {assertImportsDeclared, readDeclaredPackages} from '../src/lib/imports.js'
import {
  APP_ENV_BLOCK_END,
  APP_ENV_BLOCK_START,
  assertNoOwnPublicEnv,
  assertPublicReadsSet,
  collectPublicReads,
  describePublicEnv,
  findPublicReads,
  parsePublicEnv,
  planAppEnv,
  PUBLIC_ENV_WARNING,
  readPublicEnv,
  renderPublicEnv,
  syncAppEnv,
  writeSubmittedPublicEnv,
} from '../src/lib/public-env.js'

const errorOf = (text: string): string => {
  try {
    parsePublicEnv(text)
  } catch (error) {
    return (error as Error).message
  }
  throw new Error('expected the file to be refused')
}

describe('parsePublicEnv', () => {
  it('reads NAME=value lines and skips blank lines and # comments', () => {
    const text = '# shop settings\n\nPUBLIC_API_URL=https://example.com/api?x=1&y=2\n   \nPUBLIC_FLAG_2=on\n'
    expect(parsePublicEnv(text)).toEqual([
      {name: 'PUBLIC_API_URL', value: 'https://example.com/api?x=1&y=2', line: 3},
      {name: 'PUBLIC_FLAG_2', value: 'on', line: 5},
    ])
  })

  it('takes the value as everything after the first =', () => {
    expect(parsePublicEnv('PUBLIC_A=b=c==')).toEqual([{name: 'PUBLIC_A', value: 'b=c==', line: 1}])
  })

  it('accepts an empty file, a file without a final newline, and CRLF line endings', () => {
    expect(parsePublicEnv('')).toEqual([])
    expect(parsePublicEnv('PUBLIC_A=1')).toEqual([{name: 'PUBLIC_A', value: '1', line: 1}])
    expect(parsePublicEnv('PUBLIC_A=1\r\nPUBLIC_B=2\r\n')).toEqual([
      {name: 'PUBLIC_A', value: '1', line: 1},
      {name: 'PUBLIC_B', value: '2', line: 2},
    ])
  })

  it('refuses a line that is not NAME=value', () => {
    expect(errorOf('PUBLIC_A=1\nPUBLIC_B\n')).toContain('line 2: not a NAME=value line')
  })

  it.each([
    ['API_URL=x', 'no PUBLIC_ prefix'],
    ['public_api=x', 'lowercase'],
    ['PUBLIC_=x', 'nothing after the prefix'],
    ['PUBLIC_A-B=x', 'a dash'],
    [' PUBLIC_A=x', 'a leading space'],
    ['PUBLIC_A =x', 'a space before ='],
    ['export PUBLIC_A=x', 'an export prefix'],
  ])('refuses the name %j (%s) and does not echo it', line => {
    const message = errorOf(`${line}\n`)
    expect(message).toContain('line 1: the name must start with PUBLIC_ and use only A-Z, 0-9 and _')
    expect(message).not.toContain(line.trim())
  })

  it('refuses a name longer than 64 characters without printing it, and accepts exactly 64', () => {
    const name64 = `PUBLIC_${'A'.repeat(57)}`
    expect(name64).toHaveLength(64)
    expect(parsePublicEnv(`${name64}=1`)).toHaveLength(1)
    const name65 = `${name64}B`
    expect(name65).toHaveLength(65)
    const message = errorOf(`PUBLIC_OK=1\n${name65}=1\n`)
    expect(message).toContain('line 2: the name is longer than 64 characters')
    expect(message).not.toContain(name65)
    expect(message).not.toContain(name64)
  })

  it('refuses a name set twice, naming both lines', () => {
    expect(errorOf('PUBLIC_A=1\n# again\nPUBLIC_A=2\n')).toContain('line 3: PUBLIC_A is already set on line 1')
  })

  it('refuses an empty value', () => {
    expect(errorOf('PUBLIC_A=\n')).toContain('line 1: PUBLIC_A has an empty value')
  })

  it('accepts a 1,024-character value and refuses 1,025', () => {
    expect(parsePublicEnv(`PUBLIC_A=${'v'.repeat(1024)}`)[0].value).toHaveLength(1024)
    const message = errorOf(`PUBLIC_A=${'v'.repeat(1025)}`)
    expect(message).toContain('line 1: the value of PUBLIC_A is longer than 1024 characters')
    expect(message).not.toContain('vvvv')
  })

  it.each([
    ['a double quote', 'ab"cd'],
    ['a single quote', "ab'cd"],
    ['a backslash', 'ab\\cd'],
    ['a hash', 'ab#cd'],
    ['a dollar sign', 'ab$cd'],
    ['a backtick', 'ab`cd'],
  ])('refuses a value with %s and does not echo it', (_reason, value) => {
    const message = errorOf(`PUBLIC_A=${value}\n`)
    expect(message).toContain('line 1: the value of PUBLIC_A contains a character that is not allowed')
    expect(message).not.toContain(value)
  })

  it.each([
    ['a tab', 'ab\tcd'],
    ['a non-ASCII letter', 'café'],
    ['a control character', 'ab\u0007cd'],
    ['a lone carriage return', 'ab\rcd'],
  ])('refuses a value with %s', (_reason, value) => {
    const message = errorOf(`PUBLIC_A=${value}\n`)
    expect(message).toContain('line 1: the value of PUBLIC_A contains a character that is not printable ASCII')
    expect(message).not.toContain(value)
  })

  it.each([['a leading space', ' abc'], ['a trailing space', 'abc '], ['only spaces', '   ']])('refuses a value with %s', (_reason, value) => {
    expect(errorOf(`PUBLIC_A=${value}\n`)).toContain('line 1: the value of PUBLIC_A starts or ends with a space')
  })

  it('allows inner spaces and every other printable character', () => {
    const value = 'a b!%&()*+,-./:;<=>?@[]^_{|}~09AZaz'
    expect(parsePublicEnv(`PUBLIC_A=${value}`)[0].value).toBe(value)
  })

  it('accepts 50 variables and refuses 51', () => {
    const lines = (count: number): string => Array.from({length: count}, (_, index) => `PUBLIC_V${index}=1`).join('\n')
    expect(parsePublicEnv(lines(50))).toHaveLength(50)
    expect(errorOf(lines(51))).toContain('51 variables are set; at most 50 are allowed')
  })

  it('lists every problem in one error, each with its line number', () => {
    const message = errorOf('PUBLIC_OK=1\nbad line\nPUBLIC_A=$x\nPUBLIC_OK=2\n')
    expect(message.split('\n')).toEqual([
      '.env is not valid:',
      '  line 2: not a NAME=value line (lines are NAME=value, blank, or start with #)',
      '  line 3: the value of PUBLIC_A contains a character that is not allowed: " \' \\ # $ or backtick',
      '  line 4: PUBLIC_OK is already set on line 1; set each name once',
    ])
  })
})

describe('renderPublicEnv', () => {
  it('writes one line per variable sorted by name, with a final newline and nothing else', () => {
    const variables = parsePublicEnv('# c\nPUBLIC_B=2\n\nPUBLIC_A_2=3\nPUBLIC_A=1\n')
    expect(renderPublicEnv(variables)).toBe('PUBLIC_A=1\nPUBLIC_A_2=3\nPUBLIC_B=2\n')
  })

  it('sorts by character code, not by locale', () => {
    expect(renderPublicEnv(parsePublicEnv('PUBLIC_A_FLAG=1\nPUBLIC_API=2\nPUBLIC_A1=3'))).toBe('PUBLIC_A1=3\nPUBLIC_API=2\nPUBLIC_A_FLAG=1\n')
  })

  it('is empty for no variables', () => {
    expect(renderPublicEnv([])).toBe('')
  })
})

describe('files on disk', () => {
  let root: string
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'public-env-'))
    mkdirSync(join(root, 'src'), {recursive: true})
    mkdirSync(join(root, 'app'), {recursive: true})
  })
  afterEach(() => rmSync(root, {recursive: true, force: true}))

  it('readPublicEnv treats a missing .env as no variables', () => {
    expect(readPublicEnv(root)).toEqual([])
  })

  it('readPublicEnv names the file in its error', () => {
    writeFileSync(join(root, '.env'), 'NOPE=1\n')
    expect(() => readPublicEnv(root)).toThrow(/^\.env at the project root is not valid:\n {2}line 1: /)
  })

  describe('app/.env block', () => {
    const appEnv = (): string => readFileSync(join(root, 'app', '.env'), 'utf8')
    const vars = (text: string) => parsePublicEnv(text)

    it('creates app/.env with the block when it is missing', () => {
      expect(syncAppEnv(join(root, 'app'), vars('PUBLIC_B=2\nPUBLIC_A=1\n'))).toBe(true)
      expect(appEnv()).toBe(`${APP_ENV_BLOCK_START}\nPUBLIC_A=1\nPUBLIC_B=2\n${APP_ENV_BLOCK_END}\n`)
    })

    it('does not create app/.env when there are no variables', () => {
      expect(syncAppEnv(join(root, 'app'), [])).toBe(false)
      expect(existsSync(join(root, 'app', '.env'))).toBe(false)
    })

    it('appends the block after the lines already there and keeps them untouched', () => {
      writeFileSync(join(root, 'app', '.env'), 'PLATFORM_SETTING=1\n# a comment')
      syncAppEnv(join(root, 'app'), vars('PUBLIC_A=1'))
      expect(appEnv()).toBe(`PLATFORM_SETTING=1\n# a comment\n${APP_ENV_BLOCK_START}\nPUBLIC_A=1\n${APP_ENV_BLOCK_END}\n`)
    })

    it('replaces the block, reports no change when the values are the same, and leaves the file as it was', () => {
      writeFileSync(join(root, 'app', '.env'), 'X=1\n')
      expect(syncAppEnv(join(root, 'app'), vars('PUBLIC_A=1'))).toBe(true)
      const first = appEnv()
      expect(syncAppEnv(join(root, 'app'), vars('PUBLIC_A=1'))).toBe(false)
      expect(appEnv()).toBe(first)
      expect(syncAppEnv(join(root, 'app'), vars('PUBLIC_A=2'))).toBe(true)
      expect(appEnv()).toBe(`X=1\n${APP_ENV_BLOCK_START}\nPUBLIC_A=2\n${APP_ENV_BLOCK_END}\n`)
    })

    it('moves a block from the middle of the file to the end, keeping the other lines in order', () => {
      writeFileSync(join(root, 'app', '.env'), `A=1\n${APP_ENV_BLOCK_START}\nPUBLIC_A=1\n${APP_ENV_BLOCK_END}\nB=2\n`)
      expect(syncAppEnv(join(root, 'app'), vars('PUBLIC_A=1'))).toBe(false)
      expect(appEnv()).toBe(`A=1\nB=2\n${APP_ENV_BLOCK_START}\nPUBLIC_A=1\n${APP_ENV_BLOCK_END}\n`)
    })

    it('removes the block when the variables are gone and reports the change', () => {
      writeFileSync(join(root, 'app', '.env'), `A=1\n${APP_ENV_BLOCK_START}\nPUBLIC_A=1\n${APP_ENV_BLOCK_END}\n`)
      expect(syncAppEnv(join(root, 'app'), [])).toBe(true)
      expect(appEnv()).toBe('A=1\n')
    })

    it('refuses a stray marker and changes nothing', () => {
      const content = `A=1\n${APP_ENV_BLOCK_START}\nPUBLIC_A=1\n`
      writeFileSync(join(root, 'app', '.env'), content)
      expect(() => syncAppEnv(join(root, 'app'), vars('PUBLIC_A=1'))).toThrow('has a reactiv public env marker without its partner')
      expect(appEnv()).toBe(content)
    })

    it('refuses to write through a symlink', () => {
      writeFileSync(join(root, 'elsewhere'), 'A=1\n')
      symlinkSync(join(root, 'elsewhere'), join(root, 'app', '.env'))
      expect(() => syncAppEnv(join(root, 'app'), vars('PUBLIC_A=1'))).toThrow('is not a regular file')
      expect(readFileSync(join(root, 'elsewhere'), 'utf8')).toBe('A=1\n')
    })

    it('uses markers react-native-config skips: comment lines, ASCII only, without =', () => {
      for (const marker of [APP_ENV_BLOCK_START, APP_ENV_BLOCK_END]) {
        expect(marker.startsWith('#')).toBe(true)
        expect(marker).toMatch(/^[\x20-\x7E]+$/)
        expect(marker).not.toContain('=')
      }
    })

    it('planAppEnv leaves an absent file absent when there is nothing to write', () => {
      expect(planAppEnv(undefined, [], 'app/.env')).toEqual({content: undefined, changed: false})
    })
  })

  describe('reads in src/', () => {
    const IMPORT = "import Config from 'react-native-config'\n"
    const readsIn = (source: string, fileName = 'a.ts') => collectPublicReads(source, fileName)

    it('finds reads per name with the files that read them, only through the default import', () => {
      mkdirSync(join(root, 'src', 'deep'), {recursive: true})
      writeFileSync(join(root, 'src', 'a.ts'), `${IMPORT}export const u = Config.PUBLIC_API_URL + Config.PUBLIC_API_URL\n`)
      writeFileSync(join(root, 'src', 'deep', 'b.tsx'), `${IMPORT}export const x = [Config.PUBLIC_API_URL, Config.PUBLIC_FLAG]\n`)
      writeFileSync(join(root, 'src', 'notes.md'), `${IMPORT}Config.PUBLIC_IN_DOCS\n`)
      writeFileSync(join(root, 'src', 'c.ts'), `${IMPORT}export const y = MyConfig.PUBLIC_OTHER + Config.public_lower\n`)
      writeFileSync(join(root, 'src', 'd.ts'), 'export const z = Config.PUBLIC_NOT_IMPORTED\n')
      expect(findPublicReads(root)).toEqual({
        reads: new Map([
          ['PUBLIC_API_URL', ['src/a.ts', 'src/deep/b.tsx']],
          ['PUBLIC_FLAG', ['src/deep/b.tsx']],
        ]),
        unchecked: [],
      })
    })

    it('finds a read written across lines', () => {
      expect(readsIn(`${IMPORT}export const u = Config\n  .PUBLIC_API_URL\n`).names).toEqual(['PUBLIC_API_URL'])
    })

    it('does not count comments or strings', () => {
      const source = `${IMPORT}// Config.PUBLIC_OLD\n/* Config.PUBLIC_OLDER */\nexport const s = 'Config.PUBLIC_IN_STRING'\nexport const t = \`Config.PUBLIC_IN_TEMPLATE\`\n`
      expect(readsIn(source)).toEqual({names: [], unchecked: []})
    })

    it('follows the local name of the default import', () => {
      expect(readsIn("import Env from 'react-native-config'\nexport const u = [Env.PUBLIC_A, Config.PUBLIC_B]\n").names).toEqual(['PUBLIC_A'])
    })

    it('counts element access with a string literal', () => {
      expect(readsIn(`${IMPORT}export const u = [Config['PUBLIC_A'], Config["PUBLIC_B"], Config[\`PUBLIC_C\`]]\n`).names).toEqual(['PUBLIC_A', 'PUBLIC_B', 'PUBLIC_C'])
    })

    it('counts object destructuring, with and without a rename', () => {
      const source = `${IMPORT}const {PUBLIC_A, PUBLIC_B: b, 'PUBLIC_C': c, ['PUBLIC_D']: d} = Config\nexport const all = [PUBLIC_A, b, c, d]\n`
      expect(readsIn(source).names).toEqual(['PUBLIC_A', 'PUBLIC_B', 'PUBLIC_C', 'PUBLIC_D'])
    })

    it('reports a read whose name is not a literal as unchecked, with its line, and does not count it', () => {
      const source = `${IMPORT}const name = 'PUBLIC_A'\nexport const u = Config[name]\nconst {[name]: v, ...rest} = Config\nexport const w = [v, rest]\n`
      expect(readsIn(source)).toEqual({names: [], unchecked: [3, 4, 4]})
      mkdirSync(join(root, 'src'), {recursive: true})
      writeFileSync(join(root, 'src', 'a.ts'), source)
      expect(findPublicReads(root).unchecked).toEqual([
        {file: 'src/a.ts', line: 3},
        {file: 'src/a.ts', line: 4},
        {file: 'src/a.ts', line: 4},
      ])
    })

    it.each([
      ["import {Config} from 'react-native-config'", 'Config'],
      ["import {Config as Env} from 'react-native-config'", 'Env'],
      ["import {default as Env} from 'react-native-config'", 'Env'],
      ["import Other, {Config as Env} from 'react-native-config'", 'Env'],
    ])('follows the named import %j', (statement, local) => {
      expect(readsIn(`${statement}\nexport const u = ${local}.PUBLIC_A\n`).names).toEqual(['PUBLIC_A'])
    })

    it('ignores type-only named imports and other named exports', () => {
      expect(readsIn("import type {Config} from 'react-native-config'\nexport type T = typeof Config.PUBLIC_A\n").names).toEqual([])
      expect(readsIn("import {type Config} from 'react-native-config'\nexport type T = typeof Config.PUBLIC_A\n").names).toEqual([])
      expect(readsIn("import {NativeConfig} from 'react-native-config'\nexport const u = NativeConfig.PUBLIC_A\n").names).toEqual([])
    })

    it('ignores names outside the PUBLIC_ pattern and type-only imports', () => {
      expect(readsIn(`${IMPORT}export const u = [Config.API_URL, Config['public_x']]\n`).names).toEqual([])
      expect(readsIn("import type Config from 'react-native-config'\nexport type T = typeof Config.PUBLIC_A\n").names).toEqual([])
    })

    it('stops on a name that is read and not set, with the names and the files', () => {
      const reads = new Map([['PUBLIC_B', ['src/b.ts']], ['PUBLIC_A', ['src/a.ts', 'src/c.ts']], ['PUBLIC_SET', ['src/a.ts']]])
      expect(() => assertPublicReadsSet(reads, parsePublicEnv('PUBLIC_SET=1'))).toThrow(
        [
          'src/ reads variables that .env at the project root does not set:',
          '  PUBLIC_A: src/a.ts, src/c.ts',
          '  PUBLIC_B: src/b.ts',
          'Add each one to .env as NAME=value, or remove the read.',
        ].join('\n'),
      )
    })

    it('returns names that are set and never read as notes', () => {
      expect(assertPublicReadsSet(new Map([['PUBLIC_A', ['src/a.ts']]]), parsePublicEnv('PUBLIC_B=1\nPUBLIC_A=1'))).toEqual({unread: ['PUBLIC_B']})
    })
  })

  describe('submission file', () => {
    it('refuses a src/public.env of the developer, in any case', () => {
      expect(() => assertNoOwnPublicEnv(join(root, 'src'))).not.toThrow()
      writeFileSync(join(root, 'src', 'Public.env'), 'x')
      expect(() => assertNoOwnPublicEnv(join(root, 'src'))).toThrow('src/Public.env is reserved')
    })

    it('writes the staged file in the contract format and writes nothing for no variables', () => {
      writeSubmittedPublicEnv(root, [])
      expect(existsSync(join(root, 'src', 'public.env'))).toBe(false)
      writeSubmittedPublicEnv(root, parsePublicEnv('# x\n\nPUBLIC_Z=last\nPUBLIC_A=first\n'))
      expect(readFileSync(join(root, 'src', 'public.env'), 'utf8')).toBe('PUBLIC_A=first\nPUBLIC_Z=last\n')
    })

    it('never overwrites a file of that name already in the staged copy', () => {
      writeFileSync(join(root, 'src', 'public.env'), 'mine')
      expect(() => writeSubmittedPublicEnv(root, parsePublicEnv('PUBLIC_A=1'))).toThrow(/EEXIST/)
      expect(readFileSync(join(root, 'src', 'public.env'), 'utf8')).toBe('mine')
    })

    it('describes names, values and the exact warning', () => {
      expect(describePublicEnv(parsePublicEnv('PUBLIC_B=2\nPUBLIC_A=1'))).toEqual([
        'PUBLIC_ variables written to src/public.env:',
        '  PUBLIC_A=1',
        '  PUBLIC_B=2',
        'These values are built into the app. Anyone who has the app can read them. Do not put a secret key here; keep secrets on a server.',
      ])
      expect(PUBLIC_ENV_WARNING).toBe(
        'These values are built into the app. Anyone who has the app can read them. Do not put a secret key here; keep secrets on a server.',
      )
    })
  })

  describe('import check for react-native-config', () => {
    const writePlatform = (dependencies: Record<string, string>): void => {
      const dir = join(root, 'node_modules', '@reactivapp', 'mobile')
      mkdirSync(dir, {recursive: true})
      writeFileSync(join(dir, 'package.json'), JSON.stringify({name: '@reactivapp/mobile', version: '1.0.0', dependencies}))
      writeFileSync(join(root, 'package.json'), JSON.stringify({name: 'acme', dependencies: {}}))
      writeFileSync(join(root, 'src', 'index.ts'), "import Config from 'react-native-config'\nexport const url = Config.PUBLIC_API_URL\n")
    }
    const layout = () => ({root, appDir: join(root, 'app')})

    it('passes when the platform package supplies react-native-config', () => {
      writePlatform({'react-native-config': '1.7.2'})
      expect(assertImportsDeclared(root, readDeclaredPackages(layout()))).toEqual([])
    })

    it('still refuses it when the platform does not supply it and package.json does not declare it', () => {
      writePlatform({})
      expect(() => assertImportsDeclared(root, readDeclaredPackages(layout()))).toThrow('react-native-config: "react-native-config" in src/index.ts:1')
    })
  })
})
