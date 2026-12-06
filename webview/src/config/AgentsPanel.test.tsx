// @vitest-environment jsdom
// Configuration tab agents panel: lists the configured agents, marks
// the active one, persists selection changes through the host bridge
// and renders the engine identifier reported by the connected agent.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'

const h = vi.hoisted(() => ({
  requests: [] as Array<{ type: string; payload?: Record<string, unknown> }>,
  listeners: new Set<(msg: any) => void>(),
  responses: new Map<string, unknown>(),
  errors: new Map<string, string>(),
}))

vi.mock('../bridge/client', () => ({
  bridge: {
    request: (type: string, payload?: Record<string, unknown>) => {
      h.requests.push({ type, payload })
      if (h.errors.has(type)) return Promise.reject(new Error(h.errors.get(type)))
      return Promise.resolve(h.responses.get(type) ?? null)
    },
    on: (fn: (msg: any) => void) => {
      h.listeners.add(fn)
      return () => {
        h.listeners.delete(fn)
      }
    },
    post: () => undefined,
  },
}))

import AgentsPanel from './AgentsPanel'

const local = { name: 'Local', address: 'http://127.0.0.1:8100' }
const staging = { name: 'Staging', address: 'https://staging.example' }

function state(over: Record<string, unknown> = {}) {
  return {
    agents: [local, staging],
    selectedAgent: 'Local',
    engine: 'ADK',
    connected: true,
    ...over,
  }
}

beforeEach(() => {
  h.requests.length = 0
  h.listeners.clear()
  h.responses.clear()
  h.errors.clear()
  h.responses.set('agents.list', state())
})

afterEach(() => {
  cleanup()
})

describe('AgentsPanel', () => {
  it('lists the configured agents and marks the active one', async () => {
    render(<AgentsPanel />)
    await waitFor(() => screen.getByText('Staging'))
    expect(screen.getByText('Local')).toBeTruthy()
    expect(screen.getByText(local.address)).toBeTruthy()
    expect(screen.getByText(staging.address)).toBeTruthy()
    expect(
      screen.getByRole('button', { name: /Local/ }).getAttribute('aria-pressed'),
    ).toBe('true')
    expect(
      screen.getByRole('button', { name: /Staging/ }).getAttribute('aria-pressed'),
    ).toBe('false')
    expect(screen.getAllByText('Active')).toHaveLength(1)
  })

  it('switches the active agent and persists the selection through the host', async () => {
    h.responses.set('agents.select', state({ selectedAgent: 'Staging' }))
    render(<AgentsPanel />)
    await waitFor(() => screen.getByText('Staging'))
    fireEvent.click(screen.getByRole('button', { name: /Staging/ }))
    expect(h.requests).toContainEqual({
      type: 'agents.select',
      payload: { name: 'Staging' },
    })
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: /Staging/ }).getAttribute('aria-pressed'),
      ).toBe('true'),
    )
    expect(
      screen.getByRole('button', { name: /Local/ }).getAttribute('aria-pressed'),
    ).toBe('false')
  })

  it('renders the engine identifier reported by the connected agent', async () => {
    for (const engine of ['ADK', 'Claude Code', 'Opencode', 'NextGen']) {
      cleanup()
      h.responses.set('agents.list', state({ engine }))
      render(<AgentsPanel />)
      await waitFor(() =>
        expect(screen.getByTestId('agents-engine').textContent).toContain(engine),
      )
    }
  })

  it('shows a disconnected state when the agent is not connected', async () => {
    h.responses.set('agents.list', state({ connected: false, engine: null }))
    render(<AgentsPanel />)
    await waitFor(() =>
      expect(screen.getByTestId('agents-engine').textContent).toContain('Disconnected'),
    )
  })

  it('updates the active marker when the host pushes a selection change', async () => {
    render(<AgentsPanel />)
    await waitFor(() => screen.getByText('Staging'))
    const push = [...h.listeners][0]
    push({ type: 'agents.state', ...state({ selectedAgent: 'Staging', engine: 'Opencode' }) })
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: /Staging/ }).getAttribute('aria-pressed'),
      ).toBe('true'),
    )
    await waitFor(() =>
      expect(screen.getByTestId('agents-engine').textContent).toContain('Opencode'),
    )
  })

  it('surfaces a failed switch', async () => {
    h.errors.set('agents.select', 'agent unreachable')
    render(<AgentsPanel />)
    await waitFor(() => screen.getByText('Staging'))
    fireEvent.click(screen.getByRole('button', { name: /Staging/ }))
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toContain('agent unreachable'),
    )
  })
})
