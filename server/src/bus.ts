import { EventEmitter } from 'node:events'

/**
 * Everything clients see live goes through this bus and out over the WebSocket hub.
 * Event names are dotted: `<entity>.<change>`.
 */
export interface FaroEvent {
  type:
    | 'power.config'
    | 'power.updated'
    | 'settings.updated'
    | 'run.started'
    | 'run.finished'
    | 'task.progress'
    | 'message.created'
    | 'message.delta'
    | 'message.updated'
    | 'approval.created'
    | 'approval.decided'
    /** An approved step's progress (agents/runtime.ts): queued, waiting for an earlier ask, running, done, dropped. */
    | 'approval.updated'
    | 'agent.updated'
    | 'agent.deleted'
    | 'conversation.updated'
    /** «Borrar todo» finished (gate/privacy.ts): every other screen starts from nothing, as the one that asked does. */
    | 'data.erased'
    | 'memory.updated'
    | 'task.updated'
    | 'rule.updated'
    | 'notification'
    | 'notification.read'
    | 'notification.seen'
    | 'activity'
    | 'browser.status'
    | 'browser.stream'
    | 'browser.input-rejected'
    | 'computer.control'
    | 'computer.frame'
    | 'browser.frame'
    | 'browser.control'
    | 'browser.focus'
    /** A browser or Mac human handoff started, turned stale, or was returned/released (services/handoff.ts). */
    | 'handoffs.updated'
    | 'providers.updated'
    | 'budget.updated'
    | 'banking.updated'
    | 'vault.updated'
    | 'vault.create.updated'
    /** The private form for Bridge's password opened, was saved or left (services/proton-setup.ts). No secret in it. */
    | 'proton.key.updated'
    /** The private form for a model provider's key opened, was saved or left (services/provider-key.ts). No secret in it. */
    | 'provider.key.updated'
    | 'ledger.updated'
    | 'mcp.updated'
    | 'devices.updated'
    | 'network.updated'
    | 'plugins.updated'
    | 'agent_task.updated'
    | 'agent_message.created'
    | 'grant.updated'
    | 'collaboration.updated'
    | 'board.updated'
    | 'agent.handoff'
    | 'ask.created'
    | 'ask.updated'
    | 'check.updated'
    | 'rhythm.updated'
    /** A source Faro follows changed (services/internal-calendar.ts): a check with that source may run now. */
    | 'calendar.changed'
    /** A Mac step found a macOS permission missing (tools/computer.ts): the Mac's window offers «Dar acceso». */
    | 'mac.access'
    /** An agent's skills changed (skills/): the profile refreshes its list. Not an activity, never a notice. */
    | 'skills.updated'
    /** Dictation on this Mac is being installed, was installed or removed (services/local-stt.ts): `status` says how it stands. */
    | 'voice.local'
    /** Search by meaning on this Mac is coming down, being checked, ready, failed or removed (services/local-embeddings.ts): `status` says how it stands. */
    | 'embeddings.local'
    /** A page or an app waits for a verification code, or no longer does (services/codes.ts): where, never a code. */
    | 'code.waiting'
  [key: string]: unknown
}

class Bus extends EventEmitter {
  publish(event: FaroEvent) {
    this.emit('event', event)
  }
  subscribe(listener: (event: FaroEvent) => void): () => void {
    this.on('event', listener)
    return () => this.off('event', listener)
  }
}

export const bus = new Bus()
bus.setMaxListeners(200)
