#!/usr/bin/env node
// Builds the published CLI. Third-party code is compiled in here, from the
// versions in pnpm-lock.yaml, so installing @reactivapp/cli resolves nothing
// from the registry except the exact-pinned `typescript` (which has no
// dependencies of its own).
//
//   dist/index.js       CommonJS: our commands, @oclif/core and its dependencies.
//                       bin/run and oclif's explicit command strategy load it.
//   dist/ui.mjs         ES module: @reactivapp/cli-ui with ink and react. ink is
//                       ESM-only and uses top-level await, so it cannot live in
//                       the CommonJS file; index.js loads it with import().
//   dist/skills.mjs     ES module: the `skills` library (agent skill folders),
//                       ESM-only as well; loaded with import() by `reactiv skills`.
//   dist/THIRD_PARTY_NOTICES.txt
//                       name, version and licence text of every compiled-in package.
//
// Usage: node scripts/bundle.mjs [--packages <file>]   (writes name@version of every compiled-in package to <file>)

import * as esbuild from 'esbuild'
import * as fs from 'node:fs'
import * as path from 'node:path'
import {gunzipSync} from 'node:zlib'
import {fileURLToPath} from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const dist = path.join(root, 'dist')
// The bundle targets the oldest Node that package.json accepts; bin/run checks
// the same engines.node range before loading it.
const nodeMajor = Number.parseInt(JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).engines.node.replace(/^\D+/, ''), 10)
if (!Number.isInteger(nodeMajor)) throw new Error('package.json engines.node must name a minimum Node major, such as ">=24"')

fs.rmSync(dist, {recursive: true, force: true})

const common = {
  bundle: true,
  platform: 'node',
  target: `node${nodeMajor}`,
  absWorkingDir: root,
  // Comments carry no behaviour. Dropping them (licence comments included,
  // the notices file carries those) keeps third-party prose, and the URLs in
  // it, out of the package. esbuild keeps comments unless whitespace is
  // minified; names are left as they are, so stack traces stay readable.
  legalComments: 'none',
  minifyWhitespace: true,
  metafile: true,
  logLevel: 'warning',
  logOverride: {
    // src/lib/project.ts requires the merchant's own reactiv.conf.js by path on
    // purpose; it must stay a runtime require.
    'unsupported-require-call': 'silent',
  },
}

// The ES module bundles are separate files; the CLI's `import('@reactivapp/cli-ui')`
// and `import('skills')` calls are pointed at them.
const esmAsSiblingFiles = {
  name: 'esm-as-sibling-files',
  setup(build) {
    build.onResolve({filter: /^@reactivapp\/cli-ui$/}, () => ({path: './ui.mjs', external: true}))
    build.onResolve({filter: /^skills$/}, () => ({path: './skills.mjs', external: true}))
  },
}

// With DEV=true ink imports its React devtools bridge, which needs the
// optional react-devtools-core that is never installed for merchants. The
// bridge is left out and fails the way a missing module does, so ink prints
// its usual hint instead.
const noInkDevtools = {
  name: 'no-ink-devtools',
  setup(build) {
    build.onResolve({filter: /^\.\/devtools\.js$/}, args =>
      /[/\\]ink[/\\]build[/\\]/.test(args.importer) ? {path: 'ink-devtools', namespace: 'stub'} : undefined,
    )
    build.onLoad({filter: /.*/, namespace: 'stub'}, () => ({
      contents: "const error = new Error('react-devtools-core is not included'); error.code = 'ERR_MODULE_NOT_FOUND'; throw error",
      loader: 'js',
    }))
  },
}

const main = await esbuild.build({
  ...common,
  entryPoints: [path.join(root, 'src/index.ts')],
  outfile: path.join(dist, 'index.js'),
  format: 'cjs',
  external: ['typescript'],
  plugins: [esmAsSiblingFiles],
})

