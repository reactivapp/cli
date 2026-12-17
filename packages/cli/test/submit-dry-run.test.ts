import {execFileSync} from 'node:child_process'
import {existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname, join} from 'node:path'
import {afterEach, beforeEach, describe, expect, it} from 'vitest'

import {
  API_KEY,
  assertNoSecrets,
  DASHBOARD_URL,
  errorReply,
  isolatedEnv,
  MERCHANT,
  meResponse,
  OTHER_TOKEN,
  REGISTRY_URL,
  runCli,
  startMockVending,
  SUBMISSION_ID,
  submitResponse,
  tokenResponse,
  type MockReply,
} from './helpers/fixtures'
import {installNpmShim, type NpmShim} from './helpers/npm-shim'
import {SECRET_PATTERNS} from '../src/lib/secret-scan.js'
import {computeSha256} from '../src/lib/submission.js'

const PLATFORM_PEERS = {'@reactivapp/mobile': '2608.13.1', react: '19.2.3', 'react-native': '0.86.0'}

const LIBRARY_MANIFEST = {
  workspaces: ['app'],
  name: 'acme',
  version: '0.0.1',
  private: true,
  main: 'src/index.ts',
  'react-native': 'src/index.ts',
  files: ['src'],
  scripts: {typecheck: 'node node_modules/@reactivapp/mobile/toolchain/typecheck.mjs', prepack: 'exit 1'},
  dependencies: {'date-fns': '4.1.0'},
  peerDependencies: PLATFORM_PEERS,
  devDependencies: {typescript: '~5.8.3'},
  publishConfig: {registry: 'https://registry.npmjs.org/'},
}

const APP_MANIFEST = {name: 'acme-app', private: true, dependencies: {...PLATFORM_PEERS}}

const writeInstalled = (appDir: string, name: string, manifest: object): void => {
  mkdirSync(join(appDir, 'node_modules', name), {recursive: true})
  writeFileSync(join(appDir, 'node_modules', name, 'package.json'), JSON.stringify({name, ...manifest}))
}

const writeFixtureProject = (root: string): void => {
  writeFileSync(join(root, 'reactiv.conf.js'), `module.exports = {appUuid: '${MERCHANT.appUuid}', appName: 'Acme'}\n`)
  writeFileSync(join(root, 'package.json'), JSON.stringify(LIBRARY_MANIFEST, null, 2))
  mkdirSync(join(root, 'src', 'customizations'), {recursive: true})
  writeFileSync(
    join(root, 'src', 'index.ts'),
    "export {CustomCompositions} from './customizations/CustomCompositions';\nexport {registerCustomComponents} from './customizations/registerCustomComponents';\n",
  )
  writeFileSync(join(root, 'src', 'customizations', 'CustomCompositions.tsx'), "import {format} from 'date-fns';\nexport const CustomCompositions = {format};\n")
  writeFileSync(join(root, 'src', 'customizations', 'registerCustomComponents.tsx'), 'export function registerCustomComponents() {}\n')
  // Local-only content beside the library that must never be packed.
  writeFileSync(join(root, 'tsconfig.json'), '{}\n')
  const appDir = join(root, 'app')
  mkdirSync(appDir)
  writeFileSync(join(appDir, 'package.json'), JSON.stringify(APP_MANIFEST, null, 2))
  writeFileSync(join(dirname(appDir), 'package-lock.json'), JSON.stringify({packages: {'node_modules/@reactivapp/mobile': {version: '2608.13.1'}}}))
  writeFileSync(join(appDir, 'index.js'), "import '@reactivapp/mobile/src/index';\n")
  writeInstalled(root, '@reactivapp/mobile', {version: '2608.13.1', dependencies: {}})
  writeInstalled(root, 'react', {version: '19.2.3'})
  writeInstalled(root, 'react-native', {version: '0.86.0'})
  writeInstalled(root, 'date-fns', {version: '4.1.0'})
}

