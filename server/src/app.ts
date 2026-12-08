import type { AppConfig } from '@adnova/core'
import type { Db } from './db'
import type { AuthService } from './auth'
import type { WorkspaceManager } from './workspace'
import type { GitService } from './git'
import type { PreviewManager } from './preview'
import type { ProjectSecrets } from './project-secrets'
import type { RunReviews } from './review'

export interface PreviewElement {
  selector: string
  tag: string
  text: string
  rect: { x: number; y: number; width: number; height: number }
  styles: Record<string, string>
  screenshotUrl: string
}
import type { ScreenshotStore } from './screenshots'
import type { TerminalManager } from './terminal'
import type { UsageLedger } from './usage'
import type { AgentOrchestrator, AgentEvent, ModelGateway, ProviderConfig } from '@adnova/core'

export type SseSink = (event: AgentEvent) => void

export interface App {
  config: AppConfig
  db: Db
  auth: AuthService
  workspaces: WorkspaceManager
  git: GitService
  previews: PreviewManager
  secrets: ProjectSecrets
  screenshots: ScreenshotStore
  reviews: RunReviews
  /** Cropped capture and computed styles for an element the user picked. */
  capturePreviewElement?: (
    projectId: string,
    input: { path: string; selector: string },
  ) => Promise<PreviewElement>
  terminals: TerminalManager
  usage: UsageLedger
  orchestrator: AgentOrchestrator
  getGateway(): ModelGateway
  reloadProviders(): Promise<void>
<<<<<<< HEAD
  /** Decrypted in-memory connection used for model discovery, never serialized. */
  providerConfig(id: string): ProviderConfig | undefined
=======
>>>>>>> origin/main
  providerViews(): Array<{
    id: string
    kind: string
    label: string
    baseUrl: string
    enabled: boolean
    hasKey: boolean
<<<<<<< HEAD
    ownerId: string | null
    scope: 'shared' | 'personal'
=======
>>>>>>> origin/main
    models: Array<{ name: string; id: string; contextWindow: number; local: boolean }>
  }>
  saveProvider(input: {
    id: string
    kind: ProviderConfig['kind']
    label: string
    baseUrl: string
    apiKey?: string
<<<<<<< HEAD
    /** Null is admin-shared; a user id makes this a personal provider. */
    ownerId?: string | null
    enabled?: boolean
    models?: Array<{ name: string; contextWindow?: number; inputPerMTokens?: number; outputPerMTokens?: number; local?: boolean }>
=======
    enabled?: boolean
    models?: Array<{ name: string; contextWindow?: number; inputPerMTokens?: number; outputPerMTokens?: number }>
>>>>>>> origin/main
  }): Promise<void>
  removeProvider(id: string): Promise<void>
  /** Removes a user, their workspaces and their project data (admin only). */
  deleteUser(id: string): Promise<{ projects: number }>
  /** Per-user connected apps (tokens stay encrypted at rest). */
  integrations: {
    list(userId: string): Array<{
      id: string
      kind: string
      label: string
      account: string | null
      created_at: number
    }>
    connectGithub(userId: string, token: string): Promise<{ id: string; account: string }>
    disconnect(userId: string, id: string): void
    githubToken(userId: string): string | undefined
  }
  subscribe(runId: string, sink: SseSink): () => void
  publish(event: AgentEvent): void
  activity(projectId: string, userId: string | null, action: string, detail: string): void
  audit(actorId: string | null, action: string, target?: string, detail?: unknown, ip?: string): void
}
