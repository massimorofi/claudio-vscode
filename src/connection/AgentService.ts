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
import type { AgentEdit } from '../bridge/protocol'
import { ConnectionManager } from './ConnectionManager'
import type { AgentClient, EngineId } from './ConnectionManager'
import type { AgentsSettings, ClaudioAgent } from '../config/agents'
import { readAgentsSettings, writeAgentsSettings } from '../config/agents'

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
  /** Persist the agent list; defaults to the `claudio.agents` setting. */
  persistAgents?: (agents: ClaudioAgent[]) => Promise<void>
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
  private lastActiveKey: string | null = null
  private persist: (name: string) => Promise<void>
  private persistAgents: (agents: ClaudioAgent[]) => Promise<void>

  constructor(private readonly options: AgentServiceOptions = {}) {
    this.persist = options.persistSelectedAgent ?? defaultPersistSelectedAgent
    this.persistAgents = options.persistAgents ?? writeAgentsSettings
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

  /**
   * Apply edits to the agent list (the config tab's agents panel):
   * validate, merge with the stored keys, persist to `claudio.agents`
   * and reconnect. A blank `apiKey` on an edit keeps the key already in
   * settings, so a stored secret is never rewritten through the
   * webview. When the selected agent is renamed, `claudio.selectedAgent`
   * follows it; when its address changes, the manager reconnects and the
   * active-agent change flows out through onActiveAgentChange like any
   * other switch.
   */
  async updateAgents(edits: AgentEdit[]): Promise<void> {
    if (!Array.isArray(edits) || edits.length === 0) {
      throw new Error('At least one agent must be configured.')
    }
    const stored = readAgentsSettings().agents
    const agents: ClaudioAgent[] = []
    const rename = new Map<string, string>()
    const seen = new Set<string>()
    for (const edit of edits) {
      const name = (edit?.name ?? '').trim()
      const address = (edit?.address ?? '').trim().replace(/\/+$/, '')
      if (!name) throw new Error('Every agent needs a name.')
      if (!address) throw new Error(`Agent "${name}" needs an address.`)
      if (!/^https?:\/\//i.test(address)) {
        throw new Error(`Agent "${name}" address must start with http:// or https://.`)
      }
      if (seen.has(name)) throw new Error(`Duplicate agent name "${name}".`)
      seen.add(name)
      const original = (edit?.originalName ?? name).trim()
      rename.set(original, name)
      const typedKey = (edit?.apiKey ?? '').trim()
      const previous = stored.find((a) => a.name === original)
      agents.push({ name, address, apiKey: typedKey || previous?.apiKey || '' })
    }

    // Keep the selection on the agent it pointed at, even when renamed.
    const selectedBefore =
      this.manager.selectedAgent?.name ?? this.settings.selectedAgent.trim()
    const selectedAfter = rename.get(selectedBefore) ?? selectedBefore

    await this.persistAgents(agents)
    if (selectedBefore && selectedAfter !== selectedBefore) {
      await this.persist(selectedAfter)
    }
    this.settings = { agents, selectedAgent: selectedAfter }
    await this.manager.update(this.settings)
  }

  /**
   * Identity of the active agent: name plus address, so editing the
   * address of the selected agent counts as a switch — the extension
   * must rewire its controllers onto the new endpoint and refresh the
   * chat, exactly as when selecting a different agent.
   */
  private static activeKey(agent: ClaudioAgent | null): string | null {
    return agent ? `${agent.name}|${agent.address}` : null
  }

  private handleConnectionChange(): void {
    const activeKey = AgentService.activeKey(this.manager.selectedAgent)
    if (activeKey !== this.lastActiveKey) {
      // An initial connect attempt that fails (fresh install, no token
      // yet) is not an agent switch: nothing was ever active, so the
      // extension must not start a session against an agent it cannot
      // reach. Once something has been active, every selection change
      // refreshes the views, even to an unreachable agent.
      if (this.lastActiveKey !== null || this.manager.isConnected) {
        this.lastActiveKey = activeKey
        this.options.onActiveAgentChange?.(this.manager.selectedAgent)
      }
    }
    this.options.onState?.(this.state())
  }
}
