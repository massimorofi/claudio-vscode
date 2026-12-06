// Agent service: the single point the rest of the extension uses to talk
// to "the current agent".
//
// Wraps the ConnectionManager (one client per configured agent, only the
// selected one connected) and adds what the UI needs: persisting the
// selected-agent setting, exposing the active BackendClient that all
// chat/session/config traffic must go through, and notifying listeners
// when the active agent changes so the chat view can refresh to the new
// agent's sessions.

import * as vscode from 'vscode'
import type { BackendClient } from '../backend/client'
import { ConnectionManager } from './ConnectionManager'
import type { AgentClient, EngineId } from './ConnectionManager'
import type { AgentsSettings, ClaudioAgent } from '../config/agents'
import { readAgentsSettings } from '../config/agents'

export interface AgentSummary {
  name: string
  address: string
}

/** Snapshot pushed to (and requested by) the webview's agents panel. */
export interface AgentsState {
  agents: AgentSummary[]
  selectedAgent: string
  engine: EngineId | null
  connected: boolean
}

export interface AgentServiceOptions {
  createClient?: (agent: ClaudioAgent) => AgentClient
  /** Persist the selected agent name; defaults to a workspace setting update. */
  persistSelectedAgent?: (name: string) => Promise<void>
  /** Called with a fresh snapshot after every connection/selection change. */
  onState?: (state: AgentsState) => void
  /**
   * Called when the selected agent changes (including the first
   * connection). The extension rewires its controllers through the new
   * active client and refreshes the chat view here.
   */
  onActiveAgentChange?: (agent: ClaudioAgent | null) => void
}

async function defaultPersistSelectedAgent(name: string): Promise<void> {
  const target = (vscode.ConfigurationTarget as { Workspace?: number } | undefined)
    ?.Workspace
  await vscode
    .workspace
    .getConfiguration('claudio')
    .update('selectedAgent', name, target ?? true)
}

export class AgentService {
  private manager: ConnectionManager
  private settings: AgentsSettings = { agents: [], selectedAgent: '' }
  private lastActiveName: string | null = null
  private persist: (name: string) => Promise<void>

  constructor(private readonly options: AgentServiceOptions = {}) {
    this.persist = options.persistSelectedAgent ?? defaultPersistSelectedAgent
    this.manager = new ConnectionManager({
      createClient: options.createClient,
      onStateChange: () => this.handleConnectionChange(),
    })
  }

  /** HTTP client of the connected agent; null while nothing is connected. */
  get activeClient(): BackendClient | null {
    return this.manager.activeClient
  }

  get selectedAgent(): ClaudioAgent | null {
    return this.manager.selectedAgent
  }

  get engineId(): EngineId | null {
    return this.manager.engineId
  }

  /** Snapshot for the configuration tab: list, active marker and engine. */
  state(): AgentsState {
    return {
      agents: this.settings.agents.map((a) => ({
        name: a.name,
        address: a.address,
      })),
      selectedAgent: this.manager.selectedAgent?.name ?? this.settings.selectedAgent,
      engine: this.manager.engineId,
      connected: this.manager.isConnected,
    }
  }

  /** Re-read the agent list / selection and reconnect if it changed. */
  sync(settings?: AgentsSettings): Promise<void> {
    this.settings = settings ?? readAgentsSettings()
    return this.manager.update(this.settings)
  }

  /**
   * Switch the active agent: persist `claudio.selectedAgent`, then let
   * the manager disconnect the old client and connect the new one.
   * Connection/selection changes flow out through onState and
   * onActiveAgentChange.
   */
  async selectAgent(name: string): Promise<void> {
    await this.persist(name)
    this.settings = { ...this.settings, selectedAgent: name }
    await this.manager.update(this.settings)
  }

  private handleConnectionChange(): void {
    const activeName = this.manager.selectedAgent?.name ?? null
    if (activeName !== this.lastActiveName) {
      // An initial connect attempt that fails (fresh install, no token
      // yet) is not an agent switch: nothing was ever active, so the
      // extension must not start a session against an agent it cannot
      // reach. Once something has been active, every selection change
      // refreshes the views, even to an unreachable agent.
      if (this.lastActiveName !== null || this.manager.isConnected) {
        this.lastActiveName = activeName
        this.options.onActiveAgentChange?.(this.manager.selectedAgent)
      }
    }
    this.options.onState?.(this.state())
  }
}
