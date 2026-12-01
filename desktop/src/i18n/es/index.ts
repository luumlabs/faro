// Spanish, the source. One namespace per screen or module (scripts/i18n-extract.mjs writes them).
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
}
