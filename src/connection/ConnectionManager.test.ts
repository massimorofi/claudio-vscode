// ConnectionManager: one client per configured agent, only the
// selected agent connected, reconnect on selection change and engine
// identifier exposure from the agent status response.

import { describe, it, expect, vi, afterEach } from 'vitest'

// config/agents imports vscode for settings reading; stub it out.
vi.mock('vscode', () => ({
  workspace: {
    getConfiguration: () => ({ get: (_k: string, def?: unknown) => def }),
  },
}))

import {
  ConnectionManager,
  createAgentClient,
  type AgentClient,
  type AgentStatusResponse,
} from './ConnectionManager'
import type { ClaudioAgent } from '../config/agents'
import type { BackendClient } from '../backend/client'

interface FakeClient extends AgentClient {
  connectCount: number
  disconnectCount: number
  status: AgentStatusResponse
}

function fakeClientFactory() {
  const created: FakeClient[] = []
  const createClient = (agent: ClaudioAgent): FakeClient => {
    const client: FakeClient = {
      agent,
      client: { baseUrl: agent.address, token: agent.apiKey } as unknown as BackendClient,
      connectCount: 0,
      disconnectCount: 0,
      status: { state: 'running', engine: 'ADK' },
      async connect() {
        client.connectCount++
        return client.status
      },
      async disconnect() {
        client.disconnectCount++
      },
    }
    created.push(client)
    return client
  }
  return { createClient, created }
}

const local: ClaudioAgent = {
  name: 'Local',
  address: 'http://127.0.0.1:8100',
  apiKey: 'k1',
}
const staging: ClaudioAgent = {
  name: 'Staging',
  address: 'https://staging.example',
  apiKey: 'k2',
}

describe('ConnectionManager', () => {
  it('creates a client per configured agent', async () => {
    const { createClient, created } = fakeClientFactory()
    const manager = new ConnectionManager({ createClient })
    await manager.update({
      agents: [local, staging],
      selectedAgent: 'Local',
    })
    expect(created).toHaveLength(2)
    expect(manager.agentClients).toHaveLength(2)
    expect(manager.clientFor('Local')?.agent).toEqual(local)
    expect(manager.clientFor('Staging')?.agent).toEqual(staging)
  })

  it('connects only the selected agent', async () => {
    const { createClient, created } = fakeClientFactory()
    const manager = new ConnectionManager({ createClient })
    await manager.update({
      agents: [local, staging],
      selectedAgent: 'Staging',
    })
    expect(manager.selectedAgent).toEqual(staging)
    expect(manager.isConnected).toBe(true)
    const stagingClient = created.find((c) => c.agent.name === 'Staging')!
    const localClient = created.find((c) => c.agent.name === 'Local')!
    expect(stagingClient.connectCount).toBe(1)
    expect(localClient.connectCount).toBe(0)
  })

  it('falls back to the first agent when nothing is selected', async () => {
    const { createClient, created } = fakeClientFactory()
    const manager = new ConnectionManager({ createClient })
    await manager.update({ agents: [local, staging], selectedAgent: '' })
    expect(manager.selectedAgent).toEqual(local)
    expect(created[0].connectCount).toBe(1)
    expect(created[1].connectCount).toBe(0)
  })

  it('reconnects to the new agent when the selection changes', async () => {
    const { createClient, created } = fakeClientFactory()
    const manager = new ConnectionManager({ createClient })
    await manager.update({ agents: [local, staging], selectedAgent: 'Local' })
    await manager.update({ agents: [local, staging], selectedAgent: 'Staging' })
    const localClient = created.find((c) => c.agent.name === 'Local')!
    const stagingClient = created.find((c) => c.agent.name === 'Staging')!
    expect(localClient.disconnectCount).toBe(1)
    expect(localClient.connectCount).toBe(1)
    expect(stagingClient.connectCount).toBe(1)
    expect(stagingClient.disconnectCount).toBe(0)
    expect(manager.selectedAgent).toEqual(staging)
    expect(manager.isConnected).toBe(true)
  })

  it('does not reconnect when the selection is unchanged', async () => {
    const { createClient, created } = fakeClientFactory()
    const manager = new ConnectionManager({ createClient })
    await manager.update({ agents: [local, staging], selectedAgent: 'Local' })
    await manager.update({ agents: [local, staging], selectedAgent: 'Local' })
    expect(created[0].connectCount).toBe(1)
    expect(created[0].disconnectCount).toBe(0)
  })

  it('reconnects when the selected agent address changes', async () => {
    const { createClient, created } = fakeClientFactory()
    const manager = new ConnectionManager({ createClient })
    await manager.update({ agents: [local], selectedAgent: 'Local' })
    const moved: ClaudioAgent = { ...local, address: 'http://127.0.0.1:9000' }
    await manager.update({ agents: [moved], selectedAgent: 'Local' })
    expect(created).toHaveLength(2)
    expect(created[0].disconnectCount).toBe(1)
    expect(created[1].connectCount).toBe(1)
    expect(manager.selectedAgent).toEqual(moved)
  })

  it('exposes the engine identifier reported by the connected agent', async () => {
    for (const engine of ['ADK', 'Claude Code', 'Opencode']) {
      const { createClient } = fakeClientFactory()
      const manager = new ConnectionManager({ createClient })
      await manager.update({ agents: [local], selectedAgent: 'Local' })
      const client = manager.clientFor('Local') as unknown as FakeClient
      client.status = { state: 'running', engine }
      await manager.refresh()
      expect(manager.engineId).toBe(engine)
    }
  })

  it('passes through future engine values unchanged', async () => {
    const { createClient } = fakeClientFactory()
    const manager = new ConnectionManager({ createClient })
    await manager.update({ agents: [local], selectedAgent: 'Local' })
    const client = manager.clientFor('Local') as unknown as FakeClient
    client.status = { state: 'running', engine: 'NextGen' }
    await manager.refresh()
    expect(manager.engineId).toBe('NextGen')
  })

  it('reports a null engine when not connected or not reported', async () => {
    const { createClient } = fakeClientFactory()
    const manager = new ConnectionManager({ createClient })
    expect(manager.engineId).toBeNull()
    await manager.update({ agents: [local], selectedAgent: 'Local' })
    const client = manager.clientFor('Local') as unknown as FakeClient
    client.status = { state: 'running' }
    await manager.refresh()
    expect(manager.engineId).toBeNull()
    await manager.disconnect()
    expect(manager.isConnected).toBe(false)
    expect(manager.engineId).toBeNull()
  })

  it('clears the connection when connecting fails', async () => {
    const states: string[] = []
    const manager = new ConnectionManager({
      createClient: (agent) => ({
        agent,
        client: { baseUrl: agent.address } as unknown as BackendClient,
        async connect() {
          throw new Error('unreachable')
        },
        async disconnect() {},
      }),
      onStateChange: (s) => states.push(`${s.connected}:${s.engine}`),
    })
    await expect(
      manager.update({ agents: [local], selectedAgent: 'Local' }),
    ).rejects.toThrow('unreachable')
    expect(manager.isConnected).toBe(false)
    expect(manager.engineId).toBeNull()
    expect(states).toContain('false:null')
  })

  it('exposes the active BackendClient of the selected agent only', async () => {
    const { createClient } = fakeClientFactory()
    const manager = new ConnectionManager({ createClient })
    expect(manager.activeClient).toBeNull()
    await manager.update({ agents: [local, staging], selectedAgent: 'Local' })
    expect(manager.activeClient?.baseUrl).toBe(local.address)
    await manager.update({ agents: [local, staging], selectedAgent: 'Staging' })
    expect(manager.activeClient?.baseUrl).toBe(staging.address)
    await manager.disconnect()
    expect(manager.activeClient).toBeNull()
  })

  it('emits state changes with the engine id', async () => {
    const seen: string[] = []
    const { createClient } = fakeClientFactory()
    const manager = new ConnectionManager({
      createClient,
      onStateChange: (s) => seen.push(`${s.agent?.name}:${s.engine}`),
    })
    await manager.update({ agents: [local, staging], selectedAgent: 'Local' })
    expect(seen).toContain('Local:ADK')
    await manager.update({ agents: [local, staging], selectedAgent: 'Staging' })
    expect(seen).toContain('Staging:ADK')
  })
})

