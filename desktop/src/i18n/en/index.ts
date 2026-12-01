// English: the same keys as Spanish, checked by TypeScript (Mirror) and by test/i18n.test.ts.
import actualView from './actualView.ts'
import agentBrowser from './agentBrowser.ts'
import agentProfile from './agentProfile.ts'
import launchGuard from './launchGuard.ts'
import macAccess from './macAccess.ts'
import macAccessCore from './macAccessCore.ts'
import main from './main.ts'
import notices from './notices.ts'
import noticesCore from './noticesCore.ts'
import paths from './paths.ts'
import protectedAccess from './protectedAccess.ts'
import server from './server.ts'
import strongActions from './strongActions.ts'
import tailnet from './tailnet.ts'
import updater from './updater.ts'
import type es from '../es/index.ts'
import type { Mirror } from '../core.ts'

export default {
  protectedAccess,
  actualView,
  agentBrowser,
  agentProfile,
  launchGuard,
  macAccess,
  macAccessCore,
  main,
  notices,
  noticesCore,
  paths,
  server,
  strongActions,
  tailnet,
  updater,
} satisfies Mirror<typeof es>
