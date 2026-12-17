import {Command, Flags} from '@oclif/core'
import * as os from 'node:os'

import {run} from '../lib/npm'
import {
  CLI_PACKAGE,
  detectGlobalInstall,
  fetchLatestVersion,
  formatCommand,
  installCommand,
  installedVersion,
  PACKAGE_MANAGERS,
  selfUpdateEnv,
} from '../lib/self-update'
import {compareVersions} from '../lib/upgrade'

export class SelfUpdate extends Command {
  static override description =
    'Update the reactiv CLI to the latest published version, with the package manager (npm, pnpm, yarn or bun) that installed it'

  static override flags = {
    check: Flags.boolean({description: 'only report whether a newer version exists; install nothing'}),
  }

  async run(): Promise<void> {
    const {renderSuccess} = await import('@reactivapp/cli-ui')
    const {flags} = await this.parse(SelfUpdate)
    const current = this.config.version

    let latest: string
    try {
      latest = fetchLatestVersion()
    } catch (error) {
      this.error((error as Error).message)
    }

    if (compareVersions(current, latest) >= 0) {
      this.log(`reactiv ${current} is the latest version.`)
      return
    }

    this.log(`reactiv ${latest} is available (installed: ${current}).`)
    if (flags.check) {
      this.log('Run `reactiv self-update` to install it.')
      return
    }

    const install = detectGlobalInstall(this.config.root)
    if (!install) {
      const commands = PACKAGE_MANAGERS.map(manager => `  ${formatCommand(installCommand(manager, latest))}`)
      this.error(
        [
          `this reactiv (running from ${this.config.root}) is not a global npm, pnpm, yarn or bun install, so it cannot update itself.`,
          'Update it the way you installed it, for example with one of:',
          ...commands,
        ].join('\n'),
      )
    }

    const command = installCommand(install.manager, latest)
    this.log(`Updating with ${install.manager}: ${formatCommand(command)}`)
    try {
      // Outside any project, so a project's .npmrc does not route @reactivapp elsewhere.
      run(command[0], command[1], {cwd: os.tmpdir(), env: selfUpdateEnv()})
    } catch {
      this.error(
        `${formatCommand(command)} failed, so reactiv is still ${current}. The output above says why; fix that and run reactiv self-update again.`,
      )
    }

    const now = installedVersion(install)
    if (now !== latest) {
      this.error(
        `${install.manager} finished, but ${CLI_PACKAGE} in ${install.nodeModules} reports ${now ?? 'no version'} instead of ${latest}. Check with reactiv --version.`,
      )
    }

    renderSuccess({headline: `reactiv updated to ${latest}`, body: [`from ${current}, with ${install.manager}`]})
  }
}