describe('createAgentClient', () => {
  const agent: ClaudioAgent = {
    name: 'Planner',
    address: 'http://box:1072',
    apiKey: 'tok',
  }

  /** Stub fetch; records the URLs requested, answers per path. */
  function stubFetch(answer: (url: string) => { status: number; body?: unknown }) {
    const urls: string[] = []
    vi.stubGlobal('fetch', async (url: string) => {
      urls.push(String(url))
      const res = answer(String(url))
      return {
        ok: res.status >= 200 && res.status < 300,
        status: res.status,
        statusText: '',
        text: async () => JSON.stringify(res.body ?? {}),
      } as Response
    })
    return urls
  }

  afterEach(() => vi.unstubAllGlobals())

  it('validates the agent via GET /api/v1/agent/status', async () => {
    const urls = stubFetch((url) =>
      url.endsWith('/api/v1/agent/status')
        ? { status: 200, body: { state: 'running', engine: 'ADK' } }
        : { status: 404 },
    )
    const client = createAgentClient(agent)
    const status = await client.connect()
    expect(status.state).toBe('running')
    expect(urls).toEqual(['http://box:1072/api/v1/agent/status'])
  })

  it('falls back to /status when an older backend 404s the new route', async () => {
    const urls = stubFetch((url) =>
      url.endsWith('/api/v1/status')
        ? { status: 200, body: { state: 'running' } }
        : { status: 404, body: { detail: 'Not Found' } },
    )
    const client = createAgentClient(agent)
    const status = await client.connect()
    expect(status.state).toBe('running')
    expect(urls).toEqual([
      'http://box:1072/api/v1/agent/status',
      'http://box:1072/api/v1/status',
    ])
  })

  it('does not fall back on non-404 failures', async () => {
    const urls = stubFetch(() => ({ status: 401, body: { detail: 'nope' } }))
    const client = createAgentClient(agent)
    await expect(client.connect()).rejects.toMatchObject({ status: 401 })
    expect(urls).toHaveLength(1)
  })
})
