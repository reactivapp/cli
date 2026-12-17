import {AppInit} from './commands/app/init'
import {AppRun} from './commands/app/run'
import {AppSubmit} from './commands/app/submit'
import {AppUpgrade} from './commands/app/upgrade'
import {Login} from './commands/login'
import {Logout} from './commands/logout'
import {SelfUpdate} from './commands/self-update'
import {SkillsAdd} from './commands/skills/add'
import {SkillsRemove} from './commands/skills/remove'
import {Whoami} from './commands/whoami'

export const COMMANDS = {
  'app:init': AppInit,
  'app:run': AppRun,
  'app:submit': AppSubmit,
  'app:upgrade': AppUpgrade,
  login: Login,
  logout: Logout,
  'self-update': SelfUpdate,
  'skills:add': SkillsAdd,
  'skills:remove': SkillsRemove,
  whoami: Whoami,
}

// bin/run starts the CLI through this export, so it uses the copy of oclif
// compiled into this file.
export {execute} from '@oclif/core'
