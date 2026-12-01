import collaboration from './collaboration.ts'
import financeReview from './financeReview.ts'
import calendar from './calendar.ts'
import computerLive from './computerLive.ts'
import banking from './banking.ts'
import bankingProviders from './bankingProviders.ts'
// English: the same keys as Spanish, checked by TypeScript (Mirror) and by test/i18n.test.ts.
import actualInstall from './actualInstall.ts'
import agentTools from './agentTools.ts'
import agentSuggest from './agentSuggest.ts'
import agents from './agents.ts'
import app from './app.ts'
import apple from './apple.ts'
import approvals from './approvals.ts'
import attention from './attention.ts'
import auth from './auth.ts'
import automations from './automations.ts'
import basics from './basics.ts'
import bridge from './bridge.ts'
import browserApi from './browserApi.ts'
import browserTools from './browserTools.ts'
import budget from './budget.ts'
import capabilities from './capabilities.ts'
import chatgpt from './chatgpt.ts'
import chatgptOauth from './chatgptOauth.ts'
import computer from './computer.ts'
import connectors from './connectors.ts'
import conversations from './conversations.ts'
import core from './core.ts'
import create from './create.ts'
import dispatch from './dispatch.ts'
import finance from './finance.ts'
import financeTools from './financeTools.ts'
import forget from './forget.ts'
import http from './http.ts'
import macTools from './macTools.ts'
import mcp from './mcp.ts'
import mcpCatalog from './mcpCatalog.ts'
import media from './media.ts'
import memory from './memory.ts'
import notices from './notices.ts'
import onboarding from './onboarding.ts'
import googleOauth from './googleOauth.ts'
import openrouterOauth from './openrouterOauth.ts'
import perms from './perms.ts'
import plugins from './plugins.ts'
import policy from './policy.ts'
import prices from './prices.ts'
import privacy from './privacy.ts'
import proactive from './proactive.ts'
import proactivity from './proactivity.ts'
import profiles from './profiles.ts'
import protonSetup from './protonSetup.ts'
import provenance from './provenance.ts'
import push from './push.ts'
import reflect from './reflect.ts'
import registry from './registry.ts'
import rhythm from './rhythm.ts'
import runtime from './runtime.ts'
import runtimes from './runtimes.ts'
import secrets from './secrets.ts'
import service from './service.ts'
import skillTools from './skillTools.ts'
import today from './today.ts'
import vault from './vault.ts'
import vigia from './vigia.ts'
import visuals from './visuals.ts'
import web from './web.ts'
import type es from '../es/index.ts'
import type { Mirror } from '../core.ts'
// Fase 4 (docs/roadmap.md): the settings registry, the health board and Faro's tools about itself.
import health from './health.ts'
import selfTools from './selfTools.ts'
import settings from './settings.ts'

export default {
  collaboration,
  financeReview,
  calendar,
  computerLive,
  banking,
  bankingProviders,
  actualInstall,
  agentTools,
  agentSuggest,
  agents,
  app,
  apple,
  approvals,
  attention,
  auth,
  automations,
  basics,
  bridge,
  browserApi,
  browserTools,
  budget,
  capabilities,
  chatgpt,
  chatgptOauth,
  computer,
  connectors,
  conversations,
  core,
  create,
  dispatch,
  finance,
  financeTools,
  forget,
  http,
  macTools,
  mcp,
  mcpCatalog,
  media,
  memory,
  notices,
  onboarding,
  googleOauth,
  openrouterOauth,
  perms,
  plugins,
  policy,
  prices,
  privacy,
  proactive,
  proactivity,
  profiles,
  protonSetup,
  provenance,
  push,
  reflect,
  registry,
  rhythm,
  runtime,
  runtimes,
  secrets,
  service,
  skillTools,
  today,
  vault,
  vigia,
  visuals,
  web,
  health,
  selfTools,
  settings,
} satisfies Mirror<typeof es>
