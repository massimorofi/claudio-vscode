// Agents panel: the configuration tab's multi-agent surface.
//
// Lists every configured Claudio agent (name + address), marks the
// active one, switches the active agent on click (the host persists
// `claudio.selectedAgent` and reconnects), and shows the engine
// identifier reported by the connected agent.

import { useEffect, useState } from 'react'
import { bridge } from '../bridge/client'

export interface AgentSummary {
  name: string
  address: string
}

export interface AgentsState {
  agents: AgentSummary[]
  selectedAgent: string
  engine: string | null
  connected: boolean
}

function toState(msg: {
  agents: AgentSummary[]
  selectedAgent: string
  engine: string | null
  connected: boolean
}): AgentsState {
  return {
    agents: msg.agents,
    selectedAgent: msg.selectedAgent,
    engine: msg.engine,
    connected: msg.connected,
  }
}

export default function AgentsPanel() {
  const [state, setState] = useState<AgentsState | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [switching, setSwitching] = useState<string | null>(null)

  useEffect(() => {
    const off = bridge.on((msg) => {
      if (msg.type === 'agents.state') setState(toState(msg))
    })
    bridge
      .request<AgentsState>('agents.list')
      .then((s) => setState(s))
      .catch((e) => setError((e as Error).message))
    return off
  }, [])

  const select = async (name: string) => {
    if (!state || name === state.selectedAgent || switching) return
    setSwitching(name)
    setError(null)
    try {
      const next = await bridge.request<AgentsState>('agents.select', { name })
      setState(next)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setSwitching(null)
    }
  }

  const engineLabel = !state?.connected
    ? 'Disconnected'
    : state.engine
      ? `Engine: ${state.engine}`
      : 'Engine: unknown'

  return (
    <section
      aria-label="Claudio agents"
      className="border-soft-b surface-alt shrink-0 px-3 py-2"
    >
      <div className="mb-1 flex items-center justify-between gap-2">
        <h2 className="text-xs font-semibold uppercase tracking-wide text-faint">
          Agents
        </h2>
        <span className="truncate text-[11px] text-muted" data-testid="agents-engine">
          {engineLabel}
        </span>
      </div>
      <ul className="flex flex-col gap-1">
        {(state?.agents ?? []).map((a) => {
          const active = a.name === state?.selectedAgent
          return (
            <li key={a.name}>
              <button
                type="button"
                aria-pressed={active}
                disabled={switching !== null}
                onClick={() => void select(a.name)}
                className="flex w-full items-center gap-2 rounded-lg border px-3 py-1.5 text-left text-sm disabled:opacity-60"
                style={{
                  borderColor: active ? 'var(--color-brand)' : 'var(--border)',
                }}
              >
                <span className="shrink-0 font-medium">{a.name}</span>
                <span className="truncate text-xs text-faint">{a.address}</span>
                {active && (
                  <span
                    className="ml-auto shrink-0 text-[11px] font-semibold uppercase"
                    style={{ color: 'var(--color-brand)' }}
                  >
                    Active
                  </span>
                )}
              </button>
            </li>
          )
        })}
      </ul>
      {error && (
        <p role="alert" className="mt-1 text-xs" style={{ color: 'var(--err)' }}>
          {error}
        </p>
      )}
    </section>
  )
}