const ui = await esbuild.build({
  ...common,
  stdin: {contents: "export * from '@reactivapp/cli-ui'", resolveDir: root, loader: 'js'},
  outfile: path.join(dist, 'ui.mjs'),
  format: 'esm',
  // react and ink pick their production code paths, as installed copies do
  // when NODE_ENV=production; the development paths only add warnings.
  define: {'process.env.NODE_ENV': '"production"'},
  plugins: [noInkDevtools],
  // CommonJS dependencies (react) call require() for Node built-ins.
  banner: {js: "import {createRequire as __createRequire} from 'node:module';const require = __createRequire(import.meta.url);"},
})

const skills = await esbuild.build({
  ...common,
  stdin: {contents: "export * from 'skills'", resolveDir: root, loader: 'js'},
  outfile: path.join(dist, 'skills.mjs'),
  format: 'esm',
  banner: {js: "import {createRequire as __createRequire} from 'node:module';const require = __createRequire(import.meta.url);"},
})

// Every compiled-in package, from the bundler's own record of its inputs.
const packagesIn = metafile => {
  const found = new Map()
  for (const input of Object.keys(metafile.inputs)) {
    const match = input.match(/^(.*node_modules\/(@[^/]+\/[^/]+|[^@/][^/]*))\//)
    if (!match) continue
    const dir = path.resolve(root, match[1])
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
    found.set(`${manifest.name}@${manifest.version}`, {dir, manifest})
  }
  return found
}

const bundled = new Map([...packagesIn(main.metafile), ...packagesIn(ui.metafile), ...packagesIn(skills.metafile)])
const own = name => name.startsWith('@reactivapp/')

// Packages that compile third-party code into their own files and list its
// licences in a file of their own; that file is added to their notice.
const VENDORED_NOTICES = {skills: 'dist/THIRD-PARTY-LICENSES.md.gz'}
const vendoredNotice = (dir, manifest) => {
  const file = VENDORED_NOTICES[manifest.name]
  if (!file) return []
  const content = fs.readFileSync(path.join(dir, file))
  return [(file.endsWith('.gz') ? gunzipSync(content) : content).toString('utf8').trim()]
}

const LICENCE_FILE = /^(licen[cs]e|copying|notice)([.-][a-z0-9.-]+)?$/i
// A few MIT packages publish no licence file, only the SPDX id and a
// copyright header in their sources. Their notice is the MIT text with that
// holder; any other licence without a file stops the build.
const COPYRIGHT_FROM_SOURCE_HEADER = {'yoga-layout': 'Meta Platforms, Inc. and affiliates.'}
const MIT_TEXT = `Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.`
const mitWithoutFile = (id, manifest) => {
  const holder = COPYRIGHT_FROM_SOURCE_HEADER[manifest.name]
  if (manifest.license !== 'MIT' || !holder) {
    throw new Error(`${id} (${manifest.license}) ships no licence file; add its notice here by hand before bundling it`)
  }
  return `MIT License\n\nCopyright (c) ${holder}\n\n${MIT_TEXT}`
}

const notices = [...bundled.entries()]
  .filter(([, {manifest}]) => !own(manifest.name))
  .sort(([a], [b]) => a.localeCompare(b))
  .map(([id, {dir, manifest}]) => {
    const files = fs.readdirSync(dir).filter(file => LICENCE_FILE.test(file)).sort()
    const texts = files.map(file => fs.readFileSync(path.join(dir, file), 'utf8').trim())
    if (texts.length === 0) texts.push(mitWithoutFile(id, manifest))
    texts.push(...vendoredNotice(dir, manifest))
    return `${id} (${manifest.license})\n\n${texts.join('\n\n')}`
  })

fs.writeFileSync(
  path.join(dist, 'THIRD_PARTY_NOTICES.txt'),
  `@reactivapp/cli includes the following third-party software.\n\n${notices.join(`\n\n${'-'.repeat(72)}\n\n`)}\n`,
)

const listFlag = process.argv.indexOf('--packages')
if (listFlag !== -1) {
  const list = [...bundled.keys()].sort()
  fs.writeFileSync(path.resolve(process.argv[listFlag + 1]), `${list.join('\n')}\n`)
}
