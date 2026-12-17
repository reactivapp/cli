import {Command, Flags} from '@oclif/core'
import {execFileSync} from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import {createAuthContext, reportAuthError} from '../../lib/auth/context'
import {createTerminalPrompter} from '../../lib/auth/prompt'
import {gitIgnoreState, gitProbeEnv, installRoots} from '../../lib/auth/npmrc'
import {ensureRegistryAuth, type Identity, type RegistryAuth, resolveIdentity} from '../../lib/auth/token'
import {assertSameRegistries, BootstrapRegistry, installWithRegistryAuth, skippedInstallScripts} from '../../lib/bootstrap-registry'
import {APP_DIR, PLATFORM_PACKAGES, readManifest} from '../../lib/layout'
import {run} from '../../lib/npm'
import {defaultBundleIdentifier, expandedName, expandTemplate, isSlug} from '../../lib/scaffold'
import {addReactivSkills, askForAgents, describeKept, describeOutside, detectedOrDefaultAgents, shipsSkills, toolChoices, validateAgents} from '../../lib/skills'

const SKILLS_HINT = 'Add agent skills at any time: reactiv skills add'

const assertNpmrcIgnored = (targetDir: string): void => {
  for (const root of installRoots(targetDir)) {
    const relative = path.relative(targetDir, path.join(root, '.npmrc'))
    if (gitIgnoreState(path.join(root, '.npmrc')) !== 'ignored') {
      throw new Error(`the scaffold's .gitignore does not ignore ${relative} — refusing to write a registry token into a file git would commit`)
    }
  }
}

const assertNoNpmrcStaged = (targetDir: string): void => {
  const staged = execFileSync('git', ['diff', '--cached', '--name-only'], {cwd: targetDir, encoding: 'utf8', env: gitProbeEnv()})
  const leaked = staged.split('\n').filter(file => path.basename(file) === '.npmrc')
  if (leaked.length > 0) {
    throw new Error(`refusing to commit ${leaked.join(', ')}: it holds a registry token`)
  }
}

export class AppInit extends Command {
  static override description =
    'Scaffold a new Reactiv Plus app project from @reactivapp/app-template for the merchant you are logged in as (platform version stamped from the registry)'

  static override flags = {
    'app-uuid': Flags.string({description: 'Reactiv app UUID; defaults to the app your login is provisioned for and is refused when it differs'}),
    path: Flags.string({description: 'parent directory to scaffold into', default: '.'}),
    'package-manager': Flags.string({description: 'package manager for the project', options: ['npm'], default: 'npm'}),
    'bundle-id': Flags.string({description: 'iOS bundle identifier (default com.reactiv.<slug>)'}),
    'skip-install': Flags.boolean({description: 'skip dependency installation', default: false}),
    skills: Flags.boolean({
      allowNo: true,
      description: 'add the Reactiv agent skills the platform package ships for your AI coding tools (--no-skills: do not); asked on a terminal when omitted',
    }),
    agent: Flags.string({
      multiple: true,
      description: 'AI tool to add the agent skills for, by id (repeatable), for example claude-code, codex or cursor; implies --skills',
    }),
  }

