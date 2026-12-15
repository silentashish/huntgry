import { registerApplicationsIpc } from './applications/ipc'
import { registerApplyIpc } from './apply/ipc'
import { registerAutomationIpc } from './automation/ipc'
import { registerBrowserIpc } from './browser/ipc'
import { registerExploreIpc } from './explore/ipc'
import { registerRunnerIpc } from './cli/ipc'
import { registerGraphIpc } from './graph/ipc'
import { registerInsightsIpc } from './insights/ipc'
import { registerJobsIpc } from './jobs/ipc'
import { registerPipelineIpc } from './pipeline/ipc'
import { registerProfileIpc } from './profile/ipc'
import { registerQueueIpc } from './queue/ipc'
import { registerReviewIpc } from './review/ipc'
import { registerMcpIpc } from './mcp/ipc'
import { registerRemoteIpc } from './remote/ipc'
import { registerWorkspaceIpc } from './workspace/ipc'

/**
 * The only bridge between the renderer and the filesystem. Each feature owns
 * its handlers in `src/main/<feature>/ipc.ts`; add one line here per feature.
 */
export function registerIpcHandlers(): void {
  registerWorkspaceIpc()
  registerProfileIpc()
  registerApplicationsIpc()
  registerRunnerIpc()
  registerGraphIpc()
  registerJobsIpc()
  registerExploreIpc()
  registerInsightsIpc()
  registerBrowserIpc()
  registerQueueIpc()
  registerApplyIpc()
  registerReviewIpc()
  registerPipelineIpc()
  registerAutomationIpc()
  registerRemoteIpc()
  registerMcpIpc()
}
