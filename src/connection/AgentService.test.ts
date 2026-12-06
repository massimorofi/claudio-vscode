// AgentService: chat traffic goes through the active agent's client,
// switching the selection persists it, reconnects to the new agent and
// refreshes the chat view. The vscode module is stubbed; the chat
// controller is the real one wired exactly like the extension wires it.

import { describe, it, expect, vi } from 'vitest'

const h = vi.hoisted(() => ({
  settings: {} as Record<string, unknown>,
}))

vi.mock('vscode', () => ({
  window: {
    showErrorMessage: () => undefined,
    showInformationMessage: () => undefined,
  },
  Uri: { file: (p: string) => p },
  workspace: {
    getConfiguration: (section: string) => ({
      get: (key: string, def?: unknown) => {
        const full = `${section}.${key}`
        return full in h.settings ? h.settings[full] : def
      },
      update: async () => undefined,
    }),
  },
  commands: { executeCommand: () => undefined },
  ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
}))

import { AgentService } from './AgentService'
import type { AgentClient, AgentStatusResponse } from './ConnectionManager'
import type { ClaudioAgent } from '../config/agents'
import { ChatController } from '../chat/ChatController'

interface FakeAgentClient extends AgentClient {
  status: AgentStatusResponse
  connectCount: number
  disconnectCount: number
  calls: Array<{ method: string; path: string }>
}

// A stream that immediately completes the run, so ChatController.send
// resolves.
const completedStream = () =>
  new Response(
    'id: 1\nevent: run_completed\ndata: {"usage":{"cost_usd":0}}\n\n',
    { status: 200 },
  )

function fakeFactory(engine = 'ADK') {
  const created: FakeAgentClient[] = []
  const createClient = (agent: ClaudioAgent): FakeAgentClient => {
    const calls: Array<{ method: string; path: string }> = []
    const fake: FakeAgentClient = {
      agent,
      client: {
        baseUrl: agent.address,
        token: agent.apiKey,
        raw: async (method: string, path: string) => {
          calls.push({ method, path })
          return completedStream()
        },
        post: async () => ({}),
        patch: async () => ({}),
        get: async () => ({}),
      } as never,
      status: { state: 'running', engine },
      connectCount: 0,
      disconnectCount: 0,
      calls,
      async connect() {
        fake.connectCount++
        return fake.status
      },
      async disconnect() {
        fake.disconnectCount++
      },
    }
    created.push(fake)
    return fake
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

function makeService(engine = 'ADK') {
  const { createClient, created } = fakeFactory(engine)
  const persisted: string[] = []
  const pushed: unknown[] = []
  const refreshed: string[] = []
  const chatController = new ChatController(
    { raw: async () => completedStream(), post: async () => ({}), patch: async () => ({}) } as never,
    '/ws',
    'on_request',
  )
  const service = new AgentService({
    createClient,
    persistSelectedAgent: async (name) => {
      persisted.push(name)
    },
    onState: (s) => pushed.push(s),
    onActiveAgentChange: () => {
      // Exactly how extension.ts rewires: point the chat controller at
      // the active client and refresh the chat view.
      const active = service.activeClient
      if (active) chatController.setClient(active as never)
      chatController.newSession()
      refreshed.push(service.selectedAgent?.name ?? '')
    },
  })
  return {
    service,
    created,
    persisted,
    pushed,
    refreshed,
    chatController,
  }
}

describe('AgentService', () => {
  it('routes chat requests through the active agent client', async () => {
    const { service, created, chatController } = makeService()
    await service.sync({ agents: [local, staging], selectedAgent: 'Local' })
    expect(chatController.currentSessionId).toBe(null)
    await chatController.send('hello')
    const localClient = created.find((c) => c.agent.name === 'Local')!
    const stagingClient = created.find((c) => c.agent.name === 'Staging')!
    expect(localClient.calls).toContainEqual({ method: 'POST', path: '/chat/stream' })
    expect(stagingClient.calls).toHaveLength(0)
  })

  it('persists the selection and reconnects to the new agent', async () => {
    const { service, created, persisted } = makeService()
    await service.sync({ agents: [local, staging], selectedAgent: 'Local' })
    await service.selectAgent('Staging')
    expect(persisted).toEqual(['Staging'])
    const localClient = created.find((c) => c.agent.name === 'Local')!
    const stagingClient = created.find((c) => c.agent.name === 'Staging')!
    expect(localClient.disconnectCount).toBe(1)
    expect(stagingClient.connectCount).toBe(1)
    expect(service.selectedAgent).toEqual(staging)
    expect(service.activeClient?.baseUrl).toBe(staging.address)
  })

  it('refreshes the chat view on selection change and routes chat to the new agent', async () => {
    const { service, created, refreshed, chatController } = makeService()
    await service.sync({ agents: [local, staging], selectedAgent: 'Local' })
    await chatController.send('first')
    await service.selectAgent('Staging')
    // The chat view was refreshed for the new agent (session cleared,
    // refresh hook fired).
    expect(refreshed).toEqual(['Local', 'Staging'])
    expect(chatController.currentSessionId).toBe(null)
    await chatController.send('second')
    const localClient = created.find((c) => c.agent.name === 'Local')!
    const stagingClient = created.find((c) => c.agent.name === 'Staging')!
    // The first send went to Local, the second to Staging only.
    expect(localClient.calls.filter((c) => c.path === '/chat/stream')).toHaveLength(1)
    expect(stagingClient.calls).toContainEqual({ method: 'POST', path: '/chat/stream' })
  })

  it('exposes the agent list, active marker and engine in the state snapshot', async () => {
    const { service } = makeService('Opencode')
    await service.sync({ agents: [local, staging], selectedAgent: 'Staging' })
    const state = service.state()
    expect(state.agents).toEqual([
      { name: 'Local', address: 'http://127.0.0.1:8100' },
      { name: 'Staging', address: 'https://staging.example' },
    ])
    expect(state.selectedAgent).toBe('Staging')
    expect(state.engine).toBe('Opencode')
    expect(state.connected).toBe(true)
  })

  it('pushes a state snapshot on connection and selection changes', async () => {
    const { service, pushed } = makeService()
    await service.sync({ agents: [local, staging], selectedAgent: 'Local' })
    await service.selectAgent('Staging')
    const snaps = pushed as Array<{ selectedAgent: string; engine: string | null }>
    expect(snaps.some((s) => s.selectedAgent === 'Local' && s.engine === 'ADK')).toBe(true)
    expect(snaps.some((s) => s.selectedAgent === 'Staging' && s.engine === 'ADK')).toBe(true)
  })
})
