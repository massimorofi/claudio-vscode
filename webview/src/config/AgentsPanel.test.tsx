// @vitest-environment jsdom
// Configuration tab agents panel: lists the configured agents, marks
// the active one, persists selection changes through the host bridge,
// renders the engine identifier reported by the connected agent, and
// edits the agent list (name / address / API key) through
// `agents.update`.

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

// The select button's accessible name starts with the agent name; the
// pencil button is named "Edit <name>", so anchor on the name.
const selectButton = (name: string) =>
  screen.getByRole('button', { name: new RegExp(`^${name}`) })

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
    expect(selectButton('Local').getAttribute('aria-pressed')).toBe('true')
    expect(selectButton('Staging').getAttribute('aria-pressed')).toBe('false')
    expect(screen.getAllByText('Active')).toHaveLength(1)
  })

  it('switches the active agent and persists the selection through the host', async () => {
    h.responses.set('agents.select', state({ selectedAgent: 'Staging' }))
    render(<AgentsPanel />)
    await waitFor(() => screen.getByText('Staging'))
    fireEvent.click(selectButton('Staging'))
    expect(h.requests).toContainEqual({
      type: 'agents.select',
      payload: { name: 'Staging' },
    })
    await waitFor(() =>
      expect(selectButton('Staging').getAttribute('aria-pressed')).toBe('true'),
    )
    expect(selectButton('Local').getAttribute('aria-pressed')).toBe('false')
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
      expect(selectButton('Staging').getAttribute('aria-pressed')).toBe('true'),
    )
    await waitFor(() =>
      expect(screen.getByTestId('agents-engine').textContent).toContain('Opencode'),
    )
  })

  it('surfaces a failed switch', async () => {
    h.errors.set('agents.select', 'agent unreachable')
    render(<AgentsPanel />)
    await waitFor(() => screen.getByText('Staging'))
    fireEvent.click(selectButton('Staging'))
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toContain('agent unreachable'),
    )
  })

  describe('editing', () => {
    it('opens an inline form prefilled with the agent name and address', async () => {
      render(<AgentsPanel />)
      await waitFor(() => screen.getByText('Staging'))
      fireEvent.click(screen.getByRole('button', { name: 'Edit Local' }))
      expect(
        (screen.getByLabelText('Agent name') as HTMLInputElement).value,
      ).toBe('Local')
      expect(
        (screen.getByLabelText('Agent address') as HTMLInputElement).value,
      ).toBe(local.address)
    })

    it('persists an edited address through agents.update and shows the result', async () => {
      h.responses.set(
        'agents.update',
        state({
          agents: [{ name: 'Local', address: 'http://box.example:9000' }, staging],
        }),
      )
      render(<AgentsPanel />)
      await waitFor(() => screen.getByText('Staging'))
      fireEvent.click(screen.getByRole('button', { name: 'Edit Local' }))
      fireEvent.change(screen.getByLabelText('Agent address'), {
        target: { value: 'http://box.example:9000' },
      })
      fireEvent.click(screen.getByTestId('agent-save'))
      expect(h.requests).toContainEqual({
        type: 'agents.update',
        payload: {
          agents: [
            {
              name: 'Local',
              address: 'http://box.example:9000',
              apiKey: '',
              originalName: 'Local',
            },
            {
              name: 'Staging',
              address: 'https://staging.example',
              originalName: 'Staging',
            },
          ],
        },
      })
      await waitFor(() => screen.getByText('http://box.example:9000'))
      expect(screen.queryByLabelText('Agent address')).toBeNull()
    })

    it('sends a typed API key with the edited entry', async () => {
      h.responses.set('agents.update', state())
      render(<AgentsPanel />)
      await waitFor(() => screen.getByText('Staging'))
      fireEvent.click(screen.getByRole('button', { name: 'Edit Staging' }))
      fireEvent.change(screen.getByLabelText('Agent API key'), {
        target: { value: 'secret' },
      })
      fireEvent.click(screen.getByTestId('agent-save'))
      const update = h.requests.find((r) => r.type === 'agents.update')
      const agents = update!.payload!.agents as Array<Record<string, unknown>>
      expect(agents[1]).toEqual({
        name: 'Staging',
        address: 'https://staging.example',
        apiKey: 'secret',
        originalName: 'Staging',
      })
    })

    it('cancels an edit without contacting the host', async () => {
      render(<AgentsPanel />)
      await waitFor(() => screen.getByText('Staging'))
      fireEvent.click(screen.getByRole('button', { name: 'Edit Local' }))
      fireEvent.change(screen.getByLabelText('Agent address'), {
        target: { value: 'http://nope' },
      })
      fireEvent.click(screen.getByTestId('agent-cancel'))
      expect(screen.queryByLabelText('Agent address')).toBeNull()
      expect(screen.getByText(local.address)).toBeTruthy()
      expect(h.requests.some((r) => r.type === 'agents.update')).toBe(false)
    })

    it('rejects an address that is not an http(s) URL before saving', async () => {
      render(<AgentsPanel />)
      await waitFor(() => screen.getByText('Staging'))
      fireEvent.click(screen.getByRole('button', { name: 'Edit Local' }))
      fireEvent.change(screen.getByLabelText('Agent address'), {
        target: { value: 'ftp://nowhere' },
      })
      fireEvent.click(screen.getByTestId('agent-save'))
      await waitFor(() =>
        expect(screen.getByRole('alert').textContent).toContain('http://'),
      )
      expect(h.requests.some((r) => r.type === 'agents.update')).toBe(false)
    })

    it('rejects a rename that collides with another agent', async () => {
      render(<AgentsPanel />)
      await waitFor(() => screen.getByText('Staging'))
      fireEvent.click(screen.getByRole('button', { name: 'Edit Local' }))
      fireEvent.change(screen.getByLabelText('Agent name'), {
        target: { value: 'Staging' },
      })
      fireEvent.click(screen.getByTestId('agent-save'))
      await waitFor(() =>
        expect(screen.getByRole('alert').textContent).toContain('already exists'),
      )
      expect(h.requests.some((r) => r.type === 'agents.update')).toBe(false)
    })

    it('surfaces a failed save from the host', async () => {
      h.errors.set('agents.update', 'address must start with http')
      render(<AgentsPanel />)
      await waitFor(() => screen.getByText('Staging'))
      fireEvent.click(screen.getByRole('button', { name: 'Edit Local' }))
      fireEvent.click(screen.getByTestId('agent-save'))
      await waitFor(() =>
        expect(screen.getByRole('alert').textContent).toContain('address must start with http'),
      )
      // The form stays open so the user can fix the value.
      expect(screen.getByLabelText('Agent address')).toBeTruthy()
    })

    it('adds a new agent to the list', async () => {
      h.responses.set(
        'agents.update',
        state({
          agents: [local, staging, { name: 'Prod', address: 'https://prod.example' }],
        }),
      )
      render(<AgentsPanel />)
      await waitFor(() => screen.getByText('Staging'))
      fireEvent.click(screen.getByTestId('agent-add'))
      fireEvent.change(screen.getByLabelText('Agent name'), {
        target: { value: 'Prod' },
      })
      fireEvent.change(screen.getByLabelText('Agent address'), {
        target: { value: 'https://prod.example' },
      })
      fireEvent.click(screen.getByTestId('agent-save'))
      const update = h.requests.find((r) => r.type === 'agents.update')
      const agents = update!.payload!.agents as Array<Record<string, unknown>>
      expect(agents).toHaveLength(3)
      expect(agents[2]).toEqual({
        name: 'Prod',
        address: 'https://prod.example',
        apiKey: '',
      })
      await waitFor(() => screen.getByText('https://prod.example'))
    })
  })
})
