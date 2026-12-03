// TypeScript definitions for the FaroTailscale Capacitor plugin (iOS only).
// Native implementation: native/ios/FaroTailscale/*.swift

import { registerPlugin } from '@capacitor/core';
import type { PluginListenerHandle } from '@capacitor/core';

export type TailnetState =
  | 'stopped'
  | 'starting'
  | 'needsLogin' // open `authURL` so the user can authorize this device
  | 'needsMachineAuth' // device must be approved in the Tailscale admin console
  | 'running'
  | 'error';

export interface TailnetStatus {
  state: TailnetState;
  /** state === 'needsLogin': Tailscale login URL to open (e.g. with @capacitor/browser). */
  authURL?: string;
  /** state === 'running': this device's tailnet IPs, e.g. ["100.101.102.103", "fd7a:115c:a1e0::1"]. */
  ips?: string[];
  /** state === 'running': this device's MagicDNS name, e.g. "faro-iphone.tail1234.ts.net". */
  dnsName?: string;
  /** Node hostname (the requested one, or the actual one once running). */
  hostname?: string;
  /** state === 'error' | 'needsMachineAuth': human-readable detail. */
  message?: string;
}

export interface ForwarderStatus {
  /** Tailnet host the forwarder dials (as passed to connect()). */
  host: string;
  port: number;
  /** Port on 127.0.0.1 the WebView talks to. */
  localPort: number;
  activeConnections: number;
}

export interface StartOptions {
  /** Tailnet hostname for this device. Default "faro-iphone". */
  hostname?: string;
  /** Optional Tailscale auth key; without one, `needsLogin` + `authURL` is reported. */
  authKey?: string;
  /** Optional control server URL (default: Tailscale's). */
  controlURL?: string;
  /** Log TailscaleKit/tsnet internals to the device console. Default false. */
  verbose?: boolean;
}

export interface ConnectOptions {
  /** Tailnet host of the Faro Mac: MagicDNS name (e.g. "faro-mac.tail1234.ts.net") or 100.x IP. */
  host: string;
  /** Default 80 (the faro-tsnet sidecar's listen port). */
  port?: number;
  /** Refresh the listener after the network or the app resumes. */
  reset?: boolean;
  /** Verify an unresponsive tunnel after repeated failures during a long foreground return. */
  checkTunnel?: boolean;
  /** Move the specified local listener if still current, preserving existing streams. */
  replacePort?: number;
}

export interface ConnectResult {
  /** Port on 127.0.0.1 forwarding to host:port through the tailnet. */
  localPort: number;
  /** Convenience: `http://127.0.0.1:${localPort}` (use ws:// for WebSockets). */
  url: string;
  /**
   * The listener's secret. Every connection must send it as the `_ft` query parameter of its first request line
   * (e.g. `GET /api/state?_ft=<secret> HTTP/1.1`); anything else is closed without dialing the tailnet.
   */
  secret: string;
}

export interface ForwarderClosedEvent {
  host: string;
  port: number;
  localPort: number;
  message: string;
}

export interface NetworkChangedEvent {
  online: boolean;
  changed: boolean;
}

export interface ForegroundEvent {
  /** Wall clock captured by UIKit, even when the WebView slept through the transition. */
  awayMs: number;
  returnedAt: number;
  suspended: boolean;
  online: boolean;
}

/** Error codes used when a call rejects (`err.code`). */
export type FaroTailscaleErrorCode =
  | 'NOT_STARTED'
  | 'TIMEOUT'
  | 'TAILSCALE_ERROR'
  | 'STOPPED'
  | 'INVALID_ARGUMENT';

export interface FaroTailscalePlugin {
  /**
   * Starts the embedded Tailscale node (state persists in Application Support).
   * Resolves once the node is `running`, `needsLogin` (with `authURL`) or
   * `needsMachineAuth`; rejects on error or after 60 s (`TIMEOUT`; the node
   * keeps trying and `status` events continue). Calling it again while
   * started just returns the current status; call stop() first to change
   * hostname/authKey.
   */
  start(options?: StartOptions): Promise<TailnetStatus>;

  /**
   * Starts (or reuses) a loopback TCP forwarder: every connection to
   * 127.0.0.1:<localPort> that presents `secret` is piped to host:port dialed
   * through the tailnet. Use it for REST and WebSockets. Call it before every
   * request and never cache the answer: after the app may have been suspended
   * the forwarder moves to a fresh port with a fresh secret (iOS can give a
   * suspended app's port to another app). Connections made before the node is
   * `running` are closed immediately, so wait for `running` first.
   */
  connect(options: ConnectOptions): Promise<ConnectResult>;

  /** Current status plus the active forwarders. */
  status(): Promise<TailnetStatus & { forwarders: ForwarderStatus[] }>;

  /** Closes all forwarders and shuts the node down (state stays on disk). */
  stop(): Promise<void>;

  /** Signs this node out, shuts it down and deletes its state (the phone was removed from Faro). */
  logout(): Promise<void>;

  /** Fired on every state change: starting, needsLogin, running (and IP changes), error, stopped. */
  addListener(eventName: 'status', listener: (status: TailnetStatus) => void): Promise<PluginListenerHandle>;

  /** Fired if a forwarder could not get any listening port after several tries. Call connect() again later. */
  addListener(
    eventName: 'forwarderClosed',
    listener: (event: ForwarderClosedEvent) => void,
  ): Promise<PluginListenerHandle>;

  /** Fired immediately when the iOS network path goes offline, comes online, or switches interfaces (e.g. Wi-Fi <-> cellular). */
  addListener(
    eventName: 'networkChanged',
    listener: (event: NetworkChangedEvent) => void,
  ): Promise<PluginListenerHandle>;

  /** Fired on willEnterForeground before scene activation finishes, saying whether the process was suspended or path changed. */
  addListener(
    eventName: 'foreground',
    listener: (event: ForegroundEvent) => void,
  ): Promise<PluginListenerHandle>;

  removeAllListeners(): Promise<void>;
}

export const FaroTailscale = registerPlugin<FaroTailscalePlugin>('FaroTailscale');