describe('app submit against a mock vending API and a fixture registry', () => {
  let workDir: string
  let projectDir: string
  let shim: NpmShim
  let mock: Awaited<ReturnType<typeof startMockVending>>
  let tokenReplies: MockReply[]
  let submitReply: MockReply
  let env: NodeJS.ProcessEnv

  beforeEach(async () => {
    workDir = realpathSync(mkdtempSync(join(tmpdir(), 'submit-dry-run-')))
    projectDir = join(workDir, 'project')
    mkdirSync(projectDir)
    writeFixtureProject(projectDir)
    shim = installNpmShim(workDir)
    tokenReplies = []
    submitReply = {status: 200, body: submitResponse()}
    mock = await startMockVending({
      'GET /v1/me': () => ({status: 200, body: meResponse()}),
      'POST /v1/tokens': () => tokenReplies.shift() ?? {status: 200, body: tokenResponse()},
      'POST /v1/submissions': () => submitReply,
    })
    env = isolatedEnv(join(workDir, 'home'), {
      ...shim.env,
      REACTIV_VENDING_API_URL: mock.url,
      REACTIV_API_KEY: API_KEY,
      FAKE_NPM_PUBLISH_COPY: join(workDir, 'published.tgz'),
    })
  })

  afterEach(async () => {
    await mock.close()
    rmSync(workDir, {recursive: true, force: true})
  })

  const submit = async (
    registryVersions: string[],
    {viewFailure, dryRun = true}: {viewFailure?: {status: number; stderr: string}; dryRun?: boolean} = {},
  ) => {
    writeFileSync(shim.env.FAKE_NPM_VIEW_STDOUT, viewFailure ? '' : JSON.stringify(registryVersions))
    writeFileSync(shim.env.FAKE_NPM_VIEW_STDERR, viewFailure?.stderr ?? '')
    const result = await runCli(['app', 'submit', ...(dryRun ? ['--dry-run'] : [])], {
      cwd: projectDir,
      env: {...env, FAKE_NPM_VIEW_STATUS: String(viewFailure?.status ?? 0)},
    })
    assertNoSecrets(result.stdout, result.stderr, readFileSync(shim.log, 'utf8'))
    return result
  }

  const npmCalls = (verb: string): string[] =>
    readFileSync(shim.log, 'utf8').split('\n').filter(line => line.startsWith(`${verb} `))

  // oclif wraps long error lines behind a ' ›' gutter; join them back up.
  const flat = (text: string): string => text.replace(/\s*›\s*/g, ' ').replace(/\s+/g, ' ')

  const recordCalls = () => mock.requests.filter(request => request.method === 'POST' && request.path === '/v1/submissions')

  const publishedTarball = (): string => {
    if (npmCalls('publish').length === 0) throw new Error('nothing was published')
    return join(workDir, 'published.tgz')
  }

  it('prints the allocated prerelease version, its review cycle and the vended registry', async () => {
    const result = await submit(['0.1.0', '0.1.1', '0.1.2', '0.1.3', '0.1.4', '0.1.5', '0.1.6', '0.1.7', '0.1.8-draft.1'])
    expect(result.code).toBe(0)
    expect(result.stdout).toContain('Dry run complete (publish skipped)')
    expect(result.stdout).toContain('@reactiv-submissions/acme@0.1.8-draft.2')
    expect(result.stdout).toContain('review cycle 0.1.8 (approval will publish 0.1.8)')
    expect(result.stdout).toContain('dist-tag draft')
    // The receipt banner wraps long lines; compare with its borders and whitespace removed.
    expect(result.stdout.replace(/[│\s]/g, '')).toContain(`registry${REGISTRY_URL}`)
    expect(npmCalls('view')[0]).toBe(
      `view @reactiv-submissions/acme@draft versions --json --@reactiv-submissions:registry=${REGISTRY_URL} --loglevel notice`,
    )
  }, 30_000)

  it('moves to the next base after approval published the draft base', async () => {
    const result = await submit(['0.1.7', '0.1.8-draft.1', '0.1.8-draft.2', '0.1.8'])
    expect(result.stdout).toContain('@reactiv-submissions/acme@0.1.9-draft.1')
  }, 30_000)

  it('allocates 0.1.0-draft.1 when the package was never published', async () => {
    const result = await submit([], {viewFailure: {status: 1, stderr: 'npm error code E404\nnpm error 404 Not Found'}})
    expect(result.stdout).toContain('@reactiv-submissions/acme@0.1.0-draft.1')
    expect(result.stdout).toContain('review cycle 0.1.0')
  }, 30_000)

  it('heals a registry E401 with one silent re-mint and one retry', async () => {
    tokenReplies.push({status: 200, body: tokenResponse()}, {status: 200, body: tokenResponse({token: OTHER_TOKEN})})
    const result = await runCli(['app', 'submit', '--dry-run'], {cwd: projectDir, env: {...env, FAKE_NPM_E401_ONCE: join(workDir, 'e401-done')}})
    expect(result.code).toBe(0)
    expect(result.stdout).toContain('Dry run complete')
    expect(mock.requests.filter(request => request.path === '/v1/tokens')).toHaveLength(2)
    expect(readFileSync(join(projectDir, '.npmrc'), 'utf8')).toContain(OTHER_TOKEN)
    expect(npmCalls('view')).toHaveLength(2)
    assertNoSecrets(result.stdout, result.stderr)
  }, 30_000)

  it('retries the version query against the refreshed registry URL', async () => {
    const moved = REGISTRY_URL.replace('submissions-acme/', 'submissions-acme-moved/')
    tokenReplies.push({status: 200, body: tokenResponse()}, {status: 200, body: tokenResponse({registryUrl: moved})})
    const result = await runCli(['app', 'submit', '--dry-run'], {cwd: projectDir, env: {...env, FAKE_NPM_E401_ONCE: join(workDir, 'e401-done')}})
    expect(result.code).toBe(0)
    const views = npmCalls('view')
    expect(views[0]).toContain(`--@reactiv-submissions:registry=${REGISTRY_URL} `)
    expect(views[1]).toContain(`--@reactiv-submissions:registry=${moved} `)
    expect(result.stdout.replace(/[│\s]/g, '')).toContain(`registry${moved}`)
  }, 30_000)

  it('refuses to publish an allocated version to a registry that changed during the publish retry', async () => {
    const moved = REGISTRY_URL.replace('submissions-acme/', 'submissions-acme-moved/')
    tokenReplies.push({status: 200, body: tokenResponse()}, {status: 200, body: tokenResponse({registryUrl: moved})})
    writeFileSync(shim.env.FAKE_NPM_VIEW_STDOUT, '["0.1.7"]')
    const result = await runCli(['app', 'submit'], {
      cwd: projectDir,
      env: {...env, FAKE_NPM_E401_ONCE: join(workDir, 'e401-done'), FAKE_NPM_E401_ONCE_VERB: 'publish'},
    })
    expect(result.code).not.toBe(0)
    expect(result.errorText).toContain('The submissions registry changed while publishing; nothing was published. Run `reactiv app submit` again.')
    expect(npmCalls('publish')).toHaveLength(1)
  }, 30_000)

  it('spends at most one re-mint per command across the version query and the publish', async () => {
    writeFileSync(shim.env.FAKE_NPM_VIEW_STDOUT, '["0.1.7"]')
    const result = await runCli(['app', 'submit'], {
      cwd: projectDir,
      env: {...env, FAKE_NPM_E401_ONCE: join(workDir, 'e401-done'), FAKE_NPM_E401_ONCE_VERB: 'view', FAKE_NPM_E401_ALWAYS_VERB: 'publish'},
    })
    expect(result.code).not.toBe(0)
    expect(mock.requests.filter(request => request.path === '/v1/tokens')).toHaveLength(2)
    expect(npmCalls('publish')).toHaveLength(1)
  }, 30_000)

  it('stops with a login hint when the registry keeps refusing the version query', async () => {
    const result = await submit([], {viewFailure: {status: 1, stderr: 'npm error code E401'}})
    expect(result.code).not.toBe(0)
    expect(result.errorText).toContain('check your Reactiv login (`reactiv whoami`)')
    expect(mock.requests.filter(request => request.path === '/v1/tokens')).toHaveLength(2)
  }, 30_000)

  it('publishes with the draft dist-tag and the scope-specific registry flag', async () => {
    const result = await submit(['0.1.7', '0.1.8-draft.1'], {dryRun: false})
    expect(result.stdout).toContain('Submission published')
    expect(result.stdout).toContain('@reactiv-submissions/acme@0.1.8-draft.2')
    const publish = npmCalls('publish')
    expect(publish).toHaveLength(1)
    expect(publish[0]).toMatch(
      /^publish \S+reactiv-submissions-acme-0\.1\.8-draft\.2\.tgz --tag draft --@reactiv-submissions:registry=\S+ --loglevel notice$/,
    )
    expect(publish[0]).toContain(`--@reactiv-submissions:registry=${REGISTRY_URL}`)
  }, 30_000)

  it('a stale npmjs scope line in .npmrc loses to the vended registry', async () => {
    writeFileSync(join(projectDir, '.npmrc'), '@reactiv-submissions:registry=https://registry.npmjs.org/\n')
    await submit(['0.1.7'], {dryRun: false})
    for (const call of [...npmCalls('view'), ...npmCalls('publish')]) {
      expect(call).toContain(`--@reactiv-submissions:registry=${REGISTRY_URL}`)
      expect(call).not.toContain('registry.npmjs.org')
    }
    const npmrc = readFileSync(join(projectDir, '.npmrc'), 'utf8')
    expect(npmrc).not.toContain('registry.npmjs.org')
    expect(npmrc).toContain(`@reactiv-submissions:registry=${REGISTRY_URL}`)
  }, 30_000)

  it('refuses a project that belongs to another merchant before minting', async () => {
    writeFileSync(join(projectDir, 'reactiv.conf.js'), "module.exports = {appUuid: '11111111-1111-1111-1111-111111111111', appName: 'Globex'}\n")
    const result = await submit(['0.1.7'])
    expect(result.code).not.toBe(0)
    expect(result.errorText).toContain('but this project belongs to acme (11111111-1111-1111-1111-111111111111)')
    expect(mock.requests.filter(request => request.path === '/v1/tokens')).toEqual([])
    expect(npmCalls('view')).toEqual([])
  }, 30_000)

  it('needs a login and queries nothing without one', async () => {
    const result = await runCli(['app', 'submit', '--dry-run'], {cwd: projectDir, env: {...env, REACTIV_API_KEY: ''}})
    expect(result.code).not.toBe(0)
    expect(result.errorText).toContain('Not logged in. Run `reactiv login` with the API key Reactiv issued to your team.')
    expect(npmCalls('view')).toEqual([])
  }, 30_000)

  it('never publishes or records on a dry run', async () => {
    await submit(['0.1.7'])
    expect(npmCalls('publish')).toEqual([])
    expect(recordCalls()).toEqual([])
  }, 30_000)

  describe('recording the published version', () => {
    const ANSI_CODES = /\u001b\[[0-9;]*m/g
    // The banner as cli-ui draws it into a pipe, so wrapped lines compare as drawn.
    const banner = async (kind: 'info' | 'success', headline: string, body: string[]): Promise<string> => {
      const ui = await import('@reactivapp/cli-ui')
      let out = ''
      const render = kind === 'info' ? ui.renderInfo : ui.renderSuccess
      render({headline, body}, {write: chunk => (out += chunk)})
      return out.replace(ANSI_CODES, '')
    }
    const todaysReceipt = (sha256: string): string[] => [
      '@reactiv-submissions/acme@0.1.8-draft.2',
      'review cycle 0.1.8 (approval will publish 0.1.8)',
      `appUuid ${MERCHANT.appUuid}`,
      'dependencies date-fns',
      'dist-tag draft',
      `registry ${REGISTRY_URL}`,
      `sha256 ${sha256}`,
    ]
    const lines = (text: string): string[] => text.replace(ANSI_CODES, '').split('\n')
    const record = (version: string, extra: string[] = []) =>
      runCli(['app', 'submit', '--record', version, ...extra], {cwd: workDir, env}).then(result => {
        assertNoSecrets(result.stdout, result.stderr)
        return result
      })
    // Retries of a 5xx and their 1 s and 2 s waits are covered with an injected sleep in devtools-submit.test.ts;
    // these runs use replies that are not retried, so no test waits for real time.
    const tooMany = (): MockReply => errorReply(429, 'rate_limited')

    it('keeps the seven receipt lines, adds the submission id and Dashboard link, then prints the link on its own', async () => {
      const dryRun = await submit(['0.1.7', '0.1.8-draft.1'])
      const published = await submit(['0.1.7', '0.1.8-draft.1'], {dryRun: false})
      expect(published.code).toBe(0)
      const receipt = todaysReceipt(computeSha256(publishedTarball()))
      expect(dryRun.stdout.replace(ANSI_CODES, '')).toContain(await banner('info', 'Dry run complete (publish skipped)', receipt))
      const successBanner = await banner('success', 'Submission published', [...receipt, `submission ${SUBMISSION_ID}`, `dashboard ${DASHBOARD_URL}`])
      expect(published.stdout.replace(ANSI_CODES, '')).toContain(`Recording the submission with Reactiv…\n${successBanner}${DASHBOARD_URL}\n`)
      expect(recordCalls().map(request => request.body)).toEqual(['{"version":"0.1.8-draft.2"}'])
      expect(recordCalls()[0].headers.authorization).toBe(`Bearer ${API_KEY}`)
    }, 30_000)

    it('keeps the publish, prints the recovery command on its own line and fails when recording fails', async () => {
      submitReply = tooMany()
      const result = await submit(['0.1.7', '0.1.8-draft.1'], {dryRun: false})
      expect(result.code).toBe(2)
      expect(npmCalls('publish')).toHaveLength(1)
      expect(recordCalls()).toHaveLength(1)
      expect(result.stdout).not.toContain('Submission published')
      expect(result.stderr).toContain('Submission published, not recorded')
      expect(result.stderr).toContain('@reactiv-submissions/acme@0.1.8-draft.2')
      const tail = lines(result.stderr).slice(-5)
      expect(tail[0]).toBe('Too many submissions — try again later.')
      expect(tail[1]).toMatch(/^Request id: \S+$/)
      expect(tail.slice(2)).toEqual([
        'Version 0.1.8-draft.2 is published but not recorded. Once the cause is fixed, record it without publishing again:',
        '  reactiv app submit --record 0.1.8-draft.2',
        '',
      ])
    }, 30_000)

    it('--record sends the same body as the publish run, and nothing else runs', async () => {
      submitReply = tooMany()
      await submit(['0.1.7', '0.1.8-draft.1'], {dryRun: false})
      const sentByPublishRun = recordCalls()[0].body
      const npmLog = readFileSync(shim.log, 'utf8')
      const requestsBefore = mock.requests.length

      submitReply = {status: 200, body: submitResponse()}
      const result = await record('0.1.8-draft.2')
      expect(result.code).toBe(0)
      expect(result.stdout.replace(ANSI_CODES, '')).toContain(
        `${await banner('success', 'Submission recorded', [`submission ${SUBMISSION_ID}`, `dashboard ${DASHBOARD_URL}`])}${DASHBOARD_URL}\n`,
      )
      const sinceRecord = mock.requests.slice(requestsBefore)
      expect(sinceRecord.map(request => `${request.method} ${request.path}`)).toEqual(['GET /v1/me', 'POST /v1/submissions'])
      expect(sinceRecord[1].body).toBe(sentByPublishRun)
      expect(readFileSync(shim.log, 'utf8')).toBe(npmLog)
    }, 30_000)

    it('--record refuses a value that is not a draft version before any call', async () => {
      const result = await record('not-a-version')
      expect(result.code).not.toBe(0)
      expect(flat(result.errorText)).toContain('--record takes the version a failed submit printed, such as 0.1.8-draft.2; "not-a-version" is not one.')
      expect(mock.requests).toEqual([])
      expect((await record('0.1.8')).code).not.toBe(0)
      expect(mock.requests).toEqual([])
    }, 30_000)

    it('--record shows a refusal without a rerun hint and without claiming a publish', async () => {
      submitReply = {status: 400, body: {code: 'invalid_request', message: 'The request is malformed.', retryable: false, requestId: 'req-9'}}
      const result = await record('0.1.8-draft.2')
      expect(result.code).toBe(2)
      expect(recordCalls()).toHaveLength(1)
      expect(lines(result.stderr)).toEqual(['The request is malformed.', 'Request id: req-9', ''])
    }, 30_000)

    it('--record on a 404 names the missing service, not a CLI update, and offers the command again', async () => {
      submitReply = errorReply(404, 'not_found')
      const result = await record('0.1.8-draft.2')
      expect(result.code).toBe(2)
      expect(result.stderr).not.toContain('update the CLI')
      expect(lines(result.stderr).slice(-5)).toEqual([
        'Reactiv could not find the submissions service (HTTP 404). Contact Reactiv if this continues.',
        expect.stringMatching(/^Request id: \S+$/),
        'Then run:',
        '  reactiv app submit --record 0.1.8-draft.2',
        '',
      ])
    }, 30_000)

    it('--record offers the same command again when the failure can pass', async () => {
      submitReply = tooMany()
      const result = await record('0.1.8-draft.2')
      expect(result.code).toBe(2)
      expect(result.stderr).not.toContain('published')
      expect(lines(result.stderr).slice(-3)).toEqual(['Then run:', '  reactiv app submit --record 0.1.8-draft.2', ''])
    }, 30_000)

    it.each([
      [['--dry-run'], '--dry-run=true cannot also be provided when using --record'],
    ])('--record cannot be combined with %j', async (extra, message) => {
      const result = await runCli(['app', 'submit', '--record', '0.1.8-draft.2', ...extra], {cwd: projectDir, env})
      expect(result.code).not.toBe(0)
      expect(result.errorText).toContain(message)
      expect(mock.requests).toEqual([])
    }, 30_000)
  })

  // Assembled at runtime so no credential-shaped literal sits in this file.
  const underscore = '_'
  const fakeCredentials: Array<{file: string; label: string; value: string}> = [
    {file: 'aws-id.ts', label: 'AWS access key ID', value: `${'AKIA'}${'Q'.repeat(16)}`},
    {file: 'aws-secret.ts', label: 'AWS secret access key', value: `${['aws', 'secret', 'access', 'key'].join(underscore)} = ${'Q7'.repeat(20)}`},
    {file: 'github.ts', label: 'GitHub token', value: `${'gh'}p_${'a'.repeat(36)}`},
    {file: 'github-fine.ts', label: 'GitHub fine-grained token', value: `${['github', 'pat'].join(underscore)}_${'b'.repeat(30)}`},
    {file: 'shopify.ts', label: 'Shopify access token', value: `${'shp'}at_${'f'.repeat(32)}`},
    {file: 'npm.ts', label: 'npm token', value: `${'npm'}_${'c'.repeat(36)}`},
    {file: 'deploy.pem', label: 'PEM private key', value: `${'-'.repeat(5)}BEGIN OPENSSH PRIVATE KEY${'-'.repeat(5)}`},
    {file: 'reactiv.ts', label: 'Reactiv API key', value: `${'rpk'}_${'0'.repeat(26)}_${'x'.repeat(8)}`},
  ]

  it('stages one fake credential per pattern class', () => {
    expect(fakeCredentials.map(c => c.label).sort()).toEqual(SECRET_PATTERNS.map(p => p.label).sort())
  })

  for (const dryRun of [true, false]) {
    it(`rejects staged credentials of every class with file, line and pattern class${dryRun ? ' on a dry run' : ''}, and publishes nothing`, async () => {
      mkdirSync(join(projectDir, 'src', 'config'), {recursive: true})
      for (const {file, value} of fakeCredentials) {
        writeFileSync(join(projectDir, 'src', 'config', file), `export const region = 'us-east-1'\nexport const value = '${value}'\n`)
      }
      const failure = await submit(['0.1.7'], {dryRun})
      expect(failure.code).not.toBe(0)
      expect(failure.stderr).toContain('possible credentials found in the submission')
      for (const {file, label} of fakeCredentials) expect(failure.stderr).toContain(`src/config/${file}:2  ${label}`)
      expect(failure.stderr).toContain('rotate')
      expect(failure.stdout).not.toContain('Dry run complete')
      const output = `${failure.stdout}${failure.stderr}`
      for (const {label, value} of fakeCredentials) {
        expect(output.includes(value), `the ${label} value leaked into the CLI output`).toBe(false)
      }
      expect(npmCalls('publish')).toEqual([])
    }, 30_000)
  }

  it('accepts credential look-alikes on a dry run', async () => {
    writeFileSync(join(projectDir, 'src', 'notes.ts'), `export const npmDir = '${'npm'}_modules'\nexport const cert = '${'-'.repeat(5)}BEGIN CERTIFICATE${'-'.repeat(5)}'\n`)
    expect((await submit(['0.1.7'])).stdout).toContain('Dry run complete (publish skipped)')
  }, 30_000)

  it('stops before any login or registry work when app/ declares a library dependency', async () => {
    writeFileSync(join(projectDir, 'app', 'package.json'), JSON.stringify({...APP_MANIFEST, dependencies: {...PLATFORM_PEERS, 'date-fns': '4.1.0'}}))
    const failure = await submit(['0.1.7'])
    expect(failure.code).not.toBe(0)
    expect(flat(failure.stderr)).toContain('date-fns: already declared in package.json ("4.1.0") — remove it from app/package.json')
    expect(flat(failure.stderr)).toContain('run `npm install` at the project root')
    expect(mock.requests.filter(request => request.path === '/v1/tokens')).toEqual([])
    expect(npmCalls('view')).toEqual([])
  }, 30_000)

  it('stops before any login on a dependency range that review could not pin', async () => {
    writeFileSync(join(projectDir, 'package.json'), JSON.stringify({...LIBRARY_MANIFEST, dependencies: {'date-fns': '^4.1.0'}}))
    const failure = await submit(['0.1.7'])
    expect(flat(failure.stderr)).toContain('must be exact versions')
    expect(mock.requests.filter(request => request.path === '/v1/tokens')).toEqual([])
  }, 30_000)

  it('stops before any login when the library files field would pack more than src/', async () => {
    writeFileSync(join(projectDir, 'package.json'), JSON.stringify({...LIBRARY_MANIFEST, files: ['src', 'tsconfig.json']}))
    const failure = await submit(['0.1.7'])
    expect(flat(failure.stderr)).toContain('"files" must be exactly ["src"]')
    expect(mock.requests.filter(request => request.path === '/v1/tokens')).toEqual([])
  }, 30_000)

  const noTokenNoRegistry = (): void => {
    expect(mock.requests.filter(request => request.path === '/v1/tokens')).toEqual([])
    expect(npmCalls('view')).toEqual([])
  }

  it('stops before any login when app/ is missing', async () => {
    rmSync(join(projectDir, 'app'), {recursive: true})
    const failure = await submit(['0.1.7'])
    expect(flat(failure.stderr)).toContain('app/package.json not found')
    noTokenNoRegistry()
  }, 30_000)

  it('stops before any login when the entry file is missing', async () => {
    rmSync(join(projectDir, 'src', 'index.ts'))
    const failure = await submit(['0.1.7'])
    expect(flat(failure.stderr)).toContain('entry point src/index.ts')
    noTokenNoRegistry()
  }, 30_000)

  it('stops before any login when the entry does not export the contract', async () => {
    writeFileSync(join(projectDir, 'src', 'index.ts'), 'export const nothing = 1;\n')
    const failure = await submit(['0.1.7'])
    expect(flat(failure.stderr)).toContain('must export CustomCompositions and registerCustomComponents')
    noTokenNoRegistry()
  }, 30_000)

  it('stops before any login when src/ is a file', async () => {
    rmSync(join(projectDir, 'src'), {recursive: true})
    writeFileSync(join(projectDir, 'src'), 'not a directory')
    const failure = await submit(['0.1.7'])
    expect(flat(failure.stderr)).toContain('src/ not found')
    noTokenNoRegistry()
  }, 30_000)

  it('stops before any login when src/ imports a package package.json does not declare', async () => {
    writeFileSync(join(projectDir, 'src', 'customizations', 'extra.ts'), "import {chunk} from 'lodash/chunk';\nexport const extra = chunk;\n")
    const failure = await submit(['0.1.7'])
    expect(failure.code).not.toBe(0)
    expect(flat(failure.stderr)).toContain('lodash: "lodash/chunk" in src/customizations/extra.ts:1 — run `npm install --save-exact lodash@<version>` at the project root')
    noTokenNoRegistry()
  }, 30_000)

  it('stops before any login on a Node built-in or a computed import in src/', async () => {
    writeFileSync(join(projectDir, 'src', 'customizations', 'extra.ts'), "import {readFile} from 'node:fs';\nconst name = 'x';\nexport const load = () => import(name);\nexport {readFile};\n")
    const failure = await submit(['0.1.7'])
    expect(flat(failure.stderr)).toContain('"node:fs" in src/customizations/extra.ts:1 — remove the import')
    expect(flat(failure.stderr)).toContain('imports must be string literals')
    expect(flat(failure.stderr)).toContain('src/customizations/extra.ts:3 — import()')
    noTokenNoRegistry()
  }, 30_000)

  it('stops before any login on a Storefront query it cannot read', async () => {
    const storefront = '@reactiv-mobile-core-framework/storefront'
    mkdirSync(join(projectDir, 'node_modules', '@reactivapp', 'mobile', 'toolchain'), {recursive: true})
    writeFileSync(
      join(projectDir, 'node_modules', '@reactivapp', 'mobile', 'toolchain', 'aliases.json'),
      JSON.stringify({libAliases: {'@reactiv-mobile-core-framework': 'framework'}, libSubEntries: {[storefront]: 'framework/storefront'}}),
    )
    writeFileSync(
      join(projectDir, 'src', 'customizations', 'queries.ts'),
      `import {createStorefrontClient, gql} from '${storefront}';\nexport const client = createStorefrontClient({apiVersion: '2026-10'});\nconst first = 2;\nexport const P = gql\`query { products(first: \${first}) { nodes { id } } }\`;\n`,
    )
    const failure = await submit(['0.1.7'])
    expect(failure.code).not.toBe(0)
    expect(flat(failure.stderr)).toContain('src/customizations/queries.ts:4 — a gql template inserts ${…}')
    noTokenNoRegistry()
  }, 30_000)

  it('re-checks the staged src/ so an import added during login never reaches the pack', async () => {
    await plantDuringLogin(() => writeFileSync(join(projectDir, 'src', 'customizations', 'late.ts'), "import chunk from 'lodash/chunk';\nexport const late = chunk;\n"))
    const failure = await submit(['0.1.7'], {dryRun: false})
    expect(failure.code).not.toBe(0)
    expect(flat(failure.stderr)).toContain('lodash: "lodash/chunk" in src/customizations/late.ts:1')
    expect(mock.requests.filter(request => request.path === '/v1/tokens')).not.toEqual([])
    expect(npmCalls('view')).not.toEqual([])
    expect(npmCalls('pack')).toEqual([])
    expect(npmCalls('publish')).toEqual([])
  }, 30_000)

  it('warns about a declared dependency nothing imports and still completes', async () => {
    writeFileSync(join(projectDir, 'src', 'customizations', 'CustomCompositions.tsx'), 'export const CustomCompositions = {};\n')
    const result = await submit(['0.1.7'])
    expect(result.code).toBe(0)
    expect(flat(result.stderr)).toContain('package.json declares date-fns but nothing in src/ imports it')
    expect(result.stdout).toContain('Dry run complete')
  }, 30_000)

  it('stops before any login on a dependency whose podspec runs build scripts', async () => {
    const dependencies = {'date-fns': '4.1.0', 'scripted-native': '1.0.0'}
    writeFileSync(join(projectDir, 'package.json'), JSON.stringify({...LIBRARY_MANIFEST, dependencies}))
    writeInstalled(projectDir, 'scripted-native', {version: '1.0.0'})
    writeFileSync(join(projectDir, 'node_modules', 'scripted-native', 'scripted-native.podspec'), "Pod::Spec.new do |s|\n  s.script_phases = [{:name => 'gen'}]\nend\n")
    const failure = await submit(['0.1.7'])
    expect(flat(failure.stderr)).toContain('require native project changes a customization cannot ship — contact Reactiv')
    expect(flat(failure.stderr)).toContain('scripted-native: node_modules/scripted-native/scripted-native.podspec sets script_phases')
    noTokenNoRegistry()
  }, 30_000)

  it('refuses to write a token into an app/.npmrc that git would not ignore', async () => {
    writeFileSync(join(projectDir, '.gitignore'), 'node_modules/\n/.npmrc\n')
    execFileSync('git', ['init', '--quiet'], {cwd: projectDir})
    const failure = await submit(['0.1.7'])
    expect(flat(failure.stderr)).toContain('.gitignore does not ignore app/.npmrc')
    noTokenNoRegistry()
  }, 30_000)

  it('refuses a symlink that appears in src/ during login instead of packing its target', async () => {
    await mock.close()
    mock = await startMockVending({
      'GET /v1/me': () => ({status: 200, body: meResponse()}),
      'POST /v1/tokens': () => {
        symlinkSync(join(projectDir, 'tsconfig.json'), join(projectDir, 'src', 'late-link.ts'))
        return {status: 200, body: tokenResponse()}
      },
    })
    env = {...env, REACTIV_VENDING_API_URL: mock.url}
    const failure = await submit(['0.1.7'], {dryRun: false})
    expect(failure.code).not.toBe(0)
    expect(flat(failure.stderr)).toContain('late-link.ts (symlink)')
    expect(npmCalls('publish')).toEqual([])
  }, 30_000)

  const plantDuringLogin = async (plant: () => void): Promise<void> => {
    await mock.close()
    mock = await startMockVending({
      'GET /v1/me': () => ({status: 200, body: meResponse()}),
      'POST /v1/tokens': () => {
        plant()
        return {status: 200, body: tokenResponse()}
      },
    })
    env = {...env, REACTIV_VENDING_API_URL: mock.url}
  }

  it('refuses a directory symlink that appears in src/ during login', async () => {
    mkdirSync(join(projectDir, 'outside'))
    writeFileSync(join(projectDir, 'outside', 'leak.ts'), 'export const leak = 1;\n')
    await plantDuringLogin(() => symlinkSync('../outside', join(projectDir, 'src', 'linked-dir')))
    const failure = await submit(['0.1.7'], {dryRun: false})
    expect(flat(failure.stderr)).toContain('linked-dir (symlink)')
    expect(npmCalls('publish')).toEqual([])
  }, 30_000)

  it('refuses src/ swapped for a symlink during login', async () => {
    await plantDuringLogin(() => {
      renameSync(join(projectDir, 'src'), join(projectDir, 'real-src'))
      symlinkSync(join(projectDir, 'real-src'), join(projectDir, 'src'))
    })
    const failure = await submit(['0.1.7'], {dryRun: false})
    expect(flat(failure.stderr)).toMatch(/symlink — src\/ must be a real directory|could not stage src\//)
    expect(npmCalls('publish')).toEqual([])
  }, 30_000)

  it('refuses a hard link in src/ before any login', async () => {
    writeFileSync(join(projectDir, 'outside.txt'), 'outside content\n')
    linkSync(join(projectDir, 'outside.txt'), join(projectDir, 'src', 'hard.ts'))
    const failure = await submit(['0.1.7'])
    expect(flat(failure.stderr)).toContain('hard.ts (hard link')
    expect(mock.requests.filter(request => request.path === '/v1/tokens')).toEqual([])
  }, 30_000)

  it('refuses a special file in src/ before any login', async () => {
    execFileSync('mkfifo', [join(projectDir, 'src', 'pipe')])
    const failure = await submit(['0.1.7'])
    expect(flat(failure.stderr)).toContain('pipe (special file)')
    expect(mock.requests.filter(request => request.path === '/v1/tokens')).toEqual([])
  }, 30_000)

  it('refuses a dotfile under src/ before packing', async () => {
    writeFileSync(join(projectDir, 'src', '.env'), 'SETTING=1\n')
    const failure = await submit(['0.1.7'])
    expect(flat(failure.stderr)).toContain('.env (hidden')
  }, 30_000)

  it('packs exactly the root library: package.json plus src/**', async () => {
    writeFileSync(join(projectDir, 'src', '.DS_Store'), 'finder')
    await submit(['0.1.7'], {dryRun: false})
    const listing = execFileSync('tar', ['-tzf', publishedTarball()], {encoding: 'utf8'}).trim().split('\n').sort()
    expect(listing).toEqual([
      'package/package.json',
      'package/src/customizations/CustomCompositions.tsx',
      'package/src/customizations/registerCustomComponents.tsx',
      'package/src/index.ts',
    ])
  }, 30_000)

  it('stamps the submission identity onto the library manifest, keeping dependencies and dropping local-only fields', async () => {
    const result = await submit(['0.1.7'], {dryRun: false})
    expect(result.stdout).toContain('dependencies date-fns')
    const manifest = JSON.parse(execFileSync('tar', ['-xzf', publishedTarball(), '-O', 'package/package.json'], {encoding: 'utf8'}))
    expect(manifest).toEqual({
      name: '@reactiv-submissions/acme',
      version: '0.1.8-draft.1',
      description: 'Reactiv Plus customization submission for Acme',
      main: 'src/index.ts',
      'react-native': 'src/index.ts',
      files: ['src'],
      dependencies: {'date-fns': '4.1.0'},
      license: 'UNLICENSED',
      reactivPlus: {appUuid: MERCHANT.appUuid, merchantSlug: 'acme', platformVersion: '2608.13.1'},
    })
  }, 30_000)

  describe('PUBLIC_ variables', () => {
    const WARNING = 'These values are built into the app. Anyone who has the app can read them. Do not put a secret key here; keep secrets on a server.'
    const supplyConfig = (): void => {
      writeInstalled(projectDir, '@reactivapp/mobile', {version: '2608.13.1', dependencies: {'react-native-config': '1.7.2'}})
    }
    const readConfig = (names: string[]): void => {
      writeFileSync(
        join(projectDir, 'src', 'customizations', 'settings.ts'),
        `import Config from 'react-native-config'\nexport const settings = [${names.map(name => `Config.${name}`).join(', ')}]\n`,
      )
    }

    it('packs src/public.env sorted, with no comments, and prints names, values and the warning before publishing', async () => {
      supplyConfig()
      readConfig(['PUBLIC_API_URL', 'PUBLIC_A_FLAG'])
      writeFileSync(join(projectDir, '.env'), '# shop\nPUBLIC_API_URL=https://example.com/api\n\nPUBLIC_A_FLAG=on\n')
      const result = await submit(['0.1.7'], {dryRun: false})
      expect(result.code).toBe(0)
      const printed = result.stdout.indexOf('PUBLIC_ variables written to src/public.env:')
      expect(printed).toBeGreaterThan(-1)
      // Sorted by character code: P (0x50) sorts before _ (0x5F).
      expect(result.stdout).toContain('  PUBLIC_API_URL=https://example.com/api\n  PUBLIC_A_FLAG=on\n')
      expect(flat(result.stdout)).toContain(WARNING)
      expect(printed).toBeLessThan(result.stdout.indexOf('Submission published'))
      const tarball = publishedTarball()
      expect(execFileSync('tar', ['-tzf', tarball], {encoding: 'utf8'})).toContain('package/src/public.env\n')
      expect(execFileSync('tar', ['-xzf', tarball, '-O', 'package/src/public.env'], {encoding: 'utf8'})).toBe(
        'PUBLIC_API_URL=https://example.com/api\nPUBLIC_A_FLAG=on\n',
      )
      // The developer's working tree is never written to.
      expect(existsSync(join(projectDir, 'src', 'public.env'))).toBe(false)
    }, 30_000)

    it('prints the same lines on a dry run', async () => {
      supplyConfig()
      readConfig(['PUBLIC_API_URL'])
      writeFileSync(join(projectDir, '.env'), 'PUBLIC_API_URL=https://example.com/api\n')
      const result = await submit(['0.1.7'])
      expect(result.code).toBe(0)
      expect(result.stdout).toContain('  PUBLIC_API_URL=https://example.com/api\n')
      expect(flat(result.stdout)).toContain(WARNING)
      expect(result.stdout).toContain('Dry run complete (publish skipped)')
      expect(existsSync(join(projectDir, 'src', 'public.env'))).toBe(false)
    }, 30_000)

    it('packs no src/public.env and prints nothing about it without variables', async () => {
      writeFileSync(join(projectDir, '.env'), '# nothing yet\n')
      const result = await submit(['0.1.7'], {dryRun: false})
      expect(result.code).toBe(0)
      expect(result.stdout).not.toContain('PUBLIC_ variables')
      expect(execFileSync('tar', ['-tzf', publishedTarball()], {encoding: 'utf8'})).not.toContain('public.env')
    }, 30_000)

    it('stops before any login on an invalid .env, naming the line and the rule but not the value', async () => {
      writeFileSync(join(projectDir, '.env'), 'PUBLIC_OK=1\nPUBLIC_KEY=abc$def\n')
      const failure = await submit(['0.1.7'])
      expect(failure.code).not.toBe(0)
      expect(flat(failure.stderr)).toContain('.env at the project root is not valid:')
      expect(flat(failure.stderr)).toContain('line 2: the value of PUBLIC_KEY contains a character that is not allowed')
      expect(failure.stderr).not.toContain('abc$def')
      expect(mock.requests.filter(request => request.path === '/v1/tokens')).toEqual([])
    }, 30_000)

    it('refuses a src/public.env of the developer before any login', async () => {
      writeFileSync(join(projectDir, 'src', 'public.env'), 'PUBLIC_A=1\n')
      const failure = await submit(['0.1.7'])
      expect(failure.code).not.toBe(0)
      expect(flat(failure.stderr)).toContain('src/public.env is reserved')
      expect(mock.requests.filter(request => request.path === '/v1/tokens')).toEqual([])
    }, 30_000)

    it('stops when src/ reads a name the .env does not set, with the names and the files', async () => {
      supplyConfig()
      readConfig(['PUBLIC_API_URL', 'PUBLIC_MISSING'])
      writeFileSync(join(projectDir, '.env'), 'PUBLIC_API_URL=https://example.com/api\n')
      const failure = await submit(['0.1.7'])
      expect(failure.code).not.toBe(0)
      expect(flat(failure.stderr)).toContain('src/ reads variables that .env at the project root does not set:')
      expect(flat(failure.stderr)).toContain('PUBLIC_MISSING: src/customizations/settings.ts')
      expect(flat(failure.stderr)).not.toContain('PUBLIC_API_URL:')
      expect(mock.requests.filter(request => request.path === '/v1/tokens')).toEqual([])
    }, 30_000)

    it('re-checks the staged src/ so a read added during login never reaches the pack', async () => {
      supplyConfig()
      await plantDuringLogin(() => writeFileSync(join(projectDir, 'src', 'late.ts'), "import Config from 'react-native-config'\nexport const late = Config.PUBLIC_LATE\n"))
      const failure = await submit(['0.1.7'], {dryRun: false})
      expect(failure.code).not.toBe(0)
      expect(flat(failure.stderr)).toContain('PUBLIC_LATE: src/late.ts')
      expect(mock.requests.filter(request => request.path === '/v1/tokens')).not.toEqual([])
      expect(npmCalls('publish')).toEqual([])
    }, 30_000)

    it('does not count a commented-out read or a string as a read, with no .env', async () => {
      supplyConfig()
      writeFileSync(
        join(projectDir, 'src', 'customizations', 'settings.ts'),
        "import Config from 'react-native-config'\n// const old = Config.PUBLIC_OLD\nexport const label = 'Config.PUBLIC_IN_TEXT'\nexport const config = Config\n",
      )
      const result = await submit(['0.1.7'])
      expect(result.code).toBe(0)
      expect(result.stdout).toContain('Dry run complete (publish skipped)')
    }, 30_000)

    it('stops on a read written across lines that the .env does not set', async () => {
      supplyConfig()
      writeFileSync(join(projectDir, 'src', 'customizations', 'settings.ts'), "import Config from 'react-native-config'\nexport const url = Config\n  .PUBLIC_API_URL\n")
      const failure = await submit(['0.1.7'])
      expect(failure.code).not.toBe(0)
      expect(flat(failure.stderr)).toContain('PUBLIC_API_URL: src/customizations/settings.ts')
    }, 30_000)

    for (const statement of ["import {Config} from 'react-native-config'", "import {Config as Env} from 'react-native-config'", "import {default as Env} from 'react-native-config'"]) {
      it(`stops on a read through ${statement} that the .env does not set`, async () => {
        supplyConfig()
        const local = statement.includes('Env') ? 'Env' : 'Config'
        writeFileSync(join(projectDir, 'src', 'customizations', 'settings.ts'), `${statement}\nexport const url = ${local}.PUBLIC_API_URL\n`)
        const failure = await submit(['0.1.7'])
        expect(failure.code).not.toBe(0)
        expect(flat(failure.stderr)).toContain('PUBLIC_API_URL: src/customizations/settings.ts')
      }, 30_000)
    }

    it('counts element access and destructuring reads', async () => {
      supplyConfig()
      writeFileSync(
        join(projectDir, 'src', 'customizations', 'settings.ts'),
        "import Env from 'react-native-config'\nconst {PUBLIC_B: b} = Env\nexport const both = [Env['PUBLIC_A'], b]\n",
      )
      writeFileSync(join(projectDir, '.env'), 'PUBLIC_A=1\n')
      const failure = await submit(['0.1.7'])
      expect(failure.code).not.toBe(0)
      expect(flat(failure.stderr)).toContain('PUBLIC_B: src/customizations/settings.ts')
      expect(flat(failure.stderr)).not.toContain('PUBLIC_A:')
    }, 30_000)

    it('notes a read whose name is not written out, with its file and line, and still completes', async () => {
      supplyConfig()
      writeFileSync(
        join(projectDir, 'src', 'customizations', 'settings.ts'),
        "import Config from 'react-native-config'\nconst key = 'PUBLIC_A'\nexport const value = Config[key]\n",
      )
      const result = await submit(['0.1.7'])
      expect(result.code).toBe(0)
      expect(result.stdout).toContain(
        'Note: src/customizations/settings.ts:3 reads Config with a name that is not written out, so the CLI cannot check that .env sets it.',
      )
      expect(result.stdout).toContain('Dry run complete (publish skipped)')
    }, 30_000)

    for (const name of ['public.env', 'Public.ENV']) {
      it(`refuses a src/${name} that appears in the staged copy during login, and publishes nothing`, async () => {
        writeFileSync(join(projectDir, '.env'), 'PUBLIC_UNUSED=1\n')
        await plantDuringLogin(() => writeFileSync(join(projectDir, 'src', name), 'PUBLIC_SNEAKY=1\n'))
        const failure = await submit(['0.1.7'], {dryRun: false})
        expect(failure.code).not.toBe(0)
        expect(flat(failure.stderr)).toContain(`src/${name} is reserved`)
        expect(failure.stdout).not.toContain('PUBLIC_ variables written')
        expect(npmCalls('publish')).toEqual([])
      }, 30_000)
    }

    it('notes a name that is set and never read, and still completes', async () => {
      writeFileSync(join(projectDir, '.env'), 'PUBLIC_UNUSED=1\n')
      const result = await submit(['0.1.7'])
      expect(result.code).toBe(0)
      expect(result.stdout).toContain('Note: PUBLIC_UNUSED is set in .env but nothing in src/ reads Config.PUBLIC_UNUSED.')
      expect(result.stdout).toContain('Dry run complete (publish skipped)')
    }, 30_000)

    it('passes the import check for react-native-config when the platform package supplies it', async () => {
      supplyConfig()
      readConfig(['PUBLIC_API_URL'])
      writeFileSync(join(projectDir, '.env'), 'PUBLIC_API_URL=https://example.com/api\n')
      const result = await submit(['0.1.7'])
      expect(result.code).toBe(0)
      expect(result.stderr).not.toContain('react-native-config')
    }, 30_000)

    for (const dryRun of [true, false]) {
      it(`the secret scan catches a private-token value in the staged src/public.env${dryRun ? ' on a dry run' : ''}`, async () => {
        const token = `${'gh'}p_${'a'.repeat(36)}`
        writeFileSync(join(projectDir, '.env'), `PUBLIC_A=fine\nPUBLIC_TOKEN=${token}\n`)
        const failure = await submit(['0.1.7'], {dryRun})
        expect(failure.code).not.toBe(0)
        expect(failure.stderr).toContain('possible credentials found in the submission')
        expect(failure.stderr).toContain('src/public.env:2  GitHub token')
        expect(`${failure.stdout}${failure.stderr}`.includes(token)).toBe(false)
        expect(npmCalls('publish')).toEqual([])
      }, 30_000)
    }
  })
})