  async run(): Promise<void> {
    const {renderSuccess, renderInfo} = await import('@reactivapp/cli-ui')
    const {flags} = await this.parse(AppInit)
    if (flags.agent && flags.skills === false) this.error('--agent cannot be combined with --no-skills')
    let agents: string[] = []
    try {
      if (flags.agent) agents = await validateAgents(flags.agent)
    } catch (error) {
      this.error(error instanceof Error ? error.message : String(error))
    }

    const ctx = createAuthContext(this)
    let identity: Identity
    try {
      identity = await resolveIdentity(ctx)
    } catch (error) {
      return reportAuthError(this, error)
    }
    // The merchant the login is provisioned for decides the project identity:
    // its slug is the folder, package and app name, its UUID the app.
    const appSlug = identity.merchant.slug
    if (!isSlug(appSlug)) {
      this.error(`the merchant slug Reactiv provisioned for this key ("${appSlug}") is not a plain lowercase name, so it cannot name a folder or package — contact Reactiv`)
    }
    const appUuid = identity.merchant.appUuid
    if (flags['app-uuid'] !== undefined && flags['app-uuid'] !== appUuid) {
      this.error(`--app-uuid ${flags['app-uuid']} is not the app your login is provisioned for (${appUuid}) — drop the flag, or log in with that app's key`)
    }
    const targetDir = path.resolve(flags.path, appSlug)
    if (fs.existsSync(targetDir)) {
      if (!fs.statSync(targetDir).isDirectory()) {
        this.error(`target path ${targetDir} exists and is not a directory`)
      }
      if (fs.readdirSync(targetDir).length > 0) {
        this.error(`target directory ${targetDir} already exists and is not empty`)
      }
    }

    let auth: RegistryAuth
    try {
      auth = await ensureRegistryAuth(ctx)
    } catch (error) {
      return reportAuthError(this, error)
    }

    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reactiv-init-'))
    const targetExistedBefore = fs.existsSync(targetDir)
    if (targetExistedBefore && fs.readdirSync(targetDir).length > 0) this.error(`target directory ${targetDir} is no longer empty`)
    const createdEntries = new Set<string>(['.git', '.npmrc', 'node_modules', 'package-lock.json'])
    let fileCount = 0
    let platformVersion = ''
    let reactVersion: string | undefined
    let reactNativeVersion: string | undefined
    let skillDirs: string[] = []
    try {
      const registry = new BootstrapRegistry(ctx, workDir, auth)

      renderInfo({headline: 'Resolving Reactiv platform', body: [`registry lookup for @reactivapp/mobile + @reactivapp/app-template`]})
      platformVersion = await registry.latestPlatformVersion()
      if (!platformVersion) {
        this.error('could not resolve the @reactivapp/mobile version from the registry — run `reactiv whoami` to check your login')
      }
      const peers = await registry.platformManifestField(platformVersion, 'peerDependencies')
      reactVersion = peers.react
      reactNativeVersion = peers['react-native']
      if (!reactVersion || !reactNativeVersion) {
        this.error('could not resolve @reactivapp/mobile version/peers from the registry — run `reactiv whoami` to check your login')
      }
      const platformDependencies = await registry.platformManifestField(platformVersion, 'dependencies')
      if (PLATFORM_PACKAGES.includes(appSlug) || Object.hasOwn(platformDependencies, appSlug) || Object.hasOwn(peers, appSlug)) {
        this.error(`the merchant slug "${appSlug}" is a package name the platform already uses — contact Reactiv`)
      }

      // Download the template via npm so the transcript shows the registry URL.
      this.log('Downloading @reactivapp/app-template…')
      const templateDir = await registry.fetchTemplate()

      try {
        for (const name of fs.readdirSync(templateDir)) createdEntries.add(expandedName(name))
        fileCount = expandTemplate(templateDir, targetDir, {
          appName: appSlug,
          appSlug,
          appUuid,
          bundleIdentifier: flags['bundle-id'] ?? defaultBundleIdentifier(appSlug),
          platformVersion,
          reactVersion,
          reactNativeVersion,
        })

        const libraryManifest = fs.existsSync(path.join(targetDir, 'package.json')) ? readManifest(path.join(targetDir, 'package.json')) : {}
        if (!Array.isArray(libraryManifest.workspaces) || !libraryManifest.workspaces.includes(APP_DIR)) {
          throw new Error(
            `the downloaded @reactivapp/app-template does not list ${APP_DIR}/ as an npm workspace — it predates the single-install layout this CLI expects; ask Reactiv to publish the current template`,
          )
        }
        if (!fs.existsSync(path.join(targetDir, APP_DIR, 'package.json')) || !fs.existsSync(path.join(targetDir, 'src'))) {
          throw new Error(
            `the downloaded @reactivapp/app-template has no ${APP_DIR}/ shell or src/ library — it predates the library layout this CLI expects; ask Reactiv to publish the current template`,
          )
        }
        const ownDeps = Object.assign(
          {},
          ...[path.join(targetDir, 'package.json'), path.join(targetDir, APP_DIR, 'package.json')].flatMap(manifestPath => {
            const manifest = readManifest(manifestPath)
            return [manifest.dependencies, manifest.devDependencies]
          }),
        ) as Record<string, unknown>
        if (Object.hasOwn(ownDeps, appSlug)) {
          throw new Error(`the merchant slug "${appSlug}" is a package name the project itself installs — contact Reactiv`)
        }

        run('git', ['init', '--quiet'], {cwd: targetDir})
        assertNpmrcIgnored(targetDir)

        assertSameRegistries(registry, await ensureRegistryAuth(ctx, targetDir))

        if (!flags['skip-install']) {
          this.log(`Installing dependencies (npm, one install for the library and ${APP_DIR}/)…`)
          await installWithRegistryAuth(ctx, registry, targetDir, targetDir)
          if (!fs.existsSync(path.join(targetDir, 'node_modules', '@reactivapp', 'mobile', 'package.json'))) {
            throw new Error(`the install did not place @reactivapp/mobile@${platformVersion} in node_modules — ${APP_DIR}/package.json must depend on it and the root package.json must list ${APP_DIR} in workspaces`)
          }
          const skipped = skippedInstallScripts(targetDir)
          if (skipped.length > 0) {
            this.warn(`install scripts were not run for: ${skipped.join(', ')} — run \`npm rebuild\` at the project root if the app fails to build`)
          }
        }

        skillDirs = await this.addSkills(targetDir, flags.skills, agents)
        for (const dir of skillDirs) createdEntries.add(dir.split('/')[0])

        run('git', ['add', '-A'], {cwd: targetDir})
        assertNoNpmrcStaged(targetDir)
        run('git', ['commit', '--quiet', '-m', 'Initial scaffold from @reactivapp/app-template'], {cwd: targetDir})
      } catch (error) {
        // A half-initialized scaffold would block every re-run with
        // "already exists and is not empty" — clean up what this run created.
        if (!targetExistedBefore) {
          fs.rmSync(targetDir, {recursive: true, force: true})
          this.warn(`scaffold failed — removed partial project at ${targetDir}; fix the cause and re-run`)
        } else {
          try {
            for (const entry of createdEntries) fs.rmSync(path.join(targetDir, entry), {recursive: true, force: true})
            this.warn(`scaffold failed — removed what this run created in ${targetDir}; check it before re-running`)
          } catch (cleanupError) {
            this.warn(`scaffold failed and ${targetDir} could not be cleaned (${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}) — remove what this run created before re-running`)
          }
        }
        throw error
      }
    } catch (error) {
      reportAuthError(this, error)
    } finally {
      fs.rmSync(workDir, {recursive: true, force: true})
    }

    renderSuccess({
      headline: `Scaffolded ${appSlug}`,
      body: [
        `${fileCount} files expanded to ${targetDir}`,
        `library: package.json + src/ (what gets submitted); runnable shell: ${APP_DIR}/`,
        `platform @reactivapp/mobile@${platformVersion} (react ${reactVersion}, react-native ${reactNativeVersion})`,
        ...(skillDirs.length > 0 ? [`agent skills: ${skillDirs.join(', ')}`] : []),
      ],
      nextSteps: [`cd ${appSlug}`, 'reactiv app run ios'],
    })
  }

