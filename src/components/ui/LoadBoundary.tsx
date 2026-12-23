import { Component, type ReactNode } from 'react'

interface LoadBoundaryProps {
  children: ReactNode
  message: string
  height?: string
}

/**
 * Shown when a part of the app that downloads on demand fails to arrive: offline before it was
 * cached, or an old tab asking for files that a newer release replaced. Reloading fixes both.
 */
export class LoadBoundary extends Component<LoadBoundaryProps, { failed: boolean }> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  render() {
    if (!this.state.failed) return this.props.children
    return (
      <div
        role="alert"
        className="bg-pack-card flex flex-col items-center justify-center gap-3 rounded-2xl p-6 text-center"
        style={{ height: this.props.height ?? '60dvh' }}
      >
        <p className="text-pack-text-secondary text-sm">
          {this.props.message} Check your connection and reload.
        </p>
        <button
          type="button"
          className="text-pack-accent text-sm font-medium"
          onClick={() => window.location.reload()}
        >
          Reload
        </button>
      </div>
    )
  }
}
