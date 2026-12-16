import {Command} from '@oclif/core'
import * as fs from 'node:fs'
import * as path from 'node:path'

import {PROJECT_CONFIG} from '../../lib/project'
import {describeOutside, removeReactivSkills, SkillsError} from '../../lib/skills'

export class SkillsRemove extends Command {
  static override description = 'Remove every agent skill with the reserved reactiv- prefix from the AI tool folders in the project; skills with other names are left alone'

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
    if (folders.length === 0) {
      renderInfo({headline: 'No Reactiv skills to remove', body: ['No reactiv-* skill was found in the AI tool folders of this project']})
      return
    }
    renderSuccess({
      headline: 'Removed the Reactiv skills',
      body: folders.map(folder => `${folder.dir}: removed ${folder.removed.join(', ')}`),
      nextSteps: [`Commit the removal of ${folders.map(folder => folder.dir).join(' and ')}`],
    })
  }
}
