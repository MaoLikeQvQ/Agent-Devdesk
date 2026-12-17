import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MotionConfig } from 'motion/react'
import { Component, StrictMode, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { Workbench } from './features/workbench/workbench'
import { copy } from './shared/i18n/zh-CN'
import './styles/index.css'

const client = new QueryClient({
  defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: false, staleTime: 1500 } },
})

// Keep recovery independent of the providers that may have failed to mount.
class WorkbenchBoundary extends Component<{ children: ReactNode }> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  render() {
    if (!this.state.failed) return this.props.children
    return <main className="empty workbench-failure" role="alert">
      <p>{copy.workbenchFailed}</p>
      <button type="button" className="button button-primary" onClick={() => window.location.reload()}>{copy.reloadWorkbench}</button>
    </main>
  }
}

const root = document.getElementById('root')
if (root) createRoot(root).render(
  <StrictMode>
    <WorkbenchBoundary>
      <QueryClientProvider client={client}>
        <MotionConfig reducedMotion="user"><Workbench /></MotionConfig>
      </QueryClientProvider>
    </WorkbenchBoundary>
  </StrictMode>,
)