  /**
   * Adds the agent skills the installed platform package ships, before the
   * initial commit. Does nothing when the package ships none, and never fails
   * the scaffold: on an error it warns, removes what it wrote and goes on.
   * Returns the skills folders it wrote.
   */
  private async addSkills(projectRoot: string, wanted: boolean | undefined, agents: string[]): Promise<string[]> {
    if (!shipsSkills(projectRoot)) return []
    // Taken right before the install, so only what the install wrote is removed on an error.
    let before: Set<string> | undefined
    try {
      const prompter = createTerminalPrompter()
      let add = wanted ?? (agents.length > 0 ? true : undefined)
      if (add === undefined && prompter.interactive) {
        add = !/^n/i.test((await prompter.line('Add Reactiv agent skills for your AI coding tool? (Y/n) ')).trim())
      }
      if (!add) {
        this.log(SKILLS_HINT)
        return []
      }
      if (agents.length === 0) {
        agents = prompter.interactive ? await askForAgents(prompter, await toolChoices(projectRoot), line => this.log(line)) : await detectedOrDefaultAgents(projectRoot)
      }
      before = new Set(fs.readdirSync(projectRoot))
      const result = await addReactivSkills(projectRoot, agents)
      for (const folder of result.outside) this.warn(`skipped ${describeOutside(folder)}`)
      for (const folder of result.folders) for (const skill of folder.kept) this.warn(describeKept(folder.dir, skill, 'add'))
      return result.folders.map(folder => folder.dir)
    } catch (error) {
      if (before) {
        try {
          for (const entry of fs.readdirSync(projectRoot)) if (!before.has(entry)) fs.rmSync(path.join(projectRoot, entry), {recursive: true, force: true})
        } catch (cleanupError) {
          this.warn(`could not remove what the agent skills step wrote (${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}) — check the project before committing`)
        }
      }
      this.warn(`the agent skills were not added (${error instanceof Error ? error.message : String(error)}). ${SKILLS_HINT}`)
      return []
    }
  }
}
