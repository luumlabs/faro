import { Component, type ErrorInfo, type ReactNode } from 'react'

/**
 * What is drawn inside comes partly from outside this app's own code (the model's words and arguments, what a tool
 * showed): if a shape nobody expected breaks its drawing, only this part falls back and the rest of the app goes on.
 * Without it React unmounts the whole tree, and a stored message that breaks would blank every screen each time its
 * conversation opens. `reset`: when it changes (the part has new content), it is drawn again.
 */
export class Safe extends Component<{ children: ReactNode; fallback?: ReactNode; reset?: unknown }, { broken: boolean }> {
  state = { broken: false }
  static getDerivedStateFromError() {
    return { broken: true }
  }
  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[Faro UI Safe]', error, info.componentStack)
  }
  componentDidUpdate(prev: { reset?: unknown }) {
    if (this.state.broken && prev.reset !== this.props.reset) this.setState({ broken: false })
  }
  render() {
    return this.state.broken ? (this.props.fallback ?? null) : this.props.children
  }
}
