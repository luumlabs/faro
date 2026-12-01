export interface SecretStore {
  get(name: string): Promise<string | undefined>
  set(name: string, value: string): Promise<void>
  /**
   * `superseded`: the name is never read again (an older generation the caller replaced); the desktop store keeps no
   * tombstone for it, so a session refreshed every hour does not grow the deletion record forever.
   */
  delete(name: string, o?: { superseded?: boolean }): Promise<void>
}
