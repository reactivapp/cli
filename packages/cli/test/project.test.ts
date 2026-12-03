import {existsSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {createRequire} from 'node:module'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach, beforeEach, describe, expect, it} from 'vitest'

import {loadProjectIdentity} from '../src/lib/project'

describe('project identity', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'project-identity-'))
  })
  afterEach(() => {
    rmSync(dir, {recursive: true, force: true})
  })

  const conf = (appName: string) => writeFileSync(join(dir, 'reactiv.conf.js'), `module.exports = {appUuid: '3f1c9a2e-5b7d-4e8f-9a0b-1c2d3e4f5a6b', appName: '${appName}'}\n`)

  it('takes the slug from the root package.json name, the merchant slug app init wrote', () => {
    conf('Acme Shop Deluxe')
    writeFileSync(join(dir, 'package.json'), JSON.stringify({name: 'acme'}))
    expect(loadProjectIdentity(dir)).toEqual({appUuid: '3f1c9a2e-5b7d-4e8f-9a0b-1c2d3e4f5a6b', appName: 'Acme Shop Deluxe', slug: 'acme'})
  })

  it('falls back to the app name for projects scaffolded before the name carried the slug', () => {
    conf('Acme')
    writeFileSync(join(dir, 'package.json'), '{}')
    expect(loadProjectIdentity(dir).slug).toBe('acme')
    writeFileSync(join(dir, 'package.json'), JSON.stringify({name: '@scoped/Not A Slug'}))
    expect(loadProjectIdentity(dir).slug).toBe('acme')
  })

  it('rejects a project with no usable slug at all', () => {
    conf('***')
    writeFileSync(join(dir, 'package.json'), '{}')
    expect(() => loadProjectIdentity(dir)).toThrow('no usable name')
  })

  describe('reads reactiv.conf.js as data, never runs it', () => {
    const uuid = '3f1c9a2e-5b7d-4e8f-9a0b-1c2d3e4f5a6b'
    const write = (source: string) => {
      writeFileSync(join(dir, 'reactiv.conf.js'), source)
      writeFileSync(join(dir, 'package.json'), JSON.stringify({name: 'acme'}))
    }
    const marker = () => join(dir, 'ran')
    // Run as a module, this writes `ran` next to the file.
    const sideEffect = () => "require('node:fs').writeFileSync(require('node:path').join(__dirname, 'ran'), 'x')"

    it('reads the shape app init writes', () => {
      write(`// Reactiv Plus project settings\nmodule.exports = {\n  appUuid: '${uuid}',\n  appName: "Acme Shop",\n  bundleIdentifier: \`com.reactiv.acme\`,\n};\n`)
      expect(loadProjectIdentity(dir)).toEqual({appUuid: uuid, appName: 'Acme Shop', slug: 'acme'})
    })

    it('accepts template literals without substitutions', () => {
      write(`module.exports = {appUuid: \`${uuid}\`, appName: \`Acme\`}\n`)
      expect(loadProjectIdentity(dir).appName).toBe('Acme')
    })

    it.each([
      ['a call', `module.exports = {appUuid: (${sideEffect()}, '${uuid}'), appName: 'Acme'}`],
      ['a variable', `const id = '${uuid}'\nmodule.exports = {appUuid: id, appName: 'Acme'}`],
      ['a shorthand property', `const appUuid = '${uuid}'\nmodule.exports = {appUuid, appName: 'Acme'}`],
      ['a substituted template', `module.exports = {appUuid: \`\${${sideEffect()}}\`, appName: 'Acme'}`],
      ['a getter', `module.exports = {get appUuid() { ${sideEffect()}; return '${uuid}' }, appName: 'Acme'}`],
      ['a spread', `module.exports = {appUuid: '${uuid}', appName: 'Acme', ...(${sideEffect()})}`],
      ['an exported function result', `module.exports = (() => { ${sideEffect()}; return {appUuid: '${uuid}', appName: 'Acme'} })()`],
      ['no module.exports', `exports.appUuid = '${uuid}'\nexports.appName = 'Acme'`],
      ['a missing value', `module.exports = {appUuid: '${uuid}'}`],
    ])('refuses %s without running the file', (_label, source) => {
      write(`${source}\n`)
      expect(() => loadProjectIdentity(dir)).toThrow(/must be plain strings/)
      expect(existsSync(marker())).toBe(false)
    })

    it('allows a leading use strict directive', () => {
      write(`'use strict'\nmodule.exports = {appUuid: '${uuid}', appName: 'Acme'}\n`)
      expect(loadProjectIdentity(dir).appUuid).toBe(uuid)
    })

    it('refuses top-level side effects next to plain values without running them', () => {
      write(`${sideEffect()}\nmodule.exports = {appUuid: '${uuid}', appName: 'Acme'}\n`)
      expect(() => loadProjectIdentity(dir)).toThrow(/must contain only the module\.exports = \{\.\.\.\} assignment/)
      expect(existsSync(marker())).toBe(false)
      // Control: the same file, when run, does write the marker.
      createRequire(join(dir, 'reactiv.conf.js'))(join(dir, 'reactiv.conf.js'))
      expect(existsSync(marker())).toBe(true)
    })

    const plain = `module.exports = {appUuid: '${uuid}', appName: 'Acme'}`
    it.each([
      ['a second assignment in a block', `${plain}\nif (true) { ${sideEffect()}; module.exports = {appUuid: 'other', appName: 'Acme'} }`],
      ['a second assignment in a function', `${plain}\n;(function () { ${sideEffect()}; module.exports = {appUuid: 'other', appName: 'Acme'} })()`],
      ['a property assignment on module.exports', `${plain}\nmodule.exports.appUuid = (${sideEffect()}, 'other')`],
      ['Object.assign on module.exports', `${plain}\nObject.assign(module.exports, (${sideEffect()}, {appUuid: 'other'}))`],
      ['an exports property assignment', `${plain}\nexports.appUuid = (${sideEffect()}, 'other')`],
      ['use strict after the assignment', `${plain}\n'use strict'`],
    ])('refuses %s without running the file', (_label, source) => {
      write(`${source}\n`)
      expect(() => loadProjectIdentity(dir)).toThrow(/must contain only the module\.exports = \{\.\.\.\} assignment/)
      expect(existsSync(marker())).toBe(false)
    })

    it('reports a syntax error', () => {
      write(`module.exports = {appUuid: '${uuid}', appName: 'Acme'\n`)
      expect(() => loadProjectIdentity(dir)).toThrow(/failed to load reactiv\.conf\.js — fix the file and re-run: syntax error/)
    })

    it('keeps the empty-value message', () => {
      write(`module.exports = {appUuid: '', appName: 'Acme'}\n`)
      expect(() => loadProjectIdentity(dir)).toThrow('must export appUuid and appName as non-empty strings')
    })
  })
})
