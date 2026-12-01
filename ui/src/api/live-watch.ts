/** A view releases its own subscription, never another view's stream. */
export class LiveWatches {
  private entries = new Map<string, Map<string, { drive: boolean; privateView: boolean }>>()
  private send: (message: unknown) => void
  private type: 'watch' | 'computer.watch'
  constructor(send: (message: unknown) => void, type: 'watch' | 'computer.watch') { this.send = send; this.type = type }
  set(key: string, owner: string, on: boolean, drive = false, privateView = false) {
    const views = this.entries.get(key) ?? new Map()
    if (on) views.set(owner, { drive, privateView })
    else views.delete(owner)
    if (views.size) this.entries.set(key, views)
    else this.entries.delete(key)
    this.publish(key)
  }
  private publish(key: string) {
    const views = [...(this.entries.get(key)?.values() ?? [])]
    this.send({ type: this.type, sessionKey: key, on: views.length > 0, drive: views.some(v => v.drive), private: views.some(v => v.privateView) })
  }
  replay() { for (const key of this.entries.keys()) this.publish(key) }
  clear() { this.entries.clear() }
}
