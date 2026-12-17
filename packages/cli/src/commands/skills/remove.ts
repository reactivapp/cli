import {Command} from '@oclif/core'
import * as fs from 'node:fs'
import * as path from 'node:path'

import {PROJECT_CONFIG} from '../../lib/project'
import {describeKept, describeOutside, removeReactivSkills, SkillsError} from '../../lib/skills'

export class SkillsRemove extends Command {
  static override description = 'Remove the agent skills reactiv skills add installed from the AI tool folders in the project; anything else is left alone'

  async run(): Promise<void> {
    const {renderInfo, renderSuccess, renderWarning} = await import('@reactivapp/cli-ui')
    await this.parse(SkillsRemove)
    const projectRoot = process.cwd()
    if (!fs.existsSync(path.join(projectRoot, PROJECT_CONFIG))) {
      this.error(`not a Reactiv Plus project (${PROJECT_CONFIG} not found) — run this from the project root`)
    }

    let result
    try {
      result = await removeReactivSkills(projectRoot)
    } catch (error) {
      if (error instanceof SkillsError) this.error(error.message)
      throw error
    }
    const {folders, outside} = result
    if (outside.length > 0) renderWarning({headline: 'Skipped tool folders outside the project', body: outside.map(describeOutside)})
    const kept = folders.flatMap(folder => folder.kept.map(skill => describeKept(folder.dir, skill, 'remove')))
    if (kept.length > 0) renderWarning({headline: 'Left some reactiv-* folders as they are', body: kept})
    const changed = folders.filter(folder => folder.removed.length > 0)
    if (changed.length === 0) {
      renderInfo({headline: 'No Reactiv skills to remove', body: ['No skill that reactiv skills add installed was found in the AI tool folders of this project']})
      return
    }
    renderSuccess({
      headline: 'Removed the Reactiv skills',
      body: changed.map(folder => `${folder.dir}: removed ${folder.removed.join(', ')}`),
      nextSteps: [`Commit the removal of ${changed.map(folder => folder.dir).join(' and ')}`],
    })
  }
}
