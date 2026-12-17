import {Command, Flags} from '@oclif/core'
import * as fs from 'node:fs'
import * as path from 'node:path'

import {createTerminalPrompter} from '../../lib/auth/prompt'
import {PROJECT_CONFIG} from '../../lib/project'
import {addReactivSkills, askForAgents, describeKept, describeOutside, detectedOrDefaultAgents, findShippedSkills, hasInstalledSkills, SkillsError, toolChoices, validateAgents} from '../../lib/skills'

const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? '' : 's'}`

export class SkillsAdd extends Command {
  static override description =
    'Add or update the AI agent skills the installed platform package ships, in the folders your AI tools read; asks which tools on the first run'

  static override hiddenAliases = ['skills:install']

  static override examples = ['<%= config.bin %> skills add', '<%= config.bin %> skills add --agent claude-code --agent codex', '<%= config.bin %> skills add --yes']

  static override flags = {
    agent: Flags.string({char: 'a', multiple: true, description: 'AI tool to add the skills for, by id (repeatable), for example claude-code, codex or cursor'}),
    yes: Flags.boolean({
      char: 'y',
      aliases: ['non-interactive'],
      default: false,
      description: 'never ask; on the first run, add the skills for the detected AI tools (Claude Code and .agents/skills when none is detected)',
    }),
  }

  async run(): Promise<void> {
    const {renderSuccess, renderWarning} = await import('@reactivapp/cli-ui')
    const {flags} = await this.parse(SkillsAdd)
    const projectRoot = process.cwd()
    if (!fs.existsSync(path.join(projectRoot, PROJECT_CONFIG))) {
      this.error(`not a Reactiv Plus project (${PROJECT_CONFIG} not found) — run this from the project root`)
    }

    let result
    try {
      findShippedSkills(projectRoot)
      let agents = flags.agent ? await validateAgents(flags.agent) : []
      const firstRun = !(await hasInstalledSkills(projectRoot))
      if (firstRun && agents.length === 0) {
        if (flags.yes) agents = await detectedOrDefaultAgents(projectRoot)
        else {
          const prompter = createTerminalPrompter()
          if (!prompter.interactive) {
            throw new SkillsError(
              'no terminal to ask which AI tools to add the skills for — pass --agent <id> (for example --agent claude-code), or --yes to use the detected tools',
            )
          }
          agents = await askForAgents(prompter, await toolChoices(projectRoot), line => this.log(line))
        }
      }
      result = await addReactivSkills(projectRoot, agents)
    } catch (error) {
      if (error instanceof SkillsError) this.error(error.message)
      throw error
    }

    if (result.outside.length > 0) renderWarning({headline: 'Skipped tool folders outside the project', body: result.outside.map(describeOutside)})
    const kept = result.folders.flatMap(folder => folder.kept.map(skill => describeKept(folder.dir, skill, 'add')))
    if (kept.length > 0) renderWarning({headline: 'Left some reactiv-* folders as they are', body: kept})
    const dirs = result.folders.map(folder => folder.dir)
    renderSuccess({
      headline: 'Reactiv skills are up to date',
      body: result.folders.map(
        folder =>
          `${folder.dir}: ${plural(folder.total, 'skill')} (${folder.added.length} added, ${folder.updated.length} updated, ${folder.removed.length} removed${folder.kept.length > 0 ? `, ${folder.kept.length} left as ${folder.kept.length === 1 ? 'it is' : 'they are'}` : ''})`,
      ),
      nextSteps: [
        `Commit ${dirs.join(' and ')} so everyone working on the project gets the same skills`,
        ['After', {command: 'reactiv app upgrade'}, 'run', {command: 'reactiv skills add'}, 'again to update them'],
      ],
    })
  }
}
