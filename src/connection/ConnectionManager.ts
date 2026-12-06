// Multi-agent connection manager.
//
// Creates one client per configured Claudio agent, keeps only the
// selected agent connected, reconnects when the selection changes and
// exposes the engine identifier (ADK, Claude Code, Opencode, or any
// future value) reported by the connected agent's status response.

import { ApiError, BackendClient } from '../backend/client'
import { getSelectedAgent } from '../config/agents'
import type { AgentsSettings, ClaudioAgent } from '../config/agents'

/**
 * Engine identifiers the extension knows about. Any other nonempty
 * string reported by an agent is passed through unchanged, so future
 * engines work without an extension update.
 */
export type KnownEngine = 'ADK' | 'Claude Code' | 'Opencode'
export type EngineId = KnownEngine | (string & {})

/** Shape of the agent status response consumed by the manager. */
export interface AgentStatusResponse {
  state?: string
  engine?: string
  [key: string]: unknown
}

/**
 * A client bound to one agent. `connect` establishes the connection
 * and returns the agent's status response; `disconnect` tears it
 * down. `client` is the HTTP client chat/session/config traffic is
 * routed through while this agent is the selected one.
 */
export interface AgentClient {
  readonly agent: ClaudioAgent
  readonly client: BackendClient
  connect(): Promise<AgentStatusResponse>
  disconnect(): Promise<void>
}

/**
 * Default factory: an HTTP client per agent validated via
 * GET /agent/status (the route current Claudio backends expose).
 * Older builds answered on /status, so a 404 on the new path falls
 * back to it instead of failing the connection.
 */
export function createAgentClient(agent: ClaudioAgent): AgentClient {
  const client = new BackendClient(agent.address, agent.apiKey)
  return {
    agent,
    client,
    async connect() {
      try {
        return await client.get<AgentStatusResponse>('/agent/status')
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) {
          return client.get<AgentStatusResponse>('/status')
        }
        throw err
      }
    },
    async disconnect() {
      // Plain HTTP: nothing persistent to close; state is tracked by
      // the manager.
    },
  }
}

export interface ConnectionState {
  agent: ClaudioAgent | null
  connected: boolean
  engine: EngineId | null
}

export interface ConnectionManagerOptions {
  createClient?: (agent: ClaudioAgent) => AgentClient
  onStateChange?: (state: ConnectionState) => void
}

function sameAgent(a: ClaudioAgent | null, b: ClaudioAgent | null): boolean {
  if (a === null || b === null) return a === b
  return a.name === b.name && a.address === b.address && a.apiKey === b.apiKey
}

export class ConnectionManager {
  private clients = new Map<string, AgentClient>()
  private selected: ClaudioAgent | null = null
  private activeAgentClient: AgentClient | null = null
  private connected = false
  private engine: EngineId | null = null
  private createClient: (agent: ClaudioAgent) => AgentClient
  private onStateChange?: (state: ConnectionState) => void
  private op: Promise<void> = Promise.resolve()

  constructor(options: ConnectionManagerOptions = {}) {
    this.createClient = options.createClient ?? createAgentClient
    this.onStateChange = options.onStateChange
  }

  /** One client per configured agent, in configuration order. */
  get agentClients(): AgentClient[] {
    return [...this.clients.values()]
  }

  clientFor(name: string): AgentClient | undefined {
    return this.clients.get(name)
  }

  /**
   * HTTP client of the connected agent, or null when nothing is
   * connected. Chat, session and config traffic must go through this
   * so every view talks to the selected agent.
   */
  get activeClient(): BackendClient | null {
    return this.connected ? this.activeAgentClient?.client ?? null : null
  }

  get selectedAgent(): ClaudioAgent | null {
    return this.selected
  }

  get isConnected(): boolean {
    return this.connected
  }

  /**
   * Engine identifier reported by the connected agent, or null when
   * nothing is connected or the agent did not report one.
   */
  get engineId(): EngineId | null {
    return this.connected ? this.engine : null
  }

  get state(): ConnectionState {
    return {
      agent: this.selected,
      connected: this.connected,
      engine: this.engineId,
    }
  }

  /**
   * Apply new agent settings: create a client per configured agent and
   * keep only the selected one connected. When the selection changes
   * (or the selected agent's address/key changed) the previous
   * connection is closed and a new one opened.
   */
  update(settings: AgentsSettings): Promise<void> {
    this.op = this.op.then(() => this.apply(settings), () => this.apply(settings))
    return this.op
  }

  /** Re-read the status of the connected agent, refreshing the engine id. */
  refresh(): Promise<void> {
    this.op = this.op.then(() => this.connectSelected(), () => this.connectSelected())
    return this.op
  }

  /** Close the current connection, if any. */
  disconnect(): Promise<void> {
    this.op = this.op.then(
      () => this.closeConnection(),
      () => this.closeConnection(),
    )
    return this.op
  }

  private async apply(settings: AgentsSettings): Promise<void> {
    const clients = new Map<string, AgentClient>()
    for (const agent of settings.agents) {
      const existing = this.clients.get(agent.name)
      clients.set(
        agent.name,
        existing && sameAgent(existing.agent, agent)
          ? existing
          : this.createClient(agent),
      )
    }
    this.clients = clients

    const selected = getSelectedAgent(settings)
    if (sameAgent(selected, this.selected) && this.connected) return
    await this.closeConnection()
    this.selected = selected
    if (selected) await this.connectSelected()
  }

  private async connectSelected(): Promise<void> {
    if (!this.selected) return
    const client = this.clients.get(this.selected.name)
    if (!client) return
    this.activeAgentClient = client
    try {
      const status = await client.connect()
      this.connected = true
      const engine = typeof status?.engine === 'string' ? status.engine.trim() : ''
      this.engine = engine || null
      this.emit()
    } catch (e) {
      this.activeAgentClient = null
      this.connected = false
      this.engine = null
      this.emit()
      throw e
    }
  }

  private async closeConnection(): Promise<void> {
    if (this.activeAgentClient) {
      await this.activeAgentClient.disconnect()
      this.activeAgentClient = null
    }
    this.connected = false
    this.engine = null
    this.emit()
  }

  private emit(): void {
    this.onStateChange?.(this.state)
  }
}
